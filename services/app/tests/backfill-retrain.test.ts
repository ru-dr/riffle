// History backfill progress on the Repositories page (ADR 0040) and "Retrain now" on the Model section
// (ADR 0043): what each state says, when the button works, and how a finished request becomes the last retrain.
// The database side is in postgres.test.ts.
import { describe, expect, test } from "bun:test";
import { backfillLabel, shortError, type RepoBackfill } from "../lib/backfill";
import { nextRetrain, MODEL_DEFAULTS, retrainCell, RETRAIN_DAILY_LIMIT, type RepoModelStatus, type RetrainRequest } from "../lib/model-settings";
import { withManualRetrains } from "../lib/model-status";

const NOW = new Date("2026-12-04T12:00:00Z");
const bf = (over: Partial<RepoBackfill>): RepoBackfill => ({
  full_name: "acme/web",
  status: "pending",
  requested_at: new Date("2026-12-04T11:00:00Z"),
  not_before: new Date("2026-12-04T11:00:00Z"),
  started_at: null,
  finished_at: null,
  attempts: 0,
  rows_written: null,
  rescored: null,
  error: null,
  ...over,
});

describe("backfill labels", () => {
  test("pending, then a retry with its error and the next try", () => {
    expect(backfillLabel(bf({}), NOW)).toMatchObject({ text: "History backfill: queued", tone: "progress" });
    const retry = backfillLabel(
      bf({ attempts: 1, error: "GitHubError: 502 bad gateway\ntraceback...", not_before: new Date("2026-12-04T12:30:00Z") }),
      NOW,
    );
    expect(retry.text).toBe("History backfill: retrying");
    expect(retry.detail).toContain("Attempt 1 failed: GitHubError: 502 bad gateway");
    expect(retry.detail).not.toContain("traceback");
    expect(retry.detail).toContain("2026-12-04 12:30 UTC");
  });

  test("running dates from its start", () => {
    const started = new Date("2026-12-04T11:30:00Z");
    expect(backfillLabel(bf({ status: "running", started_at: started }), NOW)).toMatchObject({ tone: "progress", at: started });
  });

  test("done shows the counts; 0 is a count, null is left out", () => {
    const done = bf({ status: "done", finished_at: NOW, rows_written: 1234, rescored: 0 });
    expect(backfillLabel(done, NOW).text).toBe("History backfilled: 1,234 PRs of history, 0 open rescored");
    expect(backfillLabel(bf({ status: "done", rows_written: 1, rescored: null }), NOW).text).toBe("History backfilled: 1 PR of history");
    expect(backfillLabel(bf({ status: "done" }), NOW).text).toBe("History backfilled");
  });

  test("failed shows a short error", () => {
    const l = backfillLabel(bf({ status: "failed", finished_at: NOW, error: "GitHubError: 404 Not Found" }), NOW);
    expect(l).toMatchObject({ text: "History backfill failed", tone: "alert" });
    expect(l.detail.startsWith("GitHubError: 404 Not Found")).toBe(true);
    expect(backfillLabel(bf({ status: "failed" }), NOW).detail).toContain("No error was recorded");
    expect(shortError("x".repeat(300))!.length).toBe(140);
    expect(shortError(null)).toBeNull();
  });
});

const req = (over: Partial<RetrainRequest>): RetrainRequest => ({
  repo: "acme/web",
  status: "pending",
  requested_by: "octocat",
  requested_at: "2026-12-04T11:00:00.000Z",
  handled_at: null,
  registered_version: null,
  error: null,
  ...over,
});
const room = { last_day: 0, limit: RETRAIN_DAILY_LIMIT };
const pro = { admin: true, repoModels: true };

describe("the Retrain now cell", () => {
  test("an admin on Pro with nothing open may press it", () => {
    expect(retrainCell(undefined, room, pro)).toEqual({ text: null, tone: "quiet", can: true, why: undefined });
    expect(retrainCell(req({ status: "done", registered_version: "8", handled_at: NOW.toISOString() }), room, pro)).toMatchObject({
      text: "trained v8",
      can: true,
    });
  });

  test("not on Free, not for a non-admin, not twice, not past the daily limit", () => {
    expect(retrainCell(undefined, room, { admin: true, repoModels: false })).toMatchObject({ can: false, why: expect.stringContaining("Pro") });
    expect(retrainCell(undefined, room, { admin: false, repoModels: true })).toMatchObject({ can: false, why: expect.stringContaining("admin") });
    expect(retrainCell(req({}), room, pro)).toMatchObject({ text: "requested", can: false });
    expect(retrainCell(req({ status: "running" }), room, pro)).toMatchObject({ text: "training", can: false });
    expect(retrainCell(undefined, { last_day: RETRAIN_DAILY_LIMIT, limit: RETRAIN_DAILY_LIMIT }, pro)).toMatchObject({ can: false });
  });

  test("failed and refused say why, briefly", () => {
    expect(retrainCell(req({ status: "failed", error: "RuntimeError: too few rows\n  at ..." }), room, pro)).toMatchObject({
      text: "failed",
      tone: "alert",
      detail: "RuntimeError: too few rows",
      can: true,
    });
    expect(retrainCell(req({ status: "refused", error: "tenant 7 is not on a plan with repo models" }), room, pro).text).toBe("refused");
  });
});

describe("a finished request is the last retrain", () => {
  const status = (last: RepoModelStatus["last_retrain"]): RepoModelStatus => ({
    repo: "acme/web",
    model_version: "riffle-outcome-acme-web/3/new_repos",
    own_model: true,
    serving_since: null,
    health: null,
    last_retrain: last,
  });
  const info = (r: RetrainRequest) => ({ latest: { [r.repo]: r }, ...room });

  test("a newer done or failed request becomes it, reason manual; refused and older ones do not", () => {
    const done = req({ status: "done", handled_at: "2026-12-04T10:00:00.000Z" });
    expect(withManualRetrains([status({ day: "2026-12-01", reason: "schedule" })], info(done))[0].last_retrain).toEqual({
      day: "2026-12-04",
      reason: "manual",
    });
    expect(withManualRetrains([status(null)], info(req({ status: "failed", handled_at: "2026-12-02T10:00:00.000Z" })))[0].last_retrain?.reason).toBe(
      "manual",
    );
    expect(withManualRetrains([status(null)], info(req({ status: "refused", handled_at: "2026-12-04T10:00:00.000Z" })))[0].last_retrain).toBeNull();
    expect(withManualRetrains([status({ day: "2026-12-04", reason: "drift" })], info(done))[0].last_retrain?.reason).toBe("drift");
    expect(withManualRetrains([status(null)], info(req({})))[0].last_retrain).toBeNull(); // pending: not yet
    expect(withManualRetrains([status(null)], null)[0].last_retrain).toBeNull(); // requests unreadable: as before
  });

  test("the next automatic retrain counts from a manual one", () => {
    const [r] = withManualRetrains([status(null)], info(req({ status: "done", handled_at: "2026-12-04T10:00:00.000Z" })));
    const weekly = { ...MODEL_DEFAULTS.lifecycle, retrain: { ...MODEL_DEFAULTS.lifecycle.retrain, minNewOutcomes: 0 } };
    expect(nextRetrain(weekly, r, true, "2026-12-04")).toBe("from 2026-12-11");
  });
});
