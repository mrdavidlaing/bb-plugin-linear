import { table } from "./cli-format.js";
import { pluralize } from "./format.js";
import type { LinearClient } from "./linear/client.js";
import { describeError } from "./linear/errors.js";
import type { IssuePositionNode, IssuesInManualOrderResult } from "./linear/types.js";

/**
 * Manual order: `Issue.sortOrder`, lower values nearer the top.
 *
 * Three rules shape everything here:
 *
 *   1. **Positions come from Linear, never the mirror.** Somebody dragging a
 *      card does not wait for a tick, and a number worked out from a stale
 *      neighbour lands in the wrong place without failing.
 *   2. **As few issues move as the order needs.** The longest run already in
 *      order stays, and the rest go in beside it.
 *   3. **Nothing is reported as done until it is read back.** Linear "may
 *      adjust positions to avoid collisions", so an accepted write is not
 *      evidence of the order.
 *
 * Only `sortOrder` is written. A sub-issue's place in its parent's own list is
 * `subIssueSortOrder`, which Linear documents as independent of this one.
 */

export type PositionedIssue = IssuePositionNode;

export interface OrderAnchor<T> {
  readonly issue: T;
  readonly side: "after" | "before";
}

export interface OrderPlan {
  /** New positions by issue id, holding only the issues that move, in the
   *  order they are written. */
  readonly moves: ReadonlyMap<string, number>;
  /** Unlisted issues the moves land against: worth reading back, because they
   *  are the ones Linear would shift to avoid a collision. */
  readonly neighbours: readonly PositionedIssue[];
  /** Ids that must read back strictly ascending for the order to hold. */
  readonly expected: readonly string[];
}

interface OrderInput {
  readonly listed: readonly PositionedIssue[];
  readonly anchor: OrderAnchor<PositionedIssue> | null;
}

/** The most issues one command takes, so that they, the anchor and the
 *  neighbours always fit one read. */
export const MAX_ORDERED_ISSUES = 50;

/** How many pages of the list to read looking for a neighbour. */
const MAX_WALK_PAGES = 10;

/** The space left beyond the first or last issue in the list. */
const OPEN_END_STEP = 100;

function sequenceOf<T>({ listed, anchor }: {
  readonly listed: readonly T[];
  readonly anchor: OrderAnchor<T> | null;
}): readonly T[] {
  if (anchor === null) return listed;
  return anchor.side === "after" ? [anchor.issue, ...listed] : [...listed, anchor.issue];
}

/**
 * The longest strictly ascending run, preferring issues named earlier.
 *
 * Quadratic, over at most `MAX_ORDERED_ISSUES` plus an anchor.
 */
function longestAscending(issues: readonly PositionedIssue[]): PositionedIssue[] {
  const lengths: number[] = [];
  const next: number[] = [];
  let start = -1;
  for (let i = issues.length - 1; i >= 0; i -= 1) {
    lengths[i] = 1;
    next[i] = -1;
    for (let j = issues.length - 1; j > i; j -= 1) {
      if (issues[j]!.sortOrder > issues[i]!.sortOrder && lengths[j]! + 1 >= lengths[i]!) {
        lengths[i] = lengths[j]! + 1;
        next[i] = j;
      }
    }
    if (start === -1 || lengths[i]! >= lengths[start]!) start = i;
  }
  const run: PositionedIssue[] = [];
  for (let i = start; i !== -1; i = next[i]!) run.push(issues[i]!);
  return run;
}

function nearestAbove(
  issues: readonly PositionedIssue[],
  position: number,
): PositionedIssue | null {
  return issues.reduce<PositionedIssue | null>(
    (best, issue) =>
      issue.sortOrder < position && (best === null || issue.sortOrder > best.sortOrder)
        ? issue
        : best,
    null,
  );
}

function nearestBelow(
  issues: readonly PositionedIssue[],
  position: number,
): PositionedIssue | null {
  return issues.reduce<PositionedIssue | null>(
    (best, issue) =>
      issue.sortOrder > position && (best === null || issue.sortOrder < best.sortOrder)
        ? issue
        : best,
    null,
  );
}

/**
 * `count` positions strictly between two others, evenly spread, or null when
 * the gap is too narrow to hold them. Rounded to the gap's own scale: a person
 * reads these numbers.
 */
function spread(low: number | null, high: number | null, count: number): number[] | null {
  const step =
    low !== null && high !== null ? (high - low) / (count + 1) : OPEN_END_STEP;
  const from = low ?? high! - step * (count + 1);
  const raw = Array.from({ length: count }, (_, index) => from + step * (index + 1));
  const digits = Math.min(100, Math.max(0, 1 - Math.floor(Math.log10(step))));
  const fits = (values: readonly number[]): boolean =>
    values.every(
      (value, index) =>
        value > (index === 0 ? (low ?? -Infinity) : values[index - 1]!) &&
        value < (high ?? Infinity),
    );
  const rounded = raw.map((value) => Number(value.toFixed(digits)));
  if (fits(rounded)) return rounded;
  return fits(raw) ? raw : null;
}

/**
 * How far down the list the plan has to see, or null when the listed issues
 * alone settle it.
 */
export function walkUntil(input: OrderInput): number | null {
  if (input.anchor !== null) return input.anchor.issue.sortOrder;
  const kept = longestAscending(input.listed);
  return kept.length === input.listed.length ? null : kept.at(-1)!.sortOrder;
}

/**
 * Which issues move, and where to.
 *
 * `others` is every unlisted issue down to at least the first one past
 * `walkUntil`.
 */
export function planOrder(
  input: OrderInput & { readonly others: readonly PositionedIssue[] },
): OrderPlan | { readonly message: string } {
  const { anchor, others } = input;
  const sequence = sequenceOf(input);

  // Beside an anchor, an issue stays only if nothing unlisted is between them.
  const edge =
    anchor === null
      ? null
      : anchor.side === "after"
        ? nearestBelow(others, anchor.issue.sortOrder)
        : nearestAbove(others, anchor.issue.sortOrder);
  const mayStay = sequence.filter((issue) => {
    if (anchor === null || issue.id === anchor.issue.id) return true;
    const low = anchor.side === "after" ? anchor.issue : edge;
    const high = anchor.side === "after" ? edge : anchor.issue;
    return (
      issue.sortOrder > (low?.sortOrder ?? -Infinity) &&
      issue.sortOrder < (high?.sortOrder ?? Infinity)
    );
  });
  const kept = new Set(longestAscending(mayStay).map((issue) => issue.id));

  // Positions about to be vacated count as held: the writes go one at a time,
  // and landing on one before it empties is a collision.
  const held = [...others, ...sequence];
  const sequenceIds = new Set(sequence.map((issue) => issue.id));
  const moves = new Map<string, number>();
  const neighbours = new Map<string, PositionedIssue>();

  let previous: PositionedIssue | null = null;
  for (let index = 0; index < sequence.length; ) {
    const issue = sequence[index]!;
    if (kept.has(issue.id)) {
      previous = issue;
      index += 1;
      continue;
    }
    let end = index;
    while (end < sequence.length && !kept.has(sequence[end]!.id)) end += 1;
    const run = sequence.slice(index, end);
    // A run that leads the sequence goes straight before the first issue that
    // stays; any other goes straight after the one it follows. Something
    // always stays, so there is always one or the other.
    const following: PositionedIssue | undefined = sequence[end];
    const low = previous ?? nearestAbove(held, following!.sortOrder);
    const high = previous === null ? following! : nearestBelow(held, previous.sortOrder);
    const positions = spread(low?.sortOrder ?? null, high?.sortOrder ?? null, run.length);
    if (positions === null) {
      const beside =
        previous === null ? `before ${following!.identifier}` : `after ${previous.identifier}`;
      return {
        message: `There is no room left ${beside}: the next position is too close to fit another between. Drag one of them in Linear, then try again.`,
      };
    }
    run.forEach((entry, offset) => moves.set(entry.id, positions[offset]!));
    for (const bound of [low, high]) {
      if (bound !== null && !sequenceIds.has(bound.id)) neighbours.set(bound.id, bound);
    }
    index = end;
  }

  if (edge !== null) neighbours.set(edge.id, edge);
  const ids = sequence.map((issue) => issue.id);
  return {
    moves,
    neighbours: [...neighbours.values()],
    expected: edge === null ? ids : anchor!.side === "after" ? [...ids, edge.id] : [edge.id, ...ids],
  };
}

/* ────────────────────────────────────────────────────────────────────────── */
/* Doing it                                                                   */
/* ────────────────────────────────────────────────────────────────────────── */

export interface OrderTarget {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
}

export interface OrderDeps {
  readonly client: Pick<LinearClient, "issuePositions" | "issuesInManualOrder">;
  /** The teams whose open issues count as neighbours. */
  readonly teamIds: readonly string[];
  readonly write: (issue: OrderTarget, sortOrder: number) => Promise<unknown>;
}

export interface OrderResult {
  readonly ok: boolean;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

type Positions = ReadonlyMap<string, PositionedIssue>;

async function readPositions(deps: OrderDeps, ids: readonly string[]): Promise<Positions> {
  const result = await deps.client.issuePositions(ids, { initiator: "user" });
  return new Map(result.issues.nodes.map((node) => [node.id, node]));
}

/**
 * Unlisted open issues, from the top, down to the first one past `until`.
 * Null when the list is longer than this is willing to read.
 *
 * Stopping early is only sound if the pages really are in order, so that is
 * checked rather than assumed; out of order, every page is read.
 */
async function readNeighbours(
  deps: OrderDeps,
  until: number,
  exclude: ReadonlySet<string>,
): Promise<PositionedIssue[] | null> {
  const others: PositionedIssue[] = [];
  let after: string | null = null;
  let last = -Infinity;
  let ascending = true;
  for (let page = 0; page < MAX_WALK_PAGES; page += 1) {
    const result: IssuesInManualOrderResult = await deps.client.issuesInManualOrder(
      deps.teamIds,
      after,
      { initiator: "user" },
    );
    const { nodes, pageInfo } = result.issues;
    for (const node of nodes) {
      if (node.sortOrder < last) ascending = false;
      last = node.sortOrder;
      if (!exclude.has(node.id)) others.push(node);
    }
    const passed = ascending && others.some((issue) => issue.sortOrder > until);
    after = pageInfo.endCursor ?? null;
    if (passed || !pageInfo.hasNextPage || after === null) return others;
  }
  return null;
}

function change(identifier: string, from: number, to: number): string {
  return `${identifier} (${String(from)} → ${String(to)})`;
}

export async function orderIssues(
  deps: OrderDeps,
  input: {
    readonly listed: readonly OrderTarget[];
    readonly anchor: OrderAnchor<OrderTarget> | null;
    readonly dryRun: boolean;
  },
): Promise<OrderResult> {
  const targets = sequenceOf(input);
  const before = await readPositions(deps, targets.map((target) => target.id));
  const gone = targets.filter((target) => !before.has(target.id));
  if (gone.length > 0) {
    return {
      ok: false,
      message: `${gone.map((target) => target.identifier).join(", ")} ${
        gone.length === 1 ? "is" : "are"
      } archived or deleted in Linear. Nothing was changed.`,
    };
  }

  const positioned: OrderInput = {
    listed: input.listed.map((target) => before.get(target.id)!),
    anchor:
      input.anchor === null
        ? null
        : { issue: before.get(input.anchor.issue.id)!, side: input.anchor.side },
  };
  const until = walkUntil(positioned);
  const others =
    until === null ? [] : await readNeighbours(deps, until, new Set(before.keys()));
  if (others === null) {
    return {
      ok: false,
      message:
        "The list is too long to read down to that place, so what sits next to it is unknown. Nothing was changed.",
    };
  }

  const plan = planOrder({ ...positioned, others });
  if ("message" in plan) return { ok: false, message: `${plan.message} Nothing was changed.` };

  const planned: Positions = new Map(
    targets.map((target) => {
      const now = before.get(target.id)!;
      return [target.id, { ...now, sortOrder: plan.moves.get(target.id) ?? now.sortOrder }];
    }),
  );
  if (input.dryRun || plan.moves.size === 0) {
    return report({ ...input, targets, before, after: planned, neighbours: [] });
  }

  const accepted: OrderTarget[] = [];
  let stopped: string | null = null;
  // The sequence's own order, so a run that stops partway is still a prefix.
  for (const target of targets) {
    const to = plan.moves.get(target.id);
    if (to === undefined) continue;
    try {
      await deps.write(target, to);
      accepted.push(target);
    } catch (error) {
      stopped = `Stopped at ${target.identifier}: ${describeError(error)}`;
      break;
    }
  }

  // Read back even after a failure: a write whose answer was lost may still
  // have landed, and only Linear knows.
  let after: Positions;
  try {
    after = await readPositions(deps, [
      ...targets.map((target) => target.id),
      ...plan.neighbours.map((neighbour) => neighbour.id),
    ]);
  } catch (error) {
    const landed = accepted.map((target) =>
      change(
        target.identifier,
        before.get(target.id)!.sortOrder,
        plan.moves.get(target.id)!,
      ),
    );
    return {
      ok: false,
      message: [
        ...(stopped === null ? [] : [stopped]),
        `The new positions could not be read back: ${describeError(error)}`,
        landed.length === 0
          ? "Linear accepted no moves."
          : `Linear accepted: ${landed.join(", ")}`,
      ].join("\n"),
    };
  }

  const inOrder = plan.expected.every((id, index) => {
    const position = after.get(id)?.sortOrder;
    if (position === undefined) return false;
    if (index === 0) return true;
    return position > (after.get(plan.expected[index - 1]!)?.sortOrder ?? Infinity);
  });
  if (stopped !== null || !inOrder) {
    const hasMoved = (target: OrderTarget): boolean =>
      after.has(target.id) &&
      after.get(target.id)!.sortOrder !== before.get(target.id)!.sortOrder;
    const moved = targets.filter(hasMoved);
    const unmoved = targets.filter((target) => plan.moves.has(target.id) && !hasMoved(target));
    return {
      ok: false,
      message: [
        stopped ??
          "Linear accepted the moves, but the issues are not in the order you asked for.",
        moved.length === 0
          ? "No issue moved."
          : `Moved: ${moved
              .map((target) =>
                change(
                  target.identifier,
                  before.get(target.id)!.sortOrder,
                  after.get(target.id)!.sortOrder,
                ),
              )
              .join(", ")}`,
        ...(unmoved.length === 0
          ? []
          : [`Not moved: ${unmoved.map((target) => target.identifier).join(", ")}`]),
      ].join("\n"),
    };
  }

  return report({ ...input, targets, before, after, neighbours: plan.neighbours });
}

function report(input: {
  readonly listed: readonly OrderTarget[];
  readonly dryRun: boolean;
  readonly targets: readonly OrderTarget[];
  readonly before: Positions;
  readonly after: Positions;
  readonly neighbours: readonly PositionedIssue[];
}): OrderResult {
  const issues = input.targets.map((target) => {
    const from = input.before.get(target.id)!;
    const to = input.after.get(target.id)!;
    return {
      identifier: target.identifier,
      title: target.title,
      sortOrder: from.sortOrder,
      newSortOrder: to.sortOrder,
      subIssueSortOrder: to.subIssueSortOrder,
      moved: to.sortOrder !== from.sortOrder,
    };
  });
  const alsoChanged = input.neighbours.flatMap((neighbour) => {
    const now = input.after.get(neighbour.id)?.sortOrder;
    return now === undefined || now === neighbour.sortOrder
      ? []
      : [
          {
            identifier: neighbour.identifier,
            sortOrder: neighbour.sortOrder,
            newSortOrder: now,
          },
        ];
  });

  const moved = issues.filter((issue) => issue.moved).length;
  const count = `${String(moved)} of ${String(input.listed.length)} ${pluralize(
    input.listed.length,
    "issue",
    "issues",
  )}`;
  const header =
    moved === 0
      ? "Already in that order; nothing to move:"
      : input.dryRun
        ? `Dry run: would move ${count}:`
        : `Moved ${count}:`;
  const rows = issues.map((issue) => [
    issue.identifier,
    String(issue.sortOrder),
    issue.moved ? `→ ${String(issue.newSortOrder)}` : "stays",
    issue.title,
  ]);
  return {
    ok: true,
    message: [
      header,
      table(rows, "  "),
      ...(alsoChanged.length === 0
        ? []
        : [
            `Also changed, though not listed: ${alsoChanged
              .map((entry) => change(entry.identifier, entry.sortOrder, entry.newSortOrder))
              .join(", ")}`,
          ]),
    ].join("\n"),
    data: { dryRun: input.dryRun, issues, alsoChanged },
  };
}
