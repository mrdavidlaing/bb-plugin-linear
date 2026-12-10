import type { MemberRow } from "./store/rows.js";

/**
 * Resolve an assignee named on the command line against the workspace's
 * mirrored members.
 *
 * Accepts `me`, an email address, a `@handle` / display name, a full name, or
 * an exact member id. Refuses both misses and ambiguities clearly rather than
 * silently dropping the assignee or picking whichever row came first.
 */
export type ResolvedAssignee =
  | { readonly kind: "member"; readonly member: MemberRow }
  | { readonly kind: "unassigned" }
  | { readonly kind: "error"; readonly message: string };

function formatCandidate(member: MemberRow): string {
  const parts: string[] = [member.displayName];
  if (
    member.name.trim() !== "" &&
    member.name.trim().toLowerCase() !== member.displayName.trim().toLowerCase()
  ) {
    parts.push(`(${member.name})`);
  }
  if (member.email !== null && member.email.trim() !== "") {
    parts.push(`<${member.email}>`);
  }
  return parts.join(" ");
}

function uniqueById(members: readonly MemberRow[]): MemberRow[] {
  const seen = new Set<string>();
  const out: MemberRow[] = [];
  for (const member of members) {
    if (seen.has(member.id)) continue;
    seen.add(member.id);
    out.push(member);
  }
  return out;
}

export function resolveAssignee(input: {
  readonly wanted: string;
  readonly members: readonly MemberRow[];
  readonly viewer: MemberRow | null;
  readonly allowNone?: boolean;
}): ResolvedAssignee {
  const trimmed = input.wanted.trim();
  if (trimmed === "") {
    return {
      kind: "error",
      message: "Assignee cannot be empty. Pass a name, @handle, email, or me.",
    };
  }

  const lowered = trimmed.toLowerCase();
  if (lowered === "none" && input.allowNone === true) {
    return { kind: "unassigned" };
  }

  if (lowered === "me") {
    if (input.viewer === null) {
      return {
        kind: "error",
        message: "Your Linear user is not in the local copy yet. Run: bb linear refresh",
      };
    }
    return { kind: "member", member: input.viewer };
  }

  const byId = input.members.find((entry) => entry.id === trimmed);
  if (byId !== undefined) return { kind: "member", member: byId };

  // Email match first (case-insensitive): an email address uniquely identifies
  // a person even when two people share a display name.
  const byEmail = uniqueById(
    input.members.filter(
      (entry) => entry.email !== null && entry.email.trim().toLowerCase() === lowered,
    ),
  );
  if (byEmail.length === 1) return { kind: "member", member: byEmail[0]! };
  if (byEmail.length > 1) {
    return {
      kind: "error",
      message: `"${trimmed}" matches ${String(byEmail.length)} members: ${byEmail
        .map(formatCandidate)
        .join(", ")}.`,
    };
  }

  // Display name or full name (with an optional leading `@` stripped).
  const handleNeedle = trimmed.replace(/^@/, "").trim().toLowerCase();
  const byName = uniqueById(
    input.members.filter(
      (entry) =>
        entry.displayName.trim().toLowerCase() === handleNeedle ||
        entry.name.trim().toLowerCase() === handleNeedle,
    ),
  );
  if (byName.length === 1) return { kind: "member", member: byName[0]! };
  if (byName.length > 1) {
    return {
      kind: "error",
      message: `"${trimmed}" matches ${String(byName.length)} members: ${byName
        .map(formatCandidate)
        .join(", ")}. Use an email address to disambiguate.`,
    };
  }

  return {
    kind: "error",
    message: `No member matching "${trimmed}".`,
  };
}
