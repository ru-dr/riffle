# The outcome model's inference service: POST /inference, model pulled from the MLflow registry. Build from the
# repo root:
#
#   docker build -f infra/docker/outcome-inference/Dockerfile -t riffle-scorer .
#
# Run against a registry, with a volume so a restart does not download the model again:
#
#   docker run --rm -p 8080:8080 -v riffle-models:/var/cache/riffle/models \
#     -e MLFLOW_TRACKING_URI=http://mlflow:5000 riffle-scorer
#
# Settings (services/scorer/README.md): MLFLOW_TRACKING_URI, RIFFLE_MODEL_TEMPLATE, RIFFLE_GLOBAL_MODEL,
# RIFFLE_MODEL_ALIAS, RIFFLE_MODEL_CACHE, RIFFLE_BUNDLE, RIFFLE_CHAMPION_TTL, RIFFLE_WORKERS.
FROM python:3.12-slim-bookworm

# LightGBM needs the OpenMP runtime.
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 && rm -rf /var/lib/apt/lists/*

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 \
    RIFFLE_MODEL_CACHE=/var/cache/riffle/models \
    RIFFLE_GLOBAL_MODEL=riffle-outcome-setup-g \
    RIFFLE_MODEL_TEMPLATE=riffle-outcome-{owner}-{repo} \
    RIFFLE_MODEL_ALIAS=champion \
    RIFFLE_WORKERS=2

COPY services/scorer/requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt

WORKDIR /app
# outcome_features.py is the feature code shared with training: the service must build features exactly as the
# model was trained, so it is copied, not reimplemented.
COPY pipelines/training/outcome_features.py /app/outcome_features.py
COPY services/scorer/riffle_scorer /app/riffle_scorer

# Nothing is written outside the model cache, so the service runs as a plain user.
RUN useradd --system --uid 10001 riffle \
    && mkdir -p "$RIFFLE_MODEL_CACHE" && chown -R riffle:riffle "$RIFFLE_MODEL_CACHE" /app
USER riffle

EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4).status == 200 else 1)"

CMD ["sh", "-c", "exec uvicorn riffle_scorer.api:app --host 0.0.0.0 --port 8080 --workers ${RIFFLE_WORKERS}"]
