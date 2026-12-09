import { formatDateTime, parseInstant, pluralize } from "./format.js";
import type { IssueNode, ProjectHealth, ProjectStatusResult } from "./linear/types.js";
import type { IssueRow, MilestoneRow, ProjectRow } from "./store/rows.js";

/**
 * Projects, their milestones and their status updates — the parts shared by
 * the agent tools and the CLI.
 *
 * Both surfaces resolve a project and a milestone the same way and refuse the
 * same way, so the rules live here once instead of being got slightly
 * different in each. Everything in this file is pure except
 * `resolveMilestone`, which is handed its one side effect as a function.
 */

/* ── Health ──────────────────────────────────────────────────────────────── */

export const PROJECT_HEALTHS = ["onTrack", "atRisk", "offTrack"] as const;

const HEALTH_LABELS: Readonly<Record<ProjectHealth, string>> = {
  onTrack: "on track",
  atRisk: "at risk",
  offTrack: "off track",
};

export function healthLabel(health: ProjectHealth): string {
  return HEALTH_LABELS[health];
}

/**
 * A health somebody typed: `onTrack`, `on-track`, `on_track`, "On Track".
 *
 * Null for anything else, and never a default. Linear defaults an omitted
 * health to on track, so a typo that fell through to "no health" would post a
 * project as healthy on behalf of somebody who said something else.
 */
export function readHealth(raw: string | undefined): ProjectHealth | null {
  if (raw === undefined) return null;
  const needle = raw.replace(/[^a-z]/gi, "").toLowerCase();
  return PROJECT_HEALTHS.find((health) => health.toLowerCase() === needle) ?? null;
}

/* ── Matching ────────────────────────────────────────────────────────────── */

/**
 * Match a project by id, then by exact name, then by a fragment of the name
 * that only one project contains. An ambiguous fragment is refused by listing
 * the candidates, never by picking one.
 */
export function matchProject(
  projects: readonly ProjectRow[],
  wanted: string,
  where: string,
): ProjectRow | { message: string } {
  const needle = wanted.trim().toLowerCase();
  const byId = projects.find((entry) => entry.id === wanted.trim());
  if (byId !== undefined) return byId;
  const matches = projects.filter((entry) => entry.name.toLowerCase().includes(needle));
  const exact = matches.find((entry) => entry.name.toLowerCase() === needle);
  const chosen = exact ?? (matches.length === 1 ? matches[0] : undefined);
  if (chosen !== undefined) return chosen;
  return {
    message:
      matches.length === 0
        ? `No project matching "${wanted}" ${where}.`
        : `"${wanted}" matches ${String(matches.length)}: ${matches
            .map((entry) => entry.name)
            .join(", ")}.`,
  };
}

/** The first of the given teams that works on a project, or null. Decides
 *  which key a project read or write goes out over, and whether a bb project
 *  may write to it at all. */
export function teamForProject(
  projectsOf: (teamIds: readonly string[]) => readonly ProjectRow[],
  teamIds: readonly string[],
  projectId: string,
): string | null {
  return (
    teamIds.find((teamId) => projectsOf([teamId]).some((entry) => entry.id === projectId)) ??
    null
  );
}

export interface MilestoneReads {
  project(id: string): ProjectRow | null;
  milestone(id: string): MilestoneRow | null;
  milestones(projectId: string): MilestoneRow[];
}

function milestoneList(milestones: readonly MilestoneRow[], withIds: boolean): string {
  if (milestones.length === 0) return "It has no milestones.";
  return `Its milestones: ${milestones
    .map((entry) => (withIds ? `${entry.name} (id ${entry.id})` : entry.name))
    .join(", ")}.`;
}

function findMilestone(
  milestones: readonly MilestoneRow[],
  wanted: string,
  by: "id" | "name",
): MilestoneRow | readonly MilestoneRow[] {
  if (by === "id") return milestones.find((entry) => entry.id === wanted) ?? [];
  const needle = wanted.trim().toLowerCase();
  const matches = milestones.filter((entry) => entry.name.toLowerCase().includes(needle));
  const exact = matches.find((entry) => entry.name.toLowerCase() === needle);
  return exact ?? (matches.length === 1 ? matches[0]! : matches);
}

/**
 * Find the milestone a write names, inside the project the issue is — or is
 * about to be — in.
 *
 * A milestone belongs to exactly one project, and Linear's own refusal for a
 * mismatch is about an id. So the check happens here, where both names are to
 * hand: a milestone from another project is refused **naming both projects**,
 * and an issue with no project is told to get one first.
 *
 * The mirror's milestones come from the breadth tier and can be minutes old,
 * so a milestone that is not there is looked for once more after `refresh`
 * re-reads that one project from Linear. A milestone somebody created a
 * minute ago is exactly the one an agent is then asked to file issues under.
 */
export async function resolveMilestone(input: {
  readonly reads: MilestoneReads;
  /** Re-read one project's milestones into the mirror. False when Linear
   *  could not be reached, which is said rather than hidden. */
  readonly refresh: (projectId: string) => Promise<boolean>;
  /** What is being changed, as the refusal should call it: `ENG-42`, or
   *  "the new issue". */
  readonly issue: string;
  /** The project the issue will be in once this write lands. */
  readonly projectId: string | null;
  readonly wanted: string;
  readonly by: "id" | "name";
}): Promise<MilestoneRow | { message: string }> {
  const { reads, issue, projectId, wanted, by } = input;
  if (projectId === null) {
    return {
      message: `${issue} is not in a project, so it cannot take a milestone. Set its project first, or set the project and the milestone in the same call.`,
    };
  }
  const projectName = reads.project(projectId)?.name ?? projectId;

  // An id the mirror knows, in a different project: the one mistake that has
  // a precise answer, so it gets one before any round trip.
  if (by === "id") {
    const known = reads.milestone(wanted);
    if (known !== null && known.projectId !== projectId) {
      const owner = reads.project(known.projectId)?.name ?? known.projectId;
      return {
        message: `Milestone "${known.name}" belongs to project "${owner}", but ${issue} is in project "${projectName}". A milestone can only be set on an issue in its own project. ${milestoneList(reads.milestones(projectId), true)}`,
      };
    }
  }

  let found = findMilestone(reads.milestones(projectId), wanted, by);
  let reached = true;
  if (Array.isArray(found) && found.length === 0) {
    reached = await input.refresh(projectId);
    found = findMilestone(reads.milestones(projectId), wanted, by);
  }
  if (!Array.isArray(found)) return found as MilestoneRow;

  const candidates = found as readonly MilestoneRow[];
  if (candidates.length > 1) {
    return {
      message: `"${wanted}" matches ${String(candidates.length)} milestones in project "${projectName}": ${candidates
        .map((entry) => entry.name)
        .join(", ")}.`,
    };
  }
  const stale = reached
    ? ""
    : " Linear could not be reached to re-read them, so this is the local copy.";
  return {
    message: `Project "${projectName}" has no milestone ${
      by === "id" ? `with id ${wanted}` : `matching "${wanted}"`
    }. ${milestoneList(reads.milestones(projectId), by === "id")}${stale}`,
  };
}

/**
 * What to say when a new sub-issue landed in no project although its parent
 * is in one.
 *
 * Found live: sub-issues created under a parent were missing from the
 * project's board until somebody noticed, because nothing said so at the time.
 * Empty when there is nothing to say.
 */
export function orphanedSubIssueNote(
  created: Pick<IssueNode, "identifier" | "project">,
  parent: Pick<IssueRow, "identifier" | "projectId"> | null,
  projectName: (id: string) => string | null,
): string {
  if (parent === null || parent.projectId === null || created.project !== null) return "";
  const name = projectName(parent.projectId);
  return `\nNote: ${created.identifier} is in no project, although its parent ${parent.identifier} is in ${
    name === null ? "one" : `"${name}"`
  }. Set its project if it belongs there too.`;
}

/* ── Reading a project ───────────────────────────────────────────────────── */

/** One project as Linear reports it right now. */
export interface ProjectStatus {
  readonly id: string;
  readonly health: ProjectHealth | null;
  readonly lastUpdate: {
    readonly health: ProjectHealth;
    readonly author: string | null;
    readonly createdAt: number | null;
    readonly body: string;
    readonly url: string | null;
    /** Linear's own `isStale`: the update is older than the workspace's
     *  reminder schedule allows, so a new one is due. */
    readonly overdue: boolean;
  } | null;
  readonly milestones: readonly MilestoneRow[];
  /** True when the project has more milestones than one read returns. */
  readonly moreMilestones: boolean;
}

export function toProjectStatus(
  node: NonNullable<ProjectStatusResult["project"]>,
  at: number,
): ProjectStatus {
  const update = node.lastUpdate;
  return {
    id: node.id,
    health: node.health,
    lastUpdate:
      update === null
        ? null
        : {
            health: update.health,
            author: update.user?.displayName ?? null,
            createdAt: parseInstant(update.createdAt),
            body: update.body,
            url: update.url,
            overdue: update.isStale,
          },
    milestones: node.projectMilestones.nodes
      .map((milestone) => ({
        id: milestone.id,
        projectId: node.id,
        name: milestone.name,
        targetDate: milestone.targetDate,
        sortOrder: milestone.sortOrder,
        updatedAt: parseInstant(milestone.updatedAt) ?? at,
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder),
    moreMilestones: node.projectMilestones.pageInfo.hasNextPage,
  };
}

export interface ProjectDetail {
  readonly project: ProjectRow;
  readonly statusName: string | null;
  readonly leadName: string | null;
  /** From Linear when it answered, from the local copy when it did not. */
  readonly milestones: readonly MilestoneRow[];
  /** Null when Linear could not be reached. */
  readonly live: ProjectStatus | null;
}

/** The project as prose, for `linear_project_get` and `bb linear project`. */
export function projectDetailText(detail: ProjectDetail): string {
  const { project, live } = detail;
  const lines: string[] = [`${project.name} — project id ${project.id}`];

  const facts: string[] = [];
  if (detail.statusName !== null) facts.push(`Status: ${detail.statusName}`);
  if (detail.leadName !== null) facts.push(`Lead: ${detail.leadName}`);
  // A TimelessDate stays a string: converting it picks a timezone.
  if (project.targetDate !== null) facts.push(`Target: ${project.targetDate}`);
  if (project.progress !== null) {
    facts.push(`Progress: ${String(Math.round(project.progress * 100))}%`);
  }
  if (live !== null) {
    facts.push(`Health: ${live.health === null ? "not reported" : healthLabel(live.health)}`);
  }
  if (project.url !== null) facts.push(`URL: ${project.url}`);
  if (facts.length > 0) lines.push(facts.join("\n"));

  lines.push(
    detail.milestones.length === 0
      ? "Milestones: none."
      : `Milestones (${String(detail.milestones.length)}${
          live?.moreMilestones === true ? ", and more than one read returns" : ""
        }). Use the id when writing:\n${detail.milestones
          .map(
            (entry) =>
              `  ${entry.name}${entry.targetDate === null ? "" : ` — target ${entry.targetDate}`} — id ${entry.id}`,
          )
          .join("\n")}`,
  );

  if (live === null) {
    lines.push(
      "Linear could not be reached, so the latest status update is unknown and the milestones above are the local copy.",
    );
  } else if (live.lastUpdate === null) {
    lines.push("Latest update: none has been posted to this project.");
  } else {
    const update = live.lastUpdate;
    const head = [
      healthLabel(update.health),
      update.author === null ? null : `by ${update.author}`,
      update.createdAt === null ? null : formatDateTime(update.createdAt),
    ].filter((part): part is string => part !== null);
    lines.push(
      `Latest update: ${head.join(" — ")}${
        update.overdue ? "\nOverdue: Linear marks this update as stale, so a new one is due." : ""
      }${update.url === null ? "" : `\n${update.url}`}\n\n${update.body.trim()}`,
    );
  }

  return lines.join("\n\n");
}

/** The same project as fields, for `--json`. */
export function projectDetailJson(detail: ProjectDetail): Record<string, unknown> {
  const { project, live } = detail;
  return {
    id: project.id,
    name: project.name,
    url: project.url,
    status: detail.statusName,
    lead: detail.leadName,
    startDate: project.startDate,
    targetDate: project.targetDate,
    progress: project.progress,
    milestones: detail.milestones.map((entry) => ({
      id: entry.id,
      name: entry.name,
      targetDate: entry.targetDate,
    })),
    // `live: false` says the two fields below are unknown, not empty.
    live: live !== null,
    health: live?.health ?? null,
    lastUpdate:
      live === null || live.lastUpdate === null
        ? null
        : {
            health: live.lastUpdate.health,
            author: live.lastUpdate.author,
            createdAt: live.lastUpdate.createdAt,
            overdue: live.lastUpdate.overdue,
            url: live.lastUpdate.url,
            body: live.lastUpdate.body,
          },
  };
}

/** One line per project, with the id an agent needs to write a `projectId`. */
export function projectLine(
  project: ProjectRow,
  extras: {
    readonly statusName: string | null;
    readonly leadName: string | null;
    readonly milestoneCount: number;
  },
): string {
  const parts = [
    extras.statusName,
    extras.leadName,
    // A TimelessDate stays a string: it is a calendar fact, and converting it
    // picks a timezone on somebody's behalf.
    project.targetDate === null ? null : `target ${project.targetDate}`,
    project.progress === null ? null : `${String(Math.round(project.progress * 100))}%`,
    extras.milestoneCount === 0
      ? null
      : `${String(extras.milestoneCount)} ${pluralize(extras.milestoneCount, "milestone", "milestones")}`,
  ].filter((part): part is string => part !== null && part !== "");
  return `${project.name}${parts.length === 0 ? "" : ` — ${parts.join(", ")}`} — id ${project.id}`;
}

/** An issue's project and milestone, named, for the read surfaces. */
export function issuePlacement(
  reads: Pick<MilestoneReads, "project" | "milestone">,
  issue: Pick<IssueRow, "projectId" | "milestoneId">,
): {
  project: { id: string; name: string } | null;
  milestone: { id: string; name: string; targetDate: string | null } | null;
} {
  const project = issue.projectId === null ? null : reads.project(issue.projectId);
  const milestone = issue.milestoneId === null ? null : reads.milestone(issue.milestoneId);
  return {
    // An id the mirror cannot name is still shown, as itself: "in a project
    // bb has not read yet" must not read as "in no project".
    project:
      issue.projectId === null
        ? null
        : { id: issue.projectId, name: project?.name ?? "a project not in the local copy" },
    milestone:
      issue.milestoneId === null
        ? null
        : {
            id: issue.milestoneId,
            name: milestone?.name ?? "a milestone not in the local copy",
            targetDate: milestone?.targetDate ?? null,
          },
  };
}
