import { describe, expect, it } from "vitest";
import { toolsFor } from "../src/tools.js";
import { cliServerFixture as fixture } from "./helpers/cli-server.js";
import { issue, NOW, state } from "./helpers/store.js";

/*
 * Label removal (`--label -name` / `+name`), exclusive label-group replacement,
 * and bulk `relabel` (CLI and agent tool), through the real server wiring with
 * only the Linear client faked.
 */

async function labelFixture() {
  const ctx = await fixture();
  const { store } = ctx;

  store.replaceWorkflowStates("team_eng", [
    state("todo", "team_eng", "unstarted"),
    state("doing", "team_eng", "started"),
    state("done", "team_eng", "completed"),
    state("canceled", "team_eng", "canceled"),
  ]);

  store.putLabels([
    {
      id: "grp_window",
      teamId: "team_eng",
      name: "Window",
      color: null,
      parentId: null,
      isGroup: true,
      updatedAt: NOW,
    },
    {
      id: "label_slot_a",
      teamId: "team_eng",
      name: "SlotA",
      color: null,
      parentId: "grp_window",
      isGroup: false,
      updatedAt: NOW,
    },
    {
      id: "label_slot_b",
      teamId: "team_eng",
      name: "SlotB",
      color: null,
      parentId: "grp_window",
      isGroup: false,
      updatedAt: NOW,
    },
  ]);

  store.putProjects(
    [
      {
        id: "proj_alpha",
        name: "Alpha",
        description: null,
        url: null,
        statusId: null,
        leadId: null,
        startDate: null,
        targetDate: null,
        progress: null,
        updatedAt: NOW,
      },
      {
        id: "proj_beta",
        name: "Beta",
        description: null,
        url: null,
        statusId: null,
        leadId: null,
        startDate: null,
        targetDate: null,
        progress: null,
        updatedAt: NOW,
      },
    ],
    [
      { projectId: "proj_alpha", teamId: "team_eng" },
      { projectId: "proj_beta", teamId: "team_eng" },
    ],
  );

  store.putIssues(
    [
      issue({
        id: "a",
        identifier: "ENG-1",
        number: 1,
        title: "Open in Alpha",
        stateId: "todo",
        projectId: "proj_alpha",
        labelIds: ["label_bug", "label_slot_a"],
      }),
      issue({
        id: "b",
        identifier: "ENG-2",
        number: 2,
        title: "Started in Beta",
        stateId: "doing",
        projectId: "proj_beta",
        labelIds: ["label_slot_a"],
      }),
      issue({
        id: "c",
        identifier: "ENG-3",
        number: 3,
        title: "Done in Alpha",
        stateId: "done",
        projectId: "proj_alpha",
        labelIds: ["label_slot_a"],
      }),
      issue({
        id: "d",
        identifier: "ENG-4",
        number: 4,
        title: "Canceled in Alpha",
        stateId: "canceled",
        projectId: "proj_alpha",
        labelIds: ["label_slot_a"],
      }),
    ],
    NOW,
  );

  const tool = async (name: string, input: Record<string, unknown>) =>
    ctx.harness.behavior.callAgentTool(name, input, { projectId: "p", threadId: "t" } as never);

  return { ...ctx, tool };
}

describe("bb linear set --label (+name, -name, and group exclusivity)", () => {
  it("removes a label with --label -name and --label=-name", async () => {
    const { run, updates } = await labelFixture();

    const first = await run(["set", "ENG-1", "--label", "-bug"]);
    expect(first.exitCode).toBe(0);
    expect(updates[0]).toEqual({
      issueId: "a",
      input: { removedLabelIds: ["label_bug"] },
    });

    const second = await run(["set", "ENG-3", "--label=-SlotA"]);
    expect(second.exitCode).toBe(0);
    expect(updates[1]).toEqual({
      issueId: "c",
      input: { removedLabelIds: ["label_slot_a"] },
    });
  });

  it("adds a label with +name as well as a bare name", async () => {
    const { run, updates } = await labelFixture();

    const plus = await run(["set", "ENG-2", "--label", "+bug"]);
    expect(plus.exitCode).toBe(0);
    expect(updates[0]).toEqual({
      issueId: "b",
      input: { addedLabelIds: ["label_bug"] },
    });

    const bare = await run(["set", "ENG-2", "--label", "agent-filed"]);
    expect(bare.exitCode).toBe(0);
    expect(updates[1]).toEqual({
      issueId: "b",
      input: { addedLabelIds: ["label_agent-filed"] },
    });
  });

  it("supports repeated --label flags to remove and add in one call", async () => {
    const { run, updates } = await labelFixture();

    const result = await run(["set", "ENG-1", "--label", "-bug", "--label", "+agent-filed"]);
    expect(result.exitCode).toBe(0);
    expect(updates[0]).toEqual({
      issueId: "a",
      input: {
        addedLabelIds: ["label_agent-filed"],
        removedLabelIds: ["label_bug"],
      },
    });
  });

  it("replaces an existing sibling child of the same label group and reports what was replaced", async () => {
    const { run, updates } = await labelFixture();

    const result = await run(["set", "ENG-1", "--label", "+SlotB"]);
    expect(result.exitCode).toBe(0);
    expect(updates[0]).toEqual({
      issueId: "a",
      input: {
        addedLabelIds: ["label_slot_b"],
        removedLabelIds: ["label_slot_a"],
      },
    });
    expect(updates[0]!.input).not.toHaveProperty("labelIds");
    expect(result.output).toContain("replaced SlotA with SlotB");
  });

  it("refuses applying a label group directly and names its children", async () => {
    const { run, updates } = await labelFixture();

    const result = await run(["set", "ENG-1", "--label", "Window"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
    expect(result.output).toContain('"Window" is a label group');
    expect(result.output).toContain("SlotA, SlotB");
  });
});

describe("bb linear relabel", () => {
  it("moves every matching issue from one label to another", async () => {
    const { run, updates } = await labelFixture();

    const result = await run(["relabel", "--from", "SlotA", "--to", "SlotB"]);
    expect(result.exitCode).toBe(0);
    expect(updates).toHaveLength(4);
    for (const update of updates) {
      expect(update.input).toEqual({
        addedLabelIds: ["label_slot_b"],
        removedLabelIds: ["label_slot_a"],
      });
      expect(update.input).not.toHaveProperty("labelIds");
    }
    expect(result.output).toContain('Relabeled 4 issues from "SlotA" to "SlotB":');
    expect(result.output).toContain("ENG-1");
    expect(result.output).toContain("ENG-4");
  });

  it("skips completed and canceled issues with --open-only", async () => {
    const { run, updates } = await labelFixture();

    const result = await run(["relabel", "--from", "SlotA", "--to", "SlotB", "--open-only"]);
    expect(result.exitCode).toBe(0);
    expect(updates.map((u) => u.issueId).sort()).toEqual(["a", "b"]);
    expect(result.output).toContain('Relabeled 2 issues from "SlotA" to "SlotB":');
    expect(result.output).not.toContain("ENG-3");
    expect(result.output).not.toContain("ENG-4");
  });

  it("filters by Linear --project and --open-only together", async () => {
    const { run, updates } = await labelFixture();

    const result = await run([
      "relabel",
      "--from",
      "SlotA",
      "--to",
      "SlotB",
      "--project",
      "Alpha",
      "--open-only",
    ]);
    expect(result.exitCode).toBe(0);
    expect(updates.map((u) => u.issueId)).toEqual(["a"]);
    expect(result.output).toContain('in project "Alpha"');
    expect(result.output).toContain("ENG-1");
    expect(result.output).not.toContain("ENG-2");
  });

  it("replaces a conflicting group sibling when moving a non-group label into a group", async () => {
    const { run, updates } = await labelFixture();

    const result = await run(["relabel", "--from", "bug", "--to", "SlotB"]);
    expect(result.exitCode).toBe(0);
    expect(updates).toEqual([
      {
        issueId: "a",
        input: {
          addedLabelIds: ["label_slot_b"],
          removedLabelIds: ["label_bug", "label_slot_a"],
        },
      },
    ]);
    expect(result.output).toContain("(replaced SlotA)");
  });

  it("previews without writing when --dry-run is set", async () => {
    const { run, updates } = await labelFixture();

    const result = await run([
      "relabel",
      "--from",
      "SlotA",
      "--to",
      "SlotB",
      "--open-only",
      "--dry-run",
    ]);
    expect(result.exitCode).toBe(0);
    expect(updates).toEqual([]);
    expect(result.output).toContain('Dry run: would relabel 2 issues from "SlotA" to "SlotB":');
    expect(result.output).toContain("ENG-1");
    expect(result.output).toContain("ENG-2");
  });

  it("refuses when --from and --to are the same label", async () => {
    const { run, updates } = await labelFixture();

    const result = await run(["relabel", "--from", "SlotA", "--to", "SlotA"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
    expect(result.output).toContain("same label");
  });
});

describe("agent tools: label group replacement and linear_issue_relabel", () => {
  it("linear_issue_update replaces a conflicting group sibling and reports it", async () => {
    const { tool, updates } = await labelFixture();

    const result = await tool("linear_issue_update", {
      issue: "ENG-1",
      addLabelIds: ["label_slot_b"],
    });
    expect(updates[0]).toEqual({
      issueId: "a",
      input: {
        addedLabelIds: ["label_slot_b"],
        removedLabelIds: ["label_slot_a"],
      },
    });
    expect(JSON.stringify(result)).toContain("replaced SlotA with SlotB");
  });

  it("linear_issue_relabel supports openOnly, project, dryRun, and real runs", async () => {
    const { tool, updates } = await labelFixture();

    const dry = await tool("linear_issue_relabel", {
      fromLabel: "SlotA",
      toLabel: "SlotB",
      project: "Alpha",
      openOnly: true,
      dryRun: true,
    });
    expect(updates).toEqual([]);
    expect(JSON.stringify(dry)).toContain('Dry run: would relabel 1 issue from \\"SlotA\\" to \\"SlotB\\"');

    const live = await tool("linear_issue_relabel", {
      fromLabel: "label_slot_a",
      toLabel: "label_slot_b",
      project: "Alpha",
      openOnly: true,
    });
    expect(updates).toEqual([
      {
        issueId: "a",
        input: {
          addedLabelIds: ["label_slot_b"],
          removedLabelIds: ["label_slot_a"],
        },
      },
    ]);
    expect(JSON.stringify(live)).toContain('Relabeled 1 issue from \\"SlotA\\" to \\"SlotB\\"');
  });

  it("exposes linear_issue_relabel only under agentWrites: full", () => {
    expect(toolsFor("off")).not.toContain("linear_issue_relabel");
    expect(toolsFor("comment")).not.toContain("linear_issue_relabel");
    expect(toolsFor("full")).toContain("linear_issue_relabel");
  });
});
