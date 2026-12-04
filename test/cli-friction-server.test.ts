import { describe, expect, it } from "vitest";
import { cliServerFixture as fixture } from "./helpers/cli-server.js";

/*
 * Small frictions agents with only `bb linear` ran into, each found live in a
 * thread. Through the real server wiring; only the Linear client is faked.
 */

describe("bb linear issue, for an issue that cannot be read", () => {
  it("names the unbound team and the way in, rather than saying there is no such issue", async () => {
    // Found live: ECO-59 answered "No issue called ECO-59", and the agent
    // reported that bb was connected to a different Linear workspace.
    const { run } = await fixture();
    const result = await run(["issue", "OPS-9"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("OPS team (OPS)");
    expect(result.output).toContain("isn't bound to any bb project");
    expect(result.output).toContain("bb linear bind OPS --role read");
    expect(result.output).not.toContain("No issue called");
  });

  it("still says there is no such issue when the team is bound or unknown", async () => {
    const { run } = await fixture();
    expect((await run(["issue", "ENG-99"])).output).toContain("No issue called ENG-99.");
    expect((await run(["issue", "ZZZ-1"])).output).toContain("No issue called ZZZ-1.");
  });

  it("answers in one call, not with a request to ask again", async () => {
    // "Still reading." suits a panel that refetches. A command line has
    // nobody to refetch for it.
    const { run } = await fixture();
    const result = await run(["issue", "ENG-99"]);
    expect(result.output).not.toContain("Still reading");
  });

  it("gives a write the same explanation", async () => {
    const { run } = await fixture();
    const result = await run(["set", "OPS-9", "--priority", "1"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("OPS team (OPS)");
    expect(result.output).toContain("bb linear bind OPS");
  });
});

describe("bb linear issue --json", () => {
  it("prints the issue as JSON, description whole", async () => {
    // Found live: --json printed the text form, and the agent cut the
    // description out from between two headings.
    const { run } = await fixture();
    const text = "## Outcome\n\n  indented\n";
    expect((await run(["set", "ENG-2", "--description", text, "--parent", "ENG-1"])).exitCode).toBe(0);
    expect((await run(["relate", "ENG-2", "blocks", "ENG-1"])).exitCode).toBe(0);

    const result = await run(["issue", "ENG-2", "--json"]);
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.output) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      id: "b",
      identifier: "ENG-2",
      title: "An issue",
      description: text,
      team: { key: "ENG" },
      state: { name: "unstarted", type: "unstarted" },
      parent: { identifier: "ENG-1", title: "An issue" },
      relations: [{ type: "blocks", inverse: false, identifier: "ENG-1", title: "An issue" }],
      subIssues: [],
    });
    expect(parsed).not.toHaveProperty("comments");
  });

  it("includes comments only when asked", async () => {
    const { run } = await fixture();
    const parsed = JSON.parse((await run(["issue", "ENG-1", "--json", "--comments"])).output) as {
      comments: unknown;
    };
    expect(parsed.comments).toEqual([]);
  });
});

describe("bb linear create --label and --state", () => {
  it("files the issue with its labels and state in one call", async () => {
    // Found live: an agent-filed issue needed a second `set` to get its label.
    const { run, creates } = await fixture();
    const result = await run(["create", "Labelled", "--label", "bug,Agent-Filed", "--state", "started"]);
    expect(result.exitCode).toBe(0);
    expect(creates[0]).toMatchObject({
      title: "Labelled",
      labelIds: ["label_bug", "label_agent-filed"],
      stateId: "doing",
    });
  });

  it("creates nothing for a label the team does not have", async () => {
    const { run, creates } = await fixture();
    const result = await run(["create", "Labelled", "--label", "bug,nope"]);
    expect(result.exitCode).toBe(1);
    expect(creates).toEqual([]);
    expect(result.output).toContain('No label called "nope"');
    expect(result.output).toContain("Nothing was created");
  });

  it("creates nothing for a state the team does not have, and lists the ones it has", async () => {
    const { run, creates } = await fixture();
    const result = await run(["create", "Stated", "--state", "shipped"]);
    expect(result.exitCode).toBe(1);
    expect(creates).toEqual([]);
    expect(result.output).toContain('no state called "shipped"');
    expect(result.output).toContain("started (started), unstarted (unstarted)");
  });
});
