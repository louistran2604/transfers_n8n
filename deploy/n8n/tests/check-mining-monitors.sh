#!/usr/bin/env bash
set -euo pipefail

mining_dir="${1:-$HOME/docker/crypto-mining}"
deploy_dir=$(cd -- "$(dirname -- "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

for miner in pearl-mining quantus-mining; do
    mkdir -p "$tmp/$miner"
    cp "$mining_dir/$miner/vram_monitor.sh" "$tmp/$miner/"
done
# Skip the patch when the installed monitors already include it.
if ! patch --dry-run --reverse --force --silent -p1 --directory "$tmp" < "$deploy_dir/mining-monitor.patch" >/dev/null; then
    patch --forward --batch -p1 --directory "$tmp" < "$deploy_dir/mining-monitor.patch"
fi

for miner in pearl-mining quantus-mining; do (
    export TZ=UTC STATE_DIR="$tmp/pearl-state" RUNTIME_DIR="$tmp/quantus-runtime"
    export DIGEST_STATUS_FILE="$tmp/status" MINER_BIN=/bin/false
    # shellcheck disable=SC1091
    source "$tmp/$miner/vram_monitor.sh"
    miner_running=true
    stops=0
    starts=0
    container_state() { printf '%s\n' "$miner_running"; }
    stack_running() { [[ "$miner_running" == true ]]; }
    stack_process_state() { if stack_running; then echo running; else echo stopped; fi; }
    poll_price() { price_decision=high; }
    read_vram() { other_mb=100; }
    stop_miner() { miner_running=false; stops=$((stops + 1)); touch "$STOP_FLAG"; }
    start_miner() { miner_running=true; starts=$((starts + 1)); rm -f "$STOP_FLAG"; }

    printf 'idle 1500\n' > "$DIGEST_STATUS_FILE"
    monitor_poll 0
    monitor_poll 1199
    [[ "$stops" == 1 && "$starts" == 0 && "$miner_running" == false ]]

    printf 'waiting_for_x 1240\n' > "$DIGEST_STATUS_FILE"
    monitor_poll 1200
    monitor_poll 1230
    [[ "$starts" == 0 && "$miner_running" == false ]]

    monitor_poll 1240
    monitor_poll 1250
    [[ "$starts" == 1 && "$miner_running" == true ]]

    printf 'collecting 1300\n' > "$DIGEST_STATUS_FILE"
    monitor_poll 1260
    [[ "$stops" == 2 && "$miner_running" == false ]]

    printf 'processing 1340\n' > "$DIGEST_STATUS_FILE"
    monitor_poll 1300
    monitor_poll 1310
    [[ "$starts" == 1 && "$miner_running" == false ]]

    printf 'idle 1350\n' > "$DIGEST_STATUS_FILE"
    monitor_poll 1320
    monitor_poll 1330
    [[ "$starts" == 2 && "$miner_running" == true ]]

    miner_running=false
    touch "$USER_STOP_MARKER"
    printf 'bad status\n' > "$DIGEST_STATUS_FILE"
    monitor_poll 1340
    monitor_poll 1350
    [[ "$starts" == 2 && "$miner_running" == false ]]
    printf '%s monitor passed cooldown, late restart, and re-pause checks.\n' "$miner"
); done
