"""
claims.py - which retrain_requests rows a run may claim (ADR 0043). Shared by retrain.py, which claims them, and
dispatch.py, which only checks whether any exist (ADR 0045); kept apart so the dispatcher does not import the
training code.
"""

# Longer than the CronJobs' activeDeadlineSeconds (4 h): a request still running after this lost its pod.
STALE_HOURS = 5

# A request that is pending, or running for longer than STALE_HOURS; takes STALE_HOURS as its one parameter.
CLAIMABLE = "(status = 'pending' OR (status = 'running' AND started_at < now() - make_interval(hours => %s)))"
