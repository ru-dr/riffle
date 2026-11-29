"""
features.py - request rows -> the model matrix.

The rows a caller posts are mined feature rows: the miner's columns for one PR as it opened. They run through the
same `outcome_features.build_features` the training notebook uses, so the consolidated columns (c_*) and the blank
rules are identical.

The one difference is history. `build_features` rebuilds the 23 `ah_*`/`rh*` columns from whatever table it is
given, and a request holds one PR, not the repo's past, so it would rebuild them as "this author and repo have no
history" - which is a real value the model acts on. The caller therefore sends them (ADR 0024's score log records
the same vector), and this module puts them back after the shared code has run. A row missing one the model reads
is refused rather than scored on silent zeros.

What a request must carry is therefore the model's own feature list minus the columns built here, plus the three
identifiers: `required_fields` is that list, and `GET /features` hands it to the caller. A key whose value is null
is fine - the miner leaves real blanks and the model was trained with them - but a key that is absent is treated
as a caller mistake, not as an unknown value.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

import outcome_features as OF

HISTORY_PREFIXES = ("ah_", "rh90", "rh_open", "rh30", "rh180")
#: Built here from the miner's columns, so a request never sends them.
DERIVED = ("c_exp_zero", "c_exp_specialisation", "c_churn", "c_delete_share", "c_files_per_dir", "c_llm_ran",
           "c_llm_flags")
#: Needed to identify the PR and place it in time.
IDENTIFIERS = ("repo", "pr_number", "created_at")
#: Read by build_features when present, but a PR that has just opened need not have them.
OPTIONAL = ("outcome_3class", "closed_at", "observed_through", "author_email", "author_is_bot",
            "author_confirmed_maintainer", "head_sha")


def history_columns(features) -> tuple:
    """The history features of a model: the author's and the repo's earlier PRs, which the caller supplies."""
    return tuple(c for c in features if c.startswith(HISTORY_PREFIXES))


def required_fields(features) -> tuple:
    """Exactly what a request row must carry: the identifiers, then every model feature this service does not
    build itself. GET /features returns this list for the model that serves a repo."""
    return IDENTIFIERS + tuple(c for c in features if c not in DERIVED)


def missing_fields(row: dict, features, allow_partial: bool = False) -> list:
    """What a row lacks. A value may be null - the miner leaves real blanks, and the model was trained with them -
    but the key must be there, so a caller that forgot a column is told instead of having it read as unknown.
    With allow_partial only the identifiers and the history are required (for demos and debugging)."""
    needed = history_columns(features) if allow_partial else required_fields(features)
    out = [c for c in IDENTIFIERS if row.get(c) in (None, "")]
    out += [c for c in needed if c not in IDENTIFIERS and c not in row]
    return out


def build(rows: list[dict], features) -> pd.DataFrame:
    """Request rows -> a frame with every model feature, history taken from the rows themselves."""
    raw = pd.DataFrame(rows)
    for c in OPTIONAL:
        if c not in raw:
            raw[c] = np.nan
    hist = history_columns(features)
    given = {c: pd.to_numeric(raw[c], errors="coerce") if c in raw else pd.Series(np.nan, index=raw.index)
             for c in hist}
    d = OF.build_features(raw)
    for c, v in given.items():                  # the caller's history, not the one rebuilt from a single row
        d[c] = v.to_numpy(float)
    return d
