# Build from the repo root: docker build -f services/pr-miner/Dockerfile -t riffle-pr-miner .
# The repo miner is copied as source so live rows are made by the same code as the training rows.
FROM python:3.12-slim-bookworm

# git: the miner reads the repo copy with it.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# /tmp is the only writable place on a read-only root filesystem; the repo cache is the service's own, so safe.directory=*.
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HOME=/tmp \
    PYTHONPATH=/app:/app/repo_miner CONTRACTS_DIR=/app/contracts CACHE_DIR=/tmp/pr-miner \
    RIFFLE_NO_DOTENV=1 RIFFLE_NO_AUTO_UPDATE=1 RIFFLE_NO_DOCTOR=1 \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=*

COPY services/pr-miner/requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt && rm /tmp/requirements.txt

WORKDIR /app
COPY contracts/pr_event.schema.json contracts/pr_features.schema.json contracts/mined_dataset.schema.json contracts/
COPY pipelines/ingestion/repo_miner/ repo_miner/
COPY services/pr-miner/pr_miner pr_miner

# Numeric, so Kubernetes' runAsNonRoot can check it.
USER 10001:10001
WORKDIR /tmp
EXPOSE 8080 9090
ENTRYPOINT ["python", "-m", "pr_miner"]
