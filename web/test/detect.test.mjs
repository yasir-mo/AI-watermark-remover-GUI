import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readWordModel, wordScore } from '../src/wordmodel.js';
import {
  AI_AT, HUMAN_BELOW, MIN_WORDS, combine, countWords, looksEnglish, passages, prepare, readingOf, scoreOf, summarize,
} from '../src/detect.js';

const sentence = 'The harbour was quiet when we got there and nobody had told them about the boat. ';
const para = (n) => sentence.repeat(n).trim();

test('passages put back together are the original text, character for character', () => {
  for (const text of [
    '', ' ', 'One.', para(40), `${para(9)}\n\n${para(9)}\r\n\r\n${para(2)}\n`,
    'word '.repeat(1000), `- item one\n- item two\n\n${para(30)}`, `“Quoted.” ${para(20)} 😀 e\u0301nd`,
  ]) {
    assert.equal(passages(text).map((p) => p.text).join(''), text);
  }
});

test('passages are long enough to judge and short enough for the model', () => {
  const sizes = passages(`${para(60)}\n\n${para(3)}\n\n${'word '.repeat(700)}`).map((p) => p.words);
  assert.ok(sizes.every((n) => n >= MIN_WORDS), `too short: ${sizes}`);
  assert.ok(sizes.every((n) => n <= 320), `too long: ${sizes}`);
});

test('a passage ends at a paragraph when it can', () => {
  const [first] = passages(`${para(9)}\n\n${para(9)}`);
  assert.match(first.text, /\n\n$/);
});

test('a short ending joins the passage before it', () => {
  assert.equal(passages(`${para(9)}\n\nThanks for reading.`).length, 1);
});

test('only English is checked', () => {
  assert.ok(looksEnglish(para(1)));
  for (const other of [
    'Het is niet zo dat we in de winter alleen maar binnen zitten, want er was ook een dag in januari.',
    'Det er ikke så mange der ved at man kan se havet fra toppen af bakken.',
    'Il gatto dorme sul divano e la casa è tranquilla in estate.', '漢字とかな', '12345', '',
  ]) assert.ok(!looksEnglish(other), other);
});

test('text is prepared the way the model was trained', () => {
  assert.equal(prepare('  Hello\n\n  WORLD 😀 '), 'hello world');
  assert.equal(prepare("Sure! Here's the essay:\nThe sea is calm."), 'the sea is calm.');
  assert.equal(prepare('Sure, I was there.'), 'sure, i was there.');
});

test('scores run from 0 (human) to 1 (AI)', () => {
  assert.ok(scoreOf([20, 0, 0, 0]) < 0.001);
  assert.ok(scoreOf([0, 0, 0, 20]) > 0.999);
  assert.equal(Math.round(scoreOf([1, 1, 1, 1]) * 100), 50);
  assert.ok(Number.isFinite(scoreOf(new Float32Array([900, -900, 0, 1]))));
});

test('the verdict follows the share of words, not the number of passages', () => {
  const ai = AI_AT + 0.1;
  const human = HUMAN_BELOW - 0.1;
  const p = (words, score) => ({ words, score });
  assert.equal(readingOf(AI_AT), 'ai');
  assert.equal(readingOf(HUMAN_BELOW), 'mixed');
  assert.equal(summarize([p(200, ai), p(60, human), p(60, human)]).reading, 'ai');
  assert.equal(summarize([p(60, ai), p(200, human)]).reading, 'mixed');
  assert.equal(summarize([p(200, human)]).reading, 'human');
  assert.equal(summarize([p(200, (AI_AT + HUMAN_BELOW) / 2)]).reading, 'mixed');
  assert.match(summarize([p(60, ai), p(200, human)]).detail, /^1 of 2 passages reads/);
});

test('numbers and names count as words, punctuation does not', () => {
  assert.equal(countWords('It’s 14 March — well-known, isn’t it?'), 6);
});

const file = readFileSync(new URL('../src/wordmodel.bin', import.meta.url));
const words = readWordModel(file.buffer.slice(file.byteOffset, file.byteOffset + file.length));

test('the word model tells plain AI prose from plain human prose', () => {
  const ai = 'In today\u2019s fast-paced world, effective communication plays a crucial role in fostering ' +
    'collaboration. It is not just about sharing information \u2014 it is about building trust, aligning ' +
    'goals, and creating a shared sense of purpose. By embracing these principles, teams can unlock ' +
    'their full potential and navigate challenges with confidence.';
  const human = 'We got to the harbour about four and the boat had gone. Dad swore a bit, then bought us ' +
    'chips, and we sat on the wall until my uncle turned up in the van. He said he\u2019d told us three ' +
    'o\u2019clock. Nobody remembered that.';
  assert.ok(wordScore(words, ai) > wordScore(words, human) + 1, `${wordScore(words, ai)} ${wordScore(words, human)}`);
  assert.equal(wordScore(words, ''), words.bias);
});

test('either model can move the score, and neither can break it', () => {
  assert.ok(Math.abs(combine(0.5, 0) - 0.5) < 1e-9);
  assert.ok(combine(0.5, 2) > 0.5 && combine(0.5, -2) < 0.5);
  for (const e of [0, 1]) for (const w of [-50, 50]) assert.ok(combine(e, w) >= 0 && combine(e, w) <= 1);
});
