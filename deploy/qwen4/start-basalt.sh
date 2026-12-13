#!/usr/bin/env bash
set -euo pipefail

experiment_dir=${BASALT_EXPERIMENT_DIR:-"$HOME/projects/qwen4_inference"}
release_dir=${BASALT_RELEASE_DIR:-"$experiment_dir/basalt-v0.7.3-linux-x64"}
pack=$(realpath -e -- "${BASALT_MODEL_PACK:-"$experiment_dir/Qwen4-35B-A3B-NVFP4.basalt"}")
export LD_LIBRARY_PATH="/usr/local/lib/ollama/cuda_v13${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
cd "$release_dir"
exec ./bin/basalt serve "$pack" \
  --alias qwen4-35b-a3b --host 127.0.0.1 --port "${BASALT_PORT:-8081}" \
  --max-context 8192 --max-running 1 --kv int8 --ple-io direct \
  --expert-cache auto --vram-reserve-mib "${BASALT_RESERVE_MIB:-4096}" \
  --vision dynamic --reasoning-effort none --idle-unload 30 --lazy
