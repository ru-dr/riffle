"""riffle trainer: trains the outcome model on the latest PRs and registers a version."""
import os
import sys

__version__ = "1.0.0"

# Training and serving must share outcome_features and riffle_scorer: found next to this package or in the checkout.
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
