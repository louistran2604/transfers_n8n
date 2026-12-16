#!/usr/bin/env python3
"""Publish a short-lived, local status for the miners' transfer-digest hold."""

import json
import os
import subprocess
import time
from pathlib import Path


STATUS_FILE = Path("/run/transfers-digest-status/status")
POLL_SECONDS = 10
STATUS_LIFETIME_SECONDS = 40
ACTIVE_RUN_SQL = """
SELECT EXISTS (
  SELECT 1 FROM workflow_runs
  WHERE workflow_name = 'football-transfer-monitor'
    AND logical_run_key NOT LIKE 'probability-stale|%'
    AND status = 'running'
    AND started_at > statement_timestamp() - interval '1 hour'
);
"""
COLLECTOR_STATUS = """
import http.client

conn = http.client.HTTPConnection('127.0.0.1', 8080, timeout=3)
conn.request('GET', '/health')
response = conn.getresponse()
if response.status not in (200, 503):
    raise SystemExit(1)
print(response.read(4096).decode())
"""


def docker_exec(container, *args):
    return subprocess.run(
        ["/usr/bin/docker", "exec", container, *args],
        capture_output=True, text=True, timeout=5, check=True,
    ).stdout.strip()


def digest_status():
    active = docker_exec(
        "transfers-postgres", "sh", "-ec",
        'export PGOPTIONS="-c default_transaction_read_only=on -c statement_timeout=3000"; '
        'exec psql -XAtq -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" '
        '--dbname "$POSTGRES_DB" -c "$1"',
        "sh", ACTIVE_RUN_SQL,
    )
    if active == "f":
        return "idle", ""
    if active != "t":
        raise ValueError("unexpected run status")

    try:
        collector = json.loads(docker_exec("n8n-ftm-twscrape", "python", "-c", COLLECTOR_STATUS))
    except (OSError, subprocess.SubprocessError, ValueError):
        return "processing", ""
    if isinstance(collector, dict):
        if collector.get("collection") == "waiting_for_x":
            return "waiting_for_x", str(collector.get("retry_at", ""))
        if collector.get("collection") == "collecting":
            return "collecting", ""
    return "processing", ""


def publish_status(path, phase, now):
    temporary = path.with_name(".status.tmp")
    temporary.write_text(f"{phase} {now + STATUS_LIFETIME_SECONDS}\n", encoding="ascii")
    os.chmod(temporary, 0o644)
    temporary.replace(path)


def main():
    previous = None
    labels = {
        "idle": "No active transfer digest",
        "waiting_for_x": "Waiting for X timeline cooldown",
        "collecting": "Collecting X posts",
        "processing": "Transfer digest still processing",
    }
    while True:
        try:
            phase, retry_at = digest_status()
            publish_status(STATUS_FILE, phase, int(time.time()))
            if phase != previous:
                print(f"{labels[phase]}{f' until {retry_at}' if retry_at else ''}", flush=True)
            previous = phase
        except (OSError, subprocess.SubprocessError, ValueError):
            if previous != "unavailable":
                print("Could not refresh transfer digest status. The previous status will expire.", flush=True)
            previous = "unavailable"
        time.sleep(POLL_SECONDS)


if __name__ == "__main__":
    main()
