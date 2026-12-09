import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import { createLinearClient } from "../src/linear/client.js";
import { queryFailed } from "../src/linear/errors.js";
import type { FetchLike } from "../src/linear/transport.js";
import { createStore } from "../src/store/store.js";
import { cliServerFixture as fixture } from "./helpers/cli-server.js";
import { issue, NOW, state, team } from "./helpers/store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function seedMembers(store: ReturnType<typeof createStore>) {
  store.putMembers([
    {
      id: "u_me",
      name: "Ada Lovelace",
      displayName: "ada",
      email: "ada@example.com",
      avatarUrl: null,
      active: true,
      isApp: false,
      isMe: true,
      updatedAt: NOW,
    },
    {
      id: "u_grace",
      name: "Grace Hopper",
      displayName: "ghopper",
      email: "grace@example.com",
      avatarUrl: null,
      active: true,
      isApp: false,
      isMe: false,
      updatedAt: NOW,
    },
    {
      id: "u_alex1",
      name: "Alex Chen",
      displayName: "alex",
      email: "alex.chen@example.com",
      avatarUrl: null,
      active: true,
      isApp: false,
      isMe: false,
      updatedAt: NOW,
    },
    {
      id: "u_alex2",
      name: "Alex Rivera",
      displayName: "alex",
      email: "alex.rivera@example.com",
      avatarUrl: null,
      active: true,
      isApp: false,
      isMe: false,
      updatedAt: NOW,
    },
  ]);
}

describe("silent write failure guards", () => {
  it("fails loudly with non-zero exit when create receives an empty GraphQL error", async () => {
    const { run } = await fixture({
      createIssue: async () => {
        throw queryFailed([{ message: "" }], 200);
      },
    });
    const result = await run(["create", "Broken create"]);
    expect(result.exitCode).toBe(1);
    expect(result.output.trim()).not.toBe("");
    expect(result.output).toContain("Linear rejected the request.");
  });

  it("fails loudly when create returns a null payload or an issue with no identifier", async () => {
    const nullPayload = await fixture({
      createIssue: async () => ({ issueCreate: null }),
    });
    const res1 = await nullPayload.run(["create", "Null payload"]);
    expect(res1.exitCode).toBe(1);
    expect(res1.output).toContain("empty response");

    const missingId = await fixture({
      createIssue: async () => ({
        issueCreate: { success: true, issue: { id: "new", identifier: "" } },
      }),
    });
    const res2 = await missingId.run(["create", "Missing identifier"]);
    expect(res2.exitCode).toBe(1);
    expect(res2.output).toContain("returned no identifier");
  });

  it("fails loudly with non-zero exit across comment, set, relabel, move, assign, project-update, and attach", async () => {
    const blankError = async () => {
      throw queryFailed([{ message: "   " }], 200);
    };
    const { run, store } = await fixture({
      createComment: blankError,
      updateIssue: blankError,
      createProjectUpdate: blankError,
      attachmentsForUrl: async () => ({ attachmentsForURL: { nodes: [] } }),
      linkUrl: blankError,
    });
    seedMembers(store);
    store.putIssues(
      [issue({ id: "a", identifier: "ENG-1", number: 1, stateId: "todo", labelIds: ["label_bug"] })],
      NOW,
    );
    store.putProjects(
      [
        {
          id: "proj_1",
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
      ],
      [{ projectId: "proj_1", teamId: "team_eng" }],
    );

    const commands: string[][] = [
      ["comment", "ENG-1", "Hello"],
      ["set", "ENG-1", "--priority", "1"],
      ["set", "ENG-1", "--label", "-bug"],
      ["relabel", "--from", "bug", "--to", "agent-filed"],
      ["move", "ENG-1", "started"],
      ["assign", "ENG-1", "grace@example.com"],
      ["project-update", "Alpha", "--health", "on-track", "All good"],
      ["attach", "ENG-1", "https://example.com/spec"],
    ];

    for (const argv of commands) {
      const result = await run(argv);
      expect(result.exitCode, argv.join(" ")).toBe(1);
      expect(result.output.trim(), argv.join(" ")).toContain("Linear rejected the request.");
    }
  });

  it("retries comment once on transient fetch failed, but never retries create", async () => {
    const commentIds: string[] = [];
    let commentAttempts = 0;
    let createAttempts = 0;

    const fetchImpl: FetchLike = async (_url, init) => {
      const parsed = JSON.parse(init.body) as {
        operationName: string;
        variables: { input?: { id?: string } };
      };
      if (parsed.operationName === "CommentCreate") {
        commentAttempts += 1;
        if (parsed.variables.input?.id) commentIds.push(parsed.variables.input.id);
        if (commentAttempts === 1) {
          throw Object.assign(new Error("fetch failed"), { name: "TypeError" });
        }
        return {
          status: 200,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({
              data: {
                commentCreate: {
                  success: true,
                  comment: {
                    id: parsed.variables.input?.id ?? "c_1",
                    body: "Hello",
                    url: null,
                    createdAt: "2026-12-09T00:00:00.000Z",
                    updatedAt: "2026-12-09T00:00:00.000Z",
                    editedAt: null,
                    resolvedAt: null,
                    user: null,
                    parent: null,
                    issue: { id: "a" },
                    resolvingUser: null,
                  },
                },
              },
            }),
        };
      }
      if (parsed.operationName === "IssueCreate") {
        createAttempts += 1;
        throw Object.assign(new Error("fetch failed"), { name: "TypeError" });
      }
      return {
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({ data: {} }),
      };
    };

    const { bb, harness } = createFakePluginHost({
      pluginId: "linear",
      settings: { apiKey: "lin_api_TESTKEY0123456789", allowWrites: true },
      sdk: { projects: { list: async () => ({ projects: [] }) as never } },
    });
    cleanups.push(() => harness.lifecycle.dispose());
    await createPlugin((session) =>
      createLinearClient(session, { fetchImpl, sleep: async () => {}, retryDelayMs: 0 }),
    )(bb as never);

    const store = createStore(bb.storage.database() as never);
    store.putTeams([team("team_eng", "ENG")], NOW);
    store.replaceWorkflowStates("team_eng", [state("todo", "team_eng", "unstarted")]);
    store.putIssues([issue({ id: "a", identifier: "ENG-1", number: 1, stateId: "todo" })], NOW);
    expect((await harness.behavior.runCli(["bind", "ENG", "--project", "p"])).exitCode).toBe(0);

    const commentRes = await harness.behavior.runCli(["comment", "ENG-1", "Hello"], {
      projectId: "p",
    });
    expect(commentRes.exitCode).toBe(0);
    expect(commentRes.stdout).toContain("Commented on ENG-1.");
    expect(commentAttempts).toBe(2);
    // Both comment attempts carry the exact same client-generated UUID.
    expect(commentIds).toHaveLength(2);
    expect(commentIds[0]).toBe(commentIds[1]);

    const createRes = await harness.behavior.runCli(["create", "Do not retry me"], {
      projectId: "p",
    });
    expect(createRes.exitCode).toBe(1);
    expect(createRes.stderr).toContain("Couldn't reach Linear: fetch failed");
    // Only 1 request for create: creates are never retried blindly.
    expect(createAttempts).toBe(1);
  });
});

describe("assign by email and display name", () => {
  it("assigns by email, quoted full name, and unquoted full name", async () => {
    const { run, store, updates } = await fixture();
    seedMembers(store);

    const byEmail = await run(["assign", "ENG-2", "grace@example.com"]);
    expect(byEmail.exitCode).toBe(0);
    expect(byEmail.output).toContain("ENG-2 assigned to ghopper.");
    expect(updates[0]).toEqual({ issueId: "b", input: { assigneeId: "u_grace" } });

    const byFullName = await run(["assign", "ENG-2", "Grace Hopper"]);
    expect(byFullName.exitCode).toBe(0);
    expect(updates[1]).toEqual({ issueId: "b", input: { assigneeId: "u_grace" } });

    const byUnquoted = await run(["assign", "ENG-2", "Grace", "Hopper"]);
    expect(byUnquoted.exitCode).toBe(0);
    expect(updates[2]).toEqual({ issueId: "b", input: { assigneeId: "u_grace" } });
  });

  it("refuses unknown and ambiguous assignees on assign, and lets email disambiguate", async () => {
    const { run, store, updates } = await fixture();
    seedMembers(store);

    const miss = await run(["assign", "ENG-1", "someone@example.com"]);
    expect(miss.exitCode).toBe(1);
    expect(miss.output).toContain('No member matching "someone@example.com"');
    expect(updates).toEqual([]);

    const amb = await run(["assign", "ENG-1", "alex"]);
    expect(amb.exitCode).toBe(1);
    expect(amb.output).toContain("matches 2 members");
    expect(amb.output).toContain("alex.chen@example.com");
    expect(amb.output).toContain("alex.rivera@example.com");
    expect(updates).toEqual([]);

    const disamb = await run(["assign", "ENG-1", "alex.rivera@example.com"]);
    expect(disamb.exitCode).toBe(0);
    expect(updates[0]).toEqual({ issueId: "a", input: { assigneeId: "u_alex2" } });
  });

  it("resolves --assignee on create by email or name and never silently leaves it unassigned", async () => {
    const { run, store, creates } = await fixture();
    seedMembers(store);

    const byEmail = await run(["create", "Via email", "--assignee", "grace@example.com"]);
    expect(byEmail.exitCode).toBe(0);
    expect(byEmail.output).toContain("ENG-3");
    expect(creates[0]).toMatchObject({ title: "Via email", assigneeId: "u_grace" });

    const byName = await run(["create", "Via name", "--assignee", "Grace Hopper"]);
    expect(byName.exitCode).toBe(0);
    expect(creates[1]).toMatchObject({ title: "Via name", assigneeId: "u_grace" });

    const miss = await run(["create", "Unknown assignee", "--assignee", "nobody@example.com"]);
    expect(miss.exitCode).toBe(1);
    expect(miss.output).toContain('No member matching "nobody@example.com"');
    expect(miss.output).toContain("Nothing was created");
    expect(creates).toHaveLength(2);

    const amb = await run(["create", "Ambiguous assignee", "--assignee", "alex"]);
    expect(amb.exitCode).toBe(1);
    expect(amb.output).toContain("matches 2 members");
    expect(amb.output).toContain("Nothing was created");
    expect(creates).toHaveLength(2);

    const bare = await run(["create", "Bare flag", "--assignee"]);
    expect(bare.exitCode).toBe(1);
    expect(bare.output).toContain("Nothing was created");
    expect(creates).toHaveLength(2);
  });

  it("filters issues by email or display name on bb linear issues --assignee", async () => {
    const { run, store } = await fixture();
    seedMembers(store);
    store.putIssues(
      [
        issue({ id: "a", identifier: "ENG-1", number: 1, stateId: "todo", assigneeId: "u_grace" }),
        issue({ id: "b", identifier: "ENG-2", number: 2, stateId: "todo", assigneeId: "u_me" }),
      ],
      NOW,
    );

    const byEmail = await run(["issues", "--assignee", "grace@example.com"]);
    expect(byEmail.exitCode).toBe(0);
    expect(byEmail.output).toContain("ENG-1");
    expect(byEmail.output).not.toContain("ENG-2");

    const miss = await run(["issues", "--assignee", "nobody@example.com"]);
    expect(miss.exitCode).toBe(1);
    expect(miss.output).toContain('No member matching "nobody@example.com"');
  });
});
