/* A small word-pattern model: which words, and runs of two or three words, turn
 * up more often in AI writing than in human writing. It's the second opinion to
 * EditLens, and it learned from 2026 models that EditLens has never seen.
 *
 * Logistic regression over hashed word patterns. wordmodel.bin is the bias and
 * the scale (two float32s), then one signed byte per hash bucket. How it was
 * trained and tested: web/test/detection.md.
 */

const BUCKETS = 1 << 17;
const TOKEN = /[a-z]+(?:'[a-z]+)?|\p{Nd}+|[^\p{L}\p{N}_\s]/gu;
const utf8 = new TextEncoder();

function bucket(gram) {
  let h = 2166136261; // FNV-1a
  for (const b of utf8.encode(gram)) h = Math.imul(h ^ b, 16777619) >>> 0;
  return (h ^ (h >>> 15)) & (BUCKETS - 1);
}

export function readWordModel(buffer) {
  const [bias, scale] = new Float32Array(buffer, 0, 2);
  return { bias, scale, weights: new Int8Array(buffer, 8, BUCKETS) };
}

/** Log-odds that a passage is AI-written: above 0 leans AI, below 0 human. */
export function wordScore({ bias, scale, weights }, text) {
  const words = (text.toLowerCase().replace(/’/g, "'").match(TOKEN) || [])
    .map((w) => (/^\p{Nd}/u.test(w) ? '0' : w));
  const counts = new Map();
  words.forEach((w, i) => {
    let gram = w;
    for (let n = 0; n < 3; n++) {
      if (n) {
        if (i + n >= words.length) break;
        gram += ` ${words[i + n]}`;
      }
      const at = bucket(gram);
      counts.set(at, (counts.get(at) || 0) + 1);
    }
  });
  let sum = 0;
  let size = 0;
  for (const [at, count] of counts) {
    const v = 1 + Math.log(count);
    sum += v * weights[at];
    size += v * v;
  }
  return size ? (sum * scale) / Math.sqrt(size) + bias : bias;
}
