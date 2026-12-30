import { describe, expect, it } from "vitest";
import { planOrder, type OrderPlan, type PositionedIssue } from "../src/order.js";

/*
 * Where a reordered issue goes, as arithmetic: which of the listed issues have
 * to move, and the number each one gets. Lower positions are nearer the top.
 */

const at = (id: string, sortOrder: number): PositionedIssue => ({
  id,
  identifier: id,
  sortOrder,
  subIssueSortOrder: null,
});

function plan(input: Parameters<typeof planOrder>[0]): OrderPlan {
  const result = planOrder(input);
  if ("message" in result) throw new Error(result.message);
  return result;
}

/** The whole list, top first, once the plan's moves are made. */
function listAfter(
  issues: readonly PositionedIssue[],
  moves: ReadonlyMap<string, number>,
): string[] {
  return [...issues]
    .map((issue) => ({ id: issue.id, sortOrder: moves.get(issue.id) ?? issue.sortOrder }))
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((issue) => issue.id);
}

describe("planOrder, for a list", () => {
  it("moves nothing when the issues are already in order", () => {
    const listed = [at("A", 10), at("B", 20), at("C", 30)];
    expect(plan({ listed, anchor: null, others: [at("X", 15)] }).moves.size).toBe(0);
  });

  it("moves only the issue that is out of place", () => {
    const [a, b, c] = [at("A", 20), at("B", 30), at("C", 10)];
    const { moves } = plan({ listed: [a, b, c], anchor: null, others: [] });
    expect([...moves.keys()]).toEqual(["C"]);
    expect(listAfter([a, b, c], moves)).toEqual(["A", "B", "C"]);
  });

  it("puts a moved issue straight after the one before it, ahead of unlisted issues", () => {
    const [a, b, x, y] = [at("A", 20), at("B", 10), at("X", 30), at("Y", 40)];
    const { moves } = plan({ listed: [a, b], anchor: null, others: [x, y] });
    expect(listAfter([a, b, x, y], moves)).toEqual(["A", "B", "X", "Y"]);
  });

  it("puts issues that lead the list straight above the first one that stays", () => {
    const [a, b, c, d] = [at("A", 90), at("B", 50), at("C", 60), at("D", 70)];
    const [x, y] = [at("X", 10), at("Y", 40)];
    const { moves } = plan({ listed: [a, b, c, d], anchor: null, others: [x, y] });
    expect([...moves.keys()]).toEqual(["A"]);
    expect(listAfter([a, b, c, d, x, y], moves)).toEqual(["X", "Y", "A", "B", "C", "D"]);
  });

  it("keeps the first of the listed issues still when either could move", () => {
    const { moves } = plan({ listed: [at("A", 20), at("B", 10)], anchor: null, others: [] });
    expect([...moves.keys()]).toEqual(["B"]);
  });

  it("separates issues that share a position", () => {
    const issues = [at("A", 0), at("B", 0), at("C", 0)];
    const { moves } = plan({ listed: issues, anchor: null, others: [] });
    expect(moves.size).toBe(2);
    expect(listAfter(issues, moves)).toEqual(["A", "B", "C"]);
  });

  it("never lands on a position another issue holds, not even one about to be vacated", () => {
    // A collision is what makes Linear shift positions on its own.
    const issues = [at("A", 30), at("B", 20), at("C", 10)];
    const others = [at("X", 40), at("Y", 50)];
    const { moves } = plan({ listed: issues, anchor: null, others });
    const held = [...issues, ...others].map((issue) => issue.sortOrder);
    for (const to of moves.values()) expect(held).not.toContain(to);
    expect(new Set(moves.values()).size).toBe(moves.size);
    expect(listAfter([...issues, ...others], moves)).toEqual(["A", "B", "C", "X", "Y"]);
  });

  it("fits issues into a narrow gap of negative fractions", () => {
    const issues = [at("A", -3053.97), at("B", -4000), at("C", -5000)];
    const x = at("X", -3053.96);
    const { moves } = plan({ listed: issues, anchor: null, others: [x] });
    expect(listAfter([...issues, x], moves)).toEqual(["A", "B", "C", "X"]);
  });

  it("refuses when there is no number left between two neighbours", () => {
    const next = 1 + Number.EPSILON;
    const result = planOrder({
      listed: [at("A", 1), at("B", 0)],
      anchor: null,
      others: [at("X", next)],
    });
    expect(result).toHaveProperty("message");
    expect((result as { message: string }).message).toContain("no room left after A");
  });
});

describe("planOrder, beside another issue", () => {
  const [x, y, z] = [at("X", 10), at("Y", 20), at("Z", 30)];

  it("puts an issue straight after the anchor, and never moves the anchor", () => {
    const a = at("A", 5);
    const { moves } = plan({ listed: [a], anchor: { issue: x, side: "after" }, others: [y, z] });
    expect([...moves.keys()]).toEqual(["A"]);
    expect(listAfter([a, x, y, z], moves)).toEqual(["X", "A", "Y", "Z"]);
  });

  it("puts an issue straight before the anchor", () => {
    const a = at("A", 5);
    const { moves } = plan({ listed: [a], anchor: { issue: z, side: "before" }, others: [x, y] });
    expect(listAfter([a, x, y, z], moves)).toEqual(["X", "Y", "A", "Z"]);
  });

  it("moves an issue that is on the right side of the anchor but not next to it", () => {
    const a = at("A", 40);
    const { moves } = plan({ listed: [a], anchor: { issue: x, side: "after" }, others: [y, z] });
    expect(listAfter([a, x, y, z], moves)).toEqual(["X", "A", "Y", "Z"]);
  });

  it("moves nothing when the issue is already there", () => {
    const a = at("A", 15);
    expect(
      plan({ listed: [a], anchor: { issue: x, side: "after" }, others: [y, z] }).moves.size,
    ).toBe(0);
  });

  it("puts several issues beside the anchor in the order given", () => {
    const [a, b] = [at("A", 50), at("B", 15)];
    const { moves } = plan({
      listed: [a, b],
      anchor: { issue: x, side: "after" },
      others: [y, z],
    });
    expect([...moves.keys()]).toEqual(["A"]);
    expect(listAfter([a, b, x, y, z], moves)).toEqual(["X", "A", "B", "Y", "Z"]);
  });

  it("goes past the end of the list when the anchor is last or first", () => {
    const a = at("A", 15);
    const last = plan({ listed: [a], anchor: { issue: z, side: "after" }, others: [x, y] });
    expect(listAfter([a, x, y, z], last.moves)).toEqual(["X", "Y", "Z", "A"]);
    const first = plan({ listed: [a], anchor: { issue: x, side: "before" }, others: [y, z] });
    expect(listAfter([a, x, y, z], first.moves)).toEqual(["A", "X", "Y", "Z"]);
  });
});
