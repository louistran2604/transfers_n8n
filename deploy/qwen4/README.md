# Qwen4 fallback

The launcher reuses Basalt v0.7.3, its bundled Python environment, the
existing CUDA runtime, and `Qwen4-35B-A3B-NVFP4.basalt` from
`~/projects/qwen4_inference`. The expected pack SHA-256 is
`09bc931b1a7b8e2544fcc2b9d8c567f72e778fd4b4cbad0d7c21f7a74e3d07c0`.
Reuse the existing pack in place. Its experiment directory also contains
the original benchmark records.

## Production setup

Review `User` and `ExecStart` in `transfers-qwen4.service` for the deployment
host before installing the unit. Override launcher paths or the VRAM
reserve in `/etc/transfers-qwen4.env` if needed.

```sh
sudo install -m 0644 deploy/qwen4/transfers-qwen4.service /etc/systemd/system/transfers-qwen4.service
sudo systemctl daemon-reload
sudo systemctl enable --now transfers-qwen4.service
curl --fail --silent --show-error http://127.0.0.1:8081/health
curl --fail --silent --show-error http://127.0.0.1:8081/v1/models
```

The launcher uses port 8081, 8K context, a 4096 MiB VRAM reserve, automatic
expert caching, and one active inference slot. Reasoning is disabled.
The model loads on the first request and unloads after 30 seconds idle.

In 9Router, register `qwen4-35b-a3b` under the `local` provider at
`http://127.0.0.1:8081/v1`. The `transfers-n8n` combo order is
`gemini/gemini-3.8-flash`, `ifm/IFM/K2-Horizon-375B-A23B`, then
`local/qwen4-35b-a3b`. The monitor uses the same local alias for K2
validation retries. Use an isolated no-delivery extraction to check both
routes before publishing a routing change.

## Isolated checks

With no other inference model drawing on the GPU, use an unused loopback
port. The launcher defaults to port 8081 for production, so
always override it for testing.

```sh
BASALT_PORT=18084 bash deploy/qwen4/start-basalt.sh
```

In a second shell:

```sh
curl --fail --silent http://127.0.0.1:18084/health
curl --fail --silent http://127.0.0.1:18084/v1/models
node tests/extraction/evaluate.mjs live http://127.0.0.1:18084/v1 qwen4-35b-a3b
```

Verify cold startup with a first chat request and idle wake with another
request after `/health` shows `loaded:false`. With `--lazy`, HTTP readiness
and loaded-model readiness are separate states. A healthy unloaded API
must remain eligible to receive the request that wakes it.

In isolated tests at a 3584 MiB reserve, two lazy starts reported the
model without loading it, then served the first chat through 9Router in
17.5–20.7 seconds. Two simultaneous short requests completed with one
active slot. Basalt unloaded after about 30 seconds idle and the combo
woke it in 14.3–18.8 seconds. After stopping Basalt, 9Router surfaced
the connection error as HTTP 503 and placed the alias on 30 seconds of
cooldown. Basalt accepted direct requests again before the cooldown
expired. Check both direct and gateway requests during recovery.

The generated monitor, its K2 retry, and backfill Code nodes were replayed
against the isolated router and Basalt using two historical examples from
the unit tests. The monitor preserved a same-club extension and a completed
signing pending official announcement. Both reached the expected backfill
payload in memory. This did not exercise PostgreSQL or the n8n process.

The full 19-fixture batch through the isolated combo at a 3584 MiB reserve
was schema-valid on every response, with a median of 1.77 s, p95 of 7.54 s,
and at least 4015 MiB free VRAM sampled during the run. It passed 16/19
original labels and 17/19 proposed labels. Both missing-club and misleading
wording cases reappeared as false negatives. Basalt logged inputs up to
3798 tokens while the gateway reported up to 5798. Use Basalt's token count
to make context decisions.

A follow-up diagnosis stopped when a host GPU sample reached 138 MiB
free. The existing fallback port was listening afterward. Treat the
successful isolated reserve readings as results for those runs and
schedule further tests with exclusive access to inference GPU capacity.

Use a disposable 9Router data directory to test a custom OpenAI-compatible
provider with chat completions at `http://127.0.0.1:18084/v1`. Register
`qwen4-35b-a3b` under provider prefix `local`. For combo testing, use two
local stubs before the Basalt route so a forced fallback cannot send
traffic to Gemini or K2. The installed 9Router 0.5.75 forwarded
`temperature`, `max_tokens`, `stream`, and `response_format` but omitted
`reasoning_effort` in the capture test. With explicit `off` the follow-up
capture received `enable_thinking: false`. The generated workflow relies
on the launcher setting Basalt's default to `none`. Verify empty
reasoning fields and zero reasoning tokens at both endpoints.

Watch whole-card free VRAM and host memory and swap activity. The
original 3072 MiB reserve crossed the sampled 2048 MiB VRAM floor
during a fresh startup. The launcher defaults to 4096 MiB. Use
`BASALT_RESERVE_MIB` for an explicitly monitored comparison. A successful
stress test must include startup, a representative extraction workload,
and queued requests.

The user-run `sudo sh tests/e2e/run.sh` imported all three workflows,
passed the mock scenarios, and reached the final PostgreSQL rollback.
It used disposable n8n and PostgreSQL containers and local provider and
delivery mocks.

The no-delivery verification reused the deployed n8n image in a new
container and ran four cases through the generated request, HTTP, and
validation nodes. It used an isolated 9Router combo whose first two
providers returned local HTTP 429 responses. All four calls fell back to
Basalt and passed the downstream assertions. No production database or
delivery nodes were present. The 23 forwarded requests from the regression
and n8n runs used `temperature: 0`, `max_tokens: 2048`, non-streaming JSON
object mode, and the Qwen4 alias. The gateway omitted reasoning controls
and the Basalt default kept reasoning off. The final completion guard was
verified against the saved responses and all three generated validation
paths. [Evaluation details](../../tests/extraction/README.md#cutover-candidate-verification)

## Cutover and rollback

The production monitor and manual probability backfill switched to Qwen4
on 13 December 2026 at 19:24 ICT. The cutover updated the extraction nodes
and date payload handling on top of the existing n8n versions. It kept
the live competition rule, schedules, and delivery settings. The manual
backfill was published by exact version through the n8n server CLI.

The service starts on port 8081 and came back after the 16 December reboot.
The live gateway lists `local/qwen4-35b-a3b` and retains the Gemini, K2,
local order.

The [production cutover evaluation](../../tests/extraction/README.md#production-cutover-verification)
records the no-delivery checks. The 48-hour observation ended on
15 December 2026 at 19:24 ICT. Its passive checks recorded 236 successful
Qwen4 gateway calls and no service restarts in `observation-review.json`.
After the monitor limited extraction and local retries to four requests
in flight, the 18 December midnight digest finished with full collection
coverage and 274 valid results from 275 requests. Qwen4 had zero prompt
evictions and the digest found no eligible updates to send. See
`/run/transfers-extraction-verification/report.json` on the deployment host.

On the deployment host, the private snapshots and cutover evidence are under
`~/.local/state/transfers-qwen4/cutover-8p7sosyv/`. The saved production
workflow versions are:

| Workflow | Prior version | Qwen4 version |
| --- | --- | --- |
| Monitor | `77549115-6049-4b4e-84b3-16a97c33d3b7` | `6cf06d1b-bcca-4bec-bc54-ae4f69e1230a` |
| Manual probability backfill | `7c8ac56d-fecd-4156-9ac2-7d4b7a6a8846` | `45465b98-ad75-4bc4-98a4-140a9a93cc6e` |

### Restore Qwen3.8 after retirement

On 18 December 2026, retirement removed the stopped `transfers-llama`
container and `deploy/qwen3.8-27b/models/Qwen3.8-27B-UD-Q3_K_XL.gguf`,
recovering 12.52 GiB. The no-delivery n8n check passed for both the live
Qwen4 alias and the local retry. The deployment host records the result
in `~/.local/state/transfers-qwen4/retire-qwen38-j_opoou0/report.json`.

Recover the former deployment in a separate worktree from the last commit
that contained it. The original cutover rollback helper expects the old
container ID, so use the manual steps below.

1. From the repository root, check out the recovery worktree and
   download the pinned GGUF before pausing schedules. The downloader
   verifies the checksum.

   ```sh
   git worktree add --detach ../transfers-qwen38-recovery 17499ecfab3c7073da7434be7aa761c999ac1d51
   cd ../transfers-qwen38-recovery/deploy/qwen3.8-27b
   ./scripts/download-model.sh
   ```

2. Save the current workflow publications and router configuration.
   Pause the monitor and wait for its in-progress runs and manual
   backfill to finish. Disable and stop `transfers-qwen4.service` before
   reclaiming port 8081. From the recovered `deploy/qwen3.8-27b`, run
   `sudo docker compose up -d --wait` to recreate `transfers-llama`.
   The Compose file sets `--gpu-layers auto`, `--fit-target 4096`, and
   `--fit-ctx 8192`. Verify `/health` and `/v1/models` on port 8081.
3. Restore the custom model registration from the private cutover
   snapshot and set `local/qwen3.8-27b` as the final combo entry. In a
   draft based on the latest monitor, use that alias for the direct
   extraction retry. Keep the four-request batch limit and the digest
   fixes. Check both live transfer workflow definitions for direct
   Qwen4 routes and update them to the restored alias wherever needed.
4. Run an isolated no-delivery extraction through the restored route
   and validate the result before publishing and resuming the monitor.
   If verification fails, stop the legacy container and restore the
   saved Qwen4 configuration and publications before resuming.
