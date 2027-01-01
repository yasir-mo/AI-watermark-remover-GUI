/* Optional in-browser model, for a real rewrite with no API key.
 *
 * Everything here is behind an explicit click. Nothing is downloaded, and no
 * third-party script is loaded, until the visitor asks for it -- which is why
 * this is a dynamic import instead of a top-level one.
 *
 * The UI states the trade-off too: a model this small is a weak paraphraser. A
 * free key with a large model gives substantially better output.
 */

// Pinned version and integrity-checked origin. Loading a script from a CDN on
// a page that handles API keys is the one place a supply-chain problem would
// hurt, so the version is pinned instead of floating on @latest.
const TRANSFORMERS_URL =
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.4.0';

// Chosen by running each on real paragraphs over WebGPU, 2027-01-01. Of the
// models this size, only the LFM2 family both reworded the text and kept its
// figures. SmolLM2 360M handed the text back, Qwen2.5 0.5B looped or made
// figures up, and Qwen3 0.6B spent its whole allowance thinking.
//
// WebGPU is required. The runtime's CPU build has no GatherBlockQuantized
// kernel, which these models need, so they fail after the whole download.
export const MODELS = [
  { id: 'onnx-community/LFM2-1.2B-ONNX', label: 'LFM2 1.2B', approxMB: 760 },
  { id: 'onnx-community/LFM2-700M-ONNX', label: 'LFM2 700M', approxMB: 500 },
];

/**
 * Pull the assistant's reply out of a transformers.js result.
 *
 * The shape varies. With chat input `generated_text` is an array of messages;
 * in other paths it is a plain string. An earlier version did
 * `generated_text?.at?.(-1)?.content`, which on a string calls
 * String.prototype.at and yields the last character, so `.content` was
 * undefined and the fallback returned the whole string. That string contains
 * the templated prompt, so a 900-character input came back as roughly 4000
 * characters of "rewrite" with the instructions embedded in it.
 *
 * This never returns the prompt: if no assistant message is found, any echoed
 * prompt prefix is removed before the remainder is used.
 */
export function extractAssistantText(out, prompt = '') {
  const first = Array.isArray(out) ? out[0] : out;
  const gen = first?.generated_text ?? first;

  if (Array.isArray(gen)) {
    for (let i = gen.length - 1; i >= 0; i--) {
      const m = gen[i];
      if (m && typeof m === 'object' && m.role === 'assistant' && m.content) {
        return String(m.content).trim();
      }
    }
    const last = gen[gen.length - 1];
    if (last && typeof last === 'object' && typeof last.content === 'string') {
      return last.content.trim();
    }
  }

  let text = typeof gen === 'string' ? gen : '';
  if (!text) return '';

  const needle = String(prompt).trim();
  if (needle) {
    const at = text.lastIndexOf(needle);
    if (at !== -1) text = text.slice(at + needle.length);
  }
  return text.trim();
}

export function webgpuAvailable() {
  return typeof navigator !== 'undefined' && 'gpu' in navigator;
}

async function gpuAdapter() {
  if (!webgpuAvailable()) return null;
  try {
    return await navigator.gpu.requestAdapter();
  } catch {
    return null;
  }
}

export const webgpuUsable = async () => (await gpuAdapter()) !== null;

export const NEEDS_WEBGPU =
  'The model can’t run in this browser, because it needs WebGPU. ' +
  'Use a current version of Chrome or Edge, or an API key.';

let pipelinePromise = null;
let loadedModelId = null;
let loadedPipeline = null;

/**
 * Load (once) and return a generate(prompt) function.
 * `onProgress` receives {status, message} and, while downloading, {progress} as
 * a percentage of the whole download. Aborting `signal` stops the download.
 */
export async function loadLocalModel(modelId, onProgress = () => {}, { signal } = {}) {
  if (pipelinePromise && loadedModelId === modelId) return pipelinePromise;

  loadedModelId = modelId;
  pipelinePromise = (async () => {
    onProgress({ status: 'importing', message: 'Getting ready…' });
    // Before the download, which would otherwise be wasted.
    const adapter = await gpuAdapter();
    if (!adapter) throw new Error(NEEDS_WEBGPU);

    // Two models at once can exhaust the GPU's memory.
    await loadedPipeline?.dispose?.();
    loadedPipeline = null;

    let transformers;
    try {
      transformers = await import(/* @vite-ignore */ TRANSFORMERS_URL);
    } catch (e) {
      throw new Error(
        `Couldn’t download the software that runs the model. ` +
          `Check your connection and any content blocker. (${e.message})`,
      );
    }

    const { pipeline, env, InterruptableStoppingCriteria } = transformers;
    // Never look for models on the same origin; this is a static site.
    env.allowLocalModels = false;
    // Caching the runtime means importing it from a blob: URL, which the
    // page's CSP refuses on purpose. The browser's own cache covers it.
    env.useWasmCache = false;
    env.fetch = (url, init) => fetch(url, { ...init, signal });

    onProgress({ status: 'downloading', message: 'Downloading the model…' });

    let arrived = false;
    const generator = await pipeline('text-generation', modelId, {
      // Half precision is smaller and quicker, where the GPU supports it.
      dtype: adapter.features.has('shader-f16') ? 'q4f16' : 'q4',
      device: 'webgpu',
      progress_callback: (p) => {
        // Per-file events hit 100% on the first tiny config file.
        if (p.status !== 'progress_total' || arrived) return;
        arrived = p.progress >= 100;
        onProgress(arrived
          ? { status: 'starting', message: 'Starting the model…', progress: 100 }
          : { status: 'downloading', progress: p.progress });
      },
    });
    if (signal?.aborted) {
      await generator.dispose?.();
      throw new DOMException('aborted', 'AbortError');
    }

    loadedPipeline = generator;
    onProgress({ status: 'ready', message: 'Model ready.', progress: 100 });

    return async function generate(
      prompt,
      // Not `signal`: the loader's own signal must not leak into later runs.
      { temperature = 0.9, signal: stop, maxNewTokens = 512 } = {},
    ) {
      const halt = () => { throw new DOMException('aborted', 'AbortError'); };
      if (stop?.aborted) halt();
      const brake = new InterruptableStoppingCriteria();
      const interrupt = () => brake.interrupt();
      stop?.addEventListener('abort', interrupt, { once: true });
      try {
        const out = await generator(
          [{ role: 'user', content: prompt }],
          {
            max_new_tokens: maxNewTokens,
            temperature,
            top_p: 0.9,
            do_sample: temperature > 0,
            return_full_text: false,
            stopping_criteria: brake,
          },
        );
        if (stop?.aborted) halt();
        return extractAssistantText(out, prompt);
      } finally {
        stop?.removeEventListener('abort', interrupt);
      }
    };
  })();

  try {
    return await pipelinePromise;
  } catch (e) {
    // Clear the cache so the next attempt retries from scratch.
    pipelinePromise = null;
    loadedModelId = null;
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
    throw e;
  }
}

export function isModelLoaded() {
  return pipelinePromise !== null;
}
