Riffle does not wait for a repository to accumulate history before it can
rank. One global model serves every repository from its first pull request,
and a repository earns its own model as outcomes arrive.

## What it predicts

When a pull request opens, the model (called setup G) predicts how it will
end:

| Outcome | Meaning |
| --- | --- |
| Lands clean | Merged without rework |
| Lands after rework | Merged after changes under review |
| Goes nowhere | Closed without merging, or abandoned |

It also predicts why a pull request goes nowhere, and the post-merge labels
(revert, CI failure, hotfix). The rank is built from these probabilities
according to the repository's ranking mode, then cut into
[rank bands](/docs/concepts/rank-bands). What each label means, and when an
outcome is old enough to learn from, is on
[Labels and maturity](/docs/concepts/labels).

The model is a blend of LightGBM, XGBoost and logistic regression,
recalibrated and averaged over three seeds. It trains on CPU in about 30
minutes on 16 cores, from `pipelines/training/outcome/pipeline.ipynb`, and
every input is computed point-in-time: a pull request only sees what existed
when it opened.

## Two levels

| Model | Name in the registry | Serves |
| --- | --- | --- |
| Global | `riffle-outcome-setup-g@champion` | Every repository from day one, and every repository on the free plan |
| A repository's own | `riffle-outcome-<owner>-<repo>@champion` | That repository, on the pro plan, once one is registered and promoted |

A repository's own model is not fitted from nothing: most repositories have
too few pull requests for that. The trainer takes the global champion,
continues it for 200 more boosting rounds (by default) on that repository's latest
pull requests, refits its calibration on the repository's held-out rows, and
keeps the champion's calibration or reason model wherever the repository is
too small to improve them. It must beat the global model on the same rows
before it serves. How versions are promoted, watched and rolled back is on
[Model lifecycle](/docs/architecture/model-lifecycle).

## Version pinning

A score records exactly what produced it in `model_version`. The scorer
checks the registry every minute and swaps a new champion in whole, so a
request never mixes a new model with an old one, and a row mined by a
different major miner version than the model's is refused rather than
scored.

## Before training: the gates

A newly trained global model is registered only if it passes
`model_gates.py`: validation, bias across slices of pull requests, and no
regression against the evaluation reports on `main`. CI runs the same gates
on every change to the training code.

## Training data

The global model trains on the public data release mined by the
[repo miner](/docs/architecture/repo-miner) from open-source repositories.
The current release is **dataset-v0.2**: 182,503 pull requests (one row per
closed pull request). It is v0.1 (192,998 pull requests from 23 repositories
in one domain, `web-ts`) with the 10,495 rows mined by miner 6.x dropped,
because their revert and hotfix labels were wrong. Trained on each and
measured on the same test set, v0.2 is not worse
(`pipelines/training/outcome/experiments/dataset_compare_v02.md` on the dev
branch, split by repository):

| Measure | v0.1 | v0.2 |
| --- | ---: | ---: |
| Skill, repositories never seen in training | 0.2218 | 0.2233 |
| Calibration error | 0.0132 | 0.0130 |
| False-flag rate for newcomers | 0.357 | 0.334 |

Lower is better for the last two. The candidate corpus for the next release,
100 repositories, is on
[Dataset plan: 100 repositories](/docs/reference/dataset-plan).
