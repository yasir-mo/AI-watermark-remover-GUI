/* scrubai web app. No framework, no build step, no backend.
 *
 * Security note that governs this whole file: the page holds the visitor's API
 * key, so script injection here means key theft. Nothing untrusted is ever
 * assigned to innerHTML. Every dynamic string goes through textContent.
 */

import { clean, scan, diffOps } from './layer-a.js';
import { PROVIDERS, browserProviders, byId, listModels } from './providers.js';
import { STRENGTHS, buildPrompt, divergence, rewrite, RewriteError } from './rewrite.js';
import { EXAMPLES, SAMPLE_NOTE, watermarkedSample } from './examples.js';
import * as keystore from './keystore.js';
import { MODELS, loadLocalModel, webgpuUsable } from './local-model.js';

const $ = (id) => document.getElementById(id);

/* ── small helpers ───────────────────────────────────────────────────────── */

let toastTimer;
function toast(msg, isError = false) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('err', isError);
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 8000 : 3200);
}

function busy(btn, on, label) {
  if (on) {
    btn.dataset.prev = btn.textContent;
    btn.textContent = label || 'Working…';
    btn.disabled = true;
  } else {
    if (btn.dataset.prev) btn.textContent = btn.dataset.prev;
    btn.disabled = false;
  }
}

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

/* Plain-language names, because the people reading this are writers. The
 * codepoint and its Unicode name sit underneath for anyone who wants them. */
const KIND_LABEL = {
  strip: 'Invisible character', bidi: 'Text direction control',
  tag_chars: 'Hidden message', variation_selector: 'Invisible style selector',
  zwj_family: 'Zero-width character', private_use: 'Private-use character',
  space: 'Unusual space', confusable: 'Look-alike letter',
  other_cf: 'Invisible control character',
};

/* Tag characters mirror ASCII, so a run of them can be read back. */
const isTag = (cp) => cp >= 0xe0000 && cp <= 0xe007f;
const tagText = (cp) => (cp >= 0xe0020 && cp <= 0xe007e ? String.fromCodePoint(cp - 0xe0000) : '');

const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const charCount = (t) => Array.from(t).length;

/* ── tabs ────────────────────────────────────────────────────────────────── */

const TABS = ['clean', 'examples', 'about'];
// Links shared before Strip and Rewrite became one tab still work.
const OLD_HASHES = { strip: 'clean', rewrite: 'clean' };
const tabButtons = [...document.querySelectorAll('.tab')];

tabButtons.forEach((tab, i) => {
  tab.addEventListener('click', () => {
    for (const t of tabButtons) {
      const on = t === tab;
      t.classList.toggle('is-active', on);
      t.setAttribute('aria-selected', String(on));
      t.tabIndex = on ? 0 : -1;
    }
    for (const name of TABS) $(`tab-${name}`).hidden = name !== tab.dataset.tab;
    history.replaceState(null, '', `#${tab.dataset.tab}`);
  });
  tab.addEventListener('keydown', (e) => {
    const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const next = tabButtons[(i + step + tabButtons.length) % tabButtons.length];
    next.click();
    next.focus();
  });
});

function openTab(name) {
  document.querySelector(`.tab[data-tab="${name}"]`)?.click();
}

/* ════════════════════════════════════ CLEAN: Layer A, live as you type ══ */

const src = $('src');
const out = $('out');

let cleaned = null;      // latest Layer A result for the source text
let rewritten = null;    // { result, from } for the latest finished rewrite
let showCleaned = false; // the "Cleaned only" view, once a rewrite exists

const stripOpts = () => ({
  aggressive: $('opt-aggressive').checked,
  stripEmojiGlue: $('opt-glue').checked,
  normalize: $('opt-nfkc').checked,
});

function press(on, off) {
  document.getElementById(on).setAttribute('aria-pressed', 'true');
  document.getElementById(off).setAttribute('aria-pressed', 'false');
}

function showProof(on, fresh = false) {
  const proof = $('reveal');
  src.hidden = on;
  proof.hidden = !on;
  $('ruler').hidden = !on;
  proof.classList.toggle('fresh', on && fresh);
  press(on ? 'view-proof' : 'view-edit', on ? 'view-edit' : 'view-proof');
}

function runStrip() {
  const text = src.value;
  $('src-count').textContent = plural(charCount(text), 'character');

  if (!text) {
    cleaned = null;
    rewritten = null;
    showCleaned = false;
    $('findings-block').hidden = true;
    $('rw-result').hidden = true;
    $('rw-prompt-block').hidden = true;
    $('view-proof').disabled = true;
    $('src-tally').textContent = 'Nothing to check yet.';
    showProof(false);
    renderOutput();
    return;
  }

  const o = stripOpts();
  const s = scan(text, o);
  cleaned = clean(text, o);

  const groups = groupFindings(s);
  renderTally(groups);
  renderFindings(s, groups);
  renderProof(groups, text, o);
  $('view-proof').disabled = !groups.length;
  if (!groups.length) showProof(false);
  renderOutput();
}

/* One numbered mark per kind of hidden character. A hidden message is spelled
 * out with many different codepoints, so those share a single mark. */
function groupFindings(s) {
  const groups = [];
  const tags = { kind: 'tag_chars', members: [] };
  for (const f of s.findings) {
    if (isTag(f.codepointInt)) {
      if (!tags.members.length) groups.push(tags);
      tags.members.push(f);
    } else {
      groups.push({ kind: f.kind, members: [f] });
    }
  }
  for (const g of groups) {
    g.count = g.members.reduce((n, f) => n + f.count, 0);
    g.kept = g.members.reduce((n, f) => n + f.keptCount, 0);
    g.offsets = g.members.flatMap((f) => f.offsets).sort((a, b) => a - b);
    g.label = KIND_LABEL[g.kind] || 'Hidden character';
    g.detail = g.members.length > 1
      ? 'Unicode tag characters'
      : `${g.members[0].name.toLowerCase()}, ${g.members[0].codepoint}`;
  }
  // Numbered in reading order, the way footnotes are.
  groups.sort((a, b) => a.offsets[0] - b.offsets[0]);
  groups.forEach((g, i) => { g.n = i + 1; });
  return groups;
}

function renderTally(groups) {
  const host = $('src-tally');
  host.replaceChildren();
  const kept = groups.reduce((n, g) => n + g.kept, 0);
  const marks = groups.reduce((n, g) => n + g.count, 0) - kept;

  if (!marks && !kept) {
    host.appendChild(el('span', 'ok', 'No hidden characters found.'));
    return;
  }
  if (marks) {
    host.appendChild(el('b', null, String(marks)));
    host.appendChild(document.createTextNode(
      ` hidden or unusual ${marks === 1 ? 'character' : 'characters'} marked`));
  } else {
    host.appendChild(el('span', 'ok', 'Nothing to remove'));
  }
  if (kept) host.appendChild(el('span', 'stet', `, ${kept} kept on purpose`));
}

function renderFindings(s, groups) {
  const tbody = $('findings').querySelector('tbody');
  tbody.replaceChildren();
  $('findings-block').hidden = !groups.length;

  $('findings-summary').textContent =
    `${plural(s.totalFlagged, 'character')} marked, ${s.totalRemovable.toLocaleString()} ` +
    `removed or replaced. Numbers match the marks in the Proof view.`;

  for (const g of groups) {
    const tr = el('tr');

    const mk = el('td');
    mk.appendChild(el('span', 'mark' + (g.kept === g.count ? ' is-kept' : ''), String(g.n)));
    tr.appendChild(mk);

    const what = el('td', null, g.label);
    // Unusual spaces and look-alikes turn up in ordinary typing too.
    const unsure = g.members.some((f) => f.confidence !== 'probable');
    what.appendChild(el('small', null, g.detail + (unsure ? '. Often harmless.' : '')));
    tr.appendChild(what);

    tr.appendChild(el('td', 'num', String(g.count)));
    const kp = el('td', 'num', String(g.kept));
    if (g.kept) {
      kp.title = 'Kept: ' +
        [...new Set(g.members.flatMap((f) => Object.keys(f.keptReasons)))].join(', ');
    }
    tr.appendChild(kp);

    tr.appendChild(el('td', 'pos',
      g.offsets.slice(0, 10).join(', ') + (g.count > 10 ? ', …' : '')));
    tbody.appendChild(tr);
  }

  const keptTotal = groups.reduce((n, g) => n + g.kept, 0);
  const note = $('kept-note');
  note.hidden = keptTotal === 0;
  note.textContent = keptTotal
    ? `${plural(keptTotal, 'character')} kept on purpose, ringed in blue. Emoji and scripts ` +
      `such as Persian and Devanagari need them to display correctly, so removing them ` +
      `would damage the text.`
    : '';
}

function renderProof(groups, text, opts) {
  const host = $('reveal');
  const ruler = $('ruler');
  host.replaceChildren();
  ruler.replaceChildren();
  if (!groups.length) return;

  const byCp = new Map();
  for (const g of groups) for (const f of g.members) byCp.set(f.codepointInt, [g, f]);

  // Offsets the cleaner will actually touch. A load-bearing character stays
  // inside an "equal" run, so it is drawn as kept.
  const touched = new Set();
  let pos = 0;
  for (const op of diffOps(text, opts)) {
    if (op.op !== 'equal') touched.add(pos);
    pos += charCount(op.text);
  }

  const chars = Array.from(text);
  let plain = '';
  let n = 0;
  const flush = () => {
    if (plain) { host.appendChild(document.createTextNode(plain)); plain = ''; }
  };

  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i].codePointAt(0);
    const hit = byCp.get(cp);
    if (!hit) { plain += chars[i]; continue; }

    const [g, f] = hit;
    const start = i;
    const kept = !touched.has(i);

    // A kept character has to stay in the run of text, or the emoji or word
    // it holds together would fall apart in the proof.
    if (kept) {
      plain += chars[i];
      while (i + 1 < chars.length && !touched.has(i + 1) &&
             (byCp.has(chars[i + 1].codePointAt(0)) || /[\p{M}\p{L}\p{Extended_Pictographic}]/u.test(chars[i + 1]))) {
        i++;
        plain += chars[i];
      }
    }
    flush();

    let message = '';
    if (!kept && isTag(cp)) {
      message = tagText(cp);
      while (i + 1 < chars.length && touched.has(i + 1) && isTag(chars[i + 1].codePointAt(0))) {
        i++;
        message += tagText(chars[i].codePointAt(0));
      }
    }

    const mark = el('span', 'mark' + (kept ? ' is-kept' : '') +
      (message || f.kind === 'confusable' ? ' long' : ''));
    if (f.kind === 'confusable') mark.appendChild(el('span', 'letter', chars[start]));
    mark.appendChild(document.createTextNode(String(g.n)));
    if (message) {
      mark.appendChild(document.createTextNode(' '));
      mark.appendChild(el('q', null, message));
    }
    const fate = kept ? 'kept' : f.replacement ? 'replaced' : 'removed';
    mark.title = `${g.label} (${g.detail}), position ${start}: ${fate}`;
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label',
      `${g.label}${message ? ` reading “${message}”` : ''}${f.kind === 'confusable' ? ` ${chars[start]}` : ''}, ${fate}`);
    if (n < 40) mark.style.setProperty('--d', `${n * 25}ms`);
    host.appendChild(mark);
    if (f.kind === 'space') plain += ' ';

    const tick = el('i', kept ? 'kept' : null);
    tick.style.left = `${(start / chars.length) * 100}%`;
    ruler.appendChild(tick);
    n++;
  }
  flush();
}

/* The right-hand sheet: cleaned text straight away, rewritten text once there
 * is some. Editing the source never throws a finished rewrite away. */
function renderOutput() {
  const tally = $('out-tally');
  tally.replaceChildren();
  $('out-views').hidden = !rewritten;

  const showing = rewritten && !showCleaned ? 'rewritten' : 'cleaned';
  const text = showing === 'rewritten' ? rewritten.result.text : cleaned?.text || '';
  out.value = text;
  $('copy-out').disabled = !text;
  $('out-count').textContent = text ? plural(charCount(text), 'character') : '';
  press(showing === 'rewritten' ? 'view-rewritten' : 'view-cleaned',
    showing === 'rewritten' ? 'view-cleaned' : 'view-rewritten');

  if (!text) { tally.textContent = 'Waiting for your text.'; return; }

  if (showing === 'rewritten') {
    if (rewritten.from !== cleaned?.text) {
      tally.textContent = 'Your text or settings have changed since this rewrite. Run it again to update.';
      return;
    }
    tally.appendChild(el('span', 'ok', 'Cleaned and rewritten.'));
    tally.appendChild(document.createTextNode(
      ` ${Math.round(rewritten.result.divergence * 100)}% of the wording changed.`));
    return;
  }

  const fixed = cleaned.totalRemoved + cleaned.totalReplaced;
  tally.appendChild(el('span', 'ok', fixed ? 'Hidden characters cleaned.' : 'Nothing needed removing.'));
  if (!rewritten) tally.appendChild(document.createTextNode(' Not rewritten.'));
}

function loadText(text, note = '') {
  src.value = text;
  rewritten = null;
  showCleaned = false;
  $('rw-result').hidden = true;
  $('rw-prompt-block').hidden = true;
  $('run-note').hidden = true;
  $('sample-note').textContent = note;
  $('sample-note').hidden = !note;
  runStrip();
  if (!$('view-proof').disabled) showProof(true, true);
}

src.addEventListener('input', () => {
  $('sample-note').hidden = true;
  runStrip();
});
// Pasting is the moment people want the answer, so go straight to the proof.
src.addEventListener('paste', () => {
  setTimeout(() => { if (!$('view-proof').disabled) showProof(true, true); });
});
for (const id of ['opt-aggressive', 'opt-glue', 'opt-nfkc']) {
  $(id).addEventListener('change', runStrip);
}
$('view-edit').addEventListener('click', () => { showProof(false); src.focus(); });
$('view-proof').addEventListener('click', () => showProof(true, true));
$('view-rewritten').addEventListener('click', () => { showCleaned = false; renderOutput(); });
$('view-cleaned').addEventListener('click', () => { showCleaned = true; renderOutput(); });
$('load-sample').addEventListener('click', () => loadText(watermarkedSample(), SAMPLE_NOTE));

$('copy-out').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(out.value);
  } catch {
    out.select(); document.execCommand('copy');
  }
  toast('Copied.');
});

/* ════════════════════════════════════════════════════ REWRITE (Layer B) ══ */

let currentMode = 'key';
let abortController = null;
let localGenerate = null;
let loadedLocalId = null;

function currentProvider() {
  return byId($('rw-provider').value) || browserProviders()[0];
}

function setMode(mode) {
  currentMode = mode;
  $('cfg-key').hidden = mode !== 'key';
  $('cfg-local').hidden = mode !== 'local';
  $('cfg-shared').hidden = mode === 'none';
  $('run-note').hidden = true;
  if (!abortController) $('run').textContent = mode === 'none' ? 'Clean' : 'Clean and rewrite';
  if (mode === 'local') refreshWebgpu();
  updateSummary();
}

function updateSummary() {
  const line = $('setup-summary');
  if (currentMode === 'none') line.textContent = 'Rewriting is off';
  else if (currentMode === 'local') {
    line.textContent = `Rewrite with ${$('local-model').selectedOptions[0]?.textContent || 'an in-browser model'}`;
  } else {
    const ready = $('rw-key').value.trim();
    line.textContent = `Rewrite with ${currentProvider().label}${ready ? '' : ': add a key'}`;
  }
}

function openSetup(on) {
  $('setup').hidden = !on;
  $('setup-toggle').setAttribute('aria-expanded', String(on));
}
$('setup-toggle').addEventListener('click', () => openSetup($('setup').hidden));

document.querySelectorAll('input[name="rwmode"]').forEach((r) => {
  r.addEventListener('change', () => r.checked && setMode(r.value));
});

/* provider + model wiring */

function initProviders() {
  const sel = $('rw-provider');
  sel.replaceChildren();
  for (const p of browserProviders()) {
    const opt = el('option', null, p.label);
    opt.value = p.id;
    sel.appendChild(opt);
  }
  sel.value = 'openrouter';
  onProviderChange();
}

async function onProviderChange() {
  const p = currentProvider();
  $('provider-note').textContent = p.freeNote || '';
  $('endpoint-field').hidden = !p.editableEndpoint;
  $('rw-model').value = p.defaultModel || '';

  const key = keystore.getKey(p.id);
  $('rw-key').value = key;
  updateKeyState();

  const line = $('get-key-line');
  line.replaceChildren();
  if (p.keyUrl) {
    line.appendChild(document.createTextNode('Get a free key: '));
    const a = el('a', null, p.keyUrl);
    a.href = p.keyUrl;
    a.target = '_blank';
    a.rel = 'noopener';
    line.appendChild(a);
  }

  fillModels(p, key);
}

async function fillModels(p, key) {
  const list = $('model-list');
  list.replaceChildren();
  for (const m of p.fallbackModels || []) {
    const o = el('option');
    o.value = m;
    list.appendChild(o);
  }
  $('model-note').textContent = p.modelsUrl && key
    ? 'Loading the live model list…'
    : 'Type any model id this provider accepts.';

  if (!p.modelsUrl || !key) return;
  const models = await listModels(p, key);
  list.replaceChildren();
  for (const m of models) {
    const o = el('option');
    o.value = m;
    list.appendChild(o);
  }
  $('model-note').textContent =
    `${models.length} model(s) available` +
    (p.id === 'openrouter' ? ' (free ones only)' : '');
}

$('rw-provider').addEventListener('change', () => { onProviderChange(); updateSummary(); });

/* key field */

function updateKeyState() {
  const p = currentProvider();
  const key = $('rw-key').value.trim();
  const state = $('key-state');
  const note = $('key-note');

  if (!key) {
    state.textContent = 'not set';
    note.textContent = '';
    return;
  }
  state.textContent = keystore.mask(key);
  const check = keystore.looksPlausible(p, key);
  note.textContent = check.why || '';
}

$('rw-key').addEventListener('input', () => {
  const p = currentProvider();
  const key = $('rw-key').value.trim();
  keystore.setKey(p.id, key);
  updateKeyState();
  updateSummary();
});

$('rw-key').addEventListener('change', () => fillModels(currentProvider(), $('rw-key').value.trim()));

$('key-show').addEventListener('click', () => {
  const f = $('rw-key');
  const showing = f.type === 'text';
  f.type = showing ? 'password' : 'text';
  $('key-show').textContent = showing ? 'Show' : 'Hide';
});

$('key-clear').addEventListener('click', () => {
  keystore.clearKey(currentProvider().id);
  $('rw-key').value = '';
  updateKeyState();
  updateSummary();
  toast('Key forgotten.');
});

$('key-remember').addEventListener('change', (e) => {
  keystore.setRemember(e.target.checked);
  toast(e.target.checked
    ? 'Key will persist in this browser. Anyone using this profile can read it.'
    : 'Key will be dropped when the tab closes.');
});

/* strength + sliders */

function initStrengths() {
  const sel = $('rw-strength');
  sel.replaceChildren();
  for (const s of STRENGTHS) {
    const o = el('option', null, s.label);
    o.value = s.id;
    sel.appendChild(o);
  }
  sel.addEventListener('change', () => {
    const s = STRENGTHS.find((x) => x.id === sel.value);
    $('strength-note').textContent = s ? s.blurb : '';
  });
  $('strength-note').textContent = STRENGTHS[0].blurb;
}

$('rw-temp').addEventListener('input', (e) => { $('rw-temp-val').value = e.target.value; });
$('rw-cand').addEventListener('input', (e) => { $('rw-cand-val').value = e.target.value; });

/* local model */

function initLocalModelSwitching() {
  $('local-model').addEventListener('change', () => {
    updateSummary();
    if (loadedLocalId && loadedLocalId !== $('local-model').value) {
      localGenerate = null;
      $('local-status').textContent = 'Not loaded. This model will download on first use.';
      $('local-progress').style.width = '0%';
    }
  });
}

async function refreshWebgpu() {
  const warn = $('webgpu-warn');
  const ok = await webgpuUsable();
  warn.hidden = ok;
  if (!ok) {
    warn.textContent =
      'WebGPU is not available in this browser, so the model would run on the ' +
      'CPU, which will be very slow. Chrome or Edge on a recent machine ' +
      'gives the best result. Using an API key avoids the download entirely.';
  }
}

function initLocalModels() {
  const sel = $('local-model');
  sel.replaceChildren();
  for (const m of MODELS) {
    const o = el('option', null, `${m.label} (~${m.approxMB} MB)`);
    o.value = m.id;
    sel.appendChild(o);
  }
}

async function ensureLocalModel(onStatus = () => {}) {
  const id = $('local-model').value;
  // Keyed on the current selection. Caching on "have we loaded anything"
  // meant picking a different model after one was loaded kept using the old
  // one. loadLocalModel() caches per id itself.
  if (localGenerate && loadedLocalId === id) return localGenerate;
  const status = $('local-status');
  const fill = $('local-progress');

  const say = (m) => { status.textContent = m; onStatus(m); };

  const generate = await loadLocalModel(id, (p) => {
    if (p.message) say(p.message);
    if (typeof p.progress === 'number') {
      fill.style.width = `${p.progress}%`;
      say(`Downloading the model: ${p.progress.toFixed(0)}%`);
    }
  });
  // Recorded only once it has loaded, so a failed download can be retried.
  localGenerate = generate;
  loadedLocalId = id;
  fill.style.width = '100%';
  status.textContent = 'Model ready.';
  return localGenerate;
}

/* run */

function notice(msg) {
  $('run-note').textContent = msg;
  $('run-note').hidden = !msg;
}

$('rw-preview').addEventListener('click', () => {
  if (!cleaned?.text.trim()) { notice('Paste some text first, then open the prompt.'); return; }
  $('rw-prompt-block').hidden = false;
  $('rw-prompt').textContent = buildPrompt(cleaned.text, $('rw-strength').value);
  $('rw-prompt-block').scrollIntoView({ block: 'nearest' });
});

$('rw-cancel').addEventListener('click', () => abortController?.abort());

$('run').addEventListener('click', async () => {
  notice('');
  runStrip();
  if (!cleaned?.text.trim()) {
    notice('Paste some text first, or load the sample.');
    showProof(false);
    src.focus();
    return;
  }

  if (currentMode === 'none') {
    showCleaned = true;
    renderOutput();
    return;
  }

  const provider = currentProvider();
  const key = $('rw-key').value.trim();
  // A model on the visitor's own machine usually needs no key.
  if (currentMode === 'key' && !key && !provider.editableEndpoint) {
    notice('Hidden characters are cleaned. To rewrite as well, add an API key below, or choose “In my browser”, which needs no key.');
    openSetup(true);
    $('rw-key').focus();
    return;
  }

  const btn = $('run');
  const from = cleaned.text;
  const progress = (m) => { $('out-tally').textContent = m; };
  const controller = new AbortController();
  abortController = controller;
  $('rw-cancel').hidden = false;
  busy(btn, true, 'Rewriting…');
  progress('Hidden characters cleaned. Rewriting…');

  let failure = '';
  try {
    let gen = null;
    if (currentMode === 'local') {
      progress('Preparing the model. The first time is a large download.');
      gen = await ensureLocalModel(progress);
      if (controller.signal.aborted) throw new DOMException('cancelled', 'AbortError');
    }

    const result = await rewrite(from, {
      // An in-browser run has no provider; naming one would credit it wrongly.
      provider: gen ? null : provider,
      endpoint: provider.editableEndpoint ? $('rw-endpoint').value.trim() : null,
      key,
      model: gen ? $('local-model').value : $('rw-model').value.trim() || provider.defaultModel,
      strength: $('rw-strength').value,
      temperature: parseFloat($('rw-temp').value),
      candidates: parseInt($('rw-cand').value, 10),
      signal: controller.signal,
      localGenerate: gen,
      onProgress: (m) => progress(`Rewriting: ${m}`),
    });

    rewritten = src.value ? { result, from } : null;
    showCleaned = false;
    if (rewritten) showResult(result);
  } catch (e) {
    if (e.name === 'AbortError' || controller.signal.aborted) toast('Cancelled.');
    else failure = e instanceof RewriteError ? e.message : `The rewrite failed: ${e.message}`;
  } finally {
    busy(btn, false);
    $('rw-cancel').hidden = true;
    abortController = null;
    btn.textContent = currentMode === 'none' ? 'Clean' : 'Clean and rewrite';
    renderOutput();
    if (failure) notice(failure);
  }
});

function showResult(r) {
  $('rw-result').hidden = false;
  const style = STRENGTHS.find((x) => x.id === r.strength)?.label || r.strength;
  $('rw-stats').textContent =
    `${style}, by ${r.model || 'the model'}${r.provider === 'in-browser' ? ' in your browser' : ` through ${r.provider}`}. ` +
    `${Math.round(r.divergence * 100)}% of the wording changed.`;

  const notes = $('rw-notes');
  notes.replaceChildren();
  for (const n of r.notes) notes.appendChild(el('li', null, n));
  if (r.candidates.length > 1) {
    notes.appendChild(el('li', null,
      'Attempts changed ' +
      r.candidates.map((c) => `${Math.round(c.divergence * 100)}%`).join(', ') +
      ' of the wording.'));
  }
  $('rw-prompt-block').hidden = false;
  $('rw-prompt').textContent = r.prompt;
}

/* ═════════════════════════════════════════════════════════════ EXAMPLES ══ */

function toClean() {
  openTab('clean');
  window.scrollTo({ top: 0 });
}

function exampleSide(label, text, isCode) {
  const side = el('div', 'example-side');
  side.appendChild(el('span', 'label', label));
  side.appendChild(isCode ? el('pre', null, text) : document.createTextNode(text));
  return side;
}

function renderExamples() {
  const host = $('examples-list');
  host.replaceChildren();

  for (const ex of EXAMPLES) {
    const style = STRENGTHS.find((s) => s.id === ex.strength);
    const card = el('div', 'example');
    const head = el('div', 'example-head');
    head.appendChild(el('h3', null, ex.title));
    const d = Math.round(divergence(ex.before, ex.after) * 100);
    head.appendChild(el('span', 'meta', `${style?.label || ex.strength} style, ${d}% changed`));
    const useBtn = el('button', 'btn btn-small', 'Try this text');
    useBtn.type = 'button';
    useBtn.addEventListener('click', () => {
      loadText(ex.before);
      $('rw-strength').value = ex.strength;
      $('strength-note').textContent = style?.blurb || '';
      toClean();
    });
    head.appendChild(useBtn);
    card.appendChild(head);

    const body = el('div', 'example-body');
    const isCode = ex.strength === 'code';
    body.append(exampleSide('Before', ex.before, isCode), exampleSide('After', ex.after, isCode));
    card.appendChild(body);
    if (ex.note) card.appendChild(el('p', 'example-note', ex.note));
    host.appendChild(card);
  }
}

const DEMOS = [
  {
    title: 'A hidden tracking ID',
    body: 'Text can carry an invisible identifier built from Unicode tag characters. It survives copy and paste and shows up nowhere on screen.',
    make: () => 'Quarterly Report' +
      [...'ID:4471'].map((c) => String.fromCodePoint(0xe0000 + c.codePointAt(0))).join(''),
  },
  {
    title: 'Zero-width spacing',
    body: 'Zero-width spaces and word joiners scattered through a paragraph encode a pattern without changing how it reads.',
    make: () => 'The​ board⁠ approved​ the⁠ budget​ on Tuesday.',
  },
  {
    title: 'Look-alike letters',
    body: 'Cyrillic letters that look identical to Latin ones. Loading this also turns on “Replace look-alike letters”.',
    aggressive: true,
    make: () => 'Bank of Amerіca sent the invoice.',
  },
  {
    title: 'Characters worth keeping',
    body: 'Not every invisible character is a watermark. Emoji sequences and Persian text need theirs. This sample should come back unchanged.',
    make: () => 'family \u{1F469}‍\u{1F467} and Persian پ‌ر',
  },
];

function renderDemoCards() {
  const host = $('demo-cards');
  host.replaceChildren();
  for (const d of DEMOS) {
    const row = el('div', 'finding-demo');
    row.appendChild(el('h3', null, d.title));
    row.appendChild(el('p', null, d.body));
    const btn = el('button', 'btn btn-small', 'Try this text');
    btn.type = 'button';
    btn.addEventListener('click', () => {
      $('opt-aggressive').checked = Boolean(d.aggressive);
      loadText(d.make());
      toClean();
    });
    row.appendChild(btn);
    host.appendChild(row);
  }
}

function renderProviderTable() {
  const tbody = $('provider-table').querySelector('tbody');
  tbody.replaceChildren();
  for (const p of PROVIDERS) {
    if (p.id === 'openai-compatible') continue;
    const tr = el('tr');
    tr.appendChild(el('td', null, p.label));
    const yn = el('td');
    yn.appendChild(el('span', p.browserDirect ? 'yes' : 'no',
      p.browserDirect ? 'Yes' : 'No, local app only'));
    tr.appendChild(yn);
    tr.appendChild(el('td', null, p.freeNote || ''));
    tbody.appendChild(tr);
  }
}

/* ══════════════════════════════════════════════════════════════ startup ══ */

function boot() {
  initProviders();
  initStrengths();
  initLocalModels();
  initLocalModelSwitching();
  renderExamples();
  renderDemoCards();
  renderProviderTable();

  $('key-remember').checked = keystore.rememberEnabled();
  setMode('key');

  // ?sample=1 preloads the marked sample, so a link can show the tool doing
  // something instead of landing on an empty box.
  if (new URLSearchParams(location.search).get('sample') === '1') {
    loadText(watermarkedSample(), SAMPLE_NOTE);
  } else {
    runStrip();
  }

  const hash = location.hash.replace('#', '');
  const tab = OLD_HASHES[hash] || hash;
  if (TABS.includes(tab)) openTab(tab);
}

boot();
