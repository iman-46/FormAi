/// <reference lib="webworker" />
import {
  env,
  pipeline,
  TextStreamer,
  type TextGenerationPipeline,
  type ProgressInfo,
  type Message,
  type DeviceType,
} from '@huggingface/transformers';

const DEFAULT_MODEL_ID = 'HuggingFaceTB/SmolLM2-360M-Instruct';
const DEFAULT_DTYPE = 'q4f16';
const LEGACY_MODEL_IDS = ['onnx-community/Qwen2.5-0.5B-Instruct'];
const CACHE_NAME = 'transformers-cache';
const ORT_CACHE_NAME = 'formwise-ort-runtime';

let blockRemoteFetch = false;
const nativeFetch = globalThis.fetch.bind(globalThis);

function getOrtAssetUrls(): { mjs: string; wasm: string } {
  const baseUrl = import.meta.env.BASE_URL || '/';
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
  const origin = self.location.origin;
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|Edg/i.test(ua);
  const versionMatch = ua.match(/Version\/(\d+)/);
  const safariMajor = versionMatch ? Number(versionMatch[1]) : 99;
  const hasWebGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
  const suffix = isSafari && safariMajor < 26 && !hasWebGpu ? '' : '.asyncify';

  return {
    mjs: `${origin}${normalizedBase}ort/ort-wasm-simd-threaded${suffix}.mjs`,
    wasm: `${origin}${normalizedBase}ort/ort-wasm-simd-threaded${suffix}.wasm`,
  };
}

function configureTransformersEnv() {
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.useBrowserCache = true;
  env.useWasmCache = true;
  env.cacheKey = CACHE_NAME;

  const ortUrls = getOrtAssetUrls();
  if (env.backends?.onnx?.wasm) {
    env.backends.onnx.wasm.wasmPaths = {
      mjs: ortUrls.mjs,
      wasm: ortUrls.wasm,
    };
    env.backends.onnx.wasm.proxy = false;
    const hwThreads =
      typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2;
    env.backends.onnx.wasm.numThreads = self.crossOriginIsolated
      ? Math.min(2, hwThreads)
      : 1;
  }

  env.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof Request
          ? input.url
          : input.toString();

    const isSameOrigin = url.startsWith(self.location.origin) || url.startsWith('/');
    if (blockRemoteFetch && !isSameOrigin) {
      throw new Error(
        `Offline mode: remote fetch blocked for ${url}. Download the offline AI model while online first.`
      );
    }
    return nativeFetch(input, init);
  };
}

configureTransformersEnv();

let activeGenerator: TextGenerationPipeline | null = null;
let activeModelId: string | null = null;
let activeDtype: string | null = null;
let activeBackend: 'webgpu' | 'wasm' | 'none' = 'none';
let loadingPromise: Promise<{ backend: 'webgpu' | 'wasm' }> | null = null;
let workerTaskQueue: Promise<void> = Promise.resolve();

function enqueueWorkerTask<T>(task: () => Promise<T>): Promise<T> {
  const next = workerTaskQueue.then(task, task);
  workerTaskQueue = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function isMemoryOrGpuAllocationError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('array buffer') ||
    msg.includes('buffer allocation') ||
    msg.includes('failed to allocate') ||
    msg.includes('out of memory') ||
    msg.includes('oom') ||
    msg.includes('webgpu') ||
    msg.includes('gpudevice') ||
    msg.includes('createbuffer') ||
    msg.includes('allocation') ||
    msg.includes("can't create a session")
  );
}

async function detectCapabilities(): Promise<{
  webGpuAvailable: boolean;
  wasmSupported: boolean;
}> {
  const wasmSupported = typeof WebAssembly === 'object';
  let webGpuAvailable = false;
  try {
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter?: () => Promise<unknown | null> } }).gpu;
    if (gpu && typeof gpu.requestAdapter === 'function') {
      const adapter = await gpu.requestAdapter();
      webGpuAvailable = Boolean(adapter);
    }
  } catch {
    webGpuAvailable = false;
  }
  return { webGpuAvailable, wasmSupported };
}

async function ensureOrtAssetsCached(): Promise<void> {
  if (typeof caches === 'undefined') return;
  const ortUrls = getOrtAssetUrls();
  const urls = [ortUrls.mjs, ortUrls.wasm];
  try {
    const ortCache = await caches.open(ORT_CACHE_NAME);
    const tfCache = await caches.open(CACHE_NAME);
    for (const url of urls) {
      const existingOrt = await ortCache.match(url);
      const existingTf = await tfCache.match(url);
      if (existingOrt && existingTf) continue;
      if (blockRemoteFetch) continue;
      const resp = await nativeFetch(url);
      if (resp.ok) {
        if (!existingOrt) await ortCache.put(url, resp.clone());
        if (!existingTf) await tfCache.put(url, resp.clone());
      }
    }
  } catch {
    // Non-fatal; ensureWasmLoaded will also fetch and cache wasm via env.useWasmCache
  }
}

async function purgeLegacyModelCache(): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    const cache = await caches.open(CACHE_NAME);
    const keys = await cache.keys();
    await Promise.all(
      keys
        .filter((req) => LEGACY_MODEL_IDS.some((legacyId) => req.url.includes(legacyId)))
        .map((req) => cache.delete(req))
    );
  } catch {
    // Non-fatal cache cleanup
  }
}

async function inspectModelCache(modelId: string): Promise<{
  verified: boolean;
  cachedFilesCount: number;
  totalBytes: number;
  requiredUrls: string[];
}> {
  if (typeof caches === 'undefined') {
    return { verified: false, cachedFilesCount: 0, totalBytes: 0, requiredUrls: [] };
  }
  try {
    const cache = await caches.open(CACHE_NAME);
    const keys = await cache.keys();
    const modelKeys = keys.filter((req) => req.url.includes(modelId));
    let totalBytes = 0;
    let hasOnnxWeights = false;
    let hasTokenizerOrConfig = false;
    const urls: string[] = [];

    for (const req of modelKeys) {
      urls.push(req.url);
      if (/\.onnx(_data)?(\?|$)/i.test(req.url)) hasOnnxWeights = true;
      if (/(tokenizer\.json|config\.json)/i.test(req.url)) hasTokenizerOrConfig = true;
      const match = await cache.match(req);
      if (match) {
        const lenHeader = match.headers.get('content-length');
        if (lenHeader && /^\d+$/.test(lenHeader)) {
          totalBytes += parseInt(lenHeader, 10);
        } else {
          try {
            // Read Blob metadata size without allocating a full JS ArrayBuffer copy
            const blob = await match.clone().blob();
            totalBytes += blob.size;
          } catch {
            // Skip size estimation if blob inspection is unavailable
          }
        }
      }
    }

    return {
      verified: hasOnnxWeights && hasTokenizerOrConfig && modelKeys.length >= 2,
      cachedFilesCount: modelKeys.length,
      totalBytes,
      requiredUrls: urls,
    };
  } catch {
    return { verified: false, cachedFilesCount: 0, totalBytes: 0, requiredUrls: [] };
  }
}

async function disposeActiveGenerator(): Promise<void> {
  if (activeGenerator) {
    try {
      await activeGenerator.dispose();
    } catch {
      // Ignore disposal errors when recovering from OOM
    }
    activeGenerator = null;
  }
  activeModelId = null;
  activeDtype = null;
  activeBackend = 'none';
}

async function loadPipeline(params: {
  requestId: string;
  modelId: string;
  dtype: string;
  offlineOnly: boolean;
  preferredBackend?: 'auto' | 'webgpu' | 'wasm';
}): Promise<{ backend: 'webgpu' | 'wasm' }> {
  const matchesExisting =
    activeGenerator &&
    activeModelId === params.modelId &&
    activeDtype === params.dtype &&
    activeBackend !== 'none' &&
    (!params.preferredBackend ||
      params.preferredBackend === 'auto' ||
      activeBackend === params.preferredBackend);

  if (matchesExisting && activeBackend !== 'none') {
    return { backend: activeBackend };
  }

  if (loadingPromise) {
    return loadingPromise;
  }

  loadingPromise = (async () => {
    blockRemoteFetch = params.offlineOnly;
    if (!params.offlineOnly) {
      await purgeLegacyModelCache();
      await ensureOrtAssetsCached();
    }

    const caps = await detectCapabilities();
    if (!caps.wasmSupported && !caps.webGpuAvailable) {
      throw new Error('This browser supports neither WebGPU nor WebAssembly.');
    }

    const candidateDevices: Array<'webgpu' | 'wasm'> =
      params.preferredBackend === 'wasm'
        ? ['wasm']
        : caps.webGpuAvailable
          ? ['webgpu', 'wasm']
          : ['wasm'];

    const fileMap = new Map<string, { loaded: number; total: number }>();
    let peakPercent = 0;

    const onProgress = (info: ProgressInfo) => {
      if (info.status === 'progress') {
        const total = Math.max(info.total || 0, info.loaded || 0);
        fileMap.set(info.file, { loaded: info.loaded || 0, total });
        let sumLoaded = 0;
        let sumTotal = 0;
        for (const entry of fileMap.values()) {
          sumLoaded += entry.loaded;
          sumTotal += entry.total;
        }
        const pct = sumTotal > 0 ? Math.min(0.99, sumLoaded / sumTotal) : peakPercent;
        peakPercent = Math.max(peakPercent, pct);
        self.postMessage({
          type: 'download_progress',
          requestId: params.requestId,
          file: info.file,
          downloadedBytes: sumLoaded,
          totalBytes: sumTotal,
          progress: peakPercent,
        });
      } else if (info.status === 'done' && 'file' in info) {
        const existing = fileMap.get(info.file);
        if (existing && existing.total > 0) {
          existing.loaded = existing.total;
        }
      }
    };

    let lastErr: unknown = null;
    for (const device of candidateDevices) {
      try {
        await disposeActiveGenerator();

        const createPipeline = pipeline as unknown as (
          task: 'text-generation',
          model: string,
          options: Record<string, unknown>
        ) => Promise<TextGenerationPipeline>;

        const gen = await createPipeline('text-generation', params.modelId, {
          dtype: params.dtype,
          device: device as DeviceType,
          session_options: {
            enableCpuMemArena: false,
            enableMemPattern: false,
          },
          progress_callback: onProgress,
        });

        activeGenerator = gen;
        activeModelId = params.modelId;
        activeDtype = params.dtype;
        activeBackend = device;
        return { backend: device };
      } catch (err) {
        lastErr = err;
        await disposeActiveGenerator();
        if (device === 'webgpu' && candidateDevices.includes('wasm')) {
          self.postMessage({
            type: 'status_note',
            requestId: params.requestId,
            note: 'WebGPU initialization failed on this device; switching automatically to WASM CPU fallback.',
          });
          await new Promise((r) => setTimeout(r, 40));
          continue;
        }
      }
    }

    throw lastErr instanceof Error
      ? lastErr
      : new Error('Unable to initialize local Transformers.js model.');
  })().finally(() => {
    loadingPromise = null;
    blockRemoteFetch = false;
  });

  return loadingPromise;
}

function extractGeneratedText(output: unknown): string {
  if (Array.isArray(output) && output.length > 0) {
    const first = output[0] as { generated_text?: unknown };
    if (typeof first?.generated_text === 'string') {
      return first.generated_text.trim();
    }
    if (Array.isArray(first?.generated_text)) {
      const msgs = first.generated_text as Array<{ role?: string; content?: string }>;
      const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
      if (lastAssistant?.content) return lastAssistant.content.trim();
    }
  }
  return '';
}

async function runGenerationWithGenerator(params: {
  generator: TextGenerationPipeline;
  requestId: string;
  messages: Message[];
  maxNewTokens: number;
  temperature: number;
  offlineOnly: boolean;
}): Promise<string> {
  blockRemoteFetch = params.offlineOnly;
  try {
    let streamed = '';
    const streamer = new TextStreamer(params.generator.tokenizer, {
      skip_prompt: true,
      skip_special_tokens: true,
      callback_function: (chunk: string) => {
        streamed += chunk;
        self.postMessage({
          type: 'token',
          requestId: params.requestId,
          textDelta: chunk,
          accumulatedText: streamed,
        });
      },
    });

    const result = await params.generator(params.messages, {
      max_new_tokens: params.maxNewTokens,
      do_sample: params.temperature > 0.05,
      temperature: params.temperature > 0.05 ? params.temperature : undefined,
      repetition_penalty: 1.08,
      streamer,
    });

    const text = extractGeneratedText(result) || streamed.trim();
    return text;
  } finally {
    blockRemoteFetch = false;
  }
}

type WorkerIncoming =
  | { type: 'probe'; requestId: string; modelId?: string }
  | {
      type: 'load_or_download';
      requestId: string;
      modelId?: string;
      dtype?: string;
      offlineOnly?: boolean;
      preferredBackend?: 'auto' | 'webgpu' | 'wasm';
    }
  | {
      type: 'generate';
      requestId: string;
      modelId?: string;
      dtype?: string;
      offlineOnly: boolean;
      messages: Message[];
      maxNewTokens?: number;
      temperature?: number;
      preferredBackend?: 'auto' | 'webgpu' | 'wasm';
    }
  | { type: 'dispose'; requestId: string };

self.addEventListener('message', async (event: MessageEvent<WorkerIncoming>) => {
  const msg = event.data;
  const modelId = ('modelId' in msg && msg.modelId) || DEFAULT_MODEL_ID;

  try {
    if (msg.type === 'probe') {
      const caps = await detectCapabilities();
      const cacheInfo = await inspectModelCache(modelId);
      self.postMessage({
        type: 'probe_result',
        requestId: msg.requestId,
        webGpuAvailable: caps.webGpuAvailable,
        wasmSupported: caps.wasmSupported,
        loadedInMemory: Boolean(activeGenerator),
        backend: activeBackend,
        ...cacheInfo,
      });
      return;
    }

    if (msg.type === 'load_or_download') {
      const result = await enqueueWorkerTask(async () => {
        const dtype = msg.dtype || DEFAULT_DTYPE;
        const { backend } = await loadPipeline({
          requestId: msg.requestId,
          modelId,
          dtype,
          offlineOnly: Boolean(msg.offlineOnly),
          preferredBackend: msg.preferredBackend,
        });
        const cacheInfo = await inspectModelCache(modelId);
        return { backend, ...cacheInfo };
      });
      self.postMessage({
        type: 'load_result',
        requestId: msg.requestId,
        backend: result.backend,
        loadedInMemory: true,
        verified: result.verified,
        cachedFilesCount: result.cachedFilesCount,
        totalBytes: result.totalBytes,
        requiredUrls: result.requiredUrls,
      });
      return;
    }

    if (msg.type === 'generate') {
      const output = await enqueueWorkerTask(async () => {
        const started = performance.now();
        const dtype = msg.dtype || DEFAULT_DTYPE;
        const clampedMaxTokens = Math.max(32, Math.min(280, msg.maxNewTokens ?? 220));
        const temperature = msg.temperature ?? 0.15;

        let { backend } = await loadPipeline({
          requestId: msg.requestId,
          modelId,
          dtype,
          offlineOnly: msg.offlineOnly,
          preferredBackend: msg.preferredBackend,
        });

        if (!activeGenerator) {
          throw new Error('Local model failed to load.');
        }

        let text = '';
        try {
          text = await runGenerationWithGenerator({
            generator: activeGenerator,
            requestId: msg.requestId,
            messages: msg.messages,
            maxNewTokens: clampedMaxTokens,
            temperature,
            offlineOnly: msg.offlineOnly,
          });
        } catch (genErr) {
          if (backend === 'webgpu' && isMemoryOrGpuAllocationError(genErr)) {
            self.postMessage({
              type: 'status_note',
              requestId: msg.requestId,
              note: 'WebGPU memory allocation failed during generation; retrying automatically with WASM CPU fallback...',
            });
            await disposeActiveGenerator();
            await new Promise((r) => setTimeout(r, 50));

            const fallbackLoad = await loadPipeline({
              requestId: msg.requestId,
              modelId,
              dtype,
              offlineOnly: msg.offlineOnly,
              preferredBackend: 'wasm',
            });
            backend = fallbackLoad.backend;

            if (!activeGenerator) {
              throw new Error('WASM fallback model failed to load.');
            }

            text = await runGenerationWithGenerator({
              generator: activeGenerator,
              requestId: msg.requestId,
              messages: msg.messages,
              maxNewTokens: clampedMaxTokens,
              temperature,
              offlineOnly: msg.offlineOnly,
            });
          } else {
            if (isMemoryOrGpuAllocationError(genErr)) {
              await disposeActiveGenerator();
            }
            throw genErr;
          }
        }

        const latencyMs = Math.round(performance.now() - started);
        return { text, backend, latencyMs };
      });

      self.postMessage({
        type: 'generate_result',
        requestId: msg.requestId,
        text: output.text,
        backend: output.backend,
        latencyMs: output.latencyMs,
      });
      return;
    }

    if (msg.type === 'dispose') {
      await enqueueWorkerTask(async () => {
        await disposeActiveGenerator();
      });
      self.postMessage({
        type: 'dispose_result',
        requestId: msg.requestId,
      });
    }
  } catch (err) {
    self.postMessage({
      type: 'error',
      requestId: msg.requestId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
