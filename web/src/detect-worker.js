/* Runs the AI-writing model away from the page, which would otherwise freeze
 * for a second or more on every passage. Started only when the visitor asks. */

import { DETECTOR, TRANSFORMERS_URL } from './detector.js';
import { combine, prepare, scoreOf } from './detect.js';
import { readWordModel, wordScore } from './wordmodel.js';

let tokenizer = null;
let model = null;
let wordModel = null;

async function load(report) {
  if (model) return;
  let t;
  try {
    t = await import(/* @vite-ignore */ TRANSFORMERS_URL);
  } catch (e) {
    throw new Error(
      `Couldn\u2019t download the software that runs the check. ` +
        `Check your connection and any content blocker. (${e.message})`,
    );
  }
  t.env.allowLocalModels = false;
  t.env.useWasmCache = false;
  const file = await fetch(new URL('./wordmodel.bin', import.meta.url));
  if (!file.ok) throw new Error(`Part of the checker is missing (error ${file.status}).`);
  wordModel = readWordModel(await file.arrayBuffer());

  let arrived = false;
  const opts = {
    revision: DETECTOR.revision,
    dtype: 'q8',
    device: 'wasm',
    progress_callback: (p) => {
      if (p.status !== 'progress' || !p.file.endsWith('.onnx') || arrived) return;
      arrived = p.progress >= 100;
      report(p.progress);
    },
  };
  tokenizer = await t.AutoTokenizer.from_pretrained(DETECTOR.id, { revision: DETECTOR.revision });
  model = await t.AutoModelForSequenceClassification.from_pretrained(DETECTOR.id, opts);
}

async function score(text) {
  const input = await tokenizer(prepare(text), { truncation: true, max_length: 512 });
  const { logits } = await model(input);
  return combine(scoreOf(logits.data), wordScore(wordModel, text));
}

self.onmessage = async ({ data: { id, type, text } }) => {
  try {
    const value = type === 'load'
      ? await load((progress) => self.postMessage({ id, progress }))
      : await score(text);
    self.postMessage({ id, done: true, value });
  } catch (e) {
    self.postMessage({ id, error: e?.message || String(e) });
  }
};
