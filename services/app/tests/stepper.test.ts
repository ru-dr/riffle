// The stepper's commit rule: clamp to the bounds, round to the step's decimals; junk falls back to the minimum.
import { describe, expect, test } from "bun:test";
import { clampStep } from "../components/stepper";

describe("clampStep", () => {
  test("clamps and rounds", () => {
    expect(clampStep(14, 1, 30, 0)).toBe(14);
    expect(clampStep(31, 1, 30, 0)).toBe(30);
    expect(clampStep(-4, 1, 30, 0)).toBe(1);
    expect(clampStep(0.1 + 0.2, 0, 1, 2)).toBe(0.3);
    expect(clampStep(0.0254, 0, 0.1, 3)).toBe(0.025);
  });
  test("not a number becomes the minimum", () => {
    expect(clampStep(Number("abc"), 5, 50, 0)).toBe(5);
    expect(clampStep(Number.NaN, 0.05, 1, 2)).toBe(0.05);
  });
});
