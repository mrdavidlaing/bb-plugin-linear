import { describe, expect, it } from "vitest";
import { cliServerFixture as fixture } from "./helpers/cli-server.js";

/*
 * Parents and relations from the CLI, through the real server wiring.
 *
 * Found live: an agent whose session had only `bb linear` created an issue
 * and could neither file it under its parent nor relate it to its neighbours,
 * because only the agent tools could. Only the Linear client is faked.
 */

describe("bb linear create --parent", () => {
  it("files the new issue under the parent, and says so", async () => {
    const { run, creates } = await fixture();
    const result = await run(["create", "A", "sub-issue", "--parent", "ENG-1"]);
    expect(result.exitCode).toBe(0);
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ title: "A sub-issue", parentId: "a" });
    expect(result.output).toContain("Created ENG-3");
    expect(result.output).toContain("under ENG-1");
  });

  it("creates nothing when the parent cannot be found", async () => {
    // An issue filed at the top level by mistake is worse than no issue: the
    // person who asked for a sub-issue will not go looking for it there.
    const { run, creates } = await fixture();
    const result = await run(["create", "A", "sub-issue", "--parent", "OPS-1"]);
    expect(result.exitCode).toBe(1);
    expect(creates).toEqual([]);
    expect(result.output).toContain("OPS-1");
  });

  it("still creates a top-level issue without the flag", async () => {
    const { run, creates } = await fixture();
    expect((await run(["create", "On", "its", "own"])).exitCode).toBe(0);
    expect(creates[0]).not.toHaveProperty("parentId");
  });
});

describe("bb linear set --parent", () => {
  it("files an existing issue under another", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--parent", "ENG-1"]);
    expect(result.exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { parentId: "a" } }]);
    expect(result.output).toContain("ENG-2: changed parent.");
  });

  it("clears the parent with none", async () => {
    const { run, updates } = await fixture();
    expect((await run(["set", "ENG-2", "--parent", "none"])).exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { parentId: null } }]);
  });

  it("refuses to make an issue its own parent", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--parent", "ENG-2"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
    expect(result.output).toContain("its own parent");
  });

  it("changes nothing when the parent cannot be found", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--parent", "OPS-1", "--priority", "1"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
  });
});

describe("bb linear relate", () => {
  it("records the relation in the direction it was typed", async () => {
    const { run, relations } = await fixture();
    const result = await run(["relate", "ENG-1", "blocks", "ENG-2"]);
    expect(result.exitCode).toBe(0);
    expect(relations).toEqual([{ issueId: "a", relatedIssueId: "b", type: "blocks" }]);
    expect(result.output).toContain("ENG-1 now blocks ENG-2.");
  });

  it("names the relation for the types that have no direction", async () => {
    const { run, relations } = await fixture();
    const result = await run(["relate", "ENG-1", "related", "ENG-2"]);
    expect(relations).toEqual([{ issueId: "a", relatedIssueId: "b", type: "related" }]);
    expect(result.output).toContain("ENG-1 is now marked related to ENG-2.");
  });

  it("refuses an issue outside the project's teams", async () => {
    const { run, relations } = await fixture();
    const result = await run(["relate", "ENG-1", "blocks", "OPS-1"]);
    expect(result.exitCode).toBe(1);
    expect(relations).toEqual([]);
  });

  it("refuses to relate an issue to itself", async () => {
    const { run, relations } = await fixture();
    const result = await run(["relate", "ENG-1", "blocks", "ENG-1"]);
    expect(result.exitCode).toBe(1);
    expect(relations).toEqual([]);
  });
});

describe("bb linear issue", () => {
  it("shows the parent and the relations, so a link made here can be read back here", async () => {
    // Found live: after `set --parent`, the only place the CLI showed the
    // link was the parent's sub-issue list.
    const { run } = await fixture();
    expect((await run(["set", "ENG-2", "--parent", "ENG-1"])).exitCode).toBe(0);
    expect((await run(["relate", "ENG-2", "blocks", "ENG-1"])).exitCode).toBe(0);

    const child = await run(["issue", "ENG-2"]);
    expect(child.exitCode).toBe(0);
    expect(child.output).toContain("Parent: ENG-1 — An issue");
    expect(child.output).toContain("blocks: ENG-1 — An issue");

    const other = await run(["issue", "ENG-1"]);
    expect(other.output).toContain("blocked by: ENG-2 — An issue");
    expect(other.output).not.toContain("Parent:");
  });
});

describe("bb linear set --description", () => {
  it("replaces the description, keeping its line breaks", async () => {
    const { run, updates } = await fixture();
    const text = "## Outcome\n\n```mermaid\nflowchart LR\n  a --> b\n```";
    const result = await run(["set", "ENG-2", "--description", text]);
    expect(result.exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { description: text } }]);
    expect(result.output).toContain("ENG-2: changed description.");
  });

  it("clears the description with none", async () => {
    const { run, updates } = await fixture();
    expect((await run(["set", "ENG-2", "--description", "none"])).exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { description: null } }]);
  });

  it("refuses an empty description rather than wiping the issue by accident", async () => {
    // `--description "$(cat missing-file)"` arrives as an empty string.
    const { run, updates } = await fixture();
    for (const argv of [
      ["set", "ENG-2", "--description="],
      ["set", "ENG-2", "--description", "  \n"],
      ["set", "ENG-2", "--description"],
    ]) {
      const result = await run(argv);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("--description needs some text, or none");
    }
    expect(updates).toEqual([]);
  });
});
