import { describe, expect, it, vi } from "vitest";
import type { LinearClient } from "../src/linear/client.js";
import { estimateComplexity, SELF_IMPOSED_COMPLEXITY_BUDGET } from "../src/linear/complexity.js";
import { ISSUES_BACKFILL, TICK } from "../src/linear/documents.js";
import type {
  InverseRelationNode,
  IssueNode,
  RelationNode,
  TickIssueNode,
  TickResult,
} from "../src/linear/types.js";
import { applyIssues, toIssueInput } from "../src/sync/apply.js";
import { backfillTeams } from "../src/sync/backfill.js";
import { runTick } from "../src/sync/service.js";
import type { Store } from "../src/store/store.js";
import { createTestStore, NOW, team } from "./helpers/store.js";

/**
 * A relation deleted in Linear has no tombstone, and the poller used to only
 * ever add relations: "Blocked by SEC-156" outlived the relation until someone
 * happened to open the issue. These tests pin the rule that replaced it — an
 * issue list that carries an issue's relations is the truth about them, per
 * direction, whenever that direction's page is complete.
 */

const ISO = "2026-12-09T10:42:00.000Z";

function issueNode(id: string, identifier: string): IssueNode {
  return {
    id,
    identifier,
    number: Number(identifier.split("-")[1]),
    title: identifier,
    description: null,
    url: `https://linear.app/acme/issue/${identifier}`,
    branchName: identifier.toLowerCase(),
    priority: 0,
    estimate: null,
    dueDate: null,
    sortOrder: 0,
    subIssueSortOrder: null,
    labelIds: [],
    previousIdentifiers: [],
    startedAt: null,
    completedAt: null,
    canceledAt: null,
    triagedAt: null,
    archivedAt: null,
    createdAt: ISO,
    updatedAt: ISO,
    team: { id: "t_0" },
    state: { id: "started" },
    assignee: null,
    creator: null,
    project: null,
    projectMilestone: null,
    cycle: null,
    parent: null,
  };
}

const COMPLETE = { hasNextPage: false };
const TRUNCATED = { hasNextPage: true };

/** An issue as an issue list returns it: with both relation directions. */
function listed(
  node: IssueNode,
  relations: {
    readonly declared?: readonly RelationNode[];
    readonly inverse?: readonly InverseRelationNode[];
    readonly declaredPage?: { hasNextPage: boolean } | undefined;
    readonly inversePage?: { hasNextPage: boolean } | undefined;
  } = {},
): TickIssueNode {
  return {
    ...node,
    attachments: { nodes: [], pageInfo: COMPLETE },
    relations: {
      nodes: relations.declared ?? [],
      pageInfo: "declaredPage" in relations ? relations.declaredPage : COMPLETE,
    },
    inverseRelations: {
      nodes: relations.inverse ?? [],
      pageInfo: "inversePage" in relations ? relations.inversePage : COMPLETE,
    },
  } as TickIssueNode;
}

const BLOCKER = issueNode("blocker", "ENG-156");
const BLOCKED = issueNode("blocked", "ENG-623");
const OTHER = issueNode("other", "ENG-700");

/** ENG-156 blocks ENG-623, and an unrelated pair, as the mirror held them. */
function mirrorWithBlock(): Store {
  const store = createTestStore();
  store.putTeams([team("t_0", "ENG")], NOW);
  store.putIssues([BLOCKER, BLOCKED, OTHER].map(toIssueInput), NOW);
  store.mergeRelations([
    { id: "r_block", issueId: "blocker", relatedIssueId: "blocked", type: "blocks" },
    { id: "r_else", issueId: "other", relatedIssueId: "blocker", type: "related" },
  ]);
  return store;
}

function relationIds(store: Store, issueId: string): string[] {
  return store.relationsFor(issueId).map((row) => row.id).sort();
}

describe("a relation deleted in Linear", () => {
  it("leaves the mirror when the blocked issue is next read without it", () => {
    const store = mirrorWithBlock();
    expect(store.blockersFor(["blocked"]).get("blocked")).toEqual(["ENG-156"]);

    applyIssues(store, [listed(BLOCKED)], NOW);

    expect(store.relation("r_block")).toBeNull();
    // What the panel's "blocked" count and the tracks' waiting-on line read.
    expect(store.blockersFor(["blocked"]).get("blocked") ?? []).toEqual([]);
    // Seen from the other end as well: one row, both issues' pages.
    expect(relationIds(store, "blocker")).toEqual(["r_else"]);
  });

  it("leaves the mirror when the blocking issue is next read without it", () => {
    const store = mirrorWithBlock();

    applyIssues(
      store,
      [listed(BLOCKER, { inverse: [{ id: "r_else", type: "related", issue: { id: "other" } }] })],
      NOW,
    );

    expect(store.relation("r_block")).toBeNull();
    expect(store.blockersFor(["blocked"]).get("blocked") ?? []).toEqual([]);
    expect(store.relation("r_else")).not.toBeNull();
  });

  it("keeps and updates the relations Linear still returns", () => {
    const store = mirrorWithBlock();

    applyIssues(
      store,
      [
        listed(BLOCKED, {
          inverse: [
            { id: "r_block", type: "blocks", issue: { id: "blocker" } },
            { id: "r_new", type: "blocks", issue: { id: "other" } },
          ],
        }),
      ],
      NOW,
    );

    expect(relationIds(store, "blocked")).toEqual(["r_block", "r_new"]);
    expect(store.blockersFor(["blocked"]).get("blocked")?.sort()).toEqual(["ENG-156", "ENG-700"]);
  });

  it("never touches a relation between two other issues", () => {
    const store = mirrorWithBlock();

    applyIssues(store, [listed(BLOCKED)], NOW);

    expect(store.relation("r_else")).not.toBeNull();
  });

  it("deletes nothing from a direction whose page was cut short", () => {
    // "Not on this page" is not "gone": five of eight blockers came back, and
    // the other three are still blocking.
    const store = mirrorWithBlock();

    applyIssues(store, [listed(BLOCKED, { inversePage: TRUNCATED })], NOW);

    expect(store.relation("r_block")).not.toBeNull();
    expect(store.blockersFor(["blocked"]).get("blocked")).toEqual(["ENG-156"]);
  });

  it("judges each direction on its own page", () => {
    // ENG-156's "blocked by" list is long and cut short; its "blocks" list is
    // complete and no longer has ENG-623 in it.
    const store = mirrorWithBlock();

    applyIssues(store, [listed(BLOCKER, { inversePage: TRUNCATED })], NOW);

    expect(store.relation("r_block")).toBeNull();
    expect(store.relation("r_else")).not.toBeNull();
  });

  it("deletes nothing when the answer does not say whether the page was complete", () => {
    const store = mirrorWithBlock();

    applyIssues(
      store,
      [listed(BLOCKED, { declaredPage: undefined, inversePage: undefined })],
      NOW,
    );

    expect(store.relation("r_block")).not.toBeNull();
  });

  it("leaves relations alone when an issue arrives without them", () => {
    // Search results and detail stubs are bare issues. Absence of the field is
    // not an empty list.
    const store = mirrorWithBlock();

    applyIssues(store, [BLOCKED], NOW);

    expect(store.relation("r_block")).not.toBeNull();
  });
});

describe("the poller", () => {
  it("drops the stale relation on the tick that re-reads the issue", async () => {
    const store = mirrorWithBlock();
    const result = {
      issues: { nodes: [listed(BLOCKED)], pageInfo: COMPLETE },
      comments: { nodes: [], pageInfo: COMPLETE },
    } as TickResult;
    const client = { tick: vi.fn(async () => result) } as unknown as LinearClient;

    await runTick(
      { client, store, now: () => NOW },
      { teamIds: ["t_0"], issuesWatermark: 1, commentsWatermark: 1, tickNumber: 0 },
    );

    expect(client.tick).toHaveBeenCalledTimes(1);
    expect(store.blockersFor(["blocked"]).get("blocked") ?? []).toEqual([]);
  });
});

describe("the open-issue walk (`bb linear sync --full`, and the 15-minute reconcile)", () => {
  function walkClient(nodes: readonly IssueNode[]): LinearClient {
    return {
      teamGraph: vi.fn(async () => ({
        workflowStates: { nodes: [], pageInfo: COMPLETE },
        issueLabels: { nodes: [], pageInfo: COMPLETE },
        users: { nodes: [], pageInfo: COMPLETE },
      })),
      teamMembers: vi.fn(async () => ({ teams: { nodes: [] } })),
      breadth: vi.fn(async () => ({
        projects: { nodes: [], pageInfo: COMPLETE },
        cycles: { nodes: [], pageInfo: COMPLETE },
      })),
      backfillIssues: vi.fn(async () => ({ issues: { nodes, pageInfo: COMPLETE } })),
      issuesExist: vi.fn(async () => ({ issues: { nodes: [] } })),
    } as unknown as LinearClient;
  }

  it("removes a relation neither end still has, with no request of its own", async () => {
    // The case the poller cannot reach: neither issue's `updatedAt` moved, so
    // no tick re-read either of them.
    const store = mirrorWithBlock();
    const client = walkClient([
      listed(BLOCKER, { inverse: [{ id: "r_else", type: "related", issue: { id: "other" } }] }),
      listed(BLOCKED),
      listed(OTHER, { declared: [{ id: "r_else", type: "related", relatedIssue: { id: "blocker" } }] }),
    ]);

    await backfillTeams({ client, slot: "apiKey", store, now: () => NOW }, ["t_0"]);

    expect(client.backfillIssues).toHaveBeenCalledTimes(1);
    expect(store.relation("r_block")).toBeNull();
    expect(store.relation("r_else")).not.toBeNull();
    expect(store.blockersFor(["blocked"]).get("blocked") ?? []).toEqual([]);
  });
});

describe("the issue-list documents", () => {
  const relationPage = (source: string, field: string): string => {
    const start = source.indexOf(`${field}(first:`);
    expect(start).toBeGreaterThan(-1);
    return source.slice(start, source.indexOf("}\n      }", start));
  };

  it.each([
    ["Tick", TICK],
    ["IssuesBackfill", ISSUES_BACKFILL],
  ])("%s asks whether each relation page was complete", (_name, document) => {
    // Without `hasNextPage` an absent relation cannot be told from one that
    // fell off the page, and nothing may be deleted.
    for (const field of ["relations", "inverseRelations"]) {
      expect(relationPage(document.source, field)).toContain("hasNextPage");
    }
  });

  it("keeps the open-issue walk under this plugin's own complexity budget", () => {
    expect(
      estimateComplexity(ISSUES_BACKFILL.source, ISSUES_BACKFILL.pageSizes ?? {}),
    ).toBeLessThan(SELF_IMPOSED_COMPLEXITY_BUDGET);
  });
});
