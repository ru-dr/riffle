# outcome-labeler: outcome-events to mined_prs labels, with the repo miner's own label code (ADR 0033).
# Build from the repo root, for the miner's modules and the contract:
#
#   docker build -f services/outcome-labeler/Dockerfile -t riffle-outcome-labeler .
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HOME=/tmp TMPDIR=/tmp \
    PYTHONPATH=/app CONTRACTS_DIR=/app/contracts MINER_DIR=/app/repo_miner RIFFLE_NO_API_CACHE=1

COPY services/outcome-labeler/requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt && rm /tmp/requirements.txt

WORKDIR /app
# The contract it checks messages against, the miner's label and GitHub modules (standard library only; no clone,
# so no git), and the service.
COPY contracts/outcome_event.schema.json contracts/
COPY pipelines/ingestion/repo_miner/config.py pipelines/ingestion/repo_miner/gitio.py \
     pipelines/ingestion/repo_miner/runlog.py pipelines/ingestion/repo_miner/api_cache.py \
     pipelines/ingestion/repo_miner/progress.py pipelines/ingestion/repo_miner/scope.py \
     pipelines/ingestion/repo_miner/github_api.py pipelines/ingestion/repo_miner/labels.py \
     pipelines/ingestion/repo_miner/merge_labels.py pipelines/ingestion/repo_miner/version.py repo_miner/
COPY services/outcome-labeler/outcome_labeler outcome_labeler

# Numeric, so Kubernetes' runAsNonRoot can check it.
USER 10001:10001
EXPOSE 8080 9090
ENTRYPOINT ["python", "-m", "outcome_labeler"]
