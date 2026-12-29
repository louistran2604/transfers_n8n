# n8n deployment

The Compose project is `n8n-ftm`. Its Docker resources use the same prefix:

| Service | Image | Container | Persistent volume |
| --- | --- | --- | --- |
| n8n | `n8n-ftm:local` | `n8n-ftm` | `n8n-ftm-data` |
| External runner | `n8nio/runners:2.31.6` | `n8n-ftm-runner` | None |
| twscrape | `n8n-ftm-twscrape:local` | `n8n-ftm-twscrape` | `n8n-ftm-twscrape-accounts` |
| Sofascore enrichment | `n8n-ftm-sofascore-enrichment:local` | `n8n-ftm-sofascore-enrichment` | `n8n-ftm-sofascore-cache` |

The n8n and external-runner images use matching pinned n8n `2.31.6` manifests. The n8n service joins the shared `transfers_net` network to reach PostgreSQL at `transfers-postgres:5432`, the 9Router gateway for extraction, and the optional Sofascore enrichment service at `sofascore-enrichment:8080`. Compose service names remain stable for internal DNS. The optional `twscrape` and `enrichment` profile services join only `transfers_net` and have no published host ports.

```bash
cd ~/projects/transfers_n8n/deploy/n8n
docker network create transfers_net
docker compose --profile twscrape build twscrape
docker compose --profile twscrape up -d --wait
docker compose ps
docker compose logs -f n8n
```

Build and start the private enrichment service separately. n8n has no Compose dependency on it and continues with transfer-only behavior when enrichment is off or unavailable:

```bash
PLAYER_ENRICHMENT_MODE=off docker compose build sofascore-enrichment
docker compose -f ../support/compose.yaml --profile maintenance run --rm transfers-db-migrate
PLAYER_ENRICHMENT_MODE=off docker compose up -d sofascore-enrichment
PLAYER_ENRICHMENT_MODE=off docker compose up -d --force-recreate n8n
docker compose ps
docker compose logs --tail=200 sofascore-enrichment
```

Run these from `deploy/n8n` as shown above. Apply migration 002 before importing or running a workflow that references its objects.

Check liveness and offline readiness from inside the private container:

```bash
docker compose exec -T sofascore-enrichment \
  python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=2).read().decode())"
docker compose exec -T sofascore-enrichment \
  python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/readyz', timeout=2).read().decode())"
```

Readiness verifies the pinned `soccerdata` package, baked native TLS library, writable cache, fixture manifest, and provider child without contacting Sofascore. The service runs as UID/GID `10001`, has no browser, database credentials, Discord webhooks, X credentials, LLM credentials, or GPU, and starts with limits of 1 CPU and 1 GiB memory.

The read-only `../../workflow` mount makes generated JSON available at `/workflows` for import:

```bash
docker compose exec -T n8n n8n import:workflow --input=/workflows/football-transfer-monitor-errors.json
docker compose exec -T n8n n8n import:workflow --input=/workflows/football-transfer-monitor.json
```

The ignored local `.env` supplies the runner token, `X_COLLECTOR=twscrape`,
Discord webhook URLs, the dedicated-account
`TWSCRAPE_AUTH_TOKEN`/`TWSCRAPE_CT0` values, and the 9Router
`LLM_CHAT_COMPLETIONS_URL`/`LLM_API_KEY` values (extraction sends model
`transfers-n8n`, a 9Router fallback combo, with the JSON schema inline and
`json_object` response format). The monitor's K2-validation retry uses
`local/qwen4-35b-a3b`. See the
[production cutover and rollback](../qwen4/README.md#cutover-and-rollback).
The environment file may also supply the optional
`UPSTASH_REDIS_MODE`, `UPSTASH_REDIS_REST_URL`,
`UPSTASH_REDIS_REST_TOKEN`, and `UPSTASH_REDIS_POST_TTL_SECONDS` values.
Redis defaults to `off`; do not enable `active` without valid production
credentials. Create a Postgres credential named `Transfers PostgreSQL` in the
n8n UI and map it to every Postgres node before activating the workflow.
Collector credentials, LLM keys, Redis tokens, and Discord webhooks remain environment
expressions, never stored in workflow JSON.

PostgreSQL is the authoritative durable state. Upstash Redis is only a
short-lived processed-post acceleration cache. In active mode, live twscrape
posts use bounded REST `/pipeline` lookups before raw-post persistence; manual
sample runs bypass the cache. Keys are
`ftm:v1:processed-post:x:<external_post_id>`, values are terminal `ignored` or
`merged`, and the default TTL is 86,400 seconds (24 hours). Markers are written
only after successful PostgreSQL terminal transitions. Redis errors are
fail-open and never block PostgreSQL, extraction, enrichment, digest reservation, or
Discord. Set `UPSTASH_REDIS_MODE=off` and recreate both `n8n` and
`n8n-runner` before the next run to disable it.
The Sofascore service does not use Upstash; its existing local persistent cache
and TTL behavior is unchanged.

`PLAYER_ENRICHMENT_MODE` defaults to `off`. Keep it `off` until the documented provider-policy, fixture, test, and shadow gates pass. The other supported values are `shadow` (persist but do not render) and `active` (persist and render); changing the mode requires recreating n8n. The enrichment service itself needs no secrets.

`PROBABILITY_MODE` defaults to `off`. Use `shadow` to store probabilities or `active` to also show eligible probabilities in the digest. Recreate both `n8n` and `n8n-runner` after changing it.

| Mode | Enrichment service call | Enrichment writes | Digest output |
| --- | --- | --- | --- |
| `off` | No | No | Transfer-only |
| `shadow` | Yes | Yes | Transfer-only |
| `active` | Yes | Yes | Eligible fresh/stale data appended |

A missing or invalid value is treated as `off`. Do not use `shadow` before provider access-policy approval. Do not use `active` until the complete offline suite, gated live acceptance, 8 reviewed shadow runs over 2 days, identity/mapping review, forced all-failure proof, and resource measurements pass.

For `twscrape`, copy the two cookie values from browser storage for `https://x.com` into the ignored `.env`, then check the private service without exposing a port:

```bash
docker compose exec -T twscrape python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=2).read().decode())"
```

If the account expires, update only the ignored cookie variables and recreate `twscrape` with `docker compose --profile twscrape up -d --wait --build --force-recreate twscrape`. Keep its SQLite volume; it preserves account state, and startup reactivates a persisted account when needed.

Collection can wait for X's timeline rate limit to reset. Each source has up to 16 minutes of account wait time, and the whole request stops after 45 minutes with any completed sources and errors. The n8n request gives the collector ten extra seconds to return the result.

The digest considers revisions saved during the current run and looks back across one missed six-hour slot. Existing eligibility and delivery history still determine what gets sent.

### Mining cooldown status

The optional `transfers-digest-status.service` reads the existing transfer run records and the collector's private `/health` endpoint. It logs when collection is waiting for an X timeline cooldown, when it resumes, and when the digest finishes. Check the current status without triggering a digest:

```sh
cat /run/transfers-digest-status/status
journalctl -u transfers-digest-status.service -n 10 --no-pager
```

The file contains a phase and a Unix expiry time. `waiting_for_x`, `collecting`, and `processing` hold mining. The host checks every 10 seconds and publishes each reading for 40 seconds. A stuck run record ages out after one hour. If only the collector status is unavailable, a current run still holds mining and appears as `processing`.

`mining-monitor.patch` applies to the Pearl and Quantus monitor scripts under `~/docker/crypto-mining`. It keeps all four 20-minute cooling breaks. After any break, either monitor pauses a running miner or holds an already stopped miner as long as it sees a fresh busy status. Mining resumes through the existing price, VRAM, and manual-stop checks. A missing or expired status falls back to those checks and the regular cooling schedule.

Run `bash deploy/n8n/tests/check-mining-monitors.sh` from the repository root to test the patch on copies of the monitor scripts, with simulated mining and no delivery. For an approved rollout, install `mining-digest-status.py` as the root-owned `/usr/local/libexec/transfers-digest-status.py` and install the unit in `/etc/systemd/system/`. Save the monitor scripts and check the patch with `patch --dry-run -p1` from the mining directory. Verify the collector image and status publisher before applying the patch and restarting the two affected monitors. To undo the integration, restore those scripts, restart their monitors, and disable and stop `transfers-digest-status.service`.

The named `n8n-ftm-sofascore-cache` volume preserves the raw provider cache when the service is recreated or upgraded. The other persistent volumes are `n8n-ftm-data` for n8n state and `n8n-ftm-twscrape-accounts` for collector account state:

```bash
PLAYER_ENRICHMENT_MODE=off docker compose build sofascore-enrichment
PLAYER_ENRICHMENT_MODE=off docker compose up -d --force-recreate sofascore-enrichment
```

To reset only that raw cache, first keep the mode off and stop the service. Confirm the exact Compose-resolved volume name before deleting it:

```bash
PLAYER_ENRICHMENT_MODE=off docker compose stop sofascore-enrichment
docker volume inspect n8n-ftm-sofascore-cache
docker volume rm n8n-ftm-sofascore-cache
PLAYER_ENRICHMENT_MODE=off docker compose up -d sofascore-enrichment
```

This reset leaves normalized PostgreSQL snapshots intact. Do not use `docker compose down --volumes`; it would also delete n8n and collector data. Roll back the deployment by setting `PLAYER_ENRICHMENT_MODE=off`, recreating n8n, stopping `sofascore-enrichment`, and restoring the prior n8n/service images or workflow files. Retain `n8n-ftm-sofascore-cache` until deletion is explicitly approved.

Use `docker compose down` to stop n8n while preserving named volumes.

## Monitoring and resource gate

Use the private readiness response and structured service logs to inspect request duration, provider/cache calls, cache hits/misses/quarantine, item outcomes, circuit state, child restarts, queue depth, and the last provider success. Never paste raw provider payloads, player-name queries, reports, cookies, or webhook values into logs or tickets.

The initial limit is 1 CPU and 1 GiB with no GPU. Before active mode, measure a 25-item batch and record p95 latency, deadline rate, CPU, RSS, cache growth, and child churn. The release gate is p95 at most 60 seconds, no batch beyond the 75-second service budget, and no OOM/restart churn. Change the Compose limit only from recorded evidence.

## Rollout and rollback

1. Run the complete fixture-backed suite with provider networking blocked and mode off.
2. After provider-policy approval, run the separately gated serial read-only live acceptance with disposable cache and no database or Discord writes.
3. Dark-deploy migration 002, service, cache, and workflows in mode off; the provider-call counter must remain zero.
4. Run shadow for 2 days and 8 scheduled runs, reviewing identities, unusual mappings, calls, schemas, deadlines, and resources.
5. Exercise rich, sparse, stale, ambiguous, all-failure, and maximum-size output against a test webhook/database before one monitored active run.

Rollback immediately for a wrong identity, enrichment-caused digest failure/duplicate, frozen-payload mutation, schema/cache loop, repeated timeout/circuit, request amplification, native checksum anomaly, OOM, or provider-policy concern:

```bash
# First set PLAYER_ENRICHMENT_MODE=off in the ignored deploy/n8n/.env.
PLAYER_ENRICHMENT_MODE=off docker compose up -d --force-recreate n8n
PLAYER_ENRICHMENT_MODE=off docker compose stop sofascore-enrichment
```

Confirm transfer-only reservation and delivery in a test environment, then restore the recorded prior workflow/n8n/service image artifacts. Retain migration 002, snapshots, attempts, and raw cache unless deletion is separately approved. Never release digest items or automatically resend an `unknown` delivery.

## Dependency upgrade

Never float soccerdata, aiohttp, Python/base image, the native TLS asset, or n8n. For an upgrade:

1. Retain the current image and inspect the new upstream source, tests, Python support, endpoint schemas, and inherited public API.
2. Update `requirements.in`; regenerate and review the hash-locked `requirements.txt`.
3. Re-evaluate the native asset version, source, checksum, path, and offline load.
4. Run the complete offline suite, then the approved gated live comparison and intentional fixture refresh.
5. Deploy off and repeat shadow gates; restore the prior image/lock on regression.
