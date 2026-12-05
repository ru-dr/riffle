"""Optional error tracking with the Sentry SDK (Sentry, or a self-hosted GlitchTip/Sentry).

Off unless SENTRY_DSN is set; only then is sentry_sdk imported, so nothing changes when it is unset.
Nothing from a PR leaves the installation: no request bodies, no local variables, no breadcrumbs, no extras,
no user data and no tracing. An event carries the exception, its stack (code locations only) and the log message.
"""
from __future__ import annotations

import os


def scrub(event, _hint=None):
    """Drops everything that could hold PR content before an event is sent."""
    for key in ("request", "extra", "user", "breadcrumbs"):
        event.pop(key, None)
    for exc in (event.get("exception") or {}).get("values") or []:
        for frame in (exc.get("stacktrace") or {}).get("frames") or []:
            frame.pop("vars", None)
    for thread in (event.get("threads") or {}).get("values") or []:
        for frame in (thread.get("stacktrace") or {}).get("frames") or []:
            frame.pop("vars", None)
    return event


def init(env=None) -> bool:
    """Starts error tracking when SENTRY_DSN is set; returns whether it did."""
    env = os.environ if env is None else env
    dsn = (env.get("SENTRY_DSN") or "").strip()
    if not dsn:
        return False
    import sentry_sdk

    sentry_sdk.init(
        dsn=dsn,
        environment=env.get("SENTRY_ENVIRONMENT") or None,
        release=env.get("RIFFLE_RELEASE") or env.get("IMAGE_TAG") or None,
        traces_sample_rate=0,
        send_default_pii=False,
        include_local_variables=False,
        max_request_body_size="never",
        max_breadcrumbs=0,
        before_send=scrub,
    )
    return True
