# FUSION Cloud processing container (for Bunny Magic Containers, once approved).
# = the official OpenDroneMap NodeODM 3.6.2 image (same engine version as FUSION Desktop)
# + the FUSION worker, which only makes outbound requests to atomicxr.com (no open ports needed).
# Build from the repo root:  docker build -f apps/fusion-worker/Dockerfile -t fusion-cloud:3.6.2 .
# Run:  docker run -e FUSION_WORKER_TOKEN=… -e FUSION_WORKER_ID=bunny-cloud-1 fusion-cloud:3.6.2
FROM opendronemap/nodeodm:3.6.2

# Use the same supported LTS runtime as the native source restart bench for worker and engine.
# Downloads are checked against nodejs.org's SHASUMS.
ARG NODE_VERSION=24.22.3
RUN set -eux; \
    (command -v curl && command -v xz) || (apt-get update && apt-get install -y --no-install-recommends curl xz-utils ca-certificates && rm -rf /var/lib/apt/lists/*); \
    cd /tmp; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"; \
    curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"; \
    grep " node-v${NODE_VERSION}-linux-x64.tar.xz\$" SHASUMS256.txt | sha256sum -c -; \
    mkdir -p /opt/fusion-node; tar -xJf "node-v${NODE_VERSION}-linux-x64.tar.xz" -C /opt/fusion-node --strip-components=1; \
    rm -f node-v* SHASUMS256.txt

WORKDIR /fusion
COPY apps/fusion-desktop/engine/ ./fusion-desktop/engine/
COPY apps/fusion-worker/worker.mjs ./fusion-worker/worker.mjs
COPY apps/fusion-worker/cloud/ ./fusion-worker/cloud/
COPY apps/fusion-worker/cloud-entrypoint.sh ./entrypoint.sh
COPY apps/fusion-worker/nodeodm-durable.cjs ./nodeodm-durable.cjs
COPY apps/fusion-worker/nodeodm-submission.cjs ./nodeodm-submission.cjs
COPY apps/fusion-worker/nodeodm-config.json ./nodeodm-config.json
RUN /opt/fusion-node/bin/node --input-type=module -e 'await Promise.all(["gpu", "nodeodm-client", "tiles", "heights", "worker-heights", "outputs", "util"].map(name => import(`./fusion-desktop/engine/${name}.mjs`)))' \
    && /code/venv/bin/python3 -c 'import rasterio, numpy, pyproj, exifread' \
    && { FUSION_WORKER_CONFIG=/nonexistent.json /opt/fusion-node/bin/node /fusion/fusion-worker/worker.mjs 2>&1 || true; } | tee /tmp/worker-start.txt \
    && grep -q "No worker token" /tmp/worker-start.txt && ! grep -q "ERR_MODULE_NOT_FOUND" /tmp/worker-start.txt && rm /tmp/worker-start.txt \
    && test -x /code/SuperBuild/install/bin/pdal \
    && /opt/fusion-node/bin/node --check /fusion/nodeodm-durable.cjs \
    && bash -n /fusion/entrypoint.sh

ENV FUSION_WORKER_MODE=cloud \
    FUSION_SERVER=https://atomicxr.com \
    FUSION_NODEODM=http://127.0.0.1:3000 \
    FUSION_WORK_DIR=/var/fusion/jobs \
    FUSION_ODM_PATH=/code \
    FUSION_ODM_PYTHON=/code/venv/bin/python3 \
    FUSION_MAX_PHOTOS=60 \
    FUSION_MAX_GB=1.5

ENTRYPOINT ["/bin/bash", "/fusion/entrypoint.sh"]
