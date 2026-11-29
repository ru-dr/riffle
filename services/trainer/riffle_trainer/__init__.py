"""riffle trainer: trains setup G on the latest PRs and registers a version (ADR 0023)."""
import os
import sys

__version__ = "1.0.0"

# The trainer shares two things with what already exists: outcome_features.py (the feature code training and
# serving must agree on) and riffle_scorer.bundle (the encoder, the calibration and the blend, so a saved bundle
# is loaded back by the same code that serves it). The image copies both next to this package; a checkout has
# them in pipelines/training/ and services/scorer/.
_here = os.path.dirname(os.path.abspath(__file__))
_repo = os.path.normpath(os.path.join(_here, "..", "..", ".."))
for _name, _candidates in (("outcome_features", (os.path.dirname(_here),
                                                 os.path.join(_repo, "pipelines", "training"))),
                           ("riffle_scorer", (os.path.dirname(_here),
                                              os.path.join(_repo, "services", "scorer")))):
    try:
        __import__(_name)
    except ModuleNotFoundError:
        for _c in _candidates:
            _c = os.path.normpath(_c)
            if os.path.exists(os.path.join(_c, _name)) or os.path.isfile(os.path.join(_c, f"{_name}.py")):
                if _c not in sys.path:
                    sys.path.insert(0, _c)
                break
