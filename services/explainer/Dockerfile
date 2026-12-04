# explainer: the optional AI summary of a score's reasons (ADR 0034). Self-contained, built from its own folder:
#
#   docker build -t riffle-explainer services/explainer
#
# Off unless LLM_ENABLED=true and ANTHROPIC_API_KEY is set (README.md).
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HOME=/tmp PYTHONPATH=/app

COPY requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt && rm /tmp/requirements.txt

WORKDIR /app
COPY explainer explainer

# Numeric, so Kubernetes' runAsNonRoot can check it.
USER 10001:10001
EXPOSE 8080 9090
ENTRYPOINT ["python", "-m", "explainer"]
