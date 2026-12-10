import { WORK_ACTIONS, type WorkAction } from "./store/thread-work.js";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { crossTeamRefusal, missingIssueMessage, scopeFor, teamKeyOf, type Scope } from "./bindings.js";
import type { LinearClient } from "./linear/client.js";
import { describeError } from "./linear/errors.js";
import {
  attachUrl,
  clientId,
  createIssue,
  editComment,
  postComment,
  postProjectUpdate,
  react,
  relateIssues,
  setParent,
  updateIssue,
  type MutationDeps,
} from "./mutations.js";
import {
  findMatchingLabels,
  formatLabelReplacements,
  formatRelabelSummary,
  matchLabel,
  planIssueRelabel,
  resolveLabelChanges,
  type LabelReplacement,
  type RelabelPlanEntry,
} from "./labels.js";
import {
  PROJECT_HEALTHS,
  healthLabel,
  issuePlacement,
  matchProject,
  orphanedSubIssueNote,
  projectDetailText,
  projectLine,
  resolveMilestone,
  teamForProject,
  type ProjectStatus,
} from "./projects.js";
import type { AgentWrites } from "./settings.js";
import { UNTRUSTED_LINEAR_POLICY } from "./security-boundaries.js";
import { describeEvent, type TimelineVocabulary } from "./select/timeline.js";
import type { BindingRow, IssueRow, ProjectRow, TeamRow } from "./store/rows.js";
import type { Store } from "./store/store.js";
import {
  changeSummary,
  issueDetailText,
  listSummary,
  teamContextText,
  type IssueContext,
} from "./tools-format.js";

/**
 * Agent tools, namespaced `linear_*`.
 *
 * The namespace is not decoration: a cross-plugin name collision **silently
 * drops the registration** and puts the reason in this plugin's status detail,
 * where nobody is looking. `linear_search` cannot collide with anything;
 * `search` certainly can.
 *
 * Three rules hold for all of them.
 *
 * **They read from the mirror.** No tool waits on Linear unless it is writing
 * or explicitly asked to (`remote: true` on search). An agent that stalls for
 * a round trip per lookup is an agent that stops using the tool.
 *
 * **They are scoped by the calling thread's project binding**, and a
 * cross-team request gets a named refusal rather than an empty list. A filter
 * artefact teaches a model that the issue does not exist; a refusal teaches it
 * the actual rule, which it can then explain to the human.
 *
 * **They are withheld rather than degraded.** An unbound project gets no
 * Linear tools at all plus one sentence saying why — an agent is never handed
 * a capability it will then be refused.
 */

export interface ToolDeps {
  readonly store: Store;
  /** Pre-warmed, because `configure` and `contributeInstructions` are
   *  **synchronous** and run on the thread-start path. Reading bindings from
   *  SQLite there would put a query on every thread start; reaching the
   *  network would be worse. */
  readonly bindings: () => readonly BindingRow[];
  readonly agentWrites: () => AgentWrites;
  readonly mutations: MutationDeps;
  /** Fetch one issue from Linear into the mirror, for the case where an agent
   *  names an issue the poller has not seen. */
  readonly refreshIssue: (
    idOrIdentifier: string,
    readTeamIds: readonly string[],
    signal?: AbortSignal,
  ) => Promise<IssueRow | null>;
  /** Manifest skill names to select. An **unknown** name rejects this
   *  plugin's whole selection for the resolution, so this is supplied by the
   *  caller that knows which skills actually shipped rather than assumed
   *  here. */
  readonly skills: () => string[];
  /** The key that can write to a given team. A Linear key is scoped to one
   *  workspace, and this bb may hold several. */
  readonly clientForTeam: (teamId: string) => LinearClient;
  /** Linear's own search, scoped to the given teams. Null when it could not be
   *  reached — the caller falls back to the local answer and says so. */
  readonly searchRemote: (
    query: string,
    teamIds: readonly string[],
    signal?: AbortSignal,
  ) => Promise<IssueRow[] | null>;
  /** Run a saved view server-side at Linear. Null when there is no such view.
   *  `filterData` is opaque, so this is the only way to honour one. */
  readonly runView: (
    viewId: string,
    readTeamIds: readonly string[],
    signal?: AbortSignal,
  ) => Promise<{ name: string; issues: IssueRow[] } | null>;
  /** One project's health, latest status update and milestones, read from
   *  Linear now and its milestones written to the mirror. Null when Linear
   *  could not be reached — the caller says so and answers from the mirror. */
  readonly projectStatus: (
    projectId: string,
    signal?: AbortSignal,
  ) => Promise<ProjectStatus | null>;
  /** Injected rather than imported so the tool layer stays testable without a
   *  bb server. */
  readonly startThread: (input: {
    issueId: string;
    projectId: string;
  }) => Promise<{ ok: boolean; message: string; note: string | null }>;
  /** The calling thread's own binding, as a sentence an agent can act on —
   *  the one fact no Linear MCP can know, because only bb holds the link. */
  readonly threadIssue: (threadId: string) => string;
  readonly workThread: (threadId: string, action: WorkAction, issue: string | null,
    projectId: string | null, expectedRevision?: number) => Promise<{ ok: boolean; message: string | null }>;
  /** Bind (an id or identifier) or unbind (null) the calling thread. */
  readonly bindThread: (
    threadId: string,
    idOrIdentifier: string | null,
    projectId: string,
  ) => Promise<{ ok: boolean; message: string | null }>;
  readonly now: () => number;
}

/** Read tools are always available on a bound project. The thread tools sit
 *  here even though `linear_thread_bind` writes — it writes bb's own link
 *  table, never Linear, so `agentWrites: "off"` correctly still allows it. */
const READ_TOOLS = [
  "linear_team_context",
  "linear_search",
  "linear_issue_get",
  "linear_issue_list",
  "linear_project_list",
  "linear_project_get",
  "linear_cycle_get",
  "linear_view_run",
  "linear_thread_issue",
  "linear_thread_work",
  "linear_thread_bind",
] as const;

/** `agentWrites: "comment"` — the default — adds only this one. */
const COMMENT_TOOLS = ["linear_comment"] as const;

/** `agentWrites: "full"`. Starting a thread is here rather than with the
 *  comment tools because it spends real resources — an environment, a
 *  worktree, a provider session — and an agent that can do that on a misread
 *  is a worse trade than one that has to ask.
 *
 *  Posting a project update is here rather than with the comment tools for a
 *  different reason: a comment is one voice on one issue, while a project
 *  update sets the project's reported health for everybody who follows it and
 *  resets Linear's reminder that one is due. That is a statement made on the
 *  human's behalf to a wider room than the default setting should reach. */
const WRITE_TOOLS = [
  "linear_comment_react",
  "linear_comment_edit",
  "linear_issue_update",
  "linear_issue_relabel",
  "linear_issue_create",
  "linear_issue_set_parent",
  "linear_issue_relate",
  "linear_issue_attach",
  "linear_project_update_post",
  "linear_thread_start",
] as const;

export function toolsFor(writes: AgentWrites): string[] {
  if (writes === "off") return [...READ_TOOLS];
  if (writes === "comment") return [...READ_TOOLS, ...COMMENT_TOOLS];
  return [...READ_TOOLS, ...COMMENT_TOOLS, ...WRITE_TOOLS];
}

/** Parent/relation placeholders are useful for joins but are not complete
 * enough to answer `linear_issue_get`. Child placeholders keep a parent id and
 * remain renderable as sub-issues; detached number-zero rows must be refreshed
 * before an agent receives them as a full issue. */
export function issueNeedsRefresh(issue: IssueRow): boolean {
  return issue.number === 0 && issue.parentId === null;
}

export const UNBOUND_INSTRUCTION =
  "This bb project isn't bound to a Linear team, so Linear tools are unavailable here. Use the Linear panel's Bind button or run `bb linear bind TEAM-KEY`. `linear_thread_bind` remains available for linking a thread after the project has a team.";

export function registerTools(bb: BbPluginApi, deps: ToolDeps): void {
  const context = (
    teamIds: readonly string[],
    issues: readonly IssueRow[] = [],
    extraMemberIds: readonly string[] = [],
  ): IssueContext => ({
    states: new Map(
      teamIds
        .map((teamId) => deps.store.team(teamId))
        .filter((team): team is TeamRow => team !== null)
        .flatMap((team) => deps.store.workflowStates(team.id))
        .map((state) => [state.id, state]),
    ),
    members: new Map(
      deps.store
        .membersByIds([
          ...issues
            .map((issue) => issue.assigneeId)
            .filter((id): id is string => id !== null),
          ...extraMemberIds,
        ])
        .map((member) => [member.id, member]),
    ),
    labels: new Map(deps.store.labels(teamIds).map((label) => [label.id, label])),
    priorityLabels: new Map(
      deps.store.priorityValues(teamIds).map((value) => [value.priority, value.label]),
    ),
    teams: new Map(
      teamIds
        .map((teamId) => deps.store.team(teamId))
        .filter((team): team is TeamRow => team !== null)
        .map((team) => [team.id, team]),
    ),
  });

  const scope = (projectId: string): Scope => scopeFor(projectId, deps.bindings());

  /**
   * Resolve a team the caller named, or fall back to the binding's primary.
   *
   * A team outside the declared set is refused **by name**, on both read and
   * write, which is where the scoping rule is taught rather than merely
   * enforced.
   */
  function resolveTeam(
    current: Scope,
    teamKey: string | undefined,
    action: "read" | "write",
  ): TeamRow {
    const allowed = (action === "write" ? current.writeTeamIds : current.readTeamIds)
      .map((id) => deps.store.team(id))
      .filter((team): team is TeamRow => team !== null);

    if (teamKey === undefined) {
      const primary = current.primaryTeamId === null ? null : deps.store.team(current.primaryTeamId);
      if (primary === null) {
        throw new Error(UNBOUND_INSTRUCTION);
      }
      return primary;
    }

    // Resolve only inside the project scope. Consulting the global mirror to
    // improve an error message would disclose another workspace's team name.
    //
    // Key first, then NAME. The name lane exists because the ambiguity
    // refusal below says "say which team you mean by name" — advice that was
    // a dead end for as long as this function only matched keys: two
    // workspaces can share an ENG, but "Engineering" and "Engine Team" are
    // the strings that actually tell them apart. A name that is itself
    // ambiguous is still refused; there is no third identifier to fall to.
    const lowered = teamKey.toLowerCase();
    const byKey = allowed.filter((team) => team.key.toLowerCase() === lowered);
    const inScope =
      byKey.length > 0
        ? byKey
        : allowed.filter((team) => team.name.toLowerCase() === lowered);
    if (inScope.length === 1) return inScope[0]!;

    if (inScope.length === 0) {
      throw new Error(
        `No team with key or name "${teamKey}" is in this project's Linear scope. Bound teams: ${
          allowed.map((team) => `${team.key} (${team.name})`).join(", ") || "none"
        }.`,
      );
    }
    const sides = inScope
      .map(
        (team) =>
          `${team.name} in ${deps.store.workspaceForTeam(team.id)?.name ?? "an unknown workspace"}`,
      )
      .join(" and ");
    throw new Error(
      `${teamKey} matches more than one team in scope — ${sides}. Pass the team's full name as team, or ask the human to disambiguate.`,
    );
  }

  /**
   * Find an issue the caller named, and check it is in scope.
   *
   * `Query.issue` accepts a human identifier as well as a UUID, and a
   * user-typed string can silently resolve to something real — so the team is
   * checked *before* anything is written, from the mirror where possible and
   * from one small fetch where not.
   */
  async function resolveIssue(
    current: Scope,
    idOrIdentifier: string,
    action: "read" | "write",
    signal?: AbortSignal,
  ): Promise<IssueRow> {
    // Prefer an in-scope match, then refuse genuine ambiguity. ENG-42 can
    // exist in two connected workspaces, and an agent write that inherits
    // whichever row the index favours lands on the other company's board.
    const permitted = action === "write" ? current.writeTeamIds : current.readTeamIds;
    let local = deps.store.issue(idOrIdentifier);
    if (local !== null && !permitted.includes(local.teamId)) local = null;
    if (local === null) {
      const matches = deps.store.issuesByIdentifier(idOrIdentifier);
      const inScope = matches.filter((row) => permitted.includes(row.teamId));
      if (inScope.length > 1) {
        const sides = inScope
          .map(
            (row) =>
              `"${row.title}" in ${
                deps.store.workspaceForTeam(row.teamId)?.name ?? "an unknown workspace"
              }`,
          )
          .join(" and ");
        throw new Error(
          `${idOrIdentifier} exists in more than one connected workspace — ${sides}. Nothing was changed; use the issue's id or URL instead of its identifier, or ask the human which they mean.`,
        );
      }
      local = inScope[0] ?? null;
    }
    const issue =
      local === null || issueNeedsRefresh(local)
        ? await deps.refreshIssue(idOrIdentifier, permitted, signal)
        : local;
    if (issue === null) {
      throw new Error(
        missingIssueMessage({
          identifier: idOrIdentifier,
          teams: deps.store.teamsByKey(teamKeyOf(idOrIdentifier) ?? ""),
          permittedTeamIds: permitted,
          action,
          boundTo: "this bb project",
        }),
      );
    }

    if (!permitted.includes(issue.teamId)) {
      const team = deps.store.team(issue.teamId);
      const allowed = permitted
        .map((id) => deps.store.team(id))
        .filter((entry): entry is TeamRow => entry !== null)
        .map((entry) => ({ name: entry.name, key: entry.key }));
      throw new Error(
        crossTeamRefusal({
          identifier: issue.identifier,
          targetTeam: { name: team?.name ?? "another team", key: team?.key ?? "?" },
          allowed,
          action,
        }),
      );
    }
    return issue;
  }

  async function resolveComment(
    current: Scope,
    id: string,
    signal?: AbortSignal,
  ) {
    const comment = deps.store.comment(id);
    if (comment === null) throw new Error(`No comment called ${id}.`);
    const issue = await resolveIssue(current, comment.issueId, "write", signal);
    return { comment, issue };
  }

  /** A project's status and lead, as names. */
  function projectNames(teamIds: readonly string[], projects: readonly ProjectRow[]) {
    const statuses = new Map(
      deps.store.projectStatuses(teamIds).map((entry) => [entry.id, entry.name]),
    );
    const members = new Map(
      deps.store
        .membersByIds(
          projects.map((project) => project.leadId).filter((id): id is string => id !== null),
        )
        .map((entry) => [entry.id, entry]),
    );
    return (project: ProjectRow) => ({
      statusName: project.statusId === null ? null : (statuses.get(project.statusId) ?? null),
      leadName: project.leadId === null ? null : (members.get(project.leadId)?.displayName ?? null),
    });
  }
  const namesOf = (teamIds: readonly string[], project: ProjectRow) =>
    projectNames(teamIds, [project])(project);

  /** Re-read one project's milestones into the mirror, for `resolveMilestone`. */
  const refreshMilestones = (signal?: AbortSignal) => async (projectId: string) =>
    (await deps.projectStatus(projectId, signal)) !== null;

  /* ── Read ──────────────────────────────────────────────────────────────── */

  bb.agents.registerTool({
    name: "linear_team_context",
    description:
      "The bound Linear team's own vocabulary: its workflow states with their ids and types, its labels, its people, its priority names and its estimate scale. Call this before writing anything to Linear.",
    instructions:
      "Never guess a Linear state, label or priority name. Call linear_team_context first — a team's column may be called anything, in any language, and the `type` beside each state is what carries the meaning.",
    parameters: z.object({
      teamKey: z
        .string()
        .optional()
        .describe(
          "Team key such as ENG, or the team's full name when keys collide across workspaces. Defaults to this project's primary team.",
        ),
    }),
    presentation: {
      label: {
        pending: "Reading the Linear team's setup",
        completed: "Read the Linear team's setup",
      },
    },
    execute: ({ teamKey }, ctx) => {
      const current = scope(ctx.projectId);
      const team = resolveTeam(current, teamKey, "read");
      return teamContextText({
        team,
        states: deps.store.workflowStates(team.id),
        labels: deps.store.labels([team.id]),
        members: deps.store.assignableMembers([team.id]),
        priorities: deps.store.priorityValues([team.id]),
      });
    },
  });

  bb.agents.registerTool({
    name: "linear_search",
    description:
      "Search Linear issues by text. Answers instantly from bb's local copy of the bound teams' issues. Set remote to search Linear itself, which also finds closed and older issues the local copy does not hold.",
    parameters: z.object({
      query: z.string().min(1).describe("Words to look for in identifiers, titles and bodies."),
      limit: z.number().int().min(1).max(50).optional(),
      remote: z
        .boolean()
        .optional()
        .describe(
          "Ask Linear directly instead of the local copy. Slower and rate limited; use it only when the local search found nothing and you have reason to think the issue exists.",
        ),
    }),
    execute: async ({ query, limit, remote }, ctx) => {
      const current = scope(ctx.projectId);
      if (current.readTeamIds.length === 0) return UNBOUND_INSTRUCTION;

      const local = deps.store.queryIssues({
        teamIds: current.readTeamIds,
        text: query,
        sort: "updated",
        limit: limit ?? 20,
      });

      // Local first, always: it answers in a millisecond and costs nothing.
      // The escalation is opt-in because Linear's search is rate limited to 30
      // requests a minute *separately* from the hourly budget, and an agent
      // that reached for it by default would exhaust that in one loop.
      if (remote !== true) {
        return listSummary(
          local,
          context(current.readTeamIds, local),
          "the teams this project is bound to",
        );
      }

      const found = await deps.searchRemote(query, current.readTeamIds, ctx.signal);
      if (found === null) {
        return `${listSummary(local, context(current.readTeamIds, local), "the teams this project is bound to")}\n\nLinear's own search could not be reached, so this is the local copy only.`;
      }
      return listSummary(
        found,
        context(current.readTeamIds, found),
        "Linear's own search of the bound teams",
      );
    },
  });

  bb.agents.registerTool({
    name: "linear_issue_get",
    description:
      "Read one Linear issue in full: its state, properties, description, sub-issues and recent comments.",
    parameters: z.object({
      issue: z.string().min(1).describe("An identifier such as ENG-42, or an issue id."),
      include_activity: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include up to 30 recent non-comment activity events. Defaults to false."),
    }),
    presentation: {
      label: {
        pending: "Reading a Linear issue",
        completed: "Read a Linear issue",
      },
    },
    execute: async ({ issue, include_activity }, ctx) => {
      const current = scope(ctx.projectId);
      const row = await resolveIssue(current, issue, "read", ctx.signal);
      const children = deps.store.childIssues(row.id, 50);
      const comments = deps.store.comments(row.id);
      const history = include_activity ? deps.store.historyFor(row.id, { limit: 30 }) : [];
      const historyIds = (kind: string): string[] =>
        history
          .filter((event) => event.kind === kind)
          .flatMap((event) => [event.payload.from, event.payload.to])
          .filter((value): value is string => typeof value === "string");
      const issueContext = context(
        [row.teamId],
        [row],
        comments
          .map((comment) => comment.userId)
          .filter((id): id is string => id !== null)
          .concat(history.map((event) => event.actorId).filter((id): id is string => id !== null))
          .concat(historyIds("assignee"))
          .concat(row.creatorId === null ? [] : [row.creatorId]),
      );
      const states = issueContext.states;
      const parent = row.parentId === null ? null : deps.store.issue(row.parentId);
      const named = <T extends { id: string }>(
        ids: readonly string[],
        read: (id: string) => T | null,
        label: (row: T) => string,
      ): Map<string, string> => new Map(
        [...new Set(ids)].flatMap((id) => {
          const found = read(id);
          return found === null ? [] : [[id, label(found)] as const];
        }),
      );
      const vocab: TimelineVocabulary = {
        states: new Map([...issueContext.states].map(([id, value]) => [id, value.name])),
        members: new Map([...issueContext.members].map(([id, value]) => [id, value.displayName])),
        priorities: issueContext.priorityLabels,
        projects: named(
          [...historyIds("project"), ...(row.projectId === null ? [] : [row.projectId])],
          (id) => deps.store.project(id),
          (project) => project.name,
        ),
        cycles: named(
          [...historyIds("cycle"), ...(row.cycleId === null ? [] : [row.cycleId])],
          (id) => deps.store.cycle(id),
          (cycle) => cycle.name ?? `Cycle ${cycle.number}`,
        ),
        issues: new Map(
          [parent, ...deps.store.relationsFor(row.id).map((relation) => deps.store.issue(relation.counterpartId))]
            .filter((entry): entry is IssueRow => entry !== null)
            .map((entry) => [entry.id, entry.identifier]),
        ),
        labels: new Map([...issueContext.labels].map(([id, value]) => [id, value.name])),
        teams: named(
          [row.teamId, ...historyIds("team")],
          (id) => deps.store.team(id),
          (team) => team.name,
        ),
        milestones: named(
          [...historyIds("milestone"), ...(row.milestoneId === null ? [] : [row.milestoneId])],
          (id) => deps.store.milestone(id),
          (milestone) => milestone.name,
        ),
        estimationType: issueContext.teams.get(row.teamId)?.estimationType ?? "notUsed",
      };
      return issueDetailText(row, issueContext, {
        comments,
        ...issuePlacement(deps.store, row),
        parent: parent === null ? null : { identifier: parent.identifier, title: parent.title },
        attachments: deps.store.attachmentsFor(row.id),
        documents: deps.store.documentsFor(row.id),
        relations: deps.store.relationsFor(row.id),
        ...(include_activity
          ? {
              activity: [
                ...(history.length < 30
                  ? [{
                      at: row.createdAt ?? row.updatedAt,
                      actor:
                        row.creatorId === null
                          ? "Linear"
                          : (issueContext.members.get(row.creatorId)?.displayName ?? "Someone"),
                      text: describeEvent({ kind: "created", payload: {} }, vocab),
                    }]
                  : []),
                ...history.map((event) => ({
                  at: event.createdAt,
                  actor:
                    event.actorId === null
                      ? (event.botName ?? "Linear")
                      : (issueContext.members.get(event.actorId)?.displayName ?? "Someone"),
                  text: describeEvent(event, vocab),
                })),
              ],
            }
          : {}),
        subIssues: children.map((child) => {
          const type = child.stateId === null ? "" : (states.get(child.stateId)?.type ?? "");
          return {
            identifier: child.identifier,
            title: child.title,
            done: type === "completed" || type === "canceled",
          };
        }),
      });
    },
  });

  bb.agents.registerTool({
    name: "linear_issue_list",
    description:
      "List Linear issues from the bound teams, optionally filtered by state type, assignee or team.",
    parameters: z.object({
      teamKey: z.string().optional(),
      stateType: z
        .string()
        .optional()
        .describe(
          'One of triage, backlog, unstarted, started, completed, canceled, duplicate — the state TYPE, not its name.',
        ),
      assignee: z.enum(["me", "anyone", "unassigned"]).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    execute: ({ teamKey, stateType, assignee, limit }, ctx) => {
      const current = scope(ctx.projectId);
      if (current.readTeamIds.length === 0) return UNBOUND_INSTRUCTION;
      const team = teamKey === undefined ? null : resolveTeam(current, teamKey, "read");
      const teamIds = team === null ? current.readTeamIds : [team.id];
      const viewerIds = deps.store.viewers(teamIds).map((viewer) => viewer.id);

      const issues = assignee === "me" && viewerIds.length === 0 ? [] : deps.store.queryIssues({
        teamIds,
        ...(stateType === undefined ? {} : { stateTypes: [stateType] }),
        ...(assignee === "me" ? { assigneeIds: viewerIds } : {}),
        includeCompleted: stateType === "completed" || stateType === "canceled",
        sort: "updated",
        limit: limit ?? 30,
      });

      const filtered =
        assignee === "unassigned" ? issues.filter((issue) => issue.assigneeId === null) : issues;
      return listSummary(
        filtered,
        context(teamIds, filtered),
        team === null ? "the bound teams" : team.name,
      );
    },
  });

  bb.agents.registerTool({
    name: "linear_project_list",
    description:
      "List the Linear projects the bound teams work on, with their status, lead, dates, how far along they are, and the id a write takes. linear_project_get reads one project's milestones and latest status update.",
    parameters: z.object({}),
    execute: (_params, ctx) => {
      const current = scope(ctx.projectId);
      if (current.readTeamIds.length === 0) return UNBOUND_INSTRUCTION;
      const projects = deps.store.projects(current.readTeamIds);
      if (projects.length === 0) return "The bound teams have no projects.";

      const names = projectNames(current.readTeamIds, projects);
      return projects
        .map((entry) =>
          projectLine(entry, {
            ...names(entry),
            milestoneCount: deps.store.milestones(entry.id).length,
          }),
        )
        .join("\n");
    },
  });

  bb.agents.registerTool({
    name: "linear_project_get",
    description:
      "Read one Linear project: its status, its milestones with their full names and ids, its reported health, and its latest status update with whether a new one is overdue. Call this before setting a milestone on an issue or posting a project update.",
    instructions:
      "Never guess a milestone name or id. Call linear_project_get first — a milestone belongs to exactly one project, and its id is what linear_issue_update takes.",
    parameters: z.object({
      project: z
        .string()
        .min(1)
        .describe("The project's name, a distinctive part of it, or its id from linear_project_list."),
    }),
    presentation: {
      label: {
        pending: "Reading a Linear project",
        completed: "Read a Linear project",
      },
    },
    execute: async ({ project }, ctx) => {
      const current = scope(ctx.projectId);
      if (current.readTeamIds.length === 0) return UNBOUND_INSTRUCTION;
      const projects = deps.store.projects(current.readTeamIds);
      const match = matchProject(projects, project, "among the bound teams' projects");
      if ("message" in match) {
        return { content: [{ type: "text", text: match.message }], isError: true };
      }
      // The one read tool that waits on Linear, because status updates are
      // not mirrored. It still answers when Linear does not: the milestones
      // come from the local copy and the text says the update is unknown.
      const live = await deps.projectStatus(match.id, ctx.signal);
      return projectDetailText({
        project: match,
        ...namesOf(current.readTeamIds, match),
        milestones: live?.milestones ?? deps.store.milestones(match.id),
        live,
      });
    },
  });

  bb.agents.registerTool({
    name: "linear_cycle_get",
    description:
      "The bound team's current cycle: when it ends, and what is in it. Answers that the team does not use cycles when it does not.",
    parameters: z.object({ teamKey: z.string().optional() }),
    execute: ({ teamKey }, ctx) => {
      const current = scope(ctx.projectId);
      const team = resolveTeam(current, teamKey, "read");
      if (!team.cyclesEnabled) {
        return `${team.name} does not use cycles.`;
      }

      const cycle = deps.store.cycles(team.id).find((entry) => entry.isActive);
      if (cycle === undefined) return `${team.name} has no cycle running right now.`;

      const issues = deps.store
        .queryIssues({ teamIds: [team.id], includeCompleted: true, sort: "priority", limit: 100 })
        .filter((issue) => issue.cycleId === cycle.id);

      const name = cycle.name ?? `Cycle ${String(cycle.number)}`;
      const ends =
        cycle.endsAt === null ? "" : ` — ends ${new Date(cycle.endsAt).toISOString().slice(0, 10)}`;
      return `${name}${ends}\n\n${listSummary(issues, context([team.id], issues), name)}`;
    },
  });

  bb.agents.registerTool({
    name: "linear_view_run",
    description:
      "Run one of the workspace's saved Linear views and list what it returns. Linear runs the filter itself, so the answer matches what the view shows in Linear.",
    instructions:
      "A saved view's filter is opaque to bb — it is stored in Linear's internal dialect. Never try to reproduce one with linear_issue_list; run the view.",
    parameters: z.object({
      viewId: z.string().min(1).describe("The saved view's id."),
    }),
    execute: async ({ viewId }, ctx) => {
      const current = scope(ctx.projectId);
      if (current.readTeamIds.length === 0) return UNBOUND_INSTRUCTION;
      const result = await deps.runView(viewId, current.readTeamIds, ctx.signal);
      if (result === null) return `No saved view with id ${viewId}, or it could not be read.`;

      // Filtered *after* Linear runs it: a saved view is workspace-wide and can
      // reach teams this project is not bound to. Dropping those here is the
      // same scoping promise every other read makes.
      const inScope = result.issues.filter((issue) => current.readTeamIds.includes(issue.teamId));
      const dropped = result.issues.length - inScope.length;
      const summary = listSummary(
        inScope,
        context(current.readTeamIds, inScope),
        result.name,
      );
      return dropped === 0
        ? summary
        : `${summary}\n\n${String(dropped)} more ${
            dropped === 1 ? "issue is" : "issues are"
          } in that view but belong to teams this project is not bound to.`;
    },
  });

  /* ── Write ─────────────────────────────────────────────────────────────── */

  bb.agents.registerTool({
    name: "linear_comment",
    description: "Post a comment on a Linear issue.",
    parameters: z.object({
      issue: z.string().min(1).describe("An identifier such as ENG-42, or an issue id."),
      body: z.string().min(1).describe("Markdown."),
    }),
    presentation: {
      label: {
        pending: "Commenting on a Linear issue",
        completed: "Commented on a Linear issue",
      },
    },
    execute: async ({ issue, body }, ctx) => {
      const current = scope(ctx.projectId);
      const row = await resolveIssue(current, issue, "write", ctx.signal);
      try {
        await postComment(deps.mutations, {
          issueId: row.id,
          body,
          clientId: clientId(),
        });
        return `Commented on ${row.identifier}.`;
      } catch (error) {
        return { content: [{ type: "text", text: describeError(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: "linear_comment_react",
    description: "Toggle your emoji reaction on a Linear issue or one of its comments.",
    parameters: z.object({
      issue: z.string().min(1).describe("An identifier such as ENG-42, or an issue id."),
      comment: z.string().optional().describe("A comment id. Omit to react to the issue."),
      emoji: z.string().min(1),
    }),
    presentation: {
      label: {
        pending: "Reacting in Linear",
        completed: "Reacted in Linear",
      },
    },
    execute: async ({ issue, comment, emoji }, ctx) => {
      const current = scope(ctx.projectId);
      const row = await resolveIssue(current, issue, "write", ctx.signal);
      const viewer = deps.store.viewer([row.teamId]);
      if (viewer === null) {
        return {
          content: [{ type: "text", text: "The Linear viewer is not in the local copy yet." }],
          isError: true,
        };
      }
      try {
        const result = await react(deps.mutations, {
          issueId: row.id,
          commentId: comment ?? null,
          emoji,
          viewerId: viewer.id,
        });
        return `${result.active ? "Added" : "Removed"} ${emoji} on ${row.identifier}.`;
      } catch (error) {
        return { content: [{ type: "text", text: describeError(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: "linear_comment_edit",
    description: "Edit one of your own Linear comments.",
    parameters: z.object({
      comment: z.string().min(1).describe("The comment id."),
      body: z.string().min(1).describe("Markdown. Replaces the whole comment body."),
    }),
    presentation: {
      label: {
        pending: "Editing a Linear comment",
        completed: "Edited a Linear comment",
      },
    },
    execute: async ({ comment, body }, ctx) => {
      const current = scope(ctx.projectId);
      try {
        const resolved = await resolveComment(current, comment, ctx.signal);
        const viewer = deps.store.viewer([resolved.issue.teamId]);
        if (viewer === null) throw new Error("The Linear viewer is not in the local copy yet.");
        await editComment(deps.mutations, { id: comment, body, viewerId: viewer.id });
        return `Edited your comment on ${resolved.issue.identifier}.`;
      } catch (error) {
        return { content: [{ type: "text", text: describeError(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: "linear_issue_update",
    description:
      "Change a Linear issue's state, assignee, priority, estimate, labels, project or project milestone. Call linear_team_context first to get the ids — a state's name is not its id, and matching on a name is matching on English. Project ids come from linear_project_list and milestone ids from linear_project_get.",
    parameters: z.object({
      issue: z.string().min(1),
      stateId: z.string().optional().describe("From linear_team_context."),
      assigneeId: z.string().nullable().optional().describe("null unassigns."),
      priority: z
        .number()
        .int()
        .min(0)
        .max(4)
        .optional()
        .describe("0 is No priority, 1 Urgent, 4 Low."),
      estimate: z.number().nullable().optional(),
      dueDate: z
        .string()
        .nullable()
        .optional()
        .describe("A calendar date as YYYY-MM-DD. null clears it."),
      projectId: z
        .string()
        .nullable()
        .optional()
        .describe("From linear_project_list. null removes the project, and its milestone with it."),
      milestoneId: z
        .string()
        .nullable()
        .optional()
        .describe(
          "A project milestone id from linear_project_get. It must belong to the issue's project — pass projectId in the same call to set both. null clears the milestone.",
        ),
      cycleId: z.string().nullable().optional(),
      title: z.string().min(1).optional(),
      description: z.string().optional().describe("Markdown. Replaces the whole description."),
      addLabelIds: z.array(z.string()).optional(),
      removeLabelIds: z.array(z.string()).optional(),
    }),
    presentation: {
      label: {
        pending: "Updating a Linear issue",
        completed: "Updated a Linear issue",
      },
    },
    execute: async (params, ctx) => {
      const current = scope(ctx.projectId);
      const row = await resolveIssue(current, params.issue, "write", ctx.signal);
      const changed: string[] = [];
      if (params.stateId !== undefined) changed.push("state");
      if (params.assigneeId !== undefined) changed.push("assignee");
      if (params.priority !== undefined) changed.push("priority");
      if (params.estimate !== undefined) changed.push("estimate");
      if (params.dueDate !== undefined) changed.push("due date");
      if (params.projectId !== undefined) changed.push("project");
      if (params.milestoneId !== undefined) changed.push("milestone");
      if (params.cycleId !== undefined) changed.push("cycle");
      if (params.title !== undefined) changed.push("title");
      if (params.description !== undefined) changed.push("description");
      if (params.addLabelIds !== undefined || params.removeLabelIds !== undefined) {
        changed.push("labels");
      }

      // Checked here, where both names are to hand: Linear's own refusal for
      // a milestone from another project is about an id.
      if (typeof params.milestoneId === "string") {
        const milestone = await resolveMilestone({
          reads: deps.store,
          refresh: refreshMilestones(ctx.signal),
          issue: row.identifier,
          projectId: params.projectId === undefined ? row.projectId : params.projectId,
          wanted: params.milestoneId,
          by: "id",
        });
        if ("message" in milestone) {
          return { content: [{ type: "text", text: milestone.message }], isError: true };
        }
      }

      let addLabelIds: readonly string[] | undefined = params.addLabelIds;
      let removeLabelIds: readonly string[] | undefined = params.removeLabelIds;
      let replacedLabels: readonly LabelReplacement[] = [];
      if (addLabelIds !== undefined || removeLabelIds !== undefined) {
        const resolved = resolveLabelChanges({
          currentLabelIds: row.labelIds,
          addLabelIds: addLabelIds ?? [],
          removeLabelIds: removeLabelIds ?? [],
          teamLabels: deps.store.labels([row.teamId]),
        });
        if (!resolved.ok) {
          return { content: [{ type: "text", text: resolved.message }], isError: true };
        }
        addLabelIds = resolved.addLabelIds;
        removeLabelIds = resolved.removeLabelIds;
        replacedLabels = resolved.replaced;
      }

      try {
        await updateIssue(
          deps.mutations,
          row.id,
          {
            ...(params.stateId === undefined ? {} : { stateId: params.stateId }),
            ...(params.assigneeId === undefined ? {} : { assigneeId: params.assigneeId }),
            ...(params.priority === undefined ? {} : { priority: params.priority }),
            ...(params.estimate === undefined ? {} : { estimate: params.estimate }),
            ...(params.dueDate === undefined ? {} : { dueDate: params.dueDate }),
            ...(params.projectId === undefined ? {} : { projectId: params.projectId }),
            ...(params.milestoneId === undefined ? {} : { milestoneId: params.milestoneId }),
            ...(params.cycleId === undefined ? {} : { cycleId: params.cycleId }),
            ...(params.title === undefined ? {} : { title: params.title }),
            ...(params.description === undefined ? {} : { description: params.description }),
            ...(addLabelIds === undefined ? {} : { addLabelIds }),
            ...(removeLabelIds === undefined ? {} : { removeLabelIds }),
          },
          `Couldn't update ${row.identifier}`,
        );
        const updated = deps.store.issue(row.id) ?? row;
        const summary = changeSummary(updated, context([row.teamId], [updated]), changed);
        const replacedNote = formatLabelReplacements(replacedLabels);
        return replacedNote === null ? summary : `${summary} (${replacedNote}.)`;
      } catch (error) {
        return { content: [{ type: "text", text: describeError(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: "linear_issue_relabel",
    description:
      "Move every matching Linear issue from one label to another, replacing any conflicting child of a label group automatically. Supports filtering to a project, a team, or open issues only, and supports a dry run.",
    parameters: z.object({
      fromLabel: z
        .string()
        .min(1)
        .describe("Label name or id to move issues from (from linear_team_context)."),
      toLabel: z
        .string()
        .min(1)
        .describe("Label name or id to move issues to (from linear_team_context)."),
      project: z
        .string()
        .optional()
        .describe("Limit to issues in this Linear project (name, distinctive fragment, or id)."),
      teamKey: z
        .string()
        .optional()
        .describe("Limit to one bound writable team (key or full name)."),
      openOnly: z
        .boolean()
        .optional()
        .default(false)
        .describe("When true, skip completed and canceled issues."),
      dryRun: z
        .boolean()
        .optional()
        .default(false)
        .describe("When true, list matching issues without writing to Linear."),
    }),
    presentation: {
      label: {
        pending: "Relabelling Linear issues",
        completed: "Relabelled Linear issues",
      },
    },
    execute: async ({ fromLabel, toLabel, project, teamKey, openOnly, dryRun }, ctx) => {
      const current = scope(ctx.projectId);
      if (current.writeTeamIds.length === 0) {
        return {
          content: [{ type: "text", text: "This bb project has no writable Linear teams." }],
          isError: true,
        };
      }

      const targetTeamIds =
        teamKey === undefined ? current.writeTeamIds : [resolveTeam(current, teamKey, "write").id];

      let linearProject: ProjectRow | null = null;
      if (project !== undefined) {
        const chosen = matchProject(
          deps.store.projects(targetTeamIds),
          project,
          "among the bound teams' projects",
        );
        if ("message" in chosen) {
          return { content: [{ type: "text", text: chosen.message }], isError: true };
        }
        linearProject = chosen;
      }

      const scopeLabels = deps.store.labels(targetTeamIds);
      const fromMatches = findMatchingLabels(scopeLabels, fromLabel, "on the bound teams", {
        byId: true,
      });
      if ("message" in fromMatches) {
        return { content: [{ type: "text", text: fromMatches.message }], isError: true };
      }
      const toMatches = findMatchingLabels(scopeLabels, toLabel, "on the bound teams", {
        byId: true,
      });
      if ("message" in toMatches) {
        return { content: [{ type: "text", text: toMatches.message }], isError: true };
      }

      const fromIds = new Set(fromMatches.map((entry) => entry.id));
      if (toMatches.every((entry) => fromIds.has(entry.id))) {
        return {
          content: [{
            type: "text",
            text: `fromLabel and toLabel name the same label ("${fromMatches[0]!.name}").`,
          }],
          isError: true,
        };
      }

      const issues = deps.store.queryIssues({
        teamIds: targetTeamIds,
        labelIds: fromMatches.map((entry) => entry.id),
        ...(linearProject === null ? {} : { projectIds: [linearProject.id] }),
        includeCompleted: !openOnly,
        sort: "updated",
        limit: 500,
      });

      const plan: RelabelPlanEntry[] = [];
      for (const issue of issues) {
        const teamLabels = deps.store.labels([issue.teamId]);
        const matchedFrom =
          teamLabels.find((entry) => fromIds.has(entry.id) && issue.labelIds.includes(entry.id)) ??
          null;
        if (matchedFrom === null) continue;
        const teamRow = deps.store.team(issue.teamId);
        const matchedTo = matchLabel(
          teamLabels,
          toLabel,
          `on ${teamRow?.name ?? "that team"}`,
          { byId: true },
        );
        if ("message" in matchedTo) {
          return { content: [{ type: "text", text: matchedTo.message }], isError: true };
        }
        if (matchedTo.id === matchedFrom.id) continue;

        const entry = planIssueRelabel({
          issue,
          fromLabel: matchedFrom,
          toLabel: matchedTo,
          teamLabels,
        });
        if ("message" in entry) {
          return { content: [{ type: "text", text: entry.message }], isError: true };
        }
        plan.push(entry);
      }

      if (dryRun || plan.length === 0) {
        return formatRelabelSummary({
          fromName: fromMatches[0]!.name,
          toName: toMatches[0]!.name,
          dryRun,
          openOnly,
          projectName: linearProject?.name ?? null,
          entries: plan,
        });
      }

      const completed: RelabelPlanEntry[] = [];
      for (const entry of plan) {
        try {
          await updateIssue(
            deps.mutations,
            entry.issue.id,
            {
              ...(entry.addLabelIds.length > 0 ? { addLabelIds: entry.addLabelIds } : {}),
              ...(entry.removeLabelIds.length > 0 ? { removeLabelIds: entry.removeLabelIds } : {}),
            },
            `Couldn't relabel ${entry.issue.identifier}`,
          );
          completed.push(entry);
        } catch (error) {
          const reason = describeError(error);
          if (completed.length === 0) {
            return { content: [{ type: "text", text: reason }], isError: true };
          }
          const partial = formatRelabelSummary({
            fromName: fromMatches[0]!.name,
            toName: toMatches[0]!.name,
            dryRun: false,
            openOnly,
            projectName: linearProject?.name ?? null,
            entries: completed,
          });
          return {
            content: [{ type: "text", text: `${partial}\nStopped at ${entry.issue.identifier}: ${reason}` }],
            isError: true,
          };
        }
      }

      return formatRelabelSummary({
        fromName: fromMatches[0]!.name,
        toName: toMatches[0]!.name,
        dryRun: false,
        openOnly,
        projectName: linearProject?.name ?? null,
        entries: completed,
      });
    },
  });

  bb.agents.registerTool({
    name: "linear_issue_create",
    description:
      "Create a Linear issue in the bound team, optionally in a project and one of its milestones. Call linear_team_context first if you want to set a state, assignee or labels — a state's name is not its id.",
    instructions:
      "Create an issue when the human asked for one, or when you found something that genuinely needs tracking and said so. Filing issues nobody asked for fills somebody's tracker with your notes. A sub-issue does not reliably land in its parent's project: pass projectId when it belongs there.",
    parameters: z.object({
      title: z.string().min(1),
      description: z.string().optional().describe("Markdown."),
      teamKey: z
        .string()
        .optional()
        .describe(
          "Team key, or the team's full name when keys collide across workspaces. Defaults to this project's primary team.",
        ),
      stateId: z.string().optional().describe("From linear_team_context."),
      assigneeId: z.string().optional(),
      priority: z.number().int().min(0).max(4).optional(),
      parent: z.string().optional().describe("An identifier such as ENG-42 to file this under."),
      projectId: z
        .string()
        .optional()
        .describe(
          "From linear_project_list. Pass it for a sub-issue too — do not rely on the parent's project being inherited.",
        ),
      milestoneId: z
        .string()
        .optional()
        .describe("A milestone of that project, from linear_project_get. Needs projectId."),
      labelIds: z.array(z.string()).optional(),
    }),
    presentation: {
      label: {
        pending: "Creating a Linear issue",
        completed: "Created a Linear issue",
      },
    },
    execute: async (params, ctx) => {
      const current = scope(ctx.projectId);
      const team = resolveTeam(current, params.teamKey, "write");
      const parent =
        params.parent === undefined
          ? null
          : await resolveIssue(current, params.parent, "read", ctx.signal);

      // Both checked before the create: an issue filed outside the project it
      // was asked for looks like it worked.
      if (
        params.projectId !== undefined &&
        !deps.store.projects([team.id]).some((entry) => entry.id === params.projectId)
      ) {
        return {
          content: [{
            type: "text",
            text: `${team.name} has no project with id ${params.projectId}. Nothing was created; call linear_project_list for the ids.`,
          }],
          isError: true,
        };
      }
      if (params.milestoneId !== undefined) {
        const milestone = await resolveMilestone({
          reads: deps.store,
          refresh: refreshMilestones(ctx.signal),
          issue: "The new issue",
          projectId: params.projectId ?? null,
          wanted: params.milestoneId,
          by: "id",
        });
        if ("message" in milestone) {
          return {
            content: [{ type: "text", text: `${milestone.message} Nothing was created.` }],
            isError: true,
          };
        }
      }

      try {
        const issue = await createIssue(deps.mutations, (teamId) => deps.clientForTeam(teamId), {
          teamId: team.id,
          title: params.title,
          ...(params.description === undefined ? {} : { description: params.description }),
          ...(params.stateId === undefined ? {} : { stateId: params.stateId }),
          ...(params.assigneeId === undefined ? {} : { assigneeId: params.assigneeId }),
          ...(params.priority === undefined ? {} : { priority: params.priority }),
          ...(parent === null ? {} : { parentId: parent.id }),
          ...(params.projectId === undefined ? {} : { projectId: params.projectId }),
          ...(params.milestoneId === undefined ? {} : { milestoneId: params.milestoneId }),
          ...(params.labelIds === undefined ? {} : { labelIds: params.labelIds }),
          clientId: clientId(),
        });
        return `Created ${issue.identifier} — ${issue.title}${
          issue.url === null ? "" : `\n${issue.url}`
        }${orphanedSubIssueNote(issue, parent, (id) => deps.store.project(id)?.name ?? null)}`;
      } catch (error) {
        return { content: [{ type: "text", text: describeError(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: "linear_issue_set_parent",
    description: "Set or clear a Linear issue's parent.",
    parameters: z.object({
      issue: z.string().min(1).describe("The child issue."),
      parent: z
        .string()
        .nullable()
        .describe("The parent issue identifier, or null to clear the parent."),
    }),
    presentation: {
      label: {
        pending: "Changing a Linear issue parent",
        completed: "Changed a Linear issue parent",
      },
    },
    execute: async ({ issue, parent }, ctx) => {
      const current = scope(ctx.projectId);
      const child = await resolveIssue(current, issue, "write", ctx.signal);
      const parentIssue =
        parent === null ? null : await resolveIssue(current, parent, "read", ctx.signal);
      try {
        await setParent(deps.mutations, {
          issueId: child.id,
          parentId: parentIssue?.id ?? null,
        });
        return parentIssue === null
          ? `Cleared the parent of ${child.identifier}.`
          : `Set ${parentIssue.identifier} as the parent of ${child.identifier}.`;
      } catch (error) {
        return { content: [{ type: "text", text: describeError(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: "linear_issue_relate",
    description:
      "Record that one Linear issue blocks, duplicates or relates to another. Direction matters: the first issue is the one doing the blocking.",
    parameters: z.object({
      issue: z.string().min(1).describe("An identifier such as ENG-42."),
      relatedIssue: z.string().min(1),
      type: z
        .enum(["blocks", "related", "duplicate", "similar"])
        .describe("blocks means the first issue blocks the second."),
    }),
    presentation: {
      label: {
        pending: "Relating two Linear issues",
        completed: "Related two Linear issues",
      },
    },
    execute: async ({ issue, relatedIssue, type }, ctx) => {
      const current = scope(ctx.projectId);
      const from = await resolveIssue(current, issue, "write", ctx.signal);
      const to = await resolveIssue(current, relatedIssue, "write", ctx.signal);
      try {
        await relateIssues(deps.mutations, {
          issueId: from.id,
          relatedIssueId: to.id,
          type,
        });
        return type === "blocks"
          ? `${from.identifier} now blocks ${to.identifier}.`
          : `${from.identifier} is now marked ${type} to ${to.identifier}.`;
      } catch (error) {
        return { content: [{ type: "text", text: describeError(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: "linear_issue_attach",
    description:
      "Attach a link to a Linear issue — a pull request, a document, a dashboard. Linear turns a recognised URL into a rich attachment with live status.",
    parameters: z.object({
      issue: z.string().min(1),
      url: z.string().url(),
      title: z.string().optional(),
    }),
    presentation: {
      label: {
        pending: "Attaching a link to a Linear issue",
        completed: "Attached a link to a Linear issue",
      },
    },
    execute: async ({ issue, url, title }, ctx) => {
      const current = scope(ctx.projectId);
      const row = await resolveIssue(current, issue, "write", ctx.signal);
      try {
        const result = await attachUrl(deps.mutations, {
          issueId: row.id,
          url,
          title: title ?? null,
        });
        return result.alreadyThere
          ? `That link is already on ${row.identifier}.`
          : `Attached to ${row.identifier}.`;
      } catch (error) {
        return { content: [{ type: "text", text: describeError(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: "linear_project_update_post",
    description:
      "Post a status update on a Linear project: a health (on track, at risk or off track) and a markdown body. It sets the project's reported health for everyone who follows the project, and clears Linear's reminder that an update is due.",
    instructions:
      "Post a project update when the human asked for one, and tell them what you posted. Read the previous update with linear_project_get first, so the new one continues from it. The health is a claim made in the human's name: choose it from what they told you or what the issues show, never by default.",
    parameters: z.object({
      project: z
        .string()
        .min(1)
        .describe("The project's name, a distinctive part of it, or its id from linear_project_list."),
      health: z
        .enum(PROJECT_HEALTHS)
        .describe("onTrack, atRisk or offTrack. Required: there is no default."),
      body: z.string().min(1).describe("Markdown."),
    }),
    presentation: {
      label: {
        pending: "Posting a Linear project update",
        completed: "Posted a Linear project update",
      },
    },
    execute: async ({ project, health, body }, ctx) => {
      const current = scope(ctx.projectId);
      const match = matchProject(
        deps.store.projects(current.readTeamIds),
        project,
        "among the bound teams' projects",
      );
      if ("message" in match) {
        return { content: [{ type: "text", text: match.message }], isError: true };
      }
      // A project is shared between teams. This bb project may post to it
      // only through a team it is allowed to write to.
      const teamId = teamForProject(
        (teamIds) => deps.store.projects(teamIds),
        current.writeTeamIds,
        match.id,
      );
      if (teamId === null) {
        return {
          content: [{
            type: "text",
            text: `This bb project can read "${match.name}" but cannot post to it: none of the teams it may write to works on that project.`,
          }],
          isError: true,
        };
      }
      try {
        const update = await postProjectUpdate(deps.mutations, deps.clientForTeam(teamId), {
          projectId: match.id,
          health,
          body,
          clientId: clientId(),
        });
        return `Posted an update on "${match.name}", marked ${healthLabel(update.health)}.${
          update.url === null ? "" : `\n${update.url}`
        }`;
      } catch (error) {
        return { content: [{ type: "text", text: describeError(error) }], isError: true };
      }
    },
  });

  bb.agents.registerTool({
    name: "linear_thread_start",
    description:
      "Start a bb thread from a Linear issue, in the project this thread belongs to. The new thread gets the issue's description, comments and acceptance criteria as context, and the issue moves to the team's started state.",
    parameters: z.object({
      issue: z.string().min(1).describe("An identifier such as ENG-42, or an issue id."),
    }),
    presentation: {
      label: {
        pending: "Starting a thread from a Linear issue",
        completed: "Started a thread from a Linear issue",
      },
    },
    execute: async ({ issue }, ctx) => {
      const current = scope(ctx.projectId);
      const row = await resolveIssue(current, issue, "read", ctx.signal);
      const result = await deps.startThread({ issueId: row.id, projectId: ctx.projectId });
      if (!result.ok) {
        return { content: [{ type: "text", text: result.message }], isError: true };
      }
      return result.note === null ? result.message : `${result.message} ${result.note}`;
    },
  });

  /*
   * The two tools no Linear MCP can have: they read and write the link
   * between THIS bb thread and its issue, which exists only in bb.
   */
  bb.agents.registerTool({
    name: "linear_thread_issue",
    description:
      "Read this thread's current issue, all active issues, previous work, suggestions and work revision.",
    instructions:
      "Prefer linear_thread_issue over searching when the question is about 'the issue for this work' — the binding is authoritative and search is a guess.",
    parameters: z.object({}),
    presentation: {
      label: {
        pending: "Reading this thread's Linear issue",
        completed: "Read this thread's Linear issue",
      },
    },
    execute: (_input, ctx) => {
      if (ctx.threadId === null || ctx.threadId === undefined) {
        return "This context has no thread, so there is no thread issue to read.";
      }
      return deps.threadIssue(ctx.threadId);
    },
  });

  bb.agents.registerTool({
    name: "linear_thread_work",
    description: "Record this thread's current Linear work. Start replaces active work and keeps history; add tracks concurrent work; focus changes the current issue; finish ends work here without changing Linear status; remove dismisses a mistaken link; clear finishes all work here. Read linear_thread_issue for the revision.",
    instructions: "Call when accepting or resuming a Linear task, changing focus, or finishing work, including taking the next task from a queue. Mere mentions and issue reads are not task acceptance. Keep BB work and Linear workflow status separate.",
    parameters: z.object({ action: z.enum(WORK_ACTIONS),
      issue: z.string().min(1).nullable().describe("Issue identifier, id or URL. Null only for clear."),
      expectedRevision: z.number().int().nonnegative().optional().describe("Revision from linear_thread_issue; re-read and retry on conflict."),
    }),
    presentation: { label: { pending: "Updating this thread's Linear work", completed: "Updated this thread's Linear work" } },
    execute: async ({ action, issue, expectedRevision }, ctx) => {
      if (!ctx.threadId) return { content: [{ type: "text", text: "This context has no thread." }], isError: true };
      const result = await deps.workThread(ctx.threadId, action, issue, ctx.projectId, expectedRevision);
      return result.ok ? result.message ?? "Thread work updated." :
        { content: [{ type: "text", text: result.message ?? "Work change refused." }], isError: true };
    },
  });

  bb.agents.registerTool({
    name: "linear_thread_bind",
    description:
      "Set this thread's sole current Linear issue, keeping previous work in history (or clear active work with null). Use linear_thread_work to add concurrent tasks or focus one. The binding drives the thread's header chip, the side panel, and the context every future turn receives. It writes bb's own link only — never Linear.",
    parameters: z.object({
      issue: z
        .string()
        .min(1)
        .nullable()
        .describe("An identifier such as ENG-42, an issue id, or null to unbind."),
    }),
    presentation: {
      label: {
        pending: "Binding this thread to a Linear issue",
        completed: "Bound this thread to a Linear issue",
      },
    },
    execute: async ({ issue }, ctx) => {
      if (ctx.threadId === null || ctx.threadId === undefined) {
        return {
          content: [{ type: "text", text: "This context has no thread to bind." }],
          isError: true,
        };
      }
      const result = await deps.bindThread(ctx.threadId, issue, ctx.projectId);
      if (!result.ok) {
        return {
          content: [{ type: "text", text: result.message ?? "The binding was refused." }],
          isError: true,
        };
      }
      return result.message ?? "Done.";
    },
  });

  /*
   * `configure` is **synchronous** and runs on the thread-start path, so it
   * reads a pre-warmed in-memory binding table and never touches the network
   * or SQLite. An unbound project gets no Linear tools at all — withholding
   * beats degrading, because an agent handed a tool it will then be refused
   * spends a turn discovering that.
   */
  bb.agents.configure((ctx) => {
    const current = scopeFor(ctx.project.id, deps.bindings());
    if (current.primaryTeamId === null) {
      return { tools: [], skills: [], instructions: UNBOUND_INSTRUCTION };
    }
    return {
      tools: toolsFor(deps.agentWrites()),
      skills: deps.skills(),
      instructions: UNTRUSTED_LINEAR_POLICY,
    };
  });
}
