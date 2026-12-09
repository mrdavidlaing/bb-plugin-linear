import { afterEach, expect } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../../server.js";
import type { LinearClient } from "../../src/linear/client.js";
import type { IssueNode } from "../../src/linear/types.js";
import { createStore } from "../../src/store/store.js";
import { issue, NOW, state, team } from "./store.js";

/*
 * The CLI through the real server wiring, with only the Linear client faked:
 * a project "p" bound to ENG, a second team OPS that nothing is bound to.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const CREATED: IssueNode = {
  id: "new",
  identifier: "ENG-3",
  number: 3,
  title: "A sub-issue",
  description: null,
  url: "https://linear.app/acme/issue/ENG-3",
  branchName: null,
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
  createdAt: "2026-08-12T09:00:00.000Z",
  updatedAt: "2026-08-12T09:00:00.000Z",
  team: { id: "team_eng" },
  state: { id: "todo" },
  assignee: null,
  creator: null,
  project: null,
  projectMilestone: null,
  cycle: null,
  parent: { id: "a" },
};

export async function cliServerFixture(
  // Extra Linear client methods a test wants answered. Anything not named
  // here or below still fails loudly.
  extra: Record<string, (...args: never[]) => unknown> = {},
) {
  const creates: Record<string, unknown>[] = [];
  const updates: { issueId: string; input: Record<string, unknown> }[] = [];
  const relations: Record<string, unknown>[] = [];

  // Anything else fails loudly, so a passing test cannot have leaned on a
  // Linear call it did not mean to make — a lookup of a missing issue included.
  const client = new Proxy({} as LinearClient, {
    get: (_target, name) => {
      if (name === "then") return undefined;
      if (typeof name === "string" && name in extra) return extra[name];
      if (name === "createIssue") {
        return async (input: Record<string, unknown>) => {
          creates.push(input);
          return {
            issueCreate: {
              success: true,
              issue: {
                ...CREATED,
                project: typeof input["projectId"] === "string" ? { id: input["projectId"] } : null,
                projectMilestone:
                  typeof input["projectMilestoneId"] === "string"
                    ? { id: input["projectMilestoneId"] }
                    : null,
              },
            },
          };
        };
      }
      if (name === "updateIssue") {
        return async (issueId: string, input: Record<string, unknown>) => {
          updates.push({ issueId, input });
          return {
            issueUpdate: {
              success: true,
              issue: {
                ...CREATED,
                id: issueId,
                identifier: "ENG-2",
                number: 2,
                title: "An issue",
                parent: typeof input["parentId"] === "string" ? { id: input["parentId"] } : null,
                description: typeof input["description"] === "string" ? input["description"] : null,
                project: typeof input["projectId"] === "string" ? { id: input["projectId"] } : null,
                projectMilestone:
                  typeof input["projectMilestoneId"] === "string"
                    ? { id: input["projectMilestoneId"] }
                    : null,
              },
            },
          };
        };
      }
      if (name === "createRelation") {
        return async (input: { issueId: string; relatedIssueId: string; type: string }) => {
          relations.push(input);
          return {
            issueRelationCreate: {
              success: true,
              issueRelation: {
                id: "rel_new",
                type: input.type,
                issue: { id: input.issueId },
                relatedIssue: { id: input.relatedIssueId },
              },
            },
          };
        };
      }
      return async () => {
        throw new Error(`Linear client method ${String(name)} is not faked`);
      };
    },
  });

  const { bb, harness } = createFakePluginHost({
    pluginId: "linear",
    settings: { apiKey: "lin_api_test", allowWrites: true },
    sdk: { projects: { list: async () => ({ projects: [] }) as never } },
  });
  cleanups.push(() => harness.lifecycle.dispose());
  await createPlugin(() => client)(bb as never);

  const store = createStore(bb.storage.database() as never);
  store.putTeams([team("team_eng", "ENG"), team("team_ops", "OPS")], NOW);
  store.replaceWorkflowStates("team_eng", [
    state("todo", "team_eng", "unstarted"),
    state("doing", "team_eng", "started"),
  ]);
  store.putLabels(
    ["bug", "agent-filed"].map((name) => ({
      id: `label_${name}`,
      teamId: "team_eng",
      name,
      color: null,
      parentId: null,
      isGroup: false,
      updatedAt: NOW,
    })),
  );
  store.putIssues(
    [
      issue({ id: "a", identifier: "ENG-1", number: 1, stateId: "todo" }),
      issue({ id: "b", identifier: "ENG-2", number: 2, stateId: "todo" }),
      // A team no project here is bound to.
      issue({ id: "o", identifier: "OPS-1", number: 1, teamId: "team_ops" }),
    ],
    NOW,
  );
  expect((await harness.behavior.runCli(["bind", "ENG", "--project", "p"])).exitCode).toBe(0);

  const run = async (argv: string[]) => {
    // Run from inside the bound project, as an agent's shell is.
    const result = await harness.behavior.runCli(argv, { projectId: "p" });
    return { exitCode: result.exitCode, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  };
  return { run, harness, store, creates, updates, relations };
}
