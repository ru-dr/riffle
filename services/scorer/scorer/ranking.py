"""From the model's probabilities to the queue's order (rank_score) and band (percentile of recent scores)."""
from __future__ import annotations

from typing import Sequence

RANK_MODE = "merge_first"
REWORK_WEIGHT = 0.6
SENIOR_RECOMMENDED_TOP_FRACTION = 0.05     # org_config rank_bands.percentile defaults
REVIEW_FIRST_TOP_FRACTION = 0.2
MIN_SCORES_FOR_BANDS = 20                  # org_config rank_bands.min_scored_prs default
RECENT_DAYS = 90
RECENT_LIMIT = 1000


def clip(x: float) -> float:
    return min(1.0, max(0.0, x))


def rank_score(p_lands_clean: float, p_lands_after_rework: float) -> float:
    """merge_first"""
    return clip(p_lands_clean + REWORK_WEIGHT * p_lands_after_rework)


def rank(mode: str, p_lands_clean: float, p_lands_after_rework: float,
         p_label_bad: float | None = None) -> tuple[float, str]:
    """(rank_score, the mode that made it). risk_first without p_label_bad falls back to merge_first."""
    if mode == "risk_first" and p_label_bad is not None:
        return clip(clip(p_lands_clean + p_lands_after_rework) * p_label_bad), "risk_first"
    return rank_score(p_lands_clean, p_lands_after_rework), "merge_first"


def band(score: float, recent: Sequence[float],
         senior_top: float = SENIOR_RECOMMENDED_TOP_FRACTION, review_top: float = REVIEW_FIRST_TOP_FRACTION,
         min_scores: int = MIN_SCORES_FOR_BANDS) -> str:
    """The band of `score` among the repo's recent rank scores (other PRs, latest score of each)."""
    if len(recent) < min_scores or not recent:
        return "standard"
    above = sum(1 for r in recent if r > score) / len(recent)
    if above < senior_top:
        return "senior_recommended"
    if above < review_top:
        return "review_first"
    return "standard"
