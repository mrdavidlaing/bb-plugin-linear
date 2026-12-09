import { describe, expect, it } from "vitest";
import { resolveAssignee } from "../src/members.js";
import type { MemberRow } from "../src/store/rows.js";

function member(overrides: Partial<MemberRow> & { id: string }): MemberRow {
  return {
    name: "Ada Lovelace",
    displayName: "ada",
    email: "ada@example.com",
    avatarUrl: null,
    active: true,
    isApp: false,
    isMe: false,
    updatedAt: null,
    ...overrides,
  };
}

const ADA = member({
  id: "u_ada",
  name: "Ada Lovelace",
  displayName: "ada",
  email: "ada@example.com",
  isMe: true,
});
const GRACE = member({
  id: "u_grace",
  name: "Grace Hopper",
  displayName: "ghopper",
  email: "grace@example.com",
});
const ALEX_1 = member({
  id: "u_alex1",
  name: "Alex Chen",
  displayName: "alex",
  email: "alex.chen@example.com",
});
const ALEX_2 = member({
  id: "u_alex2",
  name: "Alex Rivera",
  displayName: "alex",
  email: "alex.rivera@example.com",
});

const MEMBERS = [ADA, GRACE, ALEX_1, ALEX_2];

describe("resolveAssignee", () => {
  it("resolves by email case-insensitively", () => {
    expect(resolveAssignee({ wanted: "GRACE@Example.COM", members: MEMBERS, viewer: ADA })).toEqual(
      { kind: "member", member: GRACE },
    );
  });

  it("resolves by @handle, display name, full name, and exact id", () => {
    expect(resolveAssignee({ wanted: "@ghopper", members: MEMBERS, viewer: ADA })).toEqual({
      kind: "member",
      member: GRACE,
    });
    expect(resolveAssignee({ wanted: "ghopper", members: MEMBERS, viewer: ADA })).toEqual({
      kind: "member",
      member: GRACE,
    });
    expect(resolveAssignee({ wanted: "Grace Hopper", members: MEMBERS, viewer: ADA })).toEqual({
      kind: "member",
      member: GRACE,
    });
    expect(resolveAssignee({ wanted: "u_grace", members: MEMBERS, viewer: ADA })).toEqual({
      kind: "member",
      member: GRACE,
    });
  });

  it("resolves me and refuses me when viewer is absent", () => {
    expect(resolveAssignee({ wanted: "me", members: MEMBERS, viewer: ADA })).toEqual({
      kind: "member",
      member: ADA,
    });
    const missing = resolveAssignee({ wanted: "me", members: MEMBERS, viewer: null });
    expect(missing.kind).toBe("error");
    if (missing.kind === "error") expect(missing.message).toContain("bb linear refresh");
  });

  it("handles none only when allowNone is enabled", () => {
    expect(
      resolveAssignee({ wanted: "none", members: MEMBERS, viewer: ADA, allowNone: true }),
    ).toEqual({ kind: "unassigned" });
    expect(resolveAssignee({ wanted: "none", members: MEMBERS, viewer: ADA }).kind).toBe("error");
  });

  it("fails clearly when nothing matches or input is blank", () => {
    const miss = resolveAssignee({
      wanted: "nobody@example.com",
      members: MEMBERS,
      viewer: ADA,
    });
    expect(miss).toEqual({ kind: "error", message: 'No member matching "nobody@example.com".' });

    const blank = resolveAssignee({ wanted: "   ", members: MEMBERS, viewer: ADA });
    expect(blank.kind).toBe("error");
  });

  it("fails clearly on ambiguous display name and lets email disambiguate", () => {
    const ambiguous = resolveAssignee({ wanted: "alex", members: MEMBERS, viewer: ADA });
    expect(ambiguous.kind).toBe("error");
    if (ambiguous.kind === "error") {
      expect(ambiguous.message).toContain("matches 2 members");
      expect(ambiguous.message).toContain("alex.chen@example.com");
      expect(ambiguous.message).toContain("alex.rivera@example.com");
    }

    expect(
      resolveAssignee({ wanted: "alex.rivera@example.com", members: MEMBERS, viewer: ADA }),
    ).toEqual({ kind: "member", member: ALEX_2 });
  });
});
