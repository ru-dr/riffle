# Build from the repo root: docker build -f services/scorelog-writer/Dockerfile -t riffle-scorelog-writer .
FROM python:3.12-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1 HOME=/tmp \
    PYTHONPATH=/app CONTRACTS_DIR=/app/contracts

COPY services/scorelog-writer/requirements.txt /tmp/requirements.txt
RUN pip install -r /tmp/requirements.txt && rm /tmp/requirements.txt

WORKDIR /app
COPY contracts/score_log.schema.json contracts/
COPY contracts/flatten.py flatten.py
COPY services/scorelog-writer/scorelog_writer scorelog_writer

# Numeric, so runAsNonRoot can check it.
USER 10001:10001
EXPOSE 8080 9090
ENTRYPOINT ["python", "-m", "scorelog_writer"]
