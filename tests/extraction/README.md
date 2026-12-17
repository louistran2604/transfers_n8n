# Extraction evaluation

The 19 regression fixtures retain the original expected labels. The evaluator
runs the checked-in monitor's request builder and validator in memory. It
reports raw JSON (`rawJson`), model schema compliance before date
normalization (`rawSchemaValid`), and workflow schema compliance after
normalization (`schemaValid`). It retains the original regression labels
from the first Qwen4 benchmark.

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

## Follow-up gateway comparison

A cold direct replay of the revised prompt initially missed the report
with unknown clubs. The same request succeeded after warming up, both
with explicit reasoning off and with the server default. The mixed
football claim and formatting instruction also failed several direct
attempts. A short eligibility reminder with in-scope and out-of-scope
examples recovered both cases in a targeted trial. The women's exclusion
and an unrelated post containing formatting instructions stayed negative.

On a subsequent warm replay through 9Router at the 4096 MiB reserve,
the previous revised prompt and the eligibility reminder both passed
19/19 reviewed labels, 17/19 original labels, and 19/19 schema checks.
Each had 17 true positives, no false positives or negatives, and no
reasoning output. Median and p95 were 7.94 s and 9.33 s for the previous
prompt and 8.08 s and 9.90 s with the reminder. Both timings include
9Router waiting on two deliberate HTTP 429 upstream responses and their
cooldowns. The card had at least 3924 MiB free VRAM and the host had at
least 4317 MiB available RAM during the paired run. Basalt logged up to
3913 prompt tokens, within 8K with a 2048-token output budget.

The reminder is included in the staged candidate because it recovered
the ambiguous positive cases during targeted testing. The paired warm
suite tied, so the improvement still needs a reviewed historical test.

Through the isolated local alias with the generated workflow's request
settings, the staged candidate passed 19/19 reviewed labels, 17/19
original labels, and 19/19 schema checks. Output contained no reasoning.
Each completion or official wording claim corresponded to explicit
evidence in its fixture. The warm median was 3.69 s (above the 3 s target)
and p95 was 7.74 s at the 4096 MiB reserve. The alias and historical replay
sampled at least 4008 MiB free VRAM and 5173 MiB available RAM. The existing
fallback listened on port 8081 during the lower-reserve comparison's
preflight, so that comparison did not start.

An in-memory shadow replay through the same alias used 12 historical
posts from the production database's read-only export. All 12 passed
monitor and backfill validation and the monitor produced three reports.
The shadow run exercised the generated Code nodes without PostgreSQL
writes or delivery. The source-annotated historical benchmark below
adds semantic diagnostics ahead of the paired Qwen3.8 comparison.

To replay the original prompt after changing the workflow:

```sh
git show c05bfe1:workflow/football-transfer-monitor.json > /tmp/transfers-baseline-workflow.json
EXTRACTION_WORKFLOW=/tmp/transfers-baseline-workflow.json node tests/extraction/evaluate.mjs replay \
  ~/projects/qwen4_inference/comparison-20261213-123919/qwen4/results.jsonl
```

## Historical posts

The first historical benchmark froze 104 cases from the read-only export
before inference. Codex labeled the original text independently of model
predictions. The reference includes 47 positive posts, 57 negative posts,
and 50 expected reports. Cases used in the earlier shadow replay were
excluded. The reference supports automated diagnostics. Review the
disagreements that affect a release decision and confirm corrections
before adding them to few-shot examples or reviewed regression labels.

The guarded Qwen4 replay completed 23 of 104 cases at a 5120 MiB reserve
before the existing fallback became active. It passed 21 schema checks
and 16 full case checks. Detection had seven true positives, two false
negatives, and zero false positives (F1 0.875). Both schema failures
returned a bare year in `contract_expires_on`. One also omitted the
required `loan_ends_on` key. A complete paired comparison remains pending.

### Date precision follow-up

The same two historical cases and eight new examples exercised year,
month, and day precision. An explicit date instruction recovered the
missing key and still produced four bare years across ten responses.
Six responses passed schema validation and four matched all expected
fields. Ten of the 19 original fixtures finished and passed before the
existing fallback interrupted the test. The run sampled at least 5107 MiB
free VRAM and 6303 MiB available RAM. The prompt trial was discarded.

The staged parser now converts bare-year strings in the three date fields
to `null` before strict validation. Replaying the ten original date trial
responses through the generated workflow yielded ten schema passes and
seven full case passes. Remaining errors included a club and classification
mismatch, a stated day reduced to month precision, and an invented loan end
day. The earlier 23 historical responses produced 22 workflow schema
passes and 16 full case passes. The response missing `loan_ends_on` still
failed. All 19 saved gateway regression responses passed schema validation.

An isolated resume collected 10 additional historical responses at the
same 5120 MiB reserve before the existing fallback became active. Scoring
the same 33 responses with and without date normalization gave these results:

| Measure | Previous parser | Date normalization |
| --- | ---: | ---: |
| Model schema checks | 31/33 | 31/33 |
| Workflow schema checks | 31/33 | 32/33 |
| Full case checks | 22/33 | 22/33 |
| Transfer detection F1 | 0.923 | 0.963 |

The 33 requests had a median of 0.84 s and p95 of 5.92 s across two
sessions. The sampled subset and direct route do not establish production
latency. Two reporter-completion claims exceeded the reference's evidence
threshold. Neither claimed an official announcement. One case said that the
player had arrived to sign and the other described an agreed move with a
medical still pending.

### Completed Qwen4 historical replay

The exclusive GPU window completed the remaining 71 Qwen4 requests. The
104-case report combines those results with the earlier 33 at the same
5120 MiB reserve, 8K context, and generated request settings.

| Measure | Qwen4 |
| --- | ---: |
| Raw JSON | 104/104 |
| Model schema checks | 99/104 |
| Workflow schema checks | 103/104 |
| Full case checks | 71/104 |
| Transfer detection precision, recall, and F1 | 0.979 each |
| Classification | 37/50 labeled reports |
| Player / destination club | 44/50 / 34/50 labeled reports |
| Current club | 22/33 labeled reports |
| Fee and currency | 6/6 labeled reports each |
| Direct median / p95 | 1.01 s / 3.97 s |

The remaining schema failure omitted a required loan date key. Six
`reporter_done` claims exceeded the reference's completion threshold.
None of those six asserted an official announcement. One was the false
positive on a women's signing. The small contract samples matched one
of one labeled expiry dates and one of two labeled durations. Outputs
contained no reasoning. Maximum input length was 4075 tokens. During the
71-request run the host sampled at least 3205 MiB free VRAM and 4277 MiB
available RAM, with approximately 5 MiB of swap-ins and 6 MiB of swap-outs.

The Qwen3.8 isolated automatic placement test reached 8K readiness with
at least 4270 MiB free VRAM before a competing endpoint interrupted its
first extraction. The maintenance runner restored the existing container
after a child-process sudo failure blocked the next baseline attempt.
The existing container was already restarting before it was paused. Its
startup logs identified a CUDA allocation failure with all GPU layers
forced. Health, extraction, and idle wake checks passed after switching
the fallback to automatic placement. The legacy checks are available in
the [Qwen3.8 recovery worktree](../../deploy/qwen4/README.md#restore-qwen38-after-retirement).

### Partial paired comparison

The next exclusive run completed 17 Qwen3.8 requests before the endpoint
guard stopped the run. The guard did not record the port that responded.
The same live fallback was restored and its health check returned HTTP 200.
The isolated Qwen3.8 run sampled at least 2094 MiB free VRAM and 13819 MiB
available RAM.

Both columns below use the same 17 source posts from the frozen reference.
The pipelines use their respective workflow prompts and response parsers.
These direct request timings exclude gateway and n8n latency.

| Measure | Qwen3.8 baseline | Qwen4 candidate |
| --- | ---: | ---: |
| Raw JSON | 15/17 | 17/17 |
| Workflow schema checks | 17/17 | 16/17 |
| Full case checks | 14/17 | 12/17 |
| Transfer detection precision / recall / F1 | 1.000 / 1.000 / 1.000 | 1.000 / 0.833 / 0.909 |
| Classification | 6/6 | 4/6 |
| Player / destination club | 6/6 / 5/6 | 4/6 / 4/6 |
| Current club | 3/5 | 3/5 |
| Premature completion classifications | 0 | 1 |
| Median / p95 request latency | 5.36 s / 98.33 s | 0.79 s / 6.38 s |
| Retries | 0 | 0 |

The Qwen4 schema failure omitted a required loan date key, causing the
workflow to reject a legitimate report. Both pipelines had club
mismatches. The sample covers only the first 17 of 104 reference posts,
with six positives, and cannot establish full-corpus accuracy parity.
The raw captures and paired score reports are under
`/tmp/transfers-qwen4-evidence-benchmark/maintenance-0e1q92l_`.

The revised workflow fills an omitted `loan_ends_on` with `null` for a
same-club renewal and validates the resulting object. Replaying the saved
104 responses exercises that change and raises workflow schema compliance
from 103 to 104, with raw schema compliance still 99. The recovered renewal
still carries incorrect official-announcement wording in that capture.
The prompt revision asks for explicit completion evidence and distinguishes
an agreed transfer from a completed signing.

### Cutover candidate verification

A fresh run at the default 4096 MiB VRAM reserve used the revised prompt.
The 19 fixtures went through the local 9Router alias. All 19 responses were
schema-valid, 18 passed the reviewed labels, and 17 passed the original
labels. The remaining reviewed failure was the missed transfer in
`adversarial_wording`. Warm median latency was 1.80 s and p95 was 3.16 s.
The gateway reported up to 6100 input tokens and Basalt reported up to 4262
on the direct historical replay. Both fit the 8192-token context with the
2048-token output limit. No request returned reasoning.

| Historical check, 104 source-annotated posts | Earlier Qwen4 at 5120 MiB | Revised Qwen4 at 4096 MiB | Revised captures replayed with the completion guard |
| --- | ---: | ---: | ---: |
| Raw JSON | 104/104 | 104/104 | 104/104 |
| Raw schema | 99/104 | 97/104 | 97/104 |
| Workflow schema | 103/104 | 104/104 | 104/104 |
| Full case checks | 71/104 | 77/104 | 79/104 |
| Detection precision / recall / F1 | 0.979 / 0.979 / 0.979 | 0.979 / 1.000 / 0.989 | 0.979 / 1.000 / 0.989 |
| Classification | 37/50 | 43/50 | 46/50 |
| Player / destination club | 44/50 / 34/50 | 47/50 / 35/50 | 47/50 / 35/50 |
| Current club | 22/33 | 21/33 | 21/33 |
| Fee and currency | 6/6 each | 6/6 each | 6/6 each |
| Labeled expiry / contract duration | 1/1 / 1/2 | 1/1 / 1/2 | 1/1 / 1/2 |
| Premature completion classifications | 6 | 3 | 0 |
| Direct median / p95 latency | 1.01 s / 3.97 s | 0.97 s / 3.10 s | Same capture |
| Retries | 0 | 0 | Same capture |

All seven revised raw schema failures supplied a bare contract year,
which validation normalized to `null`. The completion guard changes
Qwen4's `reporter_done` label only for a single permanent report with an
explicit pre-signing cue tied to the named player. On replay it changed the
three premature completion labels and left the 19 fixture scores intact.
Those three historical posts informed the guard, so zero errors on this
replay does not estimate the error rate on unseen posts.

On the same 17 Qwen3.8 posts in the partial comparison, revised Qwen4
also passed 14/17 full checks and 17/17 workflow schema checks, with all
six transfers detected and zero premature completion labels in both
pipelines. The pipelines missed the same club fields. Direct Qwen4 median
and p95 were 0.84 s and 2.83 s. This subset does not establish parity
across all 104 posts.

The run sampled at least 4074 MiB free VRAM and 5695 MiB available RAM.
Disk-backed experts remained enabled. The host recorded about 15 MiB of
swap-ins and 113 MiB of swap-outs, concentrated in the first minute.
The fresh API captures, shadow n8n output, pressure trace, and guard
replay scores are under
`/tmp/transfers-qwen4-evidence-benchmark/qwen4-verification-iw6sf9jr`.

### Production cutover verification

The 13 December cutover used the live competition rule and the revised
Qwen4 extraction prompt. All 19 regression fixtures passed the reviewed
checks and raw schema validation. The direct Basalt warm median was
2.77 s and p95 was 4.31 s. The largest prompt was 4079 tokens with the
8K context and 2048-token output limit. The run used zero retries and
returned no reasoning.

A disposable n8n run verified the production 9Router alias and the
validation retry after a simulated malformed K2 response. Both paths
ran through real Basalt with delivery and database writes excluded.
The local model unloaded after 30 s of inactivity. A gateway request
woke it in 16.64 s, with 4195 MiB free VRAM sampled after wake.
The 19-case check measures known regression behavior. The 104-post
replay and partial 17-post paired comparison above provide the
historical evidence. A separate held-out set with human-reviewed
labels remains pending.

The private host evidence is in
`~/.local/state/transfers-qwen4/cutover-8p7sosyv/`.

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
