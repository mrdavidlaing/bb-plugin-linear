import { describe, expect, it } from "vitest";
import { readHealth, resolveMilestone } from "../src/projects.js";
import { toolsFor } from "../src/tools.js";
import { cliServerFixture } from "./helpers/cli-server.js";
import { issue, NOW } from "./helpers/store.js";

/*
 * Project milestones and project status updates, through the real server
 * wiring with only the Linear client faked.
 *
 * Found live: a thread running a deployment out of a Linear project could add
 * an issue to the project but not to one of its milestones, could not tell
 * which milestone an issue was in, and could neither read nor post the
 * project's status update — so it drove Linear's web UI through a browser,
 * eleven issues in a row.
 */

const project = (id: string, name: string) => ({
  id,
  name,
  description: null,
  url: `https://linear.app/acme/project/${id}`,
  statusId: null,
  leadId: null,
  startDate: null,
  targetDate: null,
  progress: 0.4,
  updatedAt: NOW,
});

const milestone = (id: string, projectId: string, name: string, sortOrder: number) => ({
  id,
  projectId,
  name,
  targetDate: null,
  sortOrder,
  updatedAt: NOW,
});

/** What Linear answers for the Deploy project, with a milestone the mirror
 *  has not seen yet and an update Linear considers stale. */
const DEPLOY_LIVE = {
  project: {
    id: "deploy",
    name: "Deploy",
    url: "https://linear.app/acme/project/deploy",
    health: "atRisk",
    healthUpdatedAt: "2026-12-01T09:00:00.000Z",
    lastUpdate: {
      id: "upd_1",
      body: "Cutover slipped a day.\n\n- DNS is done",
      health: "atRisk",
      createdAt: "2026-12-01T09:00:00.000Z",
      url: "https://linear.app/acme/project/deploy#projectUpdate-upd_1",
      isStale: true,
      user: { id: "u1", displayName: "Ada" },
    },
    projectMilestones: {
      nodes: [
        { id: "m1", name: "Week 1 — cutover", targetDate: "2026-12-10", sortOrder: 1, updatedAt: "2026-12-01T09:00:00.000Z" },
        { id: "m2", name: "Week 2 — cleanup", targetDate: null, sortOrder: 2, updatedAt: "2026-12-01T09:00:00.000Z" },
        { id: "m3", name: "Week 3 — review", targetDate: null, sortOrder: 3, updatedAt: "2026-12-01T09:00:00.000Z" },
      ],
      pageInfo: { hasNextPage: false },
    },
  },
};

async function fixture(extra: Record<string, (...args: never[]) => unknown> = {}) {
  const base = await cliServerFixture(extra);
  const { store } = base;
  store.putProjects(
    [project("deploy", "Deploy"), project("other", "Other project"), project("ops_only", "Ops only")],
    [
      { projectId: "deploy", teamId: "team_eng" },
      { projectId: "other", teamId: "team_eng" },
      { projectId: "ops_only", teamId: "team_ops" },
    ],
  );
  store.putMilestones([
    milestone("m1", "deploy", "Week 1 — cutover", 1),
    milestone("m2", "deploy", "Week 2 — cleanup", 2),
    milestone("mo", "other", "Elsewhere", 1),
  ]);
  store.putIssues(
    [
      // ENG-1 is in no project; ENG-2 is in Deploy, in its first milestone.
      issue({ id: "b", identifier: "ENG-2", number: 2, stateId: "todo", projectId: "deploy", milestoneId: "m1" }),
    ],
    NOW,
  );
  const tool = async (name: string, input: Record<string, unknown>) =>
    JSON.stringify(
      await base.harness.behavior.callAgentTool(name, input, { threadId: "t", projectId: "p" } as never),
    );
  return { ...base, tool };
}

/** A fixture whose Linear answers project reads and records project updates. */
async function liveFixture(payload: Record<string, unknown> = { success: true }) {
  const posts: Record<string, unknown>[] = [];
  const base = await fixture({
    projectStatus: (async () => DEPLOY_LIVE) as never,
    createProjectUpdate: (async (input: Record<string, unknown>) => {
      posts.push(input);
      return {
        projectUpdateCreate: {
          projectUpdate: {
            id: input["id"],
            health: input["health"],
            createdAt: "2026-12-09T09:00:00.000Z",
            url: "https://linear.app/acme/project/deploy#projectUpdate-new",
            project: { id: input["projectId"] },
          },
          ...payload,
        },
      };
    }) as never,
  });
  return { ...base, posts };
}

describe("reading an issue's project and milestone", () => {
  it("bb linear issue --json carries both, with the ids a write takes", async () => {
    const { run } = await fixture();
    const result = await run(["issue", "ENG-2", "--json"]);
    expect(result.exitCode).toBe(0);
    const data = JSON.parse(result.output) as Record<string, unknown>;
    expect(data["project"]).toEqual({ id: "deploy", name: "Deploy" });
    expect(data["milestone"]).toEqual({ id: "m1", name: "Week 1 — cutover", targetDate: null });
  });

  it("says an issue is in no project, rather than saying nothing", async () => {
    // "No project" is the fact that explains why an issue is missing from a
    // project's board.
    const { run } = await fixture();
    const text = await run(["issue", "ENG-1"]);
    expect(text.output).toContain("Project: none");
    expect(text.output).not.toContain("Milestone:");
    const data = JSON.parse((await run(["issue", "ENG-1", "--json"])).output) as Record<string, unknown>;
    expect(data["project"]).toBeNull();
    expect(data["milestone"]).toBeNull();
  });

  it("linear_issue_get names both", async () => {
    const { tool } = await fixture();
    const text = await tool("linear_issue_get", { issue: "ENG-2" });
    expect(text).toContain("Project: Deploy (project id deploy)");
    expect(text).toContain("Milestone: Week 1 — cutover (milestone id m1)");
  });
});

describe("bb linear set --milestone", () => {
  it("sets a milestone of the issue's project by name, readable straight back", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--milestone", "week 2"]);
    expect(result.exitCode).toBe(0);
    // The project is re-stated only by the fake's echo, never by the patch.
    expect(updates).toEqual([{ issueId: "b", input: { projectMilestoneId: "m2" } }]);
    expect(result.output).toContain("ENG-2: changed milestone.");
  });

  it("clears it with none", async () => {
    const { run, updates } = await fixture();
    expect((await run(["set", "ENG-2", "--milestone", "none"])).exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { projectMilestoneId: null } }]);
  });

  it("refuses when the issue has no project, and says to set one first", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-1", "--milestone", "Week 1"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
    expect(result.output).toContain("ENG-1 is not in a project");
    expect(result.output).toContain("Set its project first");
  });

  it("refuses a milestone from another project, naming the milestone and the project", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--milestone", "Elsewhere"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
    expect(result.output).toContain('Project "Deploy" has no milestone matching "Elsewhere"');
    expect(result.output).toContain("Week 1 — cutover, Week 2 — cleanup");
  });

  it("takes the project and the milestone in one call", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-1", "--project", "Other", "--milestone", "Elsewhere"]);
    expect(result.exitCode).toBe(0);
    expect(updates).toEqual([
      { issueId: "a", input: { projectId: "other", projectMilestoneId: "mo" } },
    ]);
  });

  it("checks the milestone against the project being set, not the one being left", async () => {
    const { run, updates } = await fixture();
    // ENG-2 is in Deploy; Week 2 is Deploy's, so it cannot follow to Other.
    const result = await run(["set", "ENG-2", "--project", "Other", "--milestone", "Week 2"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
    expect(result.output).toContain('Project "Other project" has no milestone matching "Week 2"');
  });

  it("refuses a milestone alongside --project none", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--project", "none", "--milestone", "Week 1"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
  });

  it("refuses an ambiguous name by listing the candidates", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--milestone", "Week"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
    expect(result.output).toContain('"Week" matches 2 milestones in project "Deploy"');
  });

  it("finds a milestone created since the last sync by re-reading the project", async () => {
    const { run, updates } = await liveFixture();
    const result = await run(["set", "ENG-2", "--milestone", "Week 3"]);
    expect(result.exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { projectMilestoneId: "m3" } }]);
  });

  it("says the list is the local copy when Linear cannot be reached to re-read it", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--milestone", "Week 3"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
    expect(result.output).toContain("Linear could not be reached");
  });
});

describe("linear_issue_update with a milestone", () => {
  it("sets a milestone of the issue's project", async () => {
    const { tool, updates } = await fixture();
    const text = await tool("linear_issue_update", { issue: "ENG-2", milestoneId: "m2" });
    expect(updates).toEqual([{ issueId: "b", input: { projectMilestoneId: "m2" } }]);
    expect(text).toContain("Changed milestone on ENG-2");
  });

  it("refuses a milestone of another project, naming both projects", async () => {
    const { tool, updates } = await fixture();
    const text = await tool("linear_issue_update", { issue: "ENG-2", milestoneId: "mo" });
    expect(updates).toEqual([]);
    expect(text).toContain('Milestone \\"Elsewhere\\" belongs to project \\"Other project\\"');
    expect(text).toContain('ENG-2 is in project \\"Deploy\\"');
    // And what it could have been, with the ids the retry needs.
    expect(text).toContain("Week 2 — cleanup (id m2)");
  });

  it("refuses when the issue has no project", async () => {
    const { tool, updates } = await fixture();
    const text = await tool("linear_issue_update", { issue: "ENG-1", milestoneId: "m1" });
    expect(updates).toEqual([]);
    expect(text).toContain("Set its project first");
  });

  it("accepts the project and the milestone together", async () => {
    const { tool, updates } = await fixture();
    await tool("linear_issue_update", { issue: "ENG-1", projectId: "deploy", milestoneId: "m1" });
    expect(updates).toEqual([
      { issueId: "a", input: { projectId: "deploy", projectMilestoneId: "m1" } },
    ]);
  });

  it("clears with null without consulting anything", async () => {
    const { tool, updates } = await fixture();
    await tool("linear_issue_update", { issue: "ENG-2", milestoneId: null });
    expect(updates).toEqual([{ issueId: "b", input: { projectMilestoneId: null } }]);
  });
});

describe("creating an issue in a project", () => {
  it("bb linear create --project --milestone files it in both", async () => {
    const { run, creates } = await fixture();
    const result = await run(["create", "A", "task", "--project", "Deploy", "--milestone", "Week 1"]);
    expect(result.exitCode).toBe(0);
    expect(creates[0]).toMatchObject({ title: "A task", projectId: "deploy", projectMilestoneId: "m1" });
  });

  it("creates nothing when the project is not one of the team's", async () => {
    const { run, creates } = await fixture();
    const result = await run(["create", "A", "task", "--project", "Ops only"]);
    expect(result.exitCode).toBe(1);
    expect(creates).toEqual([]);
    expect(result.output).toContain("Nothing was created");
  });

  it("creates nothing for a milestone without its project", async () => {
    const { run, creates } = await fixture();
    const result = await run(["create", "A", "task", "--milestone", "Week 1"]);
    expect(result.exitCode).toBe(1);
    expect(creates).toEqual([]);
    expect(result.output).toContain("--milestone needs --project");
  });

  it("creates nothing for a milestone of a different project", async () => {
    const { run, creates } = await fixture();
    const result = await run(["create", "A", "task", "--project", "Deploy", "--milestone", "Elsewhere"]);
    expect(result.exitCode).toBe(1);
    expect(creates).toEqual([]);
  });

  it("says so when a sub-issue landed in no project although its parent is in one", async () => {
    // Found live: sub-issues were missing from the project's board until
    // somebody noticed, because nothing said so at the time.
    const { run } = await fixture();
    const result = await run(["create", "A", "sub-issue", "--parent", "ENG-2"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(
      'Note: ENG-3 is in no project, although its parent ENG-2 is in "Deploy".',
    );
  });

  it("says nothing of the sort when the sub-issue was given the project", async () => {
    const { run, creates } = await fixture();
    const result = await run(["create", "A", "sub-issue", "--parent", "ENG-2", "--project", "Deploy"]);
    expect(creates[0]).toMatchObject({ parentId: "b", projectId: "deploy" });
    expect(result.output).not.toContain("Note:");
  });

  it("linear_issue_create takes ids, and refuses a project the team does not work on", async () => {
    const { tool, creates } = await fixture();
    const refusedText = await tool("linear_issue_create", { title: "A task", projectId: "ops_only" });
    expect(creates).toEqual([]);
    expect(refusedText).toContain("Nothing was created");

    await tool("linear_issue_create", { title: "A task", projectId: "deploy", milestoneId: "m2" });
    expect(creates[0]).toMatchObject({ projectId: "deploy", projectMilestoneId: "m2" });

    const noProject = await tool("linear_issue_create", { title: "A task", milestoneId: "m2" });
    expect(creates).toHaveLength(1);
    expect(noProject).toContain("Nothing was created");
  });
});

describe("reading a project", () => {
  it("lists the projects with the ids a write takes", async () => {
    const { run, tool } = await fixture();
    const result = await run(["project"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Deploy — 40%, 2 milestones — id deploy");
    // Not a project of a team this bb project is bound to.
    expect(result.output).not.toContain("Ops only");
    expect(await tool("linear_project_list", {})).toContain("id deploy");
  });

  it("shows full milestone names with ids, the latest update, and that one is overdue", async () => {
    const { run, tool, store } = await liveFixture();
    const result = await run(["project", "Deploy"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Deploy — project id deploy");
    expect(result.output).toContain("Health: at risk");
    expect(result.output).toContain("Week 1 — cutover — target 2026-12-10 — id m1");
    expect(result.output).toContain("Week 3 — review — id m3");
    expect(result.output).toContain("Latest update: at risk — by Ada");
    expect(result.output).toContain("Overdue: Linear marks this update as stale");
    expect(result.output).toContain("Cutover slipped a day.");
    // The read also taught the mirror the milestone it had not seen.
    expect(store.milestone("m3")?.name).toBe("Week 3 — review");

    expect(await tool("linear_project_get", { project: "deploy" })).toContain("Week 3 — review");
  });

  it("--json is the same project as fields", async () => {
    const { run } = await liveFixture();
    const data = JSON.parse((await run(["project", "Deploy", "--json"])).output) as {
      live: boolean;
      health: string;
      milestones: { id: string; name: string }[];
      lastUpdate: { health: string; author: string; overdue: boolean; body: string };
    };
    expect(data.live).toBe(true);
    expect(data.health).toBe("atRisk");
    expect(data.milestones.map((entry) => entry.id)).toEqual(["m1", "m2", "m3"]);
    expect(data.lastUpdate).toMatchObject({ health: "atRisk", author: "Ada", overdue: true });
  });

  it("still answers from the local copy when Linear cannot be reached, and says so", async () => {
    const { run } = await fixture();
    const result = await run(["project", "Deploy"]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain("Week 2 — cleanup — id m2");
    expect(result.output).toContain("Linear could not be reached");
    const data = JSON.parse((await run(["project", "Deploy", "--json"])).output) as Record<string, unknown>;
    expect(data["live"]).toBe(false);
    expect(data["lastUpdate"]).toBeNull();
  });

  it("refuses a project outside the bound teams by not finding it", async () => {
    const { run } = await fixture();
    const result = await run(["project", "Ops only"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('No project matching "Ops only"');
  });
});

describe("posting a project update", () => {
  it("posts the health and the body, once, and says what it posted", async () => {
    const { run, posts } = await liveFixture();
    const result = await run(["project-update", "Deploy", "--health", "at-risk", "Cutover", "slipped.", "--", "--flags stay text"]);
    expect(result.exitCode).toBe(0);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      projectId: "deploy",
      health: "atRisk",
      body: "Cutover slipped. --flags stay text",
    });
    // A client-generated id, so a deliberate retry is not a second update.
    expect(typeof posts[0]!["id"]).toBe("string");
    expect(result.output).toContain('Posted an update on "Deploy", marked at risk.');
  });

  it("never defaults the health: Linear would read a missing one as on track", async () => {
    const { run, posts } = await liveFixture();
    for (const argv of [
      ["project-update", "Deploy", "All", "fine"],
      ["project-update", "Deploy", "--health", "great", "All", "fine"],
    ]) {
      const result = await run(argv);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("--health takes on-track, at-risk or off-track");
    }
    expect(posts).toEqual([]);
  });

  it("refuses a project this bb project can read but not write", async () => {
    const { run, posts, harness } = await liveFixture();
    expect(
      (await harness.behavior.runCli(["bind", "OPS", "--project", "p", "--role", "read"])).exitCode,
    ).toBe(0);
    const result = await run(["project-update", "Ops only", "--health", "on-track", "Fine"]);
    expect(result.exitCode).toBe(1);
    expect(posts).toEqual([]);
    expect(result.output).toContain('can read "Ops only" but cannot post to it');
  });

  it("reports a refusal Linear sent on an HTTP 200", async () => {
    const { run } = await liveFixture({ success: false });
    const result = await run(["project-update", "Deploy", "--health", "on-track", "Fine"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("Linear didn't post that project update");
  });

  it("reports a success that came back with no update", async () => {
    const { run } = await liveFixture({ success: true, projectUpdate: null });
    const result = await run(["project-update", "Deploy", "--health", "on-track", "Fine"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("returned nothing");
  });

  it("linear_project_update_post posts the same way", async () => {
    const { tool, posts } = await liveFixture();
    const text = await tool("linear_project_update_post", {
      project: "Deploy",
      health: "offTrack",
      body: "Blocked on DNS.",
    });
    expect(posts[0]).toMatchObject({ projectId: "deploy", health: "offTrack", body: "Blocked on DNS." });
    expect(text).toContain("marked off track");
  });
});

describe("which setting offers what", () => {
  it("reads a project at every setting, and posts an update only at Full", () => {
    expect(toolsFor("off")).toContain("linear_project_get");
    // Stricter than a comment: an update sets the project's reported health
    // for everyone who follows it.
    expect(toolsFor("comment")).not.toContain("linear_project_update_post");
    expect(toolsFor("full")).toContain("linear_project_update_post");
  });
});

describe("readHealth", () => {
  it("reads the spellings people type, and nothing else", () => {
    expect(readHealth("onTrack")).toBe("onTrack");
    expect(readHealth("at-risk")).toBe("atRisk");
    expect(readHealth("Off Track")).toBe("offTrack");
    expect(readHealth("off_track")).toBe("offTrack");
    expect(readHealth("fine")).toBeNull();
    expect(readHealth(undefined)).toBeNull();
  });
});

describe("resolveMilestone", () => {
  it("does not ask Linear when the mirror already has the answer", async () => {
    let asked = 0;
    const rows = [milestone("m1", "deploy", "Week 1", 1)];
    const found = await resolveMilestone({
      reads: {
        project: () => project("deploy", "Deploy"),
        milestone: (id) => rows.find((row) => row.id === id) ?? null,
        milestones: () => rows,
      },
      refresh: async () => {
        asked += 1;
        return true;
      },
      issue: "ENG-1",
      projectId: "deploy",
      wanted: "m1",
      by: "id",
    });
    expect(found).toMatchObject({ id: "m1" });
    expect(asked).toBe(0);
  });
});
