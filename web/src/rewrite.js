/* Layer B in the browser.
 *
 * Prompts, divergence scoring and candidate selection mirror scrubai/rewrite.py
 * so the hosted demo and the local CLI behave the same way.
 *
 * The request goes from this page straight to the provider. The key is never
 * sent anywhere else -- there is no backend to send it to. You can confirm
 * that in the network tab: exactly one request, to the provider's own domain.
 */

import { clean as layerAClean } from './layer-a.js';

export const STRENGTHS = [
  {
    id: 'paraphrase',
    label: 'Paraphrase',
    blurb: 'Different wording, same shape and length.',
  },
  {
    id: 'humanize',
    label: 'Humanize',
    blurb: 'Different rhythm and fewer stock phrases.',
  },
  {
    id: 'code',
    label: 'Code',
    blurb: 'Comments and locals only. Behaviour and public API preserved.',
  },
  {
    id: 'backtranslate',
    label: 'Backtranslate',
    blurb: 'Through a pivot language and back. Two model calls.',
  },
  {
    id: 'structural',
    label: 'Structural',
    blurb: 'Extract an outline, then rewrite from it. Two model calls.',
  },
];

const PROMPTS = {
  paraphrase: `Rewrite the text below with substantially different wording at the token level.

Requirements:
- Change clause order, connectors, and transition words.
- Vary sentence boundaries and sentence length; split and merge sentences.
- Replace content words and function words wherever meaning allows.
- Preserve every fact, number, name, date, quotation, and technical identifier exactly.
- Keep the same language.
- Match the original length closely. The original is {source_words} words, so write
  between {min_words} and {max_words} words. Do not add material to pad it out.
- Output only the rewritten text. No preamble, no commentary, no quotation marks
  around it, and no explanation of what you changed.

TEXT:
{text}`,

  humanize: `Rewrite the text below so it reads as if a person wrote it from scratch.

Requirements:
- Vary sentence rhythm: mix short sentences with long ones.
- Replace formulaic AI transitions ("Moreover", "Furthermore", "It is important to note",
  "In conclusion", "delve", "tapestry", "landscape") with concrete natural phrasing.
- Cut hedging and filler. Prefer specific verbs over abstract nouns.
- Preserve every fact, number, name, date, and quotation exactly.
- Match the original length closely. The original is {source_words} words, so write
  between {min_words} and {max_words} words.
- Output only the rewritten text. No preamble and no commentary.

TEXT:
{text}`,

  code: `Rewrite the natural-language parts of the code below.

Requirements:
- Rewrite comments, docstrings, and user-facing string literals in different wording.
- Rename local variables and private helpers to semantically equivalent names.
- Do NOT change program behavior, control flow, algorithms, or numeric literals.
- Do NOT rename anything in the public API: exported functions, classes, methods,
  CLI flags, config keys, or anything referenced from outside this file.
- Keep imports, formatting conventions, and language idioms intact.
- Output only the rewritten code, no fences and no commentary.

CODE:
{text}`,

  backtranslate_forward: `Translate the text below into {pivot}.

Translate faithfully and completely. Preserve every fact, number, name, date, and
quotation. Output only the translation.

TEXT:
{text}`,

  backtranslate_back: `Translate the {pivot} text below into {source_language}.

Translate faithfully and completely into natural, idiomatic {source_language}. Preserve
every fact, number, name, date, and quotation. Add nothing that is not in the source.
Output only the translation, with no preamble and no commentary.

TEXT:
{text}`,

  structural_outline: `Read the text below and extract a complete bullet outline of every claim it makes.

One bullet per claim. Keep all facts, numbers, names, and dates. Do not add claims that
are not in the text. Output only the bullet list.

TEXT:
{text}`,

  structural_expand: `Write a complete document from the outline below.

Requirements:
- Cover every bullet. Add nothing that is not in the outline.
- Write in varied, natural prose. Do not mirror the bullet order mechanically if a
  better order exists, but keep the logical structure intact.
- Match this register: {register}.
- Write between {min_words} and {max_words} words.
- Output only the document, with no preamble and no commentary.

OUTLINE:
{text}`,
};

const WORD_RE = /[\p{L}\p{N}_]+/gu;

/** Separator used when rejoining rewritten sections of a long input. */
const SECTION_JOIN = '\n\n';

const fill = (tpl, vars) =>
  tpl.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m));

/** Word count of the source, used to give the model a concrete length target. */
export function countWords(text) {
  return (String(text).match(WORD_RE) || []).length;
}

/** Length variables shared by every prompt that should match the source. */
export function lengthVars(text, tolerance = 0.1) {
  const n = countWords(text);
  return {
    source_words: n,
    min_words: Math.max(1, Math.round(n * (1 - tolerance))),
    max_words: Math.max(1, Math.round(n * (1 + tolerance))),
    target_words: n,
  };
}

export function buildPrompt(text, strength, { pivot = 'French' } = {}) {
  const key =
    strength === 'backtranslate'
      ? 'backtranslate_forward'
      : strength === 'structural'
        ? 'structural_outline'
        : strength;
  const tpl = PROMPTS[key];
  if (!tpl) throw new Error(`Unknown strength: ${strength}`);
  return fill(tpl, { text, pivot, ...lengthVars(text) });
}

/* ── divergence scoring (mirrors rewrite.py) ─────────────────────────────── */

function bigrams(text) {
  const words = (text.toLowerCase().match(WORD_RE) || []);
  const set = new Set();
  for (let i = 0; i + 1 < words.length; i++) set.add(words[i] + ' ' + words[i + 1]);
  return set;
}

/** 1 - Jaccard similarity over word bigrams. Higher means more diverged. */
export function divergence(a, b) {
  const A = bigrams(a);
  const B = bigrams(b);
  if (!A.size && !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  const union = A.size + B.size - inter;
  if (!union) return 0;
  return 1 - inter / union;
}

/* ── output length control ───────────────────────────────────────────────── */

/** Rough token estimate. English averages a little under 4 chars per token. */
export function estimateTokens(text) {
  return Math.ceil(String(text).length / 3.6);
}

/**
 * How many new tokens a rewrite of `source` should be allowed to produce.
 *
 * A fixed cap is wrong in both directions: it lets a short input balloon and
 * truncates a long one mid-sentence. The budget tracks the source, with slack
 * so a sentence is never cut off, and a floor so very short inputs still have
 * room to finish.
 */
export function tokenBudget(source, { slack = 1.35, floor = 96, ceiling = 3072 } = {}) {
  const want = Math.ceil(estimateTokens(source) * slack) + 32;
  return Math.min(ceiling, Math.max(floor, want));
}

const PREAMBLE_RE =
  /^(?:sure|certainly|of course|absolutely|okay|ok)?[,!.]?\s*(?:here\b[^\n:]{0,80}|rewritten(?: text| version)?|rewrite|output|result|paraphrase)\s*[:\-]\s*\n+/i;

const ROLE_MARKER_RE = /<\|[^|>]*\|>/g;

// Some models put their working in the answer. An unclosed block means the
// model ran out of room before it reached the answer, so nothing is left.
const THINK_RE = /<think(?:ing)?>[\s\S]*?(?:<\/think(?:ing)?>|$)/gi;

/**
 * Clean up what a small model actually returns.
 *
 * Sub-1B models routinely add "Sure! Here's the rewritten text:", wrap the
 * answer in a code fence, or leak chat-template role markers. All of that
 * inflates the length and is not part of the rewrite.
 */
export function tidyModelOutput(raw, { prompt = '', unwrapQuotes = true } = {}) {
  let t = String(raw ?? '').trim();
  if (!t) return '';

  const needle = String(prompt).trim();
  if (needle && t.startsWith(needle)) t = t.slice(needle.length).trim();

  t = t.replace(THINK_RE, '').replace(ROLE_MARKER_RE, '').trim();
  t = t.replace(PREAMBLE_RE, '').trim();

  // Unwrap a fence only when the whole output is one fenced block.
  const fence = t.match(/^```[\w-]*\s*\n([\s\S]*?)\n?```$/);
  if (fence) t = fence[1].trim();

  // Unwrap surrounding quotes only when they clearly bracket the whole answer.
  if (unwrapQuotes && t.length > 40) {
    const pairs = [['"', '"'], ['“', '”'], ["'", "'"]];
    for (const [open, close] of pairs) {
      if (t.startsWith(open) && t.endsWith(close) && !t.slice(1, -1).includes(open)) {
        t = t.slice(1, -1).trim();
        break;
      }
    }
  }
  return t;
}

/* ── chunking, so any length of input is accepted ────────────────────────── */

//: Titles and abbreviations whose trailing period does not end a sentence.
const ABBREVIATIONS = [
  'Mr', 'Mrs', 'Ms', 'Dr', 'Prof', 'Sr', 'Jr', 'St', 'Rev', 'Hon',
  'vs', 'etc', 'e.g', 'i.e', 'cf', 'al', 'Inc', 'Ltd', 'Co', 'Corp',
  'Fig', 'No', 'Vol', 'pp', 'approx', 'Jan', 'Feb', 'Mar', 'Apr',
  'Jun', 'Jul', 'Aug', 'Sept', 'Sep', 'Oct', 'Nov', 'Dec',
];

// Matches an abbreviation sitting at the very end of a fragment.
// String.raw is required: in a plain template literal `\b` is the backspace
// character, not the word-boundary assertion, and the regex silently never
// matches.
const ABBREV_TAIL_RE = new RegExp(
  String.raw`\b(?:${ABBREVIATIONS.join('|').replace(/\./g, String.raw`\.`)})\.$`,
);

const SENTENCE_SPLIT_RE = /(?<=[.!?])[ 	]+(?=["'([]*[A-Z0-9])/;

/**
 * Rough sentence split. Mirrors split_sentences in rewrite.py.
 *
 * Splits first, then rejoins any fragment that ended on an abbreviation, so
 * "Dr. Chen" stays one sentence. Doing it this way avoids masking the text
 * with a sentinel control character, which would be a poor idea in a tool
 * whose job is removing stray invisible characters.
 */
export function splitSentences(text) {
  const out = [];
  for (const part of String(text).split(SENTENCE_SPLIT_RE)) {
    const prev = out[out.length - 1];
    if (prev !== undefined && ABBREV_TAIL_RE.test(prev)) {
      out[out.length - 1] = `${prev} ${part}`;
    } else {
      out.push(part);
    }
  }
  return out.filter((s) => s.trim());
}

/**
 * Split text into chunks the model can handle.
 *
 * Chunking is what makes arbitrary input length work, and it also improves
 * length fidelity: a model matches a target far more closely over a few
 * hundred words than over several thousand. Paragraph boundaries are
 * preferred; an oversized paragraph falls back to sentence boundaries.
 */
export function chunkText(text, maxChars = 3000) {
  const src = String(text);
  if (src.length <= maxChars) return src.trim() ? [src] : [];

  const pieces = [];
  for (const para of src.split(/\n\n+/)) {
    if (para.length <= maxChars) {
      pieces.push(para);
      continue;
    }
    let buf = '';
    for (const sentence of splitSentences(para)) {
      if (buf && buf.length + sentence.length + 1 > maxChars) {
        pieces.push(buf.trim());
        buf = '';
      }
      buf += (buf ? ' ' : '') + sentence;
    }
    if (buf.trim()) pieces.push(buf.trim());
  }

  const chunks = [];
  let current = [];
  let size = 0;
  for (const piece of pieces) {
    if (size + piece.length > maxChars && current.length) {
      chunks.push(current.join('\n\n'));
      current = [];
      size = 0;
    }
    current.push(piece);
    size += piece.length + 2;
  }
  if (current.length) chunks.push(current.join('\n\n'));
  return chunks.filter((c) => c.trim());
}

/* ── length band enforcement ─────────────────────────────────────────────── */

/** The acceptable word range for a rewrite of `source`. */
export function lengthBand(source, tolerance = 0.1) {
  const target = countWords(source);
  return {
    target,
    min: Math.max(1, Math.round(target * (1 - tolerance))),
    max: Math.max(1, Math.round(target * (1 + tolerance))),
    tolerance,
  };
}

export function withinBand(source, candidate, tolerance = 0.1) {
  const band = lengthBand(source, tolerance);
  const n = countWords(candidate);
  return n >= band.min && n <= band.max;
}

/** Corrective instruction prepended to a retry when a attempt missed the band. */
export function lengthNudge(actualWords, band) {
  const direction =
    actualWords > band.max
      ? 'Your previous attempt was too long. Tighten the phrasing. Do not drop any fact.'
      : 'Your previous attempt was too short. Cover every point in the source in full.';
  return (
    `Your previous attempt was ${actualWords} words. The required length is ` +
    `${band.min} to ${band.max} words. ${direction}\n\n`
  );
}

/* ── is the output any good? ─────────────────────────────────────────────── */

const FIGURE_RE = /\d+(?:[.,:]\d+)*/g;
function figuresIn(text) {
  const counts = new Map();
  for (const raw of String(text).match(FIGURE_RE) || []) {
    const n = raw.replace(/,(?=\d{3})/g, '');
    counts.set(n, (counts.get(n) || 0) + 1);
  }
  return counts;
}

/**
 * Figures that went missing or turned up from nowhere. Small models change
 * numbers ("12%" became "18%" in testing), and nothing else here would notice:
 * a wrong number scores as well as a right one on length and divergence.
 *
 * `repeated` holds figures used more often than in the source. That is how
 * "revenue grew 12%" turned into "by 12 March, revenue had surged 12%".
 */
export function figureChanges(source, candidate) {
  const before = figuresIn(source);
  const after = figuresIn(candidate);
  return {
    missing: [...before.keys()].filter((n) => !after.has(n)),
    added: [...after.keys()].filter((n) => !before.has(n)),
    repeated: [...after.keys()].filter((n) => before.has(n) && after.get(n) > before.get(n)),
  };
}

const symbolShare = (text) => {
  const all = String(text).replace(/\s/g, '');
  return all ? 1 - (all.match(/[\p{L}\p{M}\p{N}]/gu) || []).length / all.length : 1;
};

const variety = (words) => new Set(words).size / Math.max(1, words.length);

/**
 * False for output that is not a rewrite at all: empty, a fragment, a run of
 * symbols, or a phrase on a loop. A broken model scores 100% divergence, so
 * without this check its output would be reported as a success.
 */
export function isUsable(source, candidate) {
  const from = String(source).toLowerCase().match(WORD_RE) || [];
  const to = String(candidate).toLowerCase().match(WORD_RE) || [];
  if (!from.length) return true;
  if (!to.length) return false;
  if (from.length >= 12 && to.length < from.length * 0.4) return false;
  if (symbolShare(candidate) > Math.max(0.35, symbolShare(source) * 2)) return false;
  // Longer text repeats more words anyway, so compare equal lengths.
  const n = Math.min(from.length, to.length);
  if (n >= 20 && variety(to.slice(-n)) < variety(from.slice(0, n)) * 0.45) return false;
  return true;
}

/** Below this, the "rewrite" is the source handed back. */
export const COPIED = 0.15;

/** Everything wrong with an attempt, and how badly. 0 is a clean pass. */
function judge(source, candidate, band, strength) {
  const words = countWords(candidate);
  const inBand = words >= band.min && words <= band.max;
  const usable = isUsable(source, candidate);
  const figures = figureChanges(source, candidate);
  // A short source can have nothing worth changing.
  const copied = strength !== 'code' && band.target >= 12 && divergence(source, candidate) < COPIED;
  const wrong = figures.missing.length + figures.added.length + figures.repeated.length;
  const penalty =
    (usable ? 0 : 100) + (copied ? 20 : 0) + Math.min(wrong, 10) * 2 +
    (inBand ? 0 : Math.min(1.9, 0.5 + Math.abs(words - band.target) / Math.max(1, band.target)));
  return { words, inBand, usable, figures, copied, penalty };
}

/** Tell the model what was wrong with its last attempt. */
function correction(verdict, band) {
  const parts = [];
  if (!verdict.inBand) parts.push(lengthNudge(verdict.words, band).trim());
  if (verdict.copied) {
    parts.push('Your previous attempt repeated the source almost word for word. ' +
      'Use different words and a different sentence order.');
  }
  const { missing, added, repeated } = verdict.figures;
  if (verdict.usable && (missing.length || added.length || repeated.length)) {
    parts.push('Your previous attempt changed the figures. ' +
      (missing.length ? `Keep these exactly, as digits: ${missing.slice(0, 12).join(', ')}. ` : '') +
      (added.length ? `Do not include: ${added.slice(0, 12).join(', ')}. ` : '') +
      (repeated.length
        ? `Use these only as often as the source does: ${repeated.slice(0, 12).join(', ')}.` : ''));
  }
  return parts.length ? `${parts.join('\n').trim()}\n\n` : '';
}

export function scoreCandidate(original, candidate) {
  const notes = [];
  let score = divergence(original, candidate);
  if (original.length) {
    const ratio = candidate.length / original.length;
    if (ratio > 2.0 || ratio < 0.5) {
      score -= 0.15;
      notes.push(`length drift penalty applied (ratio ${ratio.toFixed(2)})`);
    }
  }
  return { score, notes };
}

/* ── transport ───────────────────────────────────────────────────────────── */

/** `field` names the setting to fix, where there is one: 'key' or 'model'. */
export class RewriteError extends Error {
  constructor(message, { field = null } = {}) {
    super(message);
    this.field = field;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(t); reject(new DOMException('aborted', 'AbortError')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

// Room for a model to think before it answers. Thinking is counted against
// max_tokens, so a cap sized to the answer alone comes back empty.
const THINKING_ROOM = 4000;

const BUSY = new Set([429, 502, 503, 529]);
const RETRY_WAITS = [6, 20];
const LONGEST_WAIT = 45;

async function callModel({
  provider, endpoint, key, model, modelInfo, prompt, temperature, signal, maxTokens,
  onProgress = () => {},
}) {
  const url = endpoint || provider.endpoint;
  if (!url) throw new RewriteError('No endpoint configured for this provider.');

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new RewriteError(`Not a valid URL: ${url}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new RewriteError(`Refusing non-http(s) scheme: ${parsed.protocol}`);
  }

  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  if (provider.extraHeaders) Object.assign(headers, provider.extraHeaders());

  const body = JSON.stringify({
    model,
    messages: [{ role: 'user', content: prompt }],
    temperature,
    // Without a cap a model can keep going well past the source length.
    ...(maxTokens ? { max_tokens: maxTokens + (provider.headroom ?? THINKING_ROOM) } : {}),
    ...(provider.tuning?.(model || '', modelInfo) || {}),
  });

  let resp;
  let raw;
  let data;
  for (let attempt = 0; ; attempt++) {
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers,
        signal,
        // No credentials, no cookies. Only the bearer token the user supplied.
        credentials: 'omit',
        redirect: 'error',
        body,
      });
      raw = await resp.text();
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      // A CORS rejection surfaces here as an opaque TypeError.
      throw new RewriteError(
        `Could not reach ${parsed.host}. Check your connection. If this provider ` +
          `blocks requests from web pages, use the local app instead. (${e.message})`,
      );
    }
    data = null;
    try { data = JSON.parse(raw); } catch { /* keep raw for the message */ }

    // Free plans allow a few requests a minute, and a long text needs several.
    // Waiting keeps the sections already rewritten. A daily limit won't clear.
    if (!BUSY.has(resp.status) || attempt >= RETRY_WAITS.length) break;
    if (/per[ -]day|daily|quota|credit/i.test(raw)) break;
    const asked = Number.parseFloat(resp.headers?.get?.('retry-after') ?? '');
    const wait = Number.isFinite(asked) ? asked : RETRY_WAITS[attempt];
    if (wait > LONGEST_WAIT) break;
    onProgress(`${provider.label} is busy, trying again in ${Math.ceil(wait)} s`);
    await sleep(wait * 1000, signal);
  }

  if (!resp.ok) {
    // Google wraps its error in an array; Mistral calls it `detail`.
    const err = Array.isArray(data) ? data[0] : data;
    const said = err?.error?.message || err?.message || err?.error || err?.detail || raw;
    const detail = (typeof said === 'string' ? said : JSON.stringify(said)).slice(0, 300);
    if (resp.status === 401 || resp.status === 403 || /api key/i.test(detail)) {
      throw new RewriteError(
        `${provider.label} didn’t accept the key. It said: ${detail}`, { field: 'key' });
    }
    if (resp.status === 429) {
      throw new RewriteError(
        `Rate limited by ${provider.label}. Wait a little, or choose another model. It said: ${detail}`);
    }
    if (resp.status === 404 || /model/i.test(detail)) {
      throw new RewriteError(
        `${provider.label} couldn’t run “${model}”. Choose another model. It said: ${detail}`,
        { field: 'model' });
    }
    throw new RewriteError(`${provider.label} returned an error (HTTP ${resp.status}). It said: ${detail}`);
  }

  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new RewriteError(
      choice?.finish_reason === 'length'
        ? `“${model}” used up its limit before it wrote anything. Choose another model.`
        : `${provider.label} sent back an empty reply. Try again, or choose another model.`,
      { field: 'model' });
  }
  return content.trim();
}

/* ── pipeline ────────────────────────────────────────────────────────────── */

async function rewriteChunk(text, opts) {
  const {
    provider,
    endpoint = null,
    key = '',
    model,
    modelInfo = null, // the provider's own description of it, when listed
    strength = 'paraphrase',
    temperature = 0.9,
    candidates = 1,
    pivot = 'French',
    sourceLanguage = 'English',
    tolerance = 0.1,
    lengthRetries = 2,
    onProgress = () => {},
    signal,
    // Injected by the in-browser model path; bypasses fetch entirely.
    localGenerate = null,
  } = opts;

  const band = lengthBand(text, tolerance);

  // Budget the output against the source, so a rewrite stays close in length.
  const maxTokens = tokenBudget(text);

  const rawGenerate = localGenerate
    ? (prompt) => localGenerate(prompt, { temperature, signal, maxNewTokens: maxTokens })
    : (prompt) =>
        callModel({
          provider, endpoint, key, model, modelInfo, prompt, temperature, signal, maxTokens,
          onProgress,
        });

  // Small models add preambles, fences and role markers. Strip them before
  // anything downstream measures the length or scores the divergence.
  const generate = async (prompt) =>
    tidyModelOutput(await rawGenerate(prompt), {
      prompt,
      unwrapQuotes: strength !== 'code',
    });

  const prompt = buildPrompt(text, strength, { pivot });

  const onePass = async (nudge = '') => {
    if (strength === 'backtranslate') {
      onProgress(`translating into ${pivot}`);
      const mid = await generate(fill(PROMPTS.backtranslate_forward, { text, pivot }));
      onProgress(`translating back into ${sourceLanguage}`);
      return generate(
        nudge + fill(PROMPTS.backtranslate_back, {
          text: mid, pivot, source_language: sourceLanguage,
          ...lengthVars(text, tolerance),
        }),
      );
    }
    if (strength === 'structural') {
      onProgress('extracting an outline');
      const outline = await generate(fill(PROMPTS.structural_outline, { text }));
      onProgress('rewriting from the outline');
      return generate(
        nudge + fill(PROMPTS.structural_expand, {
          text: outline,
          register: 'the same register as the original',
          ...lengthVars(text, tolerance),
        }),
      );
    }
    return generate(nudge + prompt);
  };

  // Ask again when an attempt misses the length, changes a figure or hands the
  // source back, telling the model what was wrong. The prompt alone is a
  // request; this is the part that makes it hold. If no attempt is clean, the
  // least bad one is kept and the caller reports what is wrong with it.
  const attempt = async (label) => {
    let best = null;
    for (let i = 0; i <= lengthRetries; i++) {
      const nudge = best ? correction(best, band) : '';
      if (i > 0) onProgress(`${label}, try ${i + 1}`);
      const out = await onePass(nudge);
      const cand = { text: out, ...judge(text, out, band, strength) };
      if (!best || cand.penalty < best.penalty) best = cand;
      if (!best.penalty) break;
    }
    return best;
  };

  const scored = [];
  for (let i = 0; i < candidates; i++) {
    const label = candidates > 1 ? `attempt ${i + 1} of ${candidates}` : 'writing';
    onProgress(label);
    const cand = await attempt(label);
    const { score, notes } = scoreCandidate(text, cand.text);
    // A candidate with fewer faults always beats a more diverged one.
    scored.push({
      text: cand.text,
      words: cand.words,
      inBand: cand.inBand,
      usable: cand.usable,
      score: score - cand.penalty,
      divergence: divergence(text, cand.text),
      notes,
    });
  }
  scored.sort((a, b) => b.score - a.score);
  const winner = scored[0];

  return {
    text: winner.text,
    words: winner.words,
    inBand: winner.inBand,
    usable: winner.usable,
    candidates: scored,
    prompt,
    band,
  };
}

/**
 * Rewrite `text`, keeping the result close to the source length.
 *
 * Long input is split into chunks and each chunk is rewritten against its own
 * word target, so any length of input is accepted and the length tracks the
 * source section by section instead of drifting across the whole document.
 */
export async function rewrite(text, opts) {
  const {
    strength = 'paraphrase',
    candidates = 1,
    layerAAfter = true,
    tolerance = 0.1,
    chunkChars = null,
    onProgress = () => {},
    localGenerate = null,
  } = opts;

  if (candidates < 1 || candidates > 5) {
    throw new RewriteError('candidates must be between 1 and 5');
  }

  // An in-browser model is slow and has a small effective context, so it gets
  // smaller chunks. A hosted model can take more per call.
  const limit = chunkChars ?? (localGenerate ? 1200 : 4000);

  // The two-step strengths reason over the whole passage, so chunking them
  // would change what they do. They stay whole.
  const chunked = strength === 'backtranslate' || strength === 'structural'
    ? [text]
    : chunkText(text, limit);
  const pieces = chunked.length ? chunked : [text];

  const results = [];
  for (let i = 0; i < pieces.length; i++) {
    if (pieces.length > 1) onProgress(`section ${i + 1} of ${pieces.length}`);
    results.push(
      await rewriteChunk(pieces[i], {
        ...opts,
        onProgress: (m) =>
          onProgress(pieces.length > 1 ? `section ${i + 1}/${pieces.length}: ${m}` : m),
      }),
    );
  }

  // Broken output is never passed off as a rewrite. In a long text the other
  // sections are still worth having, so a failed one keeps its original words.
  const failed = results.filter((r) => !r.usable).length;
  if (failed === results.length) {
    throw new RewriteError(
      'The model’s reply wasn’t a usable rewrite, so nothing was changed. ' +
        'Try again, or choose a larger model.', { field: 'model' });
  }

  let best = results.map((r, i) => (r.usable ? r.text : pieces[i])).join(SECTION_JOIN);
  let layerAReport = null;
  const notes = [];
  if (failed) {
    notes.push(
      `${failed} of ${pieces.length} sections came back unusable and ` +
        `${failed === 1 ? 'was' : 'were'} left in the original wording.`,
    );
  }

  if (layerAAfter) {
    const cleaned = layerAClean(best);
    best = cleaned.text;
    layerAReport = cleaned;
    const found = cleaned.totalRemoved + cleaned.totalReplaced;
    if (found) {
      notes.push(
        `The model’s output had ${found} invisible or unusual ` +
          `${found === 1 ? 'character. It was' : 'characters. They were'} removed or replaced.`,
      );
    }
  }

  const sourceWords = countWords(text);
  const outputWords = countWords(best);
  const ratio = sourceWords ? outputWords / sourceWords : 1;
  const band = lengthBand(text, tolerance);
  const inBand = outputWords >= band.min && outputWords <= band.max;

  if (pieces.length > 1) {
    notes.push(
      `Input was split into ${pieces.length} sections, each rewritten against ` +
        `its own length target.`,
    );
  }

  if (inBand) {
    notes.push(
      `Length: ${outputWords} words against ${sourceWords} in the source, ` +
        `within the ${Math.round(tolerance * 100)}% target.`,
    );
  } else {
    notes.push(
      `Length: ${outputWords} words against ${sourceWords} in the source ` +
        `(${ratio >= 1 ? '+' : ''}${Math.round((ratio - 1) * 100)}%), outside the ` +
        `${Math.round(tolerance * 100)}% target. This was the closest attempt. ` +
        `A larger model may get closer.`,
    );
  }

  notes.push(
    'Use a model from a different vendor than the one that wrote the text. ' +
      'The same vendor’s model may add the same watermark again.',
  );

  const finalDivergence = divergence(text, best);
  if (finalDivergence < 0.5) {
    notes.push(
      `The wording barely changed (${(finalDivergence * 100).toFixed(0)}%), so a ` +
        `watermark may remain. Try a higher temperature or more attempts.`,
    );
  }

  return {
    layer: 'B',
    original: text,
    text: best,
    strength,
    model: opts.model,
    provider: opts.provider?.label ?? 'in-browser',
    inputLength: text.length,
    outputLength: best.length,
    inputWords: sourceWords,
    outputWords,
    lengthRatio: ratio,
    withinTolerance: inBand,
    tolerance,
    sections: pieces.length,
    divergence: finalDivergence,
    figures: figureChanges(text, best),
    candidates: results[0]?.candidates ?? [],
    prompt: results[0]?.prompt ?? '',
    layerAAfter: layerAReport,
    notes,
  };
}
