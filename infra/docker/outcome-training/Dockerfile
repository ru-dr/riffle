# Outcome model training (setup G). Build from the repo root:
#   docker build -f infra/docker/outcome-training/Dockerfile -t riffle-outcome-training .
# Run: docker run --rm -v <data>:/data:ro -v <out>:/out -e RIFFLE_DATA=/data/dataset_merged.parquet riffle-outcome-training
FROM python:3.12-slim-bookworm

# LightGBM needs the OpenMP runtime.
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 && rm -rf /var/lib/apt/lists/*

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 MPLBACKEND=Agg

COPY infra/docker/outcome-training/requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt \
    && python -m ipykernel install --name riffle --display-name "riffle"

WORKDIR /riffle
COPY pipelines/training/outcome_features.py pipelines/training/outcome_features.py
COPY pipelines/training/lifecycle.py pipelines/training/lifecycle.py
COPY pipelines/training/outcome pipelines/training/outcome
COPY pipelines/evaluation/eval_script.py pipelines/evaluation/eval_script.py
COPY infra/docker/outcome-training/run.sh /usr/local/bin/run-outcome-training
# Strip CRLF from Windows checkouts.
RUN sed -i 's/\r$//' /usr/local/bin/run-outcome-training && chmod +x /usr/local/bin/run-outcome-training

WORKDIR /riffle/pipelines/training/outcome
ENTRYPOINT ["run-outcome-training"]
