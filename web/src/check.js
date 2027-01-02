/* The "Check for AI writing" button and its results. */

import { MIN_WORDS, countWords, looksEnglish, passages, readingOf, summarize } from './detect.js';
import * as detector from './detector.js';

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const MARGIN = { ai: 'Reads as AI', mixed: 'Could be either', human: 'Reads as human' };
const WHOSE = { source: 'Your text', rewrite: 'New text' };

function timeLeft(ms) {
  if (ms < 5000) return '';
  const s = ms / 1000;
  return s < 55 ? `, about ${Math.ceil(s / 10) * 10} seconds left` : `, about ${Math.round(s / 60)} min left`;
}

/* getTexts() returns { source, rewrite }, both already free of hidden
 * characters, which would otherwise be an easy way to confuse the model. */
export function initCheck({ getTexts, onBusy }) {
  let run = null; // the check in progress
  let results = {}; // { source, rewrite }: { text, parts, summary } or { text, problem }
  let shown = 'source';

  const status = (m, percent) => {
    $('check-status').textContent = m;
    $('check-progress').parentElement.hidden = percent === undefined;
    if (percent !== undefined) $('check-progress').style.width = `${percent}%`;
  };

  const problemWith = (text) => {
    if (countWords(text) < MIN_WORDS) return `Too short to check. It needs at least ${MIN_WORDS} words.`;
    return looksEnglish(text) ? '' : 'This check only works on English text.';
  };

  async function check() {
    const texts = getTexts();
    const mine = { cancelled: false };
    run = mine;
    onBusy(true);
    $('check-ask').hidden = true;
    $('check-block').hidden = false;
    $('check-run').hidden = false;
    $('check-error').hidden = true;
    $('check-result').hidden = true;
    try {
      const found = {};
      const jobs = Object.entries(texts).filter(([, text]) => text.trim());
      for (const [which, text] of jobs) {
        if (results[which]?.text === text) { found[which] = results[which]; continue; }
        const problem = problemWith(text);
        found[which] = problem ? { text, problem } : { text, parts: passages(text) };
      }
      const todo = Object.values(found).filter((f) => f.parts && !f.summary).flatMap((f) => f.parts);
      if (todo.length) {
        status('Getting ready…');
        await detector.load((p) => {
          if (p < 100) status(`Downloading the checker: ${Math.floor(p)}%`, p);
          else status('Starting the checker…');
        });
        const allWords = todo.reduce((n, p) => n + p.words, 0);
        const began = performance.now();
        let done = 0;
        for (const [i, part] of todo.entries()) {
          // The first passage shows how fast this computer is.
          const left = done ? ((performance.now() - began) / done) * (allWords - done) : 0;
          status(`Checking passage ${i + 1} of ${todo.length}${timeLeft(left)}…`, (done / allWords) * 100);
          part.score = await detector.score(part.text);
          if (mine.cancelled) return;
          done += part.words;
        }
      }
      for (const f of Object.values(found)) if (f.parts) f.summary = summarize(f.parts);
      results = found;
      shown = found.rewrite ? 'rewrite' : 'source';
      render();
    } catch (e) {
      if (e.name === 'AbortError' || mine.cancelled) {
        if (Object.keys(results).length) render();
        else $('check-block').hidden = true;
      } else {
        $('check-error').textContent = `The check failed: ${e.message}`;
        $('check-error').hidden = false;
      }
    } finally {
      if (run === mine) {
        run = null;
        $('check-run').hidden = true;
        onBusy(false);
        refresh();
      }
    }
  }

  function render() {
    const views = $('check-views');
    views.hidden = !(results.source && results.rewrite);
    for (const which of ['source', 'rewrite']) {
      $(`check-${which}`).setAttribute('aria-pressed', String(which === shown));
    }

    const verdicts = $('check-verdicts');
    verdicts.replaceChildren();
    for (const [which, r] of Object.entries(results)) {
      const line = el('p', 'verdict');
      line.appendChild(el('span', null, `${WHOSE[which]}: `));
      if (r.problem) line.appendChild(document.createTextNode(r.problem));
      else {
        line.appendChild(el('strong', r.summary.reading === 'ai' ? 'is-ai' : null, r.summary.headline));
        line.appendChild(document.createTextNode(` ${r.summary.detail}`));
      }
      verdicts.appendChild(line);
    }

    const host = $('check-passages');
    host.replaceChildren();
    for (const p of results[shown]?.parts || []) {
      const reading = readingOf(p.score);
      const row = el('li', `passage is-${reading}`);
      row.appendChild(el('span', 'margin', MARGIN[reading]));
      row.appendChild(el('p', null, p.text.trim()));
      host.appendChild(row);
    }
    host.hidden = !host.children.length;
    $('check-caveat').hidden = !Object.values(results).some((r) => r.summary);
    $('check-result').hidden = false;
  }

  /* Called whenever either text changes, so an old answer never looks current. */
  function refresh() {
    if (run || $('check-block').hidden) return;
    const now = getTexts();
    if (!now.source.trim()) {
      results = {};
      $('check-block').hidden = true;
      return;
    }
    const stale = ['source', 'rewrite'].some((w) => (results[w]?.text || '') !== (now[w] || ''));
    $('check-stale').hidden = !stale || $('check-result').hidden;
  }

  async function ask() {
    if (run) return;
    const { source } = getTexts();
    const ready = detector.isLoaded() || problemWith(source) || (await detector.isDownloaded());
    if (ready) { await check(); $('check-block').scrollIntoView({ block: 'nearest' }); return; }
    $('check-ask').hidden = false;
    $('check-start').focus();
  }

  $('check').addEventListener('click', ask);
  $('check-again').addEventListener('click', ask);
  $('check-start').addEventListener('click', check);
  $('check-later').addEventListener('click', () => { $('check-ask').hidden = true; $('check').focus(); });
  $('check-cancel').addEventListener('click', () => {
    if (!run) return;
    run.cancelled = true;
    // Mid-passage there is nothing to interrupt, so the worker goes too.
    detector.stop();
  });
  for (const which of ['source', 'rewrite']) {
    $(`check-${which}`).addEventListener('click', () => { shown = which; render(); });
  }

  /* Someone who checked their text wants to know about the new one too. */
  const afterRewrite = () => {
    if (!run && results.source?.summary && detector.isLoaded()) check();
  };

  return { refresh, afterRewrite };
}
