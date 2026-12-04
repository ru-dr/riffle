import { describe, expect, test } from "bun:test";
import { explanationFor, findExplanation, toExplanation, type ExplanationRow } from "../lib/explanations";
import { FakePool } from "./fake-db";

const REASONS = [
  { feature: "NF", value: 3, direction: "raises", weight: 0.12, text: "Files changed: 3 (raised its rank)" },
  {
    feature: "ah_clean_rate",
    value: null,
    direction: "lowers",
    weight: -0.41,
    text: "Share of the author's earlier PRs here that landed clean: unknown (lowered its rank)",
  },
];

function row(over: Partial<ExplanationRow> = {}): ExplanationRow {
  return {
    delivery_id: "d-1",
    model_version: "riffle-outcome-setup-g/7/new_repos",
    reasons: REASONS,
    llm_summary: null,
    llm_checklist: null,
    llm_model: null,
    llm_at: null,
    created_at: "2026-12-03T10:00:00Z",
    ...over,
  };
}

describe("toExplanation", () => {
  test("reasons, largest weight first, with null values kept as null", () => {
    const e = toExplanation(row())!;
    expect(e.reasons.map((r) => r.feature)).toEqual(["ah_clean_rate", "NF"]);
    expect(e.reasons[0].value).toBeNull();
    expect(e.reasons[0].direction).toBe("lowers");
    expect(e.ai).toBeNull();
    expect(e.created_at).toEqual(new Date("2026-12-03T10:00:00Z"));
  });

  test("jsonb that arrives as text is parsed", () => {
    expect(toExplanation(row({ reasons: JSON.stringify(REASONS) }))!.reasons).toHaveLength(2);
  });

  test("malformed reasons are left out, and none left means no explanation", () => {
    const bad = [{ feature: "x", direction: "sideways", weight: 1, text: "?" }, { feature: "y" }];
    expect(toExplanation(row({ reasons: [...bad, REASONS[0]] }))!.reasons).toHaveLength(1);
    expect(toExplanation(row({ reasons: bad }))).toBeNull();
    expect(toExplanation(row({ reasons: "not json" }))).toBeNull();
  });

  test("the AI summary only when summary, model and time are all set", () => {
    const ai = toExplanation(
      row({
        llm_summary: "Lands rarely here.",
        llm_checklist: ["Check tests", "", 3],
        llm_model: "claude-sonnet-5-5",
        llm_at: "2026-12-03T10:01:00Z",
      }),
    )!.ai!;
    expect(ai.summary).toBe("Lands rarely here.");
    expect(ai.checklist).toEqual(["Check tests"]);
    expect(ai.model).toBe("claude-sonnet-5-5");
    expect(toExplanation(row({ llm_summary: "half", llm_model: null }))!.ai).toBeNull();
  });
});

describe("explanation queries", () => {
  test("read in a read-only transaction as the tenant, by delivery id", async () => {
    const pool = new FakePool((text) => (text.includes("FROM explanations") ? [row()] : []));
    const e = await explanationFor("48213", "d-1", pool);
    expect(e?.delivery_id).toBe("d-1");
    expect(pool.texts()[0]).toBe("BEGIN READ ONLY");
    expect(pool.log[1].values).toEqual(["48213"]);
    expect(pool.log[2].values).toEqual(["48213", "d-1"]);
  });

  test("the installation's ai_review comes with it, off unless the tenants row says true", async () => {
    const on = new FakePool((text) =>
      text.includes("FROM explanations") ? [row()] : text.includes("FROM tenants") ? [{ ai_review: true }] : [],
    );
    const e = await explanationFor("48213", "d-1", on);
    expect(e?.ai_review).toBe(true);
    expect(e?.tenant_id).toBe("48213");
    expect(on.log[3].values).toEqual(["48213"]);
    const off = new FakePool((text) => (text.includes("FROM explanations") ? [row()] : []));
    expect((await explanationFor("48213", "d-1", off))?.ai_review).toBe(false);
  });

  test("no row is no explanation", async () => {
    expect(await explanationFor("48213", "d-1", new FakePool())).toBeNull();
  });

  test("findExplanation tries the user's installations until one has it, skipping bad ids", async () => {
    const pool = new FakePool((text, values) =>
      text.includes("FROM explanations") && values?.[0] === "7" ? [row()] : [],
    );
    const e = await findExplanation(["bad", "48213", "7", "9"], "d-1", pool);
    expect(e?.delivery_id).toBe("d-1");
    expect(pool.connects).toBe(2); // 48213, then 7; never "bad", never 9
  });
});
