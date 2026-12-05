# fixtures

Sample GitHub webhook payloads, a PrFeatures message, example `riffle.yml` files and the seed tenant, so the
pipeline and the dashboard can be exercised without GitHub.

```bash
make seed                                                        # load the fixture tenant (infra/docker/local/seed.py)
make replay                                                      # pr_features/pull_request.opened.json to the scorer
make replay FIXTURE=fixtures/webhooks/pull_request.opened.json   # a signed webhook to intake
```

| Folder | |
| --- | --- |
| [`webhooks`](webhooks) | GitHub's payloads for the fixture installation `48213` (`acme-corp`) |
| `pr_features` | A `PrFeatures` message: what the pr-miner publishes and the scorer reads. `make seed` also copies its row into `mined_prs` |
| `config` | Example `riffle.yml` files; `make seed` stores `org.riffle.yml` as the tenant's settings |

Fixtures must validate against `contracts/`. A fixture that drifts from a
schema hides the break it was meant to catch.
