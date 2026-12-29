# Extraction evaluation

The 19 regression fixtures retain the original expected labels. The evaluator
runs the checked-in monitor's request builder and validator in memory. It
reports raw JSON (`rawJson`), model schema compliance before date
normalization (`rawSchemaValid`), and workflow schema compliance after
normalization (`schemaValid`). Compare `attempted` with `expected` for
coverage. The `passed` count uses the original labels. The
`proposedPolicyPasses` count applies the reviewed labels in `label-review.json`.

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

Live mode defaults to explicit `reasoning_effort: "off"` for the
experiment contract. Set `EXTRACTION_REASONING=server-default` to replay
the generated workflow's request settings against the deployed local alias.

Set `EXTRACTION_WORKFLOW` to a saved monitor JSON file to compare workflow
versions. The default `EXTRACTION_VARIANT=prompt` uses the workflow prompt.
For live comparisons, `examples` adds the first matching fictional example,
`schema` requests strict JSON schema output, and `correction` retries an
invalid answer once with validation feedback and the original post.

## Held-out evaluation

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

## Qwen4 benchmarks

### Cutover candidate verification

On 104 historical posts labeled by Codex, the revised prompt produced
97 raw schema passes, 104 workflow schema passes and 77 full case passes.
Replaying the same responses with the completion guard raised full case
passes to 79 and reduced premature completion claims from three to zero.
Those three posts informed the guard, so this replay measures known cases.

### Production cutover verification

On 13 December 2026, all 19 fixtures passed the reviewed labels and raw
schema checks. Direct Basalt latency was 2.77 s median and 4.31 s p95.
A disposable n8n run verified the 9Router alias and validation retry after
a malformed K2 response with delivery and database writes disabled.

The private host evidence is in
`~/.local/state/transfers-qwen4/cutover-8p7sosyv/`.
