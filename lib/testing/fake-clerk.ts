/**
 * A stand-in for Clerk, for the tests only. Nothing in the app imports it.
 *
 * It keeps organizations, their members and their invitations in memory and
 * answers the handful of Clerk calls the app makes about people: who is
 * signed in, who is in an organization, their role, and invitations. A test
 * file swaps it in with:
 *
 *   vi.mock("@clerk/nextjs/server", async () => (await import("@/lib/testing/fake-clerk")).clerkServerModule());
 *
 * and then drives it through the `fakeClerk` object below: add people, sign
 * someone in, make the next write fail, accept or revoke an invitation behind
 * the app's back, and so on. Every id, name and address in it is made up.
 *
 * It behaves like Clerk where the difference would matter (as Clerk's
 * documentation describes it; the walkthrough with a real Clerk test
 * organization is the check that it really does):
 *   - a membership list filtered by a user id only ever returns that user;
 *   - writing to someone who is not a member of the organization fails;
 *   - an invitation's public metadata is copied onto the membership when it
 *     is accepted;
 *   - a second open invitation to the same address is refused;
 *   - an invitation looked up in the wrong organization is not found (404);
 *   - lists are paged with limit and offset.
 */

export type FakeMember = {
  userId: string;
  firstName?: string;
  lastName?: string;
  /** Their email, which Clerk calls the identifier. */
  identifier?: string;
  role?: "org:admin" | "org:member";
  /** What is on the membership's public metadata. Anything may be put here, as anything may be in Clerk. */
  metadata?: Record<string, unknown>;
  /** When they joined, in milliseconds. */
  joinedAt?: number;
};

type StoredMember = Required<FakeMember>;

type StoredInvitation = {
  id: string;
  organizationId: string;
  emailAddress: string;
  role: string;
  status: "pending" | "accepted" | "revoked" | "expired";
  publicMetadata: Record<string, unknown>;
  createdAt: number;
  /** Where the email's link lands after Clerk has checked it, as the app asked. */
  redirectUrl?: string;
};

/** What Clerk throws for something it does not have. */
function notFound(): Error {
  return Object.assign(new Error("fake Clerk: not found"), { status: 404 });
}

let counter = 0;
const nextId = (prefix: string) => `${prefix}_fake${(counter += 1).toString().padStart(6, "0")}`;

class FakeClerk {
  private orgs = new Map<string, { name: string; createdBy: string | null; members: StoredMember[]; invitations: StoredInvitation[]; privateMetadata?: Record<string, unknown>; createdAt?: number }>();
  private session: { userId: string | null; orgId: string | null } = { userId: null, orgId: null };
  /** Pulse 3D staff: users whose Clerk public metadata says pulseStaff: true. In no organization. */
  private staff = new Map<string, { firstName: string; lastName: string }>();

  /** How many of the next writes (role, removal, invitation sent or revoked) fail, the way a Clerk outage would. */
  failNextWrites = 0;
  /** How many of the next writes land in "Clerk" and then fail anyway, the way a timeout after Clerk acted would. */
  failAfterNextWrites = 0;
  /** When set, member and invitation lists fail, the way a Clerk outage would. */
  failReads = false;
  /** Every write that reached "Clerk", in order, failed ones included. */
  writes: { op: string; orgId: string; target: string; failed: boolean }[] = [];
  /** Called just before each write lands. A test uses it to do something in that gap. */
  beforeWrite: ((write: { op: string; orgId: string; target: string }) => Promise<void> | void) | null = null;
  /**
   * When set, every read of members and invitations never answers, the way a Clerk that has
   * stopped responding would. The app's time limit (askClerk) is what ends the wait.
   */
  hangReads = false;
  /**
   * The session token as it was when frozen (freezeToken), or null for a token that always
   * matches Clerk. Real Clerk keeps the role and organization in a token the browser refreshes
   * about once a minute, so for that minute auth() can still say "admin" after the person was
   * made a member or removed. While frozen, auth() answers from this; the member lists do not.
   */
  private token: { orgId: string | null; role: string | null } | null = null;

  /** Forget everything. Call between tests. */
  reset() {
    this.orgs.clear();
    this.session = { userId: null, orgId: null };
    this.staff.clear();
    this.failNextWrites = 0;
    this.failAfterNextWrites = 0;
    this.failReads = false;
    this.writes = [];
    this.beforeWrite = null;
    this.hangReads = false;
    this.token = null;
  }

  /**
   * Freeze the signed-in person's session token as it is now. A later setRoleOutsideTheApp or
   * removeMember then changes Clerk but not what auth() says: the minute before the token refreshes.
   */
  freezeToken() {
    const { userId, orgId } = this.session;
    const me = orgId ? this.orgs.get(orgId)?.members.find((member) => member.userId === userId) : undefined;
    this.token = { orgId: me ? orgId : null, role: me?.role ?? null };
  }

  /** A read that never answers while hangReads is set, else the answer. */
  private read<T>(answer: () => T): Promise<T> {
    if (this.hangReads) return new Promise<T>(() => {});
    return Promise.resolve().then(answer);
  }

  /** An organization, with its creator (Clerk's createdBy) and its first people. */
  addOrg(orgId: string, name: string, members: FakeMember[] = [], createdBy: string | null = null) {
    this.orgs.set(orgId, { name, createdBy, members: [], invitations: [] });
    for (const member of members) this.addMember(orgId, member);
  }

  /** Every organization's id and name, newest last. For the "New clinic" tests. */
  orgList(): { id: string; name: string; createdBy: string | null; memberCount: number; privateMetadata: Record<string, unknown> }[] {
    return [...this.orgs.entries()].map(([id, org]) => ({ id, name: org.name, createdBy: org.createdBy, memberCount: org.members.length, privateMetadata: { ...(org.privateMetadata ?? {}) } }));
  }

  /** Make an organization look older than it is, to step outside the "New clinic" look-back window. */
  ageOrg(orgId: string, byMs: number) {
    const org = this.org(orgId);
    org.createdAt = (org.createdAt ?? Date.now()) - byMs;
  }

  /** Organizations deleted in Clerk: every read about one answers 404, as real Clerk does. */
  private gone = new Set<string>();

  /** An organization deleted in Clerk, behind the app's back (an old test clinic's, say). */
  deleteOrgOutsideTheApp(orgId: string) {
    this.orgs.delete(orgId);
    this.gone.add(orgId);
  }

  private org(orgId: string) {
    const org = this.orgs.get(orgId);
    if (!org) throw new Error("fake Clerk: no such organization");
    return org;
  }

  /** A person joins the organization. `metadata` lets a membership arrive carrying something, as an accepted invitation's would. */
  addMember(orgId: string, member: FakeMember) {
    this.org(orgId).members.push({
      userId: member.userId,
      firstName: member.firstName ?? "Test",
      lastName: member.lastName ?? member.userId.slice(-4),
      identifier: member.identifier ?? `${member.userId}@example.test`,
      role: member.role ?? "org:member",
      joinedAt: member.joinedAt ?? Date.now(),
      metadata: { ...(member.metadata ?? {}) },
    });
  }

  /** Someone is removed in Clerk's own panel, or leaves, behind the app's back. */
  removeMember(orgId: string, userId: string) {
    const org = this.orgs.get(orgId);
    if (org) org.members = org.members.filter((member) => member.userId !== userId);
  }

  /** A role changed in Clerk's own panel, behind the app's back. */
  setRoleOutsideTheApp(orgId: string, userId: string, role: "org:admin" | "org:member") {
    const member = this.org(orgId).members.find((candidate) => candidate.userId === userId);
    if (!member) throw new Error("fake Clerk: no such member");
    member.role = role;
  }

  roleOf(orgId: string, userId: string): string | undefined {
    return this.orgs.get(orgId)?.members.find((member) => member.userId === userId)?.role;
  }

  isMember(orgId: string, userId: string): boolean {
    return Boolean(this.orgs.get(orgId)?.members.some((member) => member.userId === userId));
  }

  invitations(orgId: string): StoredInvitation[] {
    return this.orgs.get(orgId)?.invitations ?? [];
  }

  /** An invitation sent from Clerk's own panel or dashboard: it carries no seat hold. */
  inviteOutsideTheApp(orgId: string, emailAddress: string, role: "org:admin" | "org:member" = "org:member") {
    const invitation: StoredInvitation = { id: nextId("orginv"), organizationId: orgId, emailAddress, role, status: "pending", publicMetadata: {}, createdAt: Date.now() };
    this.org(orgId).invitations.push(invitation);
    return invitation.id;
  }

  /** The invited person accepts: they join with the invitation's role, and its public metadata copied onto their membership, as Clerk does. */
  acceptInvitation(orgId: string, invitationId: string, userId: string, joinedAt?: number) {
    const invitation = this.org(orgId).invitations.find((candidate) => candidate.id === invitationId);
    if (!invitation || invitation.status !== "pending") throw new Error("fake Clerk: no open invitation with that id");
    invitation.status = "accepted";
    this.addMember(orgId, {
      userId,
      identifier: invitation.emailAddress,
      role: invitation.role as "org:admin" | "org:member",
      metadata: invitation.publicMetadata,
      joinedAt,
    });
  }

  /** An invitation revoked in Clerk's own panel, or run out, behind the app's back. */
  closeInvitationOutsideTheApp(orgId: string, invitationId: string, status: "revoked" | "expired") {
    const invitation = this.org(orgId).invitations.find((candidate) => candidate.id === invitationId);
    if (!invitation) throw new Error("fake Clerk: no such invitation");
    invitation.status = status;
  }

  /** A Pulse 3D staff member (pulseStaff: true on their Clerk user). Sign them in with signIn(userId, null). */
  addStaff(userId: string, firstName = "Evan", lastName = "Miller") {
    this.staff.set(userId, { firstName, lastName });
  }

  signIn(userId: string | null, orgId: string | null) {
    this.session = { userId, orgId };
    this.token = null;
  }

  /** Run one write the way Clerk would: the hook, then maybe a failure, then the change. */
  private async write<T>(op: string, orgId: string, target: string, change: () => T): Promise<T> {
    if (this.beforeWrite) await this.beforeWrite({ op, orgId, target });
    if (this.failNextWrites > 0) {
      this.failNextWrites -= 1;
      this.writes.push({ op, orgId, target, failed: true });
      throw new Error("fake Clerk: the write failed");
    }
    try {
      const result = change();
      this.writes.push({ op, orgId, target, failed: false });
      if (this.failAfterNextWrites > 0) {
        this.failAfterNextWrites -= 1;
        throw new Error("fake Clerk: no answer after the write landed");
      }
      return result;
    } catch (error) {
      this.writes.push({ op, orgId, target, failed: true });
      throw error;
    }
  }

  private member(orgId: string, userId: string) {
    const member = this.orgs.get(orgId)?.members.find((candidate) => candidate.userId === userId);
    if (!member) throw notFound();
    return member;
  }

  // -- what the app calls ---------------------------------------------------

  auth = Object.assign(
    async () => {
      const { userId, orgId } = this.session;
      const token = this.token;
      if (token) return { userId, orgId: token.orgId, has: ({ role }: { role: string }) => token.role === role };
      const me = orgId ? this.orgs.get(orgId)?.members.find((member) => member.userId === userId) : undefined;
      return { userId, orgId: me ? orgId : null, has: ({ role }: { role: string }) => me?.role === role };
    },
    { protect: async () => undefined },
  );

  clerkClient = async () => ({
    organizations: {
      getOrganization: (params: { organizationId: string }) => this.read(() => {
        if (this.failReads) throw new Error("fake Clerk: reads are failing");
        const org = this.orgs.get(params.organizationId);
        if (!org) throw notFound();
        return { id: params.organizationId, name: org.name };
      }),
      // Made from /pulse's "New clinic". With createdBy, Clerk makes that user an admin of it; without, nobody is added.
      createOrganization: async (params: { name: string; createdBy?: string; privateMetadata?: Record<string, unknown> }) => {
        const id = nextId("org");
        return this.write("createOrg", id, params.name, () => {
          this.orgs.set(id, { name: params.name, createdBy: params.createdBy ?? null, members: [], invitations: [], privateMetadata: { ...(params.privateMetadata ?? {}) }, createdAt: Date.now() });
          if (params.createdBy) this.addMember(id, { userId: params.createdBy, role: "org:admin" });
          return { id, name: params.name, createdAt: Date.now(), privateMetadata: { ...(params.privateMetadata ?? {}) } };
        });
      },
      // Clerk's query is a partial match on name or slug (exact on id), newest first.
      getOrganizationList: (params: { query?: string; limit?: number }) => this.read(() => {
        if (this.failReads) throw new Error("fake Clerk: reads are failing");
        const query = (params.query ?? "").toLowerCase();
        const all = [...this.orgs.entries()]
          .filter(([id, org]) => !query || id === params.query || org.name.toLowerCase().includes(query))
          .map(([id, org]) => ({ id, name: org.name, createdAt: org.createdAt ?? 0, privateMetadata: { ...(org.privateMetadata ?? {}) } }))
          .reverse();
        return { data: all.slice(0, params.limit ?? 10), totalCount: all.length };
      }),
      getOrganizationMembershipList: (params: { organizationId: string; userId?: string[]; limit?: number; offset?: number }) => this.read(() => {
        if (this.failReads) throw new Error("fake Clerk: reads are failing");
        if (this.gone.has(params.organizationId)) throw notFound();
        const org = this.orgs.get(params.organizationId);
        const all = (org?.members ?? []).filter((member) => !params.userId || params.userId.includes(member.userId));
        const offset = params.offset ?? 0;
        const data = all.slice(offset, offset + (params.limit ?? 10)).map((member) => ({
          role: member.role,
          createdAt: member.joinedAt,
          publicMetadata: { ...member.metadata },
          publicUserData: { userId: member.userId, firstName: member.firstName, lastName: member.lastName, identifier: member.identifier, imageUrl: "" },
          organization: { name: org?.name ?? "", hasImage: false, imageUrl: "", createdBy: org?.createdBy ?? undefined, membersCount: org?.members.length ?? 0 },
        }));
        return { data, totalCount: all.length };
      }),
      updateOrganizationMembership: async (params: { organizationId: string; userId: string; role: string }) =>
        this.write("role", params.organizationId, params.userId, () => {
          this.member(params.organizationId, params.userId).role = params.role as "org:admin" | "org:member";
          return {};
        }),
      // Merges into the membership's public metadata; a key set to null is removed, as Clerk does.
      updateOrganizationMembershipMetadata: async (params: { organizationId: string; userId: string; publicMetadata: Record<string, unknown> }) =>
        this.write("metadata", params.organizationId, params.userId, () => {
          const member = this.member(params.organizationId, params.userId);
          const next = { ...member.metadata };
          for (const [key, value] of Object.entries(params.publicMetadata)) {
            if (value === null) delete next[key];
            else next[key] = value;
          }
          member.metadata = next;
          return {};
        }),
      deleteOrganizationMembership: async (params: { organizationId: string; userId: string }) =>
        this.write("remove", params.organizationId, params.userId, () => {
          this.member(params.organizationId, params.userId);
          this.removeMember(params.organizationId, params.userId);
          return {};
        }),
      // Deleting a clinic on /pulse (lib/clinic-deletion.ts). An organization that is not there answers not found, as Clerk does.
      deleteOrganization: async (organizationId: string) =>
        this.write("deleteOrg", organizationId, "", () => {
          if (!this.orgs.has(organizationId) || this.gone.has(organizationId)) throw notFound();
          this.orgs.delete(organizationId);
          return { id: organizationId, deleted: true };
        }),
      // The clinic's name and logo (lib/organization.ts), written from /admin/branding.
      updateOrganization: async (organizationId: string, params: { name?: string }) =>
        this.write("rename", organizationId, params.name ?? "", () => {
          const org = this.org(organizationId);
          if (params.name !== undefined) org.name = params.name;
          return { id: organizationId, name: org.name };
        }),
      updateOrganizationLogo: async (organizationId: string, params: { uploaderUserId?: string }) =>
        this.write("logo", organizationId, params.uploaderUserId ?? "", () => {
          this.org(organizationId);
          return { id: organizationId, hasImage: true, imageUrl: `https://img.clerk.com/fake-logo-${organizationId}` };
        }),
      getOrganizationInvitationList: (params: { organizationId: string; status?: string[]; limit?: number }) => this.read(() => {
        if (this.failReads) throw new Error("fake Clerk: reads are failing");
        const all = this.invitations(params.organizationId).filter((invitation) => !params.status || params.status.includes(invitation.status));
        return { data: all.slice(0, params.limit ?? 10).map((invitation) => ({ ...invitation, publicMetadata: { ...invitation.publicMetadata } })), totalCount: all.length };
      }),
      getOrganizationInvitation: (params: { organizationId: string; invitationId: string }) => this.read(() => {
        if (this.failReads) throw new Error("fake Clerk: reads are failing");
        const invitation = this.invitations(params.organizationId).find((candidate) => candidate.id === params.invitationId);
        if (!invitation) throw notFound();
        return { ...invitation };
      }),
      createOrganizationInvitation: async (params: { organizationId: string; emailAddress: string; role: string; publicMetadata?: Record<string, unknown>; redirectUrl?: string }) =>
        this.write("invite", params.organizationId, params.emailAddress, () => {
          const org = this.org(params.organizationId);
          if (org.invitations.some((invitation) => invitation.status === "pending" && invitation.emailAddress === params.emailAddress)) {
            throw Object.assign(new Error("fake Clerk: duplicate invitation"), { status: 400 });
          }
          const invitation: StoredInvitation = {
            id: nextId("orginv"),
            organizationId: params.organizationId,
            emailAddress: params.emailAddress,
            role: params.role,
            status: "pending",
            publicMetadata: { ...(params.publicMetadata ?? {}) },
            createdAt: Date.now(),
            redirectUrl: params.redirectUrl,
          };
          org.invitations.push(invitation);
          return { ...invitation };
        }),
      revokeOrganizationInvitation: async (params: { organizationId: string; invitationId: string }) =>
        this.write("revoke", params.organizationId, params.invitationId, () => {
          const invitation = this.invitations(params.organizationId).find((candidate) => candidate.id === params.invitationId);
          if (!invitation || invitation.status !== "pending") throw notFound();
          invitation.status = "revoked";
          return { ...invitation };
        }),
    },
    users: {
      getUser: (userId: string) => this.read(() => {
        const staff = this.staff.get(userId);
        if (staff) return { ...staff, emailAddresses: [{ emailAddress: `${userId}@example.test` }], publicMetadata: { pulseStaff: true } };
        for (const org of this.orgs.values()) {
          const member = org.members.find((candidate) => candidate.userId === userId);
          if (member) return { firstName: member.firstName, lastName: member.lastName, emailAddresses: [{ emailAddress: member.identifier }], publicMetadata: {} };
        }
        throw new Error("fake Clerk: no such user");
      }),
    },
  });
}

export const fakeClerk = new FakeClerk();

/** What `@clerk/nextjs/server` is replaced with. */
export function clerkServerModule() {
  return { auth: fakeClerk.auth, clerkClient: fakeClerk.clerkClient };
}
