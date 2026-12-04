# app-github: shows each PR's review-queue band as a neutral check run (ADR 0020). Build from the repo root, for
# the contract it checks messages against:
#
#   docker build -f services/app-github/Dockerfile -t riffle-app-github .
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HOME=/tmp \
    PYTHONPATH=/app CONTRACTS_DIR=/app/contracts

COPY services/app-github/requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt && rm /tmp/requirements.txt

WORKDIR /app
COPY contracts/score_result.schema.json contracts/
COPY services/app-github/app_github app_github

# Numeric, so Kubernetes' runAsNonRoot can check it.
USER 10001:10001
EXPOSE 8080 9090
ENTRYPOINT ["python", "-m", "app_github"]
