"""The outcome model library the trainer imports: bundle loading (bundle.py) and champion resolution (registry.py)."""
import os
import sys

__version__ = "1.0.0"

# In a checkout, outcome_features.py lives in pipelines/training/.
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
