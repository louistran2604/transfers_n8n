# Extraction evaluation

The 19 regression fixtures retain the original expected labels. The evaluator
runs the checked-in monitor's request builder and validator in memory. It
reports raw JSON separately from schema validity and scores the regression
labels as they were scored in the first Qwen4 benchmark.

```sh
node tests/extraction/evaluate.mjs replay /path/to/results.jsonl
node tests/extraction/evaluate.mjs live http://127.0.0.1:18081/v1 qwen4-35b-a3b
```

Live mode sends sequential requests to the specified loopback endpoint. Use
an isolated model or gateway. Set `EXTRACTION_RECORDS=1` to capture replayable
JSONL on stderr. Each replay row needs `case`, `answer`, and `finish`. Include
`seconds`, `usage`, and `thinking` when available. Use the same corpus and
generated workflow for paired runs. The report fingerprints both artifacts
and the generated requests.

## Baseline

Replaying the December 13 experiment against workflow commit `c05bfe1`:

| Model | Attempted | Raw JSON | Workflow/schema valid | Fixture passes | Direct median / p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Qwen4 | 19/19 | 19/19 | 19/19 | 15/19 | 1.484 s / 2.445 s |
| Qwen3.8 | 2/19 | 1/2 | 2/2 | 2/2 | 43.731 s / 74.731 s |

Qwen4 detection had 15 true positives, zero false positives and two false
negatives (F1 0.938). The Qwen3.8 run stopped after a VRAM floor breach and
used different GPU placement settings from production. Its two cases are
insufficient for an accuracy comparison.

## Qwen4 candidate comparison

The original 3072 MiB reserve dipped to 1962 MiB free VRAM during a fresh
startup. The run was stopped. The rows below used a 4096 MiB reserve, 8K
context, and sequential direct requests on the same machine.

| Run | Original labels | Proposed labels | Schema valid | Median / p95 | Max input tokens |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original prompt | 15/19 | 17/19 | 19/19 | 3.71 s / 8.10 s | 3637 |
| Revised prompt | 17/19 | 19/19 | 19/19 | 3.63 s / 7.31 s | 3798 |
| Revised prompt plus examples | 17/19 | 19/19 | 19/19 | 5.94 s / 12.27 s | 4063 |
| Revised prompt plus strict schema grammar | 15/19 | 17/19 | 19/19 | 3.30 s / 8.30 s | 3798 |
| Revised prompt plus bounded correction | 15/19 | 16/19 | 18/19 | 3.61 s / 11.32 s | 3798 |

The revised prompt recovered both previously missed reports. The two
remaining original-label differences were ordinary talks classified as
`rumor` with stage `talks` (rumor, talks underway). The reviewed labels
require both of those fields and reserve the advanced classification for
text that says talks progressed. They also accept either spelling for
the Scottish club identified by the post's explicit “Glasgow Rangers”.
Evaluation still reports the original labels for comparison. See the
[club's own name](https://www.rangers.co.uk/).

The four candidate runs sampled at least 4058 MiB free VRAM and 5622 MiB
available RAM. Across that run the host recorded about 17 MiB of swap-ins
and 23 MiB of swap-outs. Basalt placed some experts on SSD. The revised
prompt fits 8K with the 2048 output limit and remains above the 3 s latency
target under this load.

The prompt-only candidate performed best for accuracy and latency together.
Keep examples, strict schema generation, and correction as evaluation
variants. No second call is added to the workflow. For an isolated
comparison, set `EXTRACTION_VARIANT=examples`, `schema`, or `correction`
when running the evaluator. Example selection takes the first matching
case from the fictional development examples. Corrections use the original
post with specific validation feedback. In the measured correction run
one of 19 requests retried. The retry still failed validation.

To replay the original prompt after changing the workflow:

```sh
git show c05bfe1:workflow/football-transfer-monitor.json > /tmp/transfers-baseline-workflow.json
EXTRACTION_WORKFLOW=/tmp/transfers-baseline-workflow.json node tests/extraction/evaluate.mjs replay \
  ~/projects/qwen4_inference/comparison-20261213-123919/qwen4/results.jsonl
```

## Historical posts

Use `EXTRACTION_CORPUS=/path/to/reviewed.json` to run a separately reviewed
held-out set. The file is a JSON array. Each case has an `id`, original
`post`, `post_url`, `reviewed_by`, optional `posted_at` and workflow `source` metadata, and
`expected` with `transfer_related` and `reports`. Label each report with
`player_name`, `classification`, `destination_club_name`, and
`completion_claim`. Include explicit nullable club, fee, currency and
contract fields where they were reviewed. An omitted field is unscored.
You can also label `stage_signal` to distinguish a loose link, interest,
and talks under the rumor classification. The scorer applies the
workflow's player and club aliases to the human labels.

Prepare the review queue from original records with
`tests/extraction/export-review-posts.sql`. Include misleading or unrelated
posts and multiple reports. Deduplicate syndicated or near-identical posts
before splitting. Freeze the held-out labels before scoring. Review the
claims as they were worded at publication time, including whether the post
claimed an official announcement. Keep the development examples and the
held-out set separate. Never use model predictions as labels.

For future batches, keep the original post link, original and corrected
extractions, prompt fingerprint, error category, and reviewer with each
confirmed correction. Add the regression case before deriving a generic
example. Hold out related posts from the same story so a variant cannot
score well simply by recognizing a development example.
