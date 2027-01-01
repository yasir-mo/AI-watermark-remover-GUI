# How the AI writing check works, and how often it's wrong

## How it works

The text is split into passages of roughly 80 to 220 words. Two models score each one:

- **EditLens RoBERTa-large** by Pangram Labs ([paper](https://arxiv.org/abs/2510.03154)),
  in a browser conversion by benreeve. It was trained on human texts paired with AI
  versions of the same texts.
- **A word-pattern model** (`web/src/wordmodel.bin`, 128 KB) trained with
  `tools/train_word_model.py`. It learned from six 2026 models that EditLens has never seen.

The word model's log-odds are added to EditLens's at a quarter weight. A passage reads as AI
at 0.5 or more and as human below 0.25. In between, it could be either.

## Results

Tested on 2027-01-01 with the site's own code, on texts neither model was trained on.
"Flagged" means the verdict was "Reads as AI-written" or "Parts of it read as AI-written".

| 347 whole texts | Hybrid | EditLens alone |
|---|---|---|
| Human texts wrongly flagged | **5 of 208** | 11 of 208 |
| AI texts flagged | 116 of 139 | 117 of 139 |

| By source | Flagged |
|---|---|
| Non-native English writers (human) | 0 of 22 |
| Papers from outside English-speaking countries (human) | 1 of 23 |
| Magazine articles (human) | 3 of 24 |
| News and reviews (AI, 2025 models) | 23 of 23 |
| Emails (AI, 2025 models) | 19 of 23 |
| RAID (AI, 2022 to 2023 models) | 17 of 23 |
| human-vs-ai-50k, test split (AI, 2026 models) | 23 of 24 |
| TextSight 2026: Claude, GPT and Qwen (AI) | **12 of 23** |

The word model trained on other texts by the same models as human-vs-ai-50k, so the
TextSight row is the fair guide to new models: about half get through.

On 9,037 single passages from EditLens's published test results, the hybrid flagged 0.06% of
3,194 human passages, none of 91 by non-native writers (EditLens alone: 5.5%), 72% of AI
passages (EditLens alone: 76%) and 19% of human passages edited by AI.

The cut-offs were chosen on some of these same texts, so expect slightly worse in real use.

## What was tried and left out

| Method | Why not |
|---|---|
| Predictable wording (Fast-DetectGPT) | Set to flag 1% of news and reviews, it flagged 54% of non-native writers |
| Binoculars | Needs two large language models, and added nothing to the hybrid |
| TMR, a RoBERTa trained on RAID | Caught 12% of TextSight 2026 at 1% false alarms |
| e5-small detector | Caught 3% of TextSight 2026 at 1% false alarms |
| Vanguard, ModernBERT-large | Ranked texts slightly worse than the hybrid and ran about three times slower |

## Test sets

[EditLens](https://github.com/pangramlabs/EditLens) (news, reviews, emails, magazines,
non-native English and a RAID sample),
[human-vs-ai-50k](https://huggingface.co/datasets/rasbt/human-vs-ai-50k) and
[TextSight 2026](https://huggingface.co/datasets/textsightai/ai-text-detection-benchmark-2026).
