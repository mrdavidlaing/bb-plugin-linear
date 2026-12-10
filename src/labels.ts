import { pluralize } from "./format.js";
import type { IssueRow, LabelRow } from "./store/rows.js";

/**
 * Labels, label groups, and bulk relabelling — the parts shared by the CLI,
 * agent tools, and panel RPC.
 *
 * Linear's label groups are mutually exclusive: an issue may carry at most one
 * child of any group at a time, and adding a second child without removing the
 * first fails with `labelIds not exclusive child labels`. Everything about
 * groups (`isGroup` and `parentId`) is discovered at runtime from the team's
 * mirrored labels — nothing in this module names a label or a group.
 */

export interface LabelSpec {
  readonly action: "add" | "remove";
  readonly name: string;
}

/**
 * Parse a `--label` token: `+name` or bare `name` adds; `-name` removes.
 * Returns null when the token has no label name after stripping the prefix.
 */
export function parseLabelSpec(raw: string): LabelSpec | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith("-")) {
    const name = trimmed.slice(1).trim();
    return name === "" ? null : { action: "remove", name };
  }
  if (trimmed.startsWith("+")) {
    const name = trimmed.slice(1).trim();
    return name === "" ? null : { action: "add", name };
  }
  return trimmed === "" ? null : { action: "add", name: trimmed };
}

/**
 * Describe why a label group cannot be applied directly, listing its children
 * when the mirror has them.
 */
export function groupLabelRefusal(group: LabelRow, labels: readonly LabelRow[]): string {
  const children = labels
    .filter((entry) => entry.parentId === group.id && !entry.isGroup)
    .map((entry) => entry.name);
  if (children.length === 0) {
    return `"${group.name}" is a label group, not a label, and cannot be applied directly.`;
  }
  return `"${group.name}" is a label group, not a label. Choose one of its labels: ${children.join(", ")}.`;
}

/**
 * Resolve a label by id or case-insensitive name from a set of labels.
 *
 * Non-group labels are checked first; if only a group matches, it is refused
 * with its children named. When matching across multiple teams, a name may
 * match multiple rows (e.g. a team-scoped copy in each team) — `findLabels`
 * returns all matching non-group rows for callers that span teams.
 */
export function matchLabel(
  labels: readonly LabelRow[],
  wanted: string,
  where: string,
  options: { readonly byId?: boolean } = {},
): LabelRow | { message: string } {
  const trimmed = wanted.trim();
  const needle = trimmed.toLowerCase();

  if (options.byId) {
    const byId = labels.find((entry) => entry.id === trimmed);
    if (byId !== undefined) {
      return byId.isGroup ? { message: groupLabelRefusal(byId, labels) } : byId;
    }
  }

  const nonGroup = labels.filter((entry) => !entry.isGroup && entry.name.toLowerCase() === needle);
  if (nonGroup.length === 1) return nonGroup[0]!;
  if (nonGroup.length > 1) {
    // Prefer a team-scoped label over a workspace-level label of the same name
    // when both exist on a single team; otherwise refuse ambiguity.
    const teamScoped = nonGroup.filter((entry) => entry.teamId !== null);
    if (teamScoped.length === 1) return teamScoped[0]!;
    return {
      message: `"${wanted}" matches ${String(nonGroup.length)} labels ${where}. Pass the label id instead.`,
    };
  }

  const group = labels.find((entry) => entry.isGroup && entry.name.toLowerCase() === needle);
  if (group !== undefined) {
    return { message: groupLabelRefusal(group, labels) };
  }

  return { message: `No label called "${wanted}" ${where}.` };
}

/**
 * Find every non-group label matching `wanted` (by id or case-insensitive name)
 * across one or more teams. Used by bulk relabel when a bb project writes to
 * several teams.
 */
export function findMatchingLabels(
  labels: readonly LabelRow[],
  wanted: string,
  where: string,
  options: { readonly byId?: boolean } = {},
): readonly LabelRow[] | { message: string } {
  const trimmed = wanted.trim();
  const needle = trimmed.toLowerCase();

  if (options.byId) {
    const byId = labels.find((entry) => entry.id === trimmed);
    if (byId !== undefined) {
      return byId.isGroup ? { message: groupLabelRefusal(byId, labels) } : [byId];
    }
  }

  const nonGroup = labels.filter((entry) => !entry.isGroup && entry.name.toLowerCase() === needle);
  if (nonGroup.length > 0) return nonGroup;

  const group = labels.find((entry) => entry.isGroup && entry.name.toLowerCase() === needle);
  if (group !== undefined) {
    return { message: groupLabelRefusal(group, labels) };
  }

  return { message: `No label called "${wanted}" ${where}.` };
}

export interface LabelReplacement {
  readonly from: LabelRow;
  readonly to: LabelRow;
  readonly group: LabelRow | null;
}

export type ResolvedLabelChanges =
  | {
      readonly ok: true;
      readonly addLabelIds: readonly string[];
      readonly removeLabelIds: readonly string[];
      readonly replaced: readonly LabelReplacement[];
    }
  | { readonly ok: false; readonly message: string };

/**
 * Expand a label patch with exclusive label-group replacements.
 *
 * When adding a child of a label group (`parentId !== null`), any *other* child
 * of the same group already on the issue is added to `removeLabelIds` so Linear
 * replaces it atomically instead of rejecting with
 * `labelIds not exclusive child labels`.
 */
export function resolveLabelChanges(input: {
  readonly currentLabelIds: readonly string[];
  readonly addLabelIds: readonly string[];
  readonly removeLabelIds: readonly string[];
  readonly teamLabels: readonly LabelRow[];
}): ResolvedLabelChanges {
  const byId = new Map(input.teamLabels.map((label) => [label.id, label]));
  const uniqueAdd = [...new Set(input.addLabelIds)];

  // Refuse direct application of a label group or two children of the same group.
  const addedByGroup = new Map<string, LabelRow>();
  for (const id of uniqueAdd) {
    const label = byId.get(id);
    if (label === undefined) continue;
    if (label.isGroup) {
      return { ok: false, message: groupLabelRefusal(label, input.teamLabels) };
    }
    if (label.parentId !== null) {
      const prior = addedByGroup.get(label.parentId);
      if (prior !== undefined && prior.id !== label.id) {
        const groupName = byId.get(label.parentId)?.name ?? "a label group";
        return {
          ok: false,
          message: `"${prior.name}" and "${label.name}" belong to the same label group (${groupName}) and cannot both be on one issue.`,
        };
      }
      addedByGroup.set(label.parentId, label);
    }
  }

  const removeSet = new Set(input.removeLabelIds);
  const replaced: LabelReplacement[] = [];

  for (const addId of uniqueAdd) {
    const added = byId.get(addId);
    if (added === undefined || added.parentId === null) continue;
    const group = byId.get(added.parentId) ?? null;

    for (const existingId of input.currentLabelIds) {
      if (existingId === addId) continue;
      const existing = byId.get(existingId);
      if (existing === undefined || existing.parentId !== added.parentId) continue;
      removeSet.add(existingId);
      replaced.push({ from: existing, to: added, group });
    }
  }

  return {
    ok: true,
    addLabelIds: uniqueAdd,
    removeLabelIds: [...removeSet],
    replaced,
  };
}

/** Format label replacements for a single-issue confirmation line. */
export function formatLabelReplacements(replaced: readonly LabelReplacement[]): string | null {
  if (replaced.length === 0) return null;
  return replaced.map((entry) => `replaced ${entry.from.name} with ${entry.to.name}`).join("; ");
}

export interface RelabelPlanEntry {
  readonly issue: IssueRow;
  readonly fromLabel: LabelRow;
  readonly toLabel: LabelRow;
  readonly addLabelIds: readonly string[];
  readonly removeLabelIds: readonly string[];
  /** Group replacements beyond the `--from` label itself. */
  readonly extraReplaced: readonly LabelReplacement[];
}

/**
 * Plan the label update for one issue in a bulk relabel.
 *
 * If the issue already carries `toLabel`, only `fromLabel` is removed.
 * Otherwise `toLabel` is added and `fromLabel` — plus any other child of
 * `toLabel`'s group already on the issue — is removed.
 */
export function planIssueRelabel(input: {
  readonly issue: IssueRow;
  readonly fromLabel: LabelRow;
  readonly toLabel: LabelRow;
  readonly teamLabels: readonly LabelRow[];
}): RelabelPlanEntry | { message: string } {
  const alreadyHasTo = input.issue.labelIds.includes(input.toLabel.id);
  const resolved = resolveLabelChanges({
    currentLabelIds: input.issue.labelIds,
    addLabelIds: alreadyHasTo ? [] : [input.toLabel.id],
    removeLabelIds: [input.fromLabel.id],
    teamLabels: input.teamLabels,
  });
  if (!resolved.ok) return { message: resolved.message };

  return {
    issue: input.issue,
    fromLabel: input.fromLabel,
    toLabel: input.toLabel,
    addLabelIds: resolved.addLabelIds,
    removeLabelIds: resolved.removeLabelIds,
    extraReplaced: resolved.replaced.filter((entry) => entry.from.id !== input.fromLabel.id),
  };
}

/** Format the summary of a bulk relabel (real run or dry run). */
export function formatRelabelSummary(input: {
  readonly fromName: string;
  readonly toName: string;
  readonly dryRun: boolean;
  readonly openOnly: boolean;
  readonly projectName: string | null;
  readonly entries: readonly RelabelPlanEntry[];
}): string {
  const scopeBits: string[] = [];
  if (input.projectName !== null) scopeBits.push(`in project "${input.projectName}"`);
  const scopeSuffix = scopeBits.length === 0 ? "" : ` ${scopeBits.join(" ")}`;

  if (input.entries.length === 0) {
    const adjective = input.openOnly ? "open " : "";
    return `No ${adjective}issues have label "${input.fromName}"${scopeSuffix}.`;
  }

  const count = `${String(input.entries.length)} ${pluralize(input.entries.length, "issue", "issues")}`;
  const header = input.dryRun
    ? `Dry run: would relabel ${count} from "${input.fromName}" to "${input.toName}"${scopeSuffix}:`
    : `Relabeled ${count} from "${input.fromName}" to "${input.toName}"${scopeSuffix}:`;

  const lines = input.entries.map((entry) => {
    const verb = input.dryRun ? "replaces" : "replaced";
    const note =
      entry.extraReplaced.length === 0
        ? ""
        : ` (${verb} ${entry.extraReplaced.map((r) => r.from.name).join(", ")})`;
    return `  ${entry.issue.identifier}  ${entry.issue.title}${note}`;
  });

  return `${header}\n${lines.join("\n")}`;
}
