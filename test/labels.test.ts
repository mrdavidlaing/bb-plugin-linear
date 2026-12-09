import { describe, expect, it } from "vitest";
import {
  formatLabelReplacements,
  formatRelabelSummary,
  matchLabel,
  parseLabelSpec,
  planIssueRelabel,
  resolveLabelChanges,
} from "../src/labels.js";
import type { LabelRow } from "../src/store/rows.js";
import { issue, NOW } from "./helpers/store.js";

function label(
  id: string,
  name: string,
  overrides: Partial<LabelRow> = {},
): LabelRow {
  return {
    id,
    teamId: "team_eng",
    name,
    color: null,
    parentId: null,
    isGroup: false,
    updatedAt: NOW,
    ...overrides,
  };
}

const LABELS: readonly LabelRow[] = [
  label("lbl_plain", "Plain"),
  label("lbl_other", "Other"),
  label("grp_window", "Window", { isGroup: true }),
  label("lbl_slot_a", "SlotA", { parentId: "grp_window" }),
  label("lbl_slot_b", "SlotB", { parentId: "grp_window" }),
  label("grp_kind", "Kind", { isGroup: true }),
  label("lbl_kind_1", "Kind1", { parentId: "grp_kind" }),
  label("lbl_kind_2", "Kind2", { parentId: "grp_kind" }),
];

describe("parseLabelSpec", () => {
  it("parses +name, -name, and bare name", () => {
    expect(parseLabelSpec("+Alpha")).toEqual({ action: "add", name: "Alpha" });
    expect(parseLabelSpec("-Alpha")).toEqual({ action: "remove", name: "Alpha" });
    expect(parseLabelSpec("Alpha")).toEqual({ action: "add", name: "Alpha" });
    expect(parseLabelSpec("  -Alpha  ")).toEqual({ action: "remove", name: "Alpha" });
  });

  it("returns null for empty or prefix-only tokens", () => {
    expect(parseLabelSpec("")).toBeNull();
    expect(parseLabelSpec("+")).toBeNull();
    expect(parseLabelSpec("-")).toBeNull();
    expect(parseLabelSpec("  -  ")).toBeNull();
  });
});

describe("matchLabel", () => {
  it("matches case-insensitively and by id when enabled", () => {
    expect(matchLabel(LABELS, "slota", "on Engineering")).toMatchObject({ id: "lbl_slot_a" });
    expect(matchLabel(LABELS, "lbl_slot_b", "on Engineering", { byId: true })).toMatchObject({
      id: "lbl_slot_b",
    });
  });

  it("refuses a label group and lists its children", () => {
    const result = matchLabel(LABELS, "Window", "on Engineering");
    expect("message" in result).toBe(true);
    if ("message" in result) {
      expect(result.message).toContain('"Window" is a label group');
      expect(result.message).toContain("SlotA, SlotB");
    }
  });

  it("refuses an unknown label", () => {
    expect(matchLabel(LABELS, "Missing", "on Engineering")).toEqual({
      message: 'No label called "Missing" on Engineering.',
    });
  });
});

describe("resolveLabelChanges", () => {
  it("replaces an existing sibling child of the same label group", () => {
    const result = resolveLabelChanges({
      currentLabelIds: ["lbl_plain", "lbl_slot_a"],
      addLabelIds: ["lbl_slot_b"],
      removeLabelIds: [],
      teamLabels: LABELS,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.addLabelIds).toEqual(["lbl_slot_b"]);
    expect(result.removeLabelIds).toEqual(["lbl_slot_a"]);
    expect(formatLabelReplacements(result.replaced)).toBe("replaced SlotA with SlotB");
  });

  it("does not remove the same label when it is already on the issue", () => {
    const result = resolveLabelChanges({
      currentLabelIds: ["lbl_slot_a"],
      addLabelIds: ["lbl_slot_a"],
      removeLabelIds: [],
      teamLabels: LABELS,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.removeLabelIds).toEqual([]);
    expect(result.replaced).toEqual([]);
  });

  it("deduplicates removeLabelIds when the sibling was also explicitly removed", () => {
    const result = resolveLabelChanges({
      currentLabelIds: ["lbl_slot_a"],
      addLabelIds: ["lbl_slot_b"],
      removeLabelIds: ["lbl_slot_a"],
      teamLabels: LABELS,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.removeLabelIds).toEqual(["lbl_slot_a"]);
  });

  it("refuses adding a label group directly", () => {
    const result = resolveLabelChanges({
      currentLabelIds: [],
      addLabelIds: ["grp_window"],
      removeLabelIds: [],
      teamLabels: LABELS,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('"Window" is a label group');
  });

  it("refuses adding two children of the same group in one patch", () => {
    const result = resolveLabelChanges({
      currentLabelIds: [],
      addLabelIds: ["lbl_slot_a", "lbl_slot_b"],
      removeLabelIds: [],
      teamLabels: LABELS,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toContain('"SlotA" and "SlotB"');
      expect(result.message).toContain("Window");
    }
  });
});

describe("planIssueRelabel and formatRelabelSummary", () => {
  it("omits redundant replacement note when source and target share a group", () => {
    const row = issue({ id: "i1", identifier: "ENG-1", title: "Task one", labelIds: ["lbl_slot_a"] });
    const plan = planIssueRelabel({
      issue: row,
      fromLabel: LABELS.find((l) => l.id === "lbl_slot_a")!,
      toLabel: LABELS.find((l) => l.id === "lbl_slot_b")!,
      teamLabels: LABELS,
    });
    expect("message" in plan).toBe(false);
    if ("message" in plan) return;
    expect(plan.addLabelIds).toEqual(["lbl_slot_b"]);
    expect(plan.removeLabelIds).toEqual(["lbl_slot_a"]);
    expect(plan.extraReplaced).toEqual([]);
    const text = formatRelabelSummary({
      fromName: "SlotA",
      toName: "SlotB",
      dryRun: false,
      openOnly: false,
      projectName: null,
      entries: [plan],
    });
    expect(text).toBe('Relabeled 1 issue from "SlotA" to "SlotB":\n  ENG-1  Task one');
  });

  it("records and formats extra group replacement when moving a non-group label into a group", () => {
    const row = issue({
      id: "i2",
      identifier: "ENG-2",
      title: "Task two",
      labelIds: ["lbl_plain", "lbl_slot_a"],
    });
    const plan = planIssueRelabel({
      issue: row,
      fromLabel: LABELS.find((l) => l.id === "lbl_plain")!,
      toLabel: LABELS.find((l) => l.id === "lbl_slot_b")!,
      teamLabels: LABELS,
    });
    expect("message" in plan).toBe(false);
    if ("message" in plan) return;
    expect(plan.addLabelIds).toEqual(["lbl_slot_b"]);
    expect(plan.removeLabelIds).toEqual(["lbl_plain", "lbl_slot_a"]);
    expect(plan.extraReplaced.map((r) => r.from.name)).toEqual(["SlotA"]);

    const dry = formatRelabelSummary({
      fromName: "Plain",
      toName: "SlotB",
      dryRun: true,
      openOnly: true,
      projectName: "Roadmap",
      entries: [plan],
    });
    expect(dry).toBe(
      'Dry run: would relabel 1 issue from "Plain" to "SlotB" in project "Roadmap":\n  ENG-2  Task two (replaces SlotA)',
    );
  });

  it("only removes source label when issue already carries target label", () => {
    const row = issue({
      id: "i3",
      identifier: "ENG-3",
      title: "Task three",
      labelIds: ["lbl_plain", "lbl_other"],
    });
    const plan = planIssueRelabel({
      issue: row,
      fromLabel: LABELS.find((l) => l.id === "lbl_plain")!,
      toLabel: LABELS.find((l) => l.id === "lbl_other")!,
      teamLabels: LABELS,
    });
    expect("message" in plan).toBe(false);
    if ("message" in plan) return;
    expect(plan.addLabelIds).toEqual([]);
    expect(plan.removeLabelIds).toEqual(["lbl_plain"]);
  });
});
