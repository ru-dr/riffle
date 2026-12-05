#!/usr/bin/env bash
# A throwaway Postgres for `make test`, like CI's postgres service: the Postgres tests drop and recreate the public
# schema, so they never run against the `make up` database. Bound to 127.0.0.1:${TEST_POSTGRES_PORT:-55432}.
#
#   infra/docker/local/testdb.sh start   # prints nothing; ready when it returns
#   infra/docker/local/testdb.sh stop
set -euo pipefail
NAME=riffle-test-postgres
PORT="${TEST_POSTGRES_PORT:-55432}"

case "${1:-}" in
  start)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    docker run -d --rm --name "$NAME" -e POSTGRES_PASSWORD=pw -p "127.0.0.1:$PORT:5432" \
      postgres:17.12-alpine >/dev/null
    for _ in $(seq 1 60); do
      # pg_isready alone answers during the image's first-start restart; a query does not.
      if docker exec "$NAME" psql -U postgres -h 127.0.0.1 -tAc 'SELECT 1' >/dev/null 2>&1; then exit 0; fi
      sleep 1
    done
    echo "test Postgres did not start; docker logs $NAME" >&2
    exit 1
    ;;
  stop)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    ;;
  *)
    echo "usage: $0 start|stop" >&2
    exit 2
    ;;
esac
