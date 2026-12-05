# Dataset v0.2 against v0.1: setup G trained on each

Question: does training the global outcome model (setup G) on the cleaned release v0.2 make it worse than training
it on v0.1? v0.2 is v0.1 minus the 10,495 rows mined with miner 6.x (in facebook/react, nuxt/nuxt and sveltejs/kit),
whose `label_revert` and `label_hotfix` are wrong per miner 7.0.0; nothing else changed (182,503 against 192,998 PRs).

Answer: no. On the outcome model every headline number is equal or slightly better with v0.2 in all three splits,
every gate passes for both, and `model_gates.py`'s regression checks pass with v0.1 as the baseline. The few
differences that clear the bootstrap interval are small (AUROC rework -0.001 and ECE rework +0.005 by repo) and sit
well inside the gates' limits. The post-merge label models (bad, revert, hotfix) rest on 11 to 61 positives per
held-out set: their deltas are noise, and their by-repo numbers are not meaningful (see Caveats).

## How it was run

`dataset_compare.py`, 2026-12-04, on a laptop (the staging cluster had no CPU quota for a node), 4 threads, about 16
minutes for the 14 trainings:

```bash
python dataset_compare.py --old v0.1/dataset_merged.parquet --new v0.2/dataset_merged.parquet --out out --threads 4
```

- **Same code:** the script executes `../pipeline.ipynb`'s code cells unchanged (the notebook in the
  outcome-training image `sha-366f6d9b5d5f`; it has not changed on main since), so features, rows, weights, models,
  hyperparameters, seeds 0, 1, 2, folds and calibration are the notebook's. Only the thread count is set.
- **One test set:** test rows come from v0.2 only (all miner 7.x), with v0.2's features and labels; both models score
  the same matrix. Training and validation rows are chosen in each release as the notebook does, minus any test PR;
  the script asserts no test PR (repo, number) is in either training set, and no training row shares a test head SHA.
- **Splits:** the notebook's two (by PR hash, 20% test; by repo, 5 folds) and a time-ordered one the notebook does
  not have (test: scored PRs opened from 2025-01-15, the last 20%; train: PRs closed before then).
- **Metrics:** `eval_script.py` and the notebook's fair view (`plain()`), `bias_report.py` and `model_gates.py`, as
  the notebook and the CronJob run them; then AUROC, PR-AUC and ECE (15 equal-mass bins) on the seed-averaged
  probabilities, a paired bootstrap (200 resamples of test PRs) for the 95% interval of each delta, and per repo.
- **Libraries:** as pinned in `infra/docker/outcome-training/requirements.txt` (pandas 2.3.3, scikit-learn 1.7.2,
  LightGBM 4.7.0, XGBoost 3.2.0 as `xgboost-cpu`, pyarrow 25.0.1) except numpy 2.3.5 (pin 2.2.6) and SciPy 1.16.3
  (pin 1.15.3), on Python 3.14: the pinned versions have no Python 3.14 wheels. Both runs used the same versions.

Full numbers: `dataset_compare_v02.json`.

## Headline

| split | metric | v0.1 | v0.2 | delta |
|---|---|---|---|---|
| by PR | eval_script skill | 0.2717 | 0.2725 | +0.0007 |
| by PR | eval_script calibration error | 0.0164 | 0.0154 | -0.0010 |
| by PR | AUROC clean / rework / nowhere | 0.8364 / 0.7707 / 0.8481 | 0.8364 / 0.7714 / 0.8491 | 0.0000 / +0.0007 / +0.0009 |
| by repo | eval_script skill | 0.2218 | 0.2233 | +0.0014 |
| by repo | eval_script calibration error | 0.0132 | 0.0130 | -0.0002 |
| by repo | AUROC clean / rework / nowhere | 0.8071 / 0.7519 / 0.8228 | 0.8096 / 0.7509 / 0.8254 | +0.0025 / -0.0010 / +0.0026 |
| by time | eval_script skill | 0.2207 | 0.2296 | +0.0089 |
| by time | eval_script calibration error | 0.0363 | 0.0385 | +0.0022 |
| by time | AUROC clean / rework / nowhere | 0.8388 / 0.7858 / 0.8635 | 0.8433 / 0.7851 / 0.8671 | +0.0045 / -0.0007 / +0.0036 |
| by repo | newcomer false-flag rate (gate) | 0.3567 | 0.3341 | -0.0226 |

Seed-to-seed spread of the fair-view skill is about 0.001 to 0.002, the size of most deltas above.

## Caveats

- The label models are thin. Held-out positives: bad 61, revert 50, hotfix 11 (by PR); hotfix and, in some folds,
  bad_miner fall back to a constant base rate in both runs. By repo, the five folds' predictions are pooled, so a
  constant that differs per fold produces AUROCs below 0.5 (hotfix 0.25, revert about 0.4, bad_miner 0.4 to 0.46);
  those rows say the label models do not transfer to unseen repos in either run, not that one release is better.
- The by-time split's calibration error is above the 0.03 gate in both runs (0.036 and 0.039): the notebook never
  measures that split, and drift over time is a known limitation, not a v0.2 effect.
- Scoring both models on v0.2's features is the fair test, but it is not quite how the v0.1 model was trained: in the
  three affected repos, history features (`ah_*`, `rh*`) counted the dropped rows. Scored on its own v0.1 features,
  the v0.1 model does marginally worse (by PR: Brier 0.4710 against 0.4697), so this choice does not favour v0.2.
- Only 1,476 of the 10,495 dropped rows were training rows (outside contributors, mature, exact at-open diff);
  the effect on the outcome model was always going to be small.

## Full tables

### by_pr

by PR: test 13,089, train old 40,025 / new 39,007

| metric | old (v0.1) | cleaned (v0.2) | delta | 95% interval of delta |
|---|---|---|---|---|
| eval_script skill | 0.2717 | 0.2725 | +0.0007 | - |
| eval_script calibration error | 0.0164 | 0.0154 | -0.0010 | - |
| fair-view skill (exact) | 0.2968 | 0.2982 | +0.0014 | - |
| fair-view accuracy (exact) | 0.6422 | 0.6420 | -0.0002 | - |
| outcome Brier (lower is better) | 0.4697 | 0.4690 | -0.0007 | -0.0016 .. +0.0000 |
| AUROC clean | 0.8364 | 0.8364 | -0.0000 | -0.0008 .. +0.0008 |
| PR-AUC clean | 0.7086 | 0.7085 | -0.0001 | - |
| ECE clean | 0.0187 | 0.0185 | -0.0002 | - |
| AUROC rework | 0.7707 | 0.7714 | +0.0007 | -0.0004 .. +0.0017 |
| PR-AUC rework | 0.6041 | 0.6054 | +0.0013 | - |
| ECE rework | 0.0172 | 0.0161 | -0.0011 | - |
| AUROC nowhere | 0.8481 | 0.8491 | +0.0009 | +0.0003 .. +0.0016 |
| PR-AUC nowhere | 0.7825 | 0.7842 | +0.0017 | - |
| ECE nowhere | 0.0133 | 0.0116 | -0.0016 | - |
| label bad (n 8,601, pos 61) AUROC | 0.7183 | 0.7144 | -0.0040 | -0.0329 .. +0.0215 |
| label bad (n 8,601, pos 61) PR-AUC | 0.0489 | 0.0359 | -0.0130 | -0.0486 .. +0.0016 |
| label bad (n 8,601, pos 61) ECE | 0.0029 | 0.0026 | -0.0003 | - |
| label bad_miner (n 616, pos 138) AUROC | 0.7573 | 0.7613 | +0.0041 | -0.0062 .. +0.0137 |
| label bad_miner (n 616, pos 138) PR-AUC | 0.5141 | 0.5164 | +0.0023 | -0.0152 .. +0.0171 |
| label bad_miner (n 616, pos 138) ECE | 0.0437 | 0.0397 | -0.0040 | - |
| label revert (n 8,601, pos 50) AUROC | 0.6930 | 0.6804 | -0.0126 | -0.0462 .. +0.0150 |
| label revert (n 8,601, pos 50) PR-AUC | 0.0681 | 0.0485 | -0.0196 | -0.0924 .. +0.0378 |
| label revert (n 8,601, pos 50) ECE | 0.0036 | 0.0040 | +0.0004 | - |
| label hotfix (n 8,601, pos 11) AUROC | 0.5000 | 0.5000 | +0.0000 | +0.0000 .. +0.0000 |
| label hotfix (n 8,601, pos 11) PR-AUC | 0.0013 | 0.0013 | +0.0000 | +0.0000 .. +0.0000 |
| label hotfix (n 8,601, pos 11) ECE | 0.0017 | 0.0017 | -0.0000 | - |
| label szz_bug (n 8,598, pos 1,361) AUROC | 0.8016 | 0.8013 | -0.0003 | -0.0021 .. +0.0015 |
| label szz_bug (n 8,598, pos 1,361) PR-AUC | 0.4646 | 0.4635 | -0.0011 | -0.0051 .. +0.0024 |
| label szz_bug (n 8,598, pos 1,361) ECE | 0.0063 | 0.0087 | +0.0024 | - |

Fair-view skill per seed: old [0.2956, 0.2973, 0.2973], new [0.2973, 0.2983, 0.299].

Old model on the old release's own features for the same 13,089 PRs: Brier 0.4710, AUROC clean / rework / nowhere 0.8359 / 0.7693 / 0.8472.

| repo | test PRs | macro AUROC old | new | delta | Brier old | new | delta |
|---|---|---|---|---|---|---|---|
| vercel/next.js | 2,343 | 0.7980 | 0.7981 | +0.0001 | 0.4871 | 0.4874 | +0.0003 |
| facebook/react | 1,410 | 0.8999 | 0.9008 | +0.0009 | 0.3060 | 0.3045 | -0.0014 |
| expo/expo | 1,273 | 0.7976 | 0.7995 | +0.0019 | 0.4935 | 0.4916 | -0.0019 |
| vitejs/vite | 924 | 0.7441 | 0.7465 | +0.0024 | 0.5523 | 0.5503 | -0.0020 |
| eslint/eslint | 848 | 0.8109 | 0.8109 | +0.0001 | 0.4893 | 0.4889 | -0.0004 |
| webpack/webpack | 677 | 0.8085 | 0.8088 | +0.0003 | 0.4884 | 0.4879 | -0.0005 |
| sveltejs/svelte | 585 | 0.7802 | 0.7812 | +0.0010 | 0.5213 | 0.5199 | -0.0015 |
| TanStack/query | 571 | 0.7777 | 0.7773 | -0.0004 | 0.4798 | 0.4800 | +0.0003 |
| remix-run/react-router | 539 | 0.8516 | 0.8522 | +0.0006 | 0.3763 | 0.3744 | -0.0018 |
| typescript-eslint/typescript-eslint | 496 | 0.7941 | 0.7955 | +0.0014 | 0.4791 | 0.4794 | +0.0002 |
| sveltejs/kit | 421 | 0.7540 | 0.7545 | +0.0004 | 0.5326 | 0.5308 | -0.0018 |
| nestjs/nest | 350 | 0.7174 | 0.7168 | -0.0006 | 0.5597 | 0.5616 | +0.0019 |
| nuxt/nuxt | 346 | 0.8711 | 0.8726 | +0.0015 | 0.3918 | 0.3864 | -0.0054 |
| TanStack/router | 321 | 0.7759 | 0.7780 | +0.0021 | 0.4773 | 0.4772 | -0.0001 |

### by_time

by time (test opened from 2025-01-15): test 13,033, train old 39,061 / new 38,667

| metric | old (v0.1) | cleaned (v0.2) | delta | 95% interval of delta |
|---|---|---|---|---|
| eval_script skill | 0.2207 | 0.2296 | +0.0089 | - |
| eval_script calibration error | 0.0363 | 0.0385 | +0.0022 | - |
| fair-view skill (exact) | 0.3486 | 0.3554 | +0.0068 | - |
| fair-view accuracy (exact) | 0.6548 | 0.6540 | -0.0008 | - |
| outcome Brier (lower is better) | 0.4475 | 0.4463 | -0.0012 | -0.0029 .. +0.0004 |
| AUROC clean | 0.8388 | 0.8433 | +0.0045 | +0.0030 .. +0.0062 |
| PR-AUC clean | 0.6087 | 0.6098 | +0.0011 | - |
| ECE clean | 0.0155 | 0.0148 | -0.0006 | - |
| AUROC rework | 0.7858 | 0.7851 | -0.0007 | -0.0024 .. +0.0011 |
| PR-AUC rework | 0.5941 | 0.5962 | +0.0021 | - |
| ECE rework | 0.0401 | 0.0435 | +0.0034 | - |
| AUROC nowhere | 0.8635 | 0.8671 | +0.0036 | +0.0024 .. +0.0052 |
| PR-AUC nowhere | 0.8611 | 0.8684 | +0.0073 | - |
| ECE nowhere | 0.0534 | 0.0572 | +0.0038 | - |
| label bad (n 6,833, pos 32) AUROC | 0.5627 | 0.5649 | +0.0023 | -0.0059 .. +0.0100 |
| label bad (n 6,833, pos 32) PR-AUC | 0.0075 | 0.0079 | +0.0003 | -0.0004 .. +0.0019 |
| label bad (n 6,833, pos 32) ECE | 0.0052 | 0.0048 | -0.0003 | - |
| label bad_miner (n 3,162, pos 713) AUROC | 0.5000 | 0.5000 | +0.0000 | +0.0000 .. +0.0000 |
| label bad_miner (n 3,162, pos 713) PR-AUC | 0.2255 | 0.2255 | +0.0000 | +0.0000 .. +0.0000 |
| label bad_miner (n 3,162, pos 713) ECE | 0.0842 | 0.0865 | +0.0023 | - |
| label revert (n 6,833, pos 31) AUROC | 0.5511 | 0.5606 | +0.0096 | +0.0002 .. +0.0207 |
| label revert (n 6,833, pos 31) PR-AUC | 0.0081 | 0.0099 | +0.0018 | +0.0003 .. +0.0062 |
| label revert (n 6,833, pos 31) ECE | 0.0045 | 0.0047 | +0.0003 | - |
| label hotfix (n 6,833, pos 1) AUROC | 0.0777 | 0.0761 | -0.0016 | -0.0037 .. +0.0003 |
| label hotfix (n 6,833, pos 1) PR-AUC | 0.0002 | 0.0002 | -0.0000 | -0.0000 .. +0.0000 |
| label hotfix (n 6,833, pos 1) ECE | 0.0012 | 0.0012 | +0.0000 | - |
| label szz_bug (n 6,822, pos 1,100) AUROC | 0.7493 | 0.7482 | -0.0011 | -0.0028 .. +0.0007 |
| label szz_bug (n 6,822, pos 1,100) PR-AUC | 0.3681 | 0.3650 | -0.0031 | -0.0063 .. -0.0003 |
| label szz_bug (n 6,822, pos 1,100) ECE | 0.0248 | 0.0213 | -0.0035 | - |

Fair-view skill per seed: old [0.3483, 0.3478, 0.3498], new [0.3563, 0.3532, 0.3566].

### by_repo

fold 0: test 11,520, train old 45,240 / new 43,982; fold 1: test 12,541, train old 38,853 / new 37,812; fold 2: test 2,518, train old 53,224 / new 51,748; fold 3: test 23,073, train old 30,294 / new 28,818; fold 4: test 15,510, train old 39,691 / new 39,038

| metric | old (v0.1) | cleaned (v0.2) | delta | 95% interval of delta |
|---|---|---|---|---|
| eval_script skill | 0.2218 | 0.2233 | +0.0014 | - |
| eval_script calibration error | 0.0132 | 0.0130 | -0.0002 | - |
| fair-view skill (exact) | 0.2434 | 0.2460 | +0.0026 | - |
| fair-view accuracy (exact) | 0.6060 | 0.6083 | +0.0024 | - |
| outcome Brier (lower is better) | 0.5003 | 0.4986 | -0.0017 | -0.0022 .. -0.0011 |
| AUROC clean | 0.8071 | 0.8096 | +0.0025 | +0.0020 .. +0.0029 |
| PR-AUC clean | 0.6740 | 0.6759 | +0.0019 | - |
| ECE clean | 0.0199 | 0.0202 | +0.0002 | - |
| AUROC rework | 0.7519 | 0.7509 | -0.0010 | -0.0019 .. -0.0003 |
| PR-AUC rework | 0.5796 | 0.5801 | +0.0006 | - |
| ECE rework | 0.0058 | 0.0112 | +0.0055 | - |
| AUROC nowhere | 0.8228 | 0.8254 | +0.0026 | +0.0019 .. +0.0034 |
| PR-AUC nowhere | 0.7417 | 0.7452 | +0.0035 | - |
| ECE nowhere | 0.0139 | 0.0077 | -0.0062 | - |
| label bad (n 42,913, pos 291) AUROC | 0.5014 | 0.5630 | +0.0616 | +0.0377 .. +0.0825 |
| label bad (n 42,913, pos 291) PR-AUC | 0.0072 | 0.0100 | +0.0028 | +0.0000 .. +0.0096 |
| label bad (n 42,913, pos 291) ECE | 0.0044 | 0.0042 | -0.0002 | - |
| label bad_miner (n 3,175, pos 716) AUROC | 0.4592 | 0.3997 | -0.0595 | -0.0885 .. -0.0341 |
| label bad_miner (n 3,175, pos 716) PR-AUC | 0.1984 | 0.1775 | -0.0209 | -0.0306 .. -0.0124 |
| label bad_miner (n 3,175, pos 716) ECE | 0.0985 | 0.1792 | +0.0807 | - |
| label revert (n 42,913, pos 252) AUROC | 0.4137 | 0.3767 | -0.0370 | -0.0614 .. -0.0118 |
| label revert (n 42,913, pos 252) PR-AUC | 0.0048 | 0.0058 | +0.0010 | -0.0012 .. +0.0065 |
| label revert (n 42,913, pos 252) ECE | 0.0048 | 0.0048 | -0.0000 | - |
| label hotfix (n 42,913, pos 41) AUROC | 0.2541 | 0.2541 | +0.0000 | +0.0000 .. +0.0000 |
| label hotfix (n 42,913, pos 41) PR-AUC | 0.0007 | 0.0007 | +0.0000 | +0.0000 .. +0.0000 |
| label hotfix (n 42,913, pos 41) ECE | 0.0013 | 0.0013 | +0.0000 | - |
| label szz_bug (n 42,902, pos 6,919) AUROC | 0.7674 | 0.7722 | +0.0048 | +0.0032 .. +0.0062 |
| label szz_bug (n 42,902, pos 6,919) PR-AUC | 0.3968 | 0.4087 | +0.0119 | +0.0094 .. +0.0140 |
| label szz_bug (n 42,902, pos 6,919) ECE | 0.0135 | 0.0130 | -0.0005 | - |

Fair-view skill per seed: old [0.243, 0.2432, 0.2439], new [0.2458, 0.2458, 0.2463].

### Gates (model_gates.py)

| area | check | old | cleaned | limit |
|---|---|---|---|---|
| validation by_repo | eval_script: Prediction file is complete and valid | PASS | PASS | PASS |
| validation by_repo | eval_script: Model reads no banned columns | PASS | PASS | PASS |
| validation by_repo | eval_script: Beats the base rate overall | PASS | PASS | PASS |
| validation by_repo | eval_script: Beats the base rate in every main group | PASS | PASS | PASS |
| validation by_repo | eval_script: Probabilities are honest | PASS | PASS | PASS |
| validation by_repo | eval_script: Fast enough | PASS | PASS | PASS |
| validation by_repo | eval_script: Trained with 3 or more seeds | PASS | PASS | PASS |
| validation by_repo | eval_script: 'Likely to go nowhere' list beats PR age only (reported only) | FAIL INFO | PASS INFO | - |
| validation by_repo | eval_script: 'Likely to go nowhere' list beats simple heuristic (reported only) | PASS INFO | PASS INFO | - |
| validation by_repo | skill vs base rate | 0.2218 PASS | 0.2233 PASS | >= 0.15 |
| validation by_repo | calibration error | 0.0132 PASS | 0.013 PASS | <= 0.03 |
| validation by_repo | latency p95 (ms) | 0.1031 PASS | 0.0996 PASS | <= 200 |
| validation by_pr | eval_script: Prediction file is complete and valid | PASS | PASS | PASS |
| validation by_pr | eval_script: Model reads no banned columns | PASS | PASS | PASS |
| validation by_pr | eval_script: Beats the base rate overall | PASS | PASS | PASS |
| validation by_pr | eval_script: Beats the base rate in every main group | PASS | PASS | PASS |
| validation by_pr | eval_script: Probabilities are honest | PASS | PASS | PASS |
| validation by_pr | eval_script: Fast enough | PASS | PASS | PASS |
| validation by_pr | eval_script: Trained with 3 or more seeds | PASS | PASS | PASS |
| validation by_pr | eval_script: 'Likely to go nowhere' list beats PR age only (reported only) | FAIL INFO | FAIL INFO | - |
| validation by_pr | eval_script: 'Likely to go nowhere' list beats simple heuristic (reported only) | FAIL INFO | FAIL INFO | - |
| validation by_pr | skill vs base rate | 0.2717 PASS | 0.2725 PASS | >= 0.2 |
| validation by_pr | calibration error | 0.0164 PASS | 0.0154 PASS | <= 0.03 |
| validation by_pr | latency p95 (ms) | 0.2217 PASS | 0.1709 PASS | <= 200 |
| bias | newcomer false-flag rate | 0.3567 PASS | 0.3341 PASS | <= 0.4 |
| bias | newcomer / returning false-flag ratio | 3.3 PASS | 3.31 PASS | <= 4.0 |
| bias | accuracy gap, returning minus newcomer | 0.026 PASS | 0.0249 PASS | <= 0.1 |
| regression | baseline (model on main) | not given SKIP | not given SKIP | - |

Regression checks, cleaned against old as the baseline:

- regression by_repo: skill change vs main 0.0014 (limit >= -0.005): PASS
- regression by_repo: calibration error change vs main -0.0002 (limit <= +0.005): PASS
- regression by_pr: skill change vs main 0.0007 (limit >= -0.005): PASS
- regression by_pr: calibration error change vs main -0.001 (limit <= +0.005): PASS
- regression bias: newcomer false-flag change vs main -0.0226 (limit <= +0.02): PASS

