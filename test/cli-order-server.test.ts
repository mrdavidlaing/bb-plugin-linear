import { describe, expect, it } from "vitest";
import { cliServerFixture } from "./helpers/cli-server.js";
import { issue, NOW, team } from "./helpers/store.js";

/*
 * `bb linear order`, through the real server wiring. Linear is a list of
 * positions held in this file; nothing here reaches a real workspace.
 */

interface Row {
  id: string;
  identifier: string;
  sortOrder: number;
  subIssueSortOrder: number | null;
}

/** Issues the shared fixture already put in the mirror. */
const SEEDED: Record<string, string> = { "ENG-1": "a", "ENG-2": "b" };

interface Options {
  /** Positions in Linear. The mirror holds 0 for every issue, so an answer
   *  worked out from the local copy is a wrong one. */
  positions?: Record<string, number>;
  /** What Linear stores when asked for a position. */
  settle?: (row: Row, wanted: number, rows: Row[]) => void;
  /** Throw to refuse a write. */
  refuse?: (row: Row) => void;
  /** Throw to refuse the nth read of positions, counted from 1. */
  refuseRead?: (count: number) => void;
  pageSize?: number;
  /** Whether Linear honours the sort asked for. */
  sorted?: boolean;
}

async function board(options: Options = {}) {
  const positions = options.positions ?? { "ENG-1": 10, "ENG-2": 20, "ENG-3": 30, "ENG-4": 40 };
  const rows: Row[] = Object.entries(positions).map(([identifier, sortOrder]) => ({
    id: SEEDED[identifier] ?? `id_${identifier}`,
    identifier,
    sortOrder,
    subIssueSortOrder: null,
  }));
  const writes: { identifier: string; input: Record<string, unknown> }[] = [];
  const calls = { positions: 0, pages: 0 };
  const pageSize = options.pageSize ?? 250;

  const ctx = await cliServerFixture({
    issuePositions: async (ids: readonly string[]) => {
      calls.positions += 1;
      options.refuseRead?.(calls.positions);
      return {
        issues: { nodes: rows.filter((row) => ids.includes(row.id)).map((row) => ({ ...row })) },
      };
    },
    issuesInManualOrder: async (_teamIds: readonly string[], after: string | null) => {
      calls.pages += 1;
      const all =
        options.sorted === false ? [...rows] : [...rows].sort((a, b) => a.sortOrder - b.sortOrder);
      const start = after === null ? 0 : Number(after);
      const end = start + pageSize;
      return {
        issues: {
          nodes: all.slice(start, end).map((row) => ({ ...row })),
          pageInfo: { hasNextPage: end < all.length, endCursor: String(end) },
        },
      };
    },
    updateIssue: async (id: string, input: Record<string, unknown>) => {
      const row = rows.find((entry) => entry.id === id)!;
      options.refuse?.(row);
      writes.push({ identifier: row.identifier, input });
      const wanted = input["sortOrder"] as number;
      if (options.settle === undefined) row.sortOrder = wanted;
      else options.settle(row, wanted, rows);
      return {
        issueUpdate: {
          success: true,
          issue: {
            ...NODE,
            id: row.id,
            identifier: row.identifier,
            sortOrder: row.sortOrder,
            team: { id: row.identifier.startsWith("OPS") ? "team_ops" : "team_eng" },
          },
        },
      };
    },
  } as never);

  ctx.store.putIssues(
    rows.map((row) =>
      issue({
        id: row.id,
        identifier: row.identifier,
        number: Number(row.identifier.split("-")[1]),
        teamId: row.identifier.startsWith("OPS") ? "team_ops" : "team_eng",
        title: `Title of ${row.identifier}`,
        stateId: "todo",
      }),
    ),
    NOW,
  );

  const list = () =>
    [...rows].sort((a, b) => a.sortOrder - b.sortOrder).map((row) => row.identifier);
  return { ...ctx, rows, writes, calls, list };
}

const NODE = {
  number: 1,
  title: "An issue",
  description: null,
  url: null,
  branchName: null,
  priority: 0,
  estimate: null,
  dueDate: null,
  subIssueSortOrder: null,
  labelIds: [],
  previousIdentifiers: [],
  startedAt: null,
  completedAt: null,
  canceledAt: null,
  triagedAt: null,
  archivedAt: null,
  createdAt: "2026-08-12T09:00:00.000Z",
  updatedAt: "2026-08-12T09:00:00.000Z",
  state: { id: "todo" },
  assignee: null,
  creator: null,
  project: null,
  projectMilestone: null,
  cycle: null,
  parent: null,
};

function twoWorkspaces(store: Awaited<ReturnType<typeof board>>["store"]): void {
  const workspace = { gitBranchFormat: null, viewerId: "viewer", viewerName: "Viewer" };
  store.putWorkspace(
    { ...workspace, id: "ws_1", name: "Acme", urlKey: "acme", slot: "apiKey" },
    NOW,
  );
  store.putWorkspace(
    { ...workspace, id: "ws_2", name: "Globex", urlKey: "globex", slot: "apiKey2" },
    NOW,
  );
  store.putTeams(
    [
      team("team_eng", "ENG", { workspaceId: "ws_1" }),
      team("team_ops", "OPS", { workspaceId: "ws_2" }),
    ],
    NOW,
  );
}

describe("bb linear order", () => {
  it("puts the listed issues in the order given, writing only the one out of place", async () => {
    const { run, writes, list } = await board();
    const result = await run(["order", "ENG-2", "ENG-3", "ENG-1"]);
    expect(result.exitCode).toBe(0);
    expect(list()).toEqual(["ENG-2", "ENG-3", "ENG-1", "ENG-4"]);
    expect(writes).toEqual([{ identifier: "ENG-1", input: { sortOrder: 35 } }]);
    expect(result.output).toContain("Moved 1 of 3 issues");
    expect(result.output).toMatch(/ENG-1\s+10\s+→ 35/);
  });

  it("puts one issue straight after or before another", async () => {
    const after = await board();
    expect((await after.run(["order", "ENG-4", "--after", "ENG-1"])).exitCode).toBe(0);
    expect(after.list()).toEqual(["ENG-1", "ENG-4", "ENG-2", "ENG-3"]);
    expect(after.writes.map((write) => write.identifier)).toEqual(["ENG-4"]);

    const before = await board();
    expect((await before.run(["order", "ENG-4", "--before", "ENG-2"])).exitCode).toBe(0);
    expect(before.list()).toEqual(["ENG-1", "ENG-4", "ENG-2", "ENG-3"]);
  });

  it("writes nothing on a dry run, and shows each position now and next", async () => {
    const { run, writes, list } = await board();
    const result = await run(["order", "ENG-2", "ENG-3", "ENG-1", "--dry-run"]);
    expect(result.exitCode).toBe(0);
    expect(writes).toEqual([]);
    expect(list()).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-4"]);
    expect(result.output).toContain("Dry run: would move 1 of 3 issues");
    expect(result.output).toMatch(/ENG-2\s+20\s+stays/);
    expect(result.output).toMatch(/ENG-1\s+10\s+→ 35/);
  });

  it("prints positions as JSON", async () => {
    const { run } = await board();
    const result = await run(["order", "ENG-4", "--after", "ENG-1", "--dry-run", "--json"]);
    expect(JSON.parse(result.output)).toEqual({
      dryRun: true,
      issues: [
        {
          identifier: "ENG-1",
          title: "Title of ENG-1",
          sortOrder: 10,
          newSortOrder: 10,
          subIssueSortOrder: null,
          moved: false,
        },
        {
          identifier: "ENG-4",
          title: "Title of ENG-4",
          sortOrder: 40,
          newSortOrder: 15,
          subIssueSortOrder: null,
          moved: true,
        },
      ],
      alsoChanged: [],
    });
  });

  it("writes nothing when the issues are already in order", async () => {
    const { run, writes, calls } = await board();
    const result = await run(["order", "ENG-1", "ENG-3"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Already in that order");
    expect(writes).toEqual([]);
    // One read of the listed issues settles it.
    expect(calls).toEqual({ positions: 1, pages: 0 });
  });

  it("reads no more of the list than it needs", async () => {
    const positions = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`ENG-${index + 1}`, (index + 1) * 10]),
    );
    const { run, calls, list } = await board({ positions, pageSize: 5 });
    expect((await run(["order", "ENG-20", "--before", "ENG-2"])).exitCode).toBe(0);
    expect(list().slice(0, 3)).toEqual(["ENG-1", "ENG-20", "ENG-2"]);
    expect(calls).toEqual({ positions: 2, pages: 1 });
  });

  it("finds the neighbour even when Linear returns the list unsorted", async () => {
    const { run, list } = await board({
      positions: { "ENG-1": 10, "ENG-5": 50, "ENG-3": 30, "ENG-2": 20, "ENG-4": 40 },
      pageSize: 3,
      sorted: false,
    });
    expect((await run(["order", "ENG-4", "--after", "ENG-1"])).exitCode).toBe(0);
    expect(list()).toEqual(["ENG-1", "ENG-4", "ENG-2", "ENG-3", "ENG-5"]);
  });

  it("gives up rather than guess when the list is too long to read", async () => {
    const positions = Object.fromEntries(
      Array.from({ length: 30 }, (_, index) => [`ENG-${index + 1}`, (index + 1) * 10]),
    );
    const { run, writes, calls } = await board({ positions, pageSize: 1 });
    const result = await run(["order", "ENG-1", "--after", "ENG-30"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Nothing was changed");
    expect(calls.pages).toBe(10);
    expect(writes).toEqual([]);
  });
});

describe("bb linear order, when Linear does something else", () => {
  it("fails when the positions read back are not in the order asked for", async () => {
    const { run } = await board({
      settle: () => undefined, // accepted, and not applied
    });
    const result = await run(["order", "ENG-2", "ENG-3", "ENG-1"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("not in the order you asked for");
    expect(result.output).toContain("No issue moved");
  });

  it("fails when an issue lands on the wrong side of its new neighbour", async () => {
    const { run } = await board({
      settle: (row) => {
        row.sortOrder = 25;
      },
    });
    const result = await run(["order", "ENG-4", "--after", "ENG-1"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("not in the order you asked for");
    expect(result.output).toMatch(/Moved: ENG-4 \(40 → 25\)/);
  });

  it("accepts an adjusted position that keeps the order, and reports the real one", async () => {
    const { run } = await board({
      settle: (row, wanted) => {
        row.sortOrder = wanted + 1;
      },
    });
    const result = await run(["order", "ENG-2", "ENG-3", "ENG-1"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/ENG-1\s+10\s+→ 36/);
  });

  it("says so when an unlisted neighbour's position changed too", async () => {
    const { run } = await board({
      settle: (row, wanted, rows) => {
        row.sortOrder = wanted;
        rows.find((entry) => entry.identifier === "ENG-4")!.sortOrder = 41;
      },
    });
    const result = await run(["order", "ENG-2", "ENG-3", "ENG-1"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Also changed, though not listed: ENG-4 (40 → 41)");
  });

  it("stops at the first refused write and names what had already moved", async () => {
    const { run, writes } = await board({
      refuse: (row) => {
        if (row.identifier === "ENG-1") throw new Error("Linear said no");
      },
    });
    // ENG-3 stays; ENG-2 and ENG-1 follow it.
    const result = await run(["order", "ENG-3", "ENG-2", "ENG-1"]);
    expect(result.exitCode).toBe(1);
    expect(writes.map((write) => write.identifier)).toEqual(["ENG-2"]);
    expect(result.output).toContain("Stopped at ENG-1: Linear said no");
    expect(result.output).toMatch(/Moved: ENG-2 \(20 → [\d.]+\)/);
    expect(result.output).toContain("Not moved: ENG-1");
  });

  it("counts a write that landed although its answer was lost", async () => {
    const { run } = await board({
      settle: (row, wanted) => {
        row.sortOrder = wanted;
        throw new Error("Linear did not answer in time");
      },
    });
    const result = await run(["order", "ENG-2", "ENG-3", "ENG-1"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Stopped at ENG-1");
    expect(result.output).toContain("Moved: ENG-1 (10 → 35)");
  });

  it("fails, naming the accepted writes, when the positions cannot be read back", async () => {
    const { run } = await board({
      refuseRead: (count) => {
        if (count === 2) throw new Error("Linear is unreachable");
      },
    });
    const result = await run(["order", "ENG-2", "ENG-3", "ENG-1"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("could not be read back: Linear is unreachable");
    expect(result.output).toContain("Linear accepted: ENG-1 (10 → 35)");
  });
});

describe("bb linear order, refusing", () => {
  const refusals: [string, string[], string][] = [
    ["an unknown issue", ["ENG-1", "ENG-99"], "No issue called ENG-99"],
    ["a repeated issue", ["ENG-1", "ENG-2", "eng-1"], "ENG-1 is listed twice"],
    ["an anchor that is also listed", ["ENG-1", "ENG-2", "--after", "ENG-1"], "ENG-1 is listed twice"],
    ["an unknown anchor", ["ENG-1", "--after", "ENG-99"], "No issue called ENG-99"],
    ["a team this project cannot write to", ["ENG-1", "OPS-7"], "OPS team (OPS)"],
    ["no issues", [], "bb linear order <ENG-123>"],
    ["one issue and nowhere to put it", ["ENG-1"], "--after or --before"],
    ["both sides at once", ["ENG-1", "--after", "ENG-2", "--before", "ENG-3"], "not both"],
    ["a bare --after", ["ENG-1", "ENG-2", "--after"], "--after needs an issue"],
  ];
  for (const [what, argv, expected] of refusals) {
    it(`refuses ${what}, and writes nothing`, async () => {
      const { run, writes } = await board();
      const result = await run(["order", ...argv]);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain(expected);
      expect(writes).toEqual([]);
    });
  }

  it("refuses more issues than one read can check", async () => {
    const { run, calls } = await board();
    const many = Array.from({ length: 51 }, (_, index) => `ENG-${index + 1}`);
    const result = await run(["order", ...many]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("at most 50");
    expect(calls.positions).toBe(0);
  });

  it("refuses an issue Linear no longer lists", async () => {
    const { run, rows, writes } = await board();
    rows.splice(0, 1);
    const result = await run(["order", "ENG-2", "ENG-1"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("ENG-1 is archived or deleted in Linear");
    expect(writes).toEqual([]);
  });

  it("orders issues from two teams of one workspace together", async () => {
    // Linear's schema: a position is relative to the whole organization.
    const { run, list } = await board({ positions: { "ENG-1": 10, "OPS-7": 5 } });
    expect((await run(["bind", "OPS", "--project", "p", "--role", "write"])).exitCode).toBe(0);
    expect((await run(["order", "ENG-1", "OPS-7"])).exitCode).toBe(0);
    expect(list()).toEqual(["ENG-1", "OPS-7"]);
  });

  it("refuses issues from two workspaces, which share no order", async () => {
    const { run, store, writes } = await board({ positions: { "ENG-1": 10, "OPS-7": 5 } });
    twoWorkspaces(store);
    expect((await run(["bind", "OPS", "--project", "p", "--role", "write"])).exitCode).toBe(0);
    const result = await run(["order", "ENG-1", "OPS-7"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("different Linear workspaces");
    expect(writes).toEqual([]);
  });

  it("answers a dry run although writes are refused", async () => {
    const { run, writes } = await board({
      refuse: () => {
        throw new Error("Writes to Linear are off.");
      },
    });
    expect((await run(["order", "ENG-2", "ENG-1", "--dry-run"])).exitCode).toBe(0);
    const result = await run(["order", "ENG-2", "ENG-1"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Writes to Linear are off.");
    expect(result.output).toContain("No issue moved");
    expect(writes).toEqual([]);
  });
});

describe("bb linear issue --json", () => {
  it("includes the issue's manual position", async () => {
    const { run } = await board();
    expect((await run(["order", "ENG-2", "ENG-3", "ENG-1"])).exitCode).toBe(0);
    const parsed = JSON.parse((await run(["issue", "ENG-1", "--json"])).output) as unknown;
    expect(parsed).toMatchObject({ sortOrder: 35, subIssueSortOrder: null });
  });
});
