# training

Shared training code for the outcome model.

| File | What it is |
|---|---|
| `outcome_features.py` | Point-in-time features for the at-open outcome model. Shared with `services/scorer` and `services/trainer`; the scorer and training images copy it |
| `lifecycle.py` | Model lifecycle settings and arithmetic (PSI, calibration error, skill, health/retrain/rollback decisions), shared by `outcome/health.py`, `outcome/promote.py` and the trainer |
| `frames.py` | Loads the miner's three tables and joins them into training frames (used by `pipelines/evaluation/eval_script.py`) |
| `score_log.py` | Reads a tenant's encrypted score log (what the scorer saw, per delivery) back into a frame and joins it to training rows, point-in-time |
| `outcome/` | The global outcome model: training notebook, gates, registration, promotion and daily health |

```python
import frames
t = frames.load_tables("dataset_merged.parquet")   # finds _snapshots and _commit_features next to it
f = frames.build_frames(t, by="pr", test_frac=0.2)
f.inputs(f.outcome_train)                          # the columns a model may read
```

## Tests

```bash
pip install pytest jsonschema pandas pyarrow cryptography
python -m pytest pipelines/training/tests -q   # HEALTH_TEST_DATABASE_URL also runs the Postgres tests
```
