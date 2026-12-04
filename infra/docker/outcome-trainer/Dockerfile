# The outcome model's trainer service: POST /train trains setup G on the latest N PRs from Postgres and registers
# a version in MLflow. Build from the repo root:
#
#   docker build -f infra/docker/outcome-trainer/Dockerfile -t riffle-trainer .
#
#   docker run --rm -p 8081:8081 -v riffle-trainer-work:/var/lib/riffle/trainer \
#     -e RIFFLE_DB_DSN=postgresql://riffle:***@postgres:5432/riffle \
#     -e MLFLOW_TRACKING_URI=http://mlflow:5000 riffle-trainer
#
#   curl -XPOST localhost:8081/train -H 'content-type: application/json' \
#        -d '{"scope":"repo","repo":"acme-corp/payments","tenant_id":"48213","rows":20000}'
#
# Settings (services/trainer/README.md): RIFFLE_DB_DSN, RIFFLE_DB_TABLE, RIFFLE_DB_BATCH, RIFFLE_DB_RETRIES,
# RIFFLE_HISTORY_DAYS, RIFFLE_MIN_TRAIN_PRS, MLFLOW_TRACKING_URI, MLFLOW_EXPERIMENT, RIFFLE_MODEL_TEMPLATE,
# RIFFLE_GLOBAL_MODEL, RIFFLE_WORK_DIR, RIFFLE_THREADS, RIFFLE_TENANT_ROUNDS, RIFFLE_TENANT_LEARNING_RATE.
FROM python:3.12-slim-bookworm

# LightGBM needs the OpenMP runtime.
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 && rm -rf /var/lib/apt/lists/*

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 MPLBACKEND=Agg \
    RIFFLE_WORK_DIR=/var/lib/riffle/trainer \
    RIFFLE_DB_TABLE=mined_prs \
    RIFFLE_GLOBAL_MODEL=riffle-outcome-setup-g \
    RIFFLE_MODEL_TEMPLATE=riffle-outcome-{owner}-{repo}

COPY services/trainer/requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt

WORKDIR /app
# Three pieces, none of them copied twice: the feature code training and serving share, the scorer's bundle
# module (the encoder, the calibration and the blend, so what is fitted here is what the scorer loads), and the
# trainer itself.
COPY pipelines/training/outcome_features.py /app/outcome_features.py
COPY pipelines/training/lifecycle.py /app/lifecycle.py
COPY services/scorer/riffle_scorer /app/riffle_scorer
COPY services/trainer/riffle_trainer /app/riffle_trainer

# A job writes bundles here before they go to the registry; nothing else is written.
RUN useradd --system --uid 10002 riffle \
    && mkdir -p "$RIFFLE_WORK_DIR" && chown -R riffle:riffle "$RIFFLE_WORK_DIR" /app
USER riffle

EXPOSE 8081
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8081/health', timeout=4).status == 200 else 1)"

# One worker: a run uses every core it can, and two runs would only slow each other down.
CMD ["uvicorn", "riffle_trainer.api:app", "--host", "0.0.0.0", "--port", "8081", "--workers", "1"]
