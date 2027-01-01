"""Train web/src/wordmodel.bin, the small word-pattern half of the AI check.

Needs numpy and pyarrow, and two downloads:

    human-vs-ai-50k   huggingface.co/datasets/rasbt/human-vs-ai-50k
                      data/train-00000-of-00001.parquet
    val.csv           github.com/pangramlabs/EditLens, data/val.csv
                      (CC BY-NC-SA 4.0, so the trained weights are too)

    python -m tools.train_word_model train.parquet val.csv web/src/wordmodel.bin

web/src/wordmodel.js reads the result and must build the same features. Keep
``grams`` and ``bucket`` in step with it.
"""

from __future__ import annotations

import collections
import csv
import itertools
import math
import multiprocessing
import random
import re
import struct
import sys

import numpy as np

BUCKETS = 1 << 17
TOKEN = re.compile(r"[a-z]+(?:'[a-z]+)?|\d+|[^\w\s]")
PER_HUMAN_SOURCE = 900
PER_AI_MODEL = 1100
ROUNDS = 40
_seen: dict[str, int] = {}


def grams(text: str) -> list[str]:
    words = TOKEN.findall(text.lower().replace("\u2019", "'"))
    words = ["0" if w[0].isdigit() else w for w in words]
    pairs = [" ".join(g) for g in itertools.pairwise(words)]
    return words + pairs + [" ".join(g) for g in zip(words, words[1:], words[2:], strict=False)]


def bucket(gram: str) -> int:
    """FNV-1a, folded down to the table size."""
    if gram not in _seen:
        h = 2166136261
        for byte in gram.encode():
            h = ((h ^ byte) * 16777619) & 0xFFFFFFFF
        _seen[gram] = (h ^ (h >> 15)) & (BUCKETS - 1)
    return _seen[gram]


def features(texts: list[str]) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    at, value, sizes = [], [], []
    for text in texts:
        counts = collections.Counter(map(bucket, grams(text)))
        v = np.array([1 + math.log(c) for c in counts.values()])
        at.append(np.fromiter(counts, np.int64, len(counts)))
        value.append(v / math.sqrt(float(v @ v) + 1e-9))
        sizes.append(len(counts))
    return np.concatenate(at), np.concatenate(value), np.array(sizes)


def passage(text: str, rnd: random.Random) -> str:
    """A random stretch the size of the passages the site checks."""
    spans = [m.span() for m in re.finditer(r"\S+", text)]
    size = rnd.randint(80, 260)
    if len(spans) <= size:
        return text
    start = rnd.randint(0, len(spans) - size)
    return text[spans[start][0] : spans[start + size - 1][1]]


def load(parquet: str, pairs_csv: str) -> tuple[list[str], list[int]]:
    import pyarrow.parquet as pq

    rnd = random.Random(3)  # noqa: S311
    pools = collections.defaultdict(list)
    columns = ["text", "label", "text_collection", "generator_model"]
    for row in pq.read_table(parquet, columns=columns).to_pylist():
        source = row["generator_model"] if row["label"] else row["text_collection"]
        pools[row["label"], source].append(row["text"])
    texts, labels = [], []
    for (label, _), pool in pools.items():
        take = min(PER_AI_MODEL if label else PER_HUMAN_SOURCE, len(pool))
        texts += [passage(t, rnd) for t in rnd.sample(pool, take)]
        labels += [label] * take
    csv.field_size_limit(10**9)
    with open(pairs_csv, encoding="utf-8") as f:
        for row in csv.DictReader(f):
            if row["text_type"] != "ai_edited":
                texts.append(passage(row["text"], rnd))
                labels.append(int(row["text_type"] == "ai_generated"))
    return texts, labels


def main(parquet: str, pairs_csv: str, out: str) -> None:
    texts, labels = load(parquet, pairs_csv)
    workers = 5
    with multiprocessing.Pool(workers) as pool:
        parts = pool.map(features, [texts[k::workers] for k in range(workers)])
    y = np.concatenate([np.array(labels[k::workers], float) for k in range(workers)])
    at, value, sizes = (np.concatenate(p) for p in zip(*parts, strict=True))
    row = np.repeat(np.arange(len(y)), sizes)

    # Logistic regression, full batch, with Adam.
    w, bias = np.zeros(BUCKETS), 0.0
    m, v = np.zeros(BUCKETS), np.zeros(BUCKETS)
    for i in range(1, ROUNDS + 1):
        z = np.bincount(row, value * w[at], len(y)) + bias
        error = (1 / (1 + np.exp(-np.clip(z, -30, 30))) - y) / len(y)
        grad = np.bincount(at, value * error[row], BUCKETS) + 2e-6 * w
        bias -= 2 * error.sum()
        m = 0.9 * m + 0.1 * grad
        v = 0.999 * v + 0.001 * grad * grad
        w -= 0.08 * (m / (1 - 0.9**i)) / (np.sqrt(v / (1 - 0.999**i)) + 1e-8)
    print(f"{len(y)} passages, loss {np.mean(np.logaddexp(0, z) - y * z):.3f}")

    scale = float(np.abs(w).max() / 127)
    with open(out, "wb") as f:
        f.write(struct.pack("<ff", bias, scale))
        f.write(np.round(w / scale).astype(np.int8).tobytes())


if __name__ == "__main__":
    main(*sys.argv[1:])
