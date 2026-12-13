# Qwen4 fallback

The launcher reuses Basalt v0.7.3, its bundled Python environment, the
existing CUDA runtime, and `Qwen4-35B-A3B-NVFP4.basalt` from
`~/projects/qwen4_inference`. The expected pack SHA-256 is
`09bc931b1a7b8e2544fcc2b9d8c567f72e778fd4b4cbad0d7c21f7a74e3d07c0`.
Reuse the existing pack in place. Its experiment directory also contains
the original benchmark records.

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

The service starts on port 8081 and is enabled at boot. The first actual
reboot remains to be verified. The live gateway lists `local/qwen4-35b-a3b`
and retains the Gemini, K2, local order. The old Qwen3.8 container and model
remain available for rollback.

The [production cutover evaluation](../../tests/extraction/README.md#production-cutover-verification)
records the no-delivery checks. The 48-hour observation window ends on
15 December 2026 at 19:24 ICT. It uses existing Basalt and 9Router records
and passive endpoint checks. A one-shot user timer writes
`observation-review.json` in the private cutover directory after the
window ends. If the user manager stops before then, run the saved
`observe-qwen4.py` with that directory as its argument. If scheduled
traffic never selects the local fallback, record that coverage gap
before deciding on retirement.

On the deployment host, the private snapshots and cutover evidence are under
`~/.local/state/transfers-qwen4/cutover-8p7sosyv/`. The saved production
workflow versions are:

| Workflow | Prior version | Qwen4 version |
| --- | --- | --- |
| Monitor | `77549115-6049-4b4e-84b3-16a97c33d3b7` | `6cf06d1b-bcca-4bec-bc54-ae4f69e1230a` |
| Manual probability backfill | `7c8ac56d-fecd-4156-9ac2-7d4b7a6a8846` | `45465b98-ad75-4bc4-98a4-140a9a93cc6e` |


Use these steps only after the shadow evaluation passes and cutover is
approved.

1. Save the active monitor and backfill versions and the existing 9Router
   provider configuration and combo. Record the Qwen3.8 Compose settings.
2. Stop the old local container and start the reviewed
   `transfers-qwen4.service` on port 8081. The unit assumes the current
   user and checkout path. Optional paths and port can be set in
   `/etc/transfers-qwen4.env` using the launcher environment variable
   names. Verify the model ID, then test a cold chat completion.
3. Keep the custom provider on `http://127.0.0.1:8081/v1`. Update the
   local entry in the combo and the generated workflow together.
   In 9Router, the combo order should be `gemini/gemini-3.8-flash`,
   `ifm/IFM/K2-Horizon-375B-A23B`, then `local/qwen4-35b-a3b`. The
   generated monitor's K2 validation retry uses the same local alias.
4. Verify both fallback paths with isolated replay before resuming live
   traffic. Verify boot startup during an approved reboot window and
   observe the local fallback before considering retirement.

To roll back, pause the extraction schedule through the supported n8n
controls, stop Basalt, and restore the previous Compose service on port
8081. Restore the 9Router model entry `local/qwen3.8-27b` and the saved
workflow versions. Perform a no-delivery extraction through the restored
alias before resuming the schedule. Keep both models and the prior
configuration available throughout observation.

The cutover snapshot records the exact container to restart. Use the
retained `transfers-llama` container with `--gpu-layers auto`,
`--fit-target 4096`, and `--fit-ctx 8192`. Disable
`transfers-qwen4.service` before starting Qwen3.8. Restore the custom
model registration and combo from the saved 9Router snapshot with
`local/qwen3.8-27b` last. Verify a no-delivery request through that
alias before republishing the prior monitor version through n8n workflow
history. Republish the manual backfill version with:

```bash
sudo docker exec -u node n8n-ftm n8n publish:workflow   --id=football-transfer-probability-backfill   --versionId=7c8ac56d-fecd-4156-9ac2-7d4b7a6a8846
```

Verify both version IDs after restoring and confirm the monitor's schedule
is active. The private backup also includes the cutover helper:

```bash
snapshot="$HOME/.local/state/transfers-qwen4/cutover-8p7sosyv"
/usr/bin/sudo -v && python3 "$snapshot/cutover-qwen4.py" rollback "$snapshot"
```

Resolve any recorded rollback error before declaring recovery complete.
The helper performs a health and model check. Verify a no-delivery
extraction through the restored alias when closing the rollback.
