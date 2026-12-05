"""Which retrain_requests rows a run may claim; kept apart so the dispatcher does not import the training code."""

# Longer than the CronJobs' activeDeadlineSeconds (4 h): a request still running after this lost its pod.
STALE_HOURS = 5

# Takes STALE_HOURS as its one parameter.
CLAIMABLE = "(status = 'pending' OR (status = 'running' AND started_at < now() - make_interval(hours => %s)))"
