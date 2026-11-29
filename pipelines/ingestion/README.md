# ingestion

Download and normalise the source datasets into one schema the feature
extractor can read: the repo miner's own rows (`repo_miner/`, the primary
training data), On the Shoulders of Giants, ApacheJIT, plus live labels from
merge, revert, and follow-up-fix history on connected repos. AIDev is not
ingested (ADR 0009): its feature catalog defined the merge-outcome labels, which
the miner produces from scratch (`repo_miner/features/merge_signals.py`).

Normalisation belongs here so training and serving never disagree about what
a field means.

Raw files are DVC-tracked, not committed.
