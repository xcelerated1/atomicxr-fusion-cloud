#!/bin/bash
# FUSION Cloud container: start the mapping engine (NodeODM, local only), then the FUSION worker.
# Default service polls as before. Optional on-demand mode exits intentionally after one existing-queue claim.
# Provider deletion/undeploy is still required to stop allocation billing.
set -euo pipefail
: "${FUSION_WORKER_TOKEN:?set FUSION_WORKER_TOKEN}"
export FUSION_WORKER_ID="${FUSION_WORKER_ID:-cloud-$(hostname)}"
mkdir -p "$FUSION_WORK_DIR"

cd /var/www
/opt/fusion-node/bin/node /fusion/nodeodm-durable.cjs --config /fusion/nodeodm-config.json --port 3000 --parallel_queue_processing 1 --cleanup_tasks_after 60 &
ENGINE=$!
WORKER=
stop_children() {
  trap - EXIT INT TERM
  kill "$ENGINE" ${WORKER:+"$WORKER"} 2>/dev/null || true
  wait "$ENGINE" ${WORKER:+"$WORKER"} 2>/dev/null || true
}
trap stop_children EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
READY=false
for _ in $(seq 1 90); do
  kill -0 "$ENGINE" 2>/dev/null || { echo "Mapping engine exited before readiness" >&2; exit 1; }
  if curl --max-time 3 -fs http://127.0.0.1:3000/info >/dev/null; then READY=true; break; fi
  sleep 2
done
[ "$READY" = true ] || { echo "Mapping engine did not become ready" >&2; exit 1; }

# Default service retains its restart behavior; one-shot Cloud completion must not become a failure loop.
WORKER_ARGS=()
if [ "${FUSION_LIFECYCLE_MODE:-service}" = "on-demand" ]; then WORKER_ARGS+=(--once); fi
/opt/fusion-node/bin/node /fusion/fusion-worker/worker.mjs "${WORKER_ARGS[@]}" &
WORKER=$!
set +e
wait -n "$ENGINE" "$WORKER"
CHILD_STATUS=$?
set -e
if [ "${FUSION_LIFECYCLE_MODE:-service}" = "on-demand" ] && ! kill -0 "$WORKER" 2>/dev/null; then exit "$CHILD_STATUS"; fi
exit 1
