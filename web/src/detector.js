/* The page's side of the AI-writing check: which model, and talking to the
 * worker that runs it. Nothing is downloaded until load() is called. */

export const TRANSFORMERS_URL =
  'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.4.0';

/* EditLens RoBERTa-large, by Pangram Labs (arXiv 2510.03154), converted for
 * browsers by benreeve. Licensed CC BY-NC-SA 4.0: free to use here because this
 * site is non-commercial, and NOT covered by this repository's MIT licence.
 * Pinned, so the model that was tested is the one visitors get. */
export const DETECTOR = {
  id: 'benreeve/editlens-roberta-large-onnx-int8',
  revision: '84ee1a3efa117808d765d3c4d17a55cb400cdda4',
  approxMB: 360,
};

let worker = null;
let loaded = false;
let nextId = 0;
const waiting = new Map();

function fail(error) {
  for (const w of waiting.values()) w.reject(error);
  waiting.clear();
}

function start() {
  worker = new Worker(new URL('./detect-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    const w = waiting.get(data.id);
    if (!w) return;
    if (data.progress !== undefined) { w.onProgress?.(data.progress); return; }
    waiting.delete(data.id);
    if (data.error) w.reject(new Error(data.error));
    else w.resolve(data.value);
  };
  worker.onerror = (e) => {
    fail(new Error(e.message || 'The check couldn\u2019t start in this browser.'));
    stop();
  };
}

function call(type, text, onProgress) {
  if (!worker) start();
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, type, text });
  });
}

/** Ends a download or a check at once, and frees the model's memory. */
export function stop() {
  worker?.terminate();
  worker = null;
  loaded = false;
  fail(new DOMException('aborted', 'AbortError'));
}

export const isLoaded = () => loaded;

export async function load(onProgress) {
  if (loaded) return;
  try {
    await call('load', undefined, onProgress);
    loaded = true;
  } catch (e) {
    // A worker that failed to load can't be trusted with another attempt.
    if (e.name !== 'AbortError') stop();
    throw e;
  }
}

/** How AI-written one passage reads, from 0 to 1. */
export const score = (text) => call('score', text);

/** Whether an earlier visit already downloaded the model. */
export async function isDownloaded() {
  try {
    const cache = await caches.open('transformers-cache');
    const keys = await cache.keys();
    return keys.some((r) => r.url.includes(DETECTOR.id) && r.url.endsWith('.onnx'));
  } catch {
    return false;
  }
}
