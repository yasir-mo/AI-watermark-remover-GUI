/* Does this text read as AI-written? The parts that need no model.
 *
 * The approach is Pangram's: a classifier trained on human texts paired with
 * AI versions of the same texts, run passage by passage. The older approach,
 * asking how predictable each word is, wrongly flags a lot of plain or
 * non-native English. Two models vote: EditLens (detector.js) and a small one
 * of our own (wordmodel.js). Together they miss less than either does alone.
 *
 * Nothing here touches the DOM or the network, so Node can test it.
 */

/** Too little text to judge. Every detector gets unreliable below this. */
export const MIN_WORDS = 50;
const AIM = 120; // close a passage at the next paragraph after this many words
const MAX = 220; // or here regardless, which stays inside the model's 512 tokens

export const countWords = (t) => (t.match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}'’-]*/gu) || []).length;

/* Sentences with their offsets. Each keeps its trailing space, so joining them
 * gives the text back exactly. */
function sentences(text) {
  const out = [];
  const push = (start, end) => {
    // Blank lines belong to the sentence before them.
    if (out.length && !text.slice(start, end).trim()) { out[out.length - 1][1] = end; return; }
    // A "sentence" can be a whole list or table with no full stop in it.
    const words = [...text.slice(start, end).matchAll(/\S+\s*/g)];
    for (let i = 0; i < words.length; i += MAX) {
      const from = i ? start + words[i].index : start;
      const next = words[i + MAX];
      out.push([from, next ? start + next.index : end]);
    }
    if (!words.length && end > start) out.push([start, end]); // a blank first line
  };
  if (typeof Intl !== 'undefined' && Intl.Segmenter) {
    for (const s of new Intl.Segmenter('en', { granularity: 'sentence' }).segment(text)) {
      push(s.index, s.index + s.segment.length);
    }
    return out;
  }
  for (const m of text.matchAll(/[^.!?\n]*(?:[.!?]+["'”’)]*|\n|$)\s*/g)) {
    if (m[0]) push(m.index, m.index + m[0].length);
  }
  return out;
}

/** Split into passages of whole sentences: [{ start, end, text, words }]. */
export function passages(text) {
  const out = [];
  let cur = null;
  for (const [start, end] of sentences(text)) {
    const words = countWords(text.slice(start, end));
    const newParagraph = start > 0 && /\n\s*$/.test(text.slice(Math.max(0, start - 20), start));
    if (cur && ((cur.words >= AIM && newParagraph) || (cur.words >= MIN_WORDS && cur.words + words > MAX))) {
      out.push(cur);
      cur = null;
    }
    if (cur) { cur.end = end; cur.words += words; }
    else cur = { start, end, words };
  }
  if (cur) {
    const last = out[out.length - 1];
    // A short tail is judged along with the passage before it.
    if (last && cur.words < MIN_WORDS) { last.end = cur.end; last.words += cur.words; }
    else out.push(cur);
  }
  return out.map((p) => ({ ...p, text: text.slice(p.start, p.end) }));
}

// Left out: "in", "is", "we" and the like, which Dutch or Italian share.
const COMMON = new Set((
  'the of and to that it for are as with be this have not from at but which you they his she their ' +
  'has were there been one if can would more when who what about your than then them these some into'
).split(' '));

/** The model only learned English. Tested on 4,700 English texts: 0.5% fall
 *  below 9% (mostly formulas and address lists); Dutch and Danish reach 4%. */
export function looksEnglish(text) {
  const words = text.toLowerCase().match(/\p{L}+/gu) || [];
  return words.length > 0 && words.filter((w) => COMMON.has(w)).length / words.length >= 0.07;
}

/** The same preparation the model's authors apply, from EditLens preprocess.py. */
export function prepare(text) {
  const lines = text.split('\n').filter((l) => l.trim());
  let t = text;
  if (lines.length > 1 &&
      /^(Sure|Here|Abstract|Title|I'm happy to help|Certainly)/.test(lines[0].replace(/^[^a-zA-Z0-9]*/, ''))) {
    t = lines.slice(1).join('\n');
  }
  return t.replace(/\p{Extended_Pictographic}\uFE0F?/gu, ' ').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Four raw outputs, from "human" to "fully AI", as one score from 0 to 1. */
export function scoreOf(logits) {
  const top = Math.max(...logits);
  const e = Array.from(logits, (x) => Math.exp(x - top));
  const sum = e.reduce((a, b) => a + b, 0);
  return e.reduce((a, p, k) => a + p * k, 0) / sum / (e.length - 1);
}

/** Both models' answers as one score from 0 to 1. The word model gets a quarter
 *  of the say. That flags fewer non-native writers than EditLens alone, and
 *  misses less writing by 2026 models. */
export function combine(editlens, words) {
  const p = Math.min(Math.max(editlens, 0.001), 0.999);
  return 1 / (1 + Math.exp(-(Math.log(p / (1 - p)) + 0.25 * words)));
}

/* Where the lines are drawn. Set from tests; see web/test/detection.md. */
export const AI_AT = 0.5;
export const HUMAN_BELOW = 0.25;

export const readingOf = (score) => (score >= AI_AT ? 'ai' : score < HUMAN_BELOW ? 'human' : 'mixed');

/** One verdict for a whole text, from its scored passages. */
export function summarize(parts) {
  const words = (r) => parts.filter((p) => !r || readingOf(p.score) === r).reduce((n, p) => n + p.words, 0);
  const all = words();
  const ai = words('ai') / all;
  const human = words('human') / all;
  const n = parts.filter((p) => readingOf(p.score) === 'ai').length;
  const count = parts.length === 1 ? '' : `${n} of ${parts.length} passages ${n === 1 ? 'reads' : 'read'} that way.`;
  if (ai >= 0.5) return { reading: 'ai', share: ai, headline: 'Reads as AI-written.', detail: count };
  if (ai > 0) return { reading: 'mixed', share: ai, headline: 'Parts of it read as AI-written.', detail: count };
  if (human >= 0.5) return { reading: 'human', share: 0, headline: 'Reads as human-written.', detail: '' };
  return { reading: 'mixed', share: 0, headline: 'Could be either.', detail: 'Edited with AI, or written in a plain or formal style.' };
}
