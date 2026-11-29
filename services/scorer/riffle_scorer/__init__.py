"""riffle_scorer: the at-open outcome model library (ADR 0023) the trainer builds on: bundle loading and scoring
(bundle.py) and champion resolution (registry.py). Not the deployed scorer, which is services/scorer/scorer/."""
import os
import sys

__version__ = "1.0.0"

# outcome_features.py is the feature code shared with training. The image copies it next to this package; a
# checkout has it in pipelines/training/, so add that when it is not already importable.
if "outcome_features" not in sys.modules:
    try:
        import outcome_features  # noqa: F401
    except ModuleNotFoundError:
        here = os.path.dirname(os.path.abspath(__file__))
        for candidate in (os.path.dirname(here),
                          os.path.join(here, "..", "..", "..", "pipelines", "training")):
            candidate = os.path.normpath(candidate)
            if os.path.isfile(os.path.join(candidate, "outcome_features.py")) and candidate not in sys.path:
                sys.path.insert(0, candidate)
                break
