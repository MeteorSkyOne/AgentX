import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { IdPrefix, newId, type Organization, type User } from "@agentx/protocol";
import { and, asc, eq, gt, ne } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { apiSessions, organizations, orgMembers, users } from "../db/schema.ts";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;

export interface AuthServiceOptions {
  setupToken?: string;
  passwordHashCost?: number;
}

export interface SetupAdminInput {
  setupToken: string;
  username: string;
  displayName: string;
  password: string;
  orgName?: string;
}

export interface AuthSessionResult {
  user: User;
  token: string;
  org: Organization;
}

export class AuthService {
  readonly setupToken: string;
  private readonly kdb: KernelDatabase;
  private readonly passwordHashCost: number;
  private readonly logoutListeners = new Set<(tokenHash: string) => void>();

  constructor(kdb: KernelDatabase, options: AuthServiceOptions = {}) {
    this.kdb = kdb;
    this.setupToken = options.setupToken ?? randomBytes(24).toString("hex");
    this.passwordHashCost = resolvePasswordHashCost(options.passwordHashCost);
  }

  onLogout(listener: (tokenHash: string) => void): () => void {
    this.logoutListeners.add(listener);
    return () => {
      this.logoutListeners.delete(listener);
    };
  }

  getStatus(): { needsSetup: boolean } {
    const existing = this.kdb.db
      .select({ id: users.id })
      .from(users)
      .where(ne(users.passwordHash, ""))
      .limit(1)
      .get();
    return { needsSetup: !existing };
  }

  async setupAdmin(input: SetupAdminInput): Promise<AuthSessionResult> {
    if (!this.getStatus().needsSetup) throw new Error("Admin account is already set up");
    if (!safeStringEqual(input.setupToken.trim(), this.setupToken)) {
      throw new Error("Invalid setup token");
    }
    const username = normalizeAndValidateUsername(input.username);
    validatePassword(input.password);

    const now = Date.now();
    const passwordHash = await Bun.password.hash(input.password, {
      algorithm: "bcrypt",
      cost: this.passwordHashCost,
    });
    const orgName = input.orgName?.trim() || "Default Organization";

    const result = this.kdb.sqlite
      .transaction((): { user: User; org: Organization } => {
        if (!this.getStatus().needsSetup) throw new Error("Admin account is already set up");

        const existingUser = this.kdb.db
          .select()
          .from(users)
          .orderBy(asc(users.createdAt), asc(users.id))
          .limit(1)
          .get();

        if (existingUser) {
          const displayName =
            input.displayName.trim() || existingUser.displayName.trim() || username;
          this.kdb.db
            .update(users)
            .set({ username, displayName, passwordHash, passwordUpdatedAt: now, updatedAt: now })
            .where(eq(users.id, existingUser.id))
            .run();

          const existingOrg = this.listOrganizationsForUser(existingUser.id)[0];
          const org = existingOrg ?? createDefaultOrg(this.kdb, existingUser.id, orgName, now);
          return {
            user: {
              id: existingUser.id,
              username,
              displayName,
              createdAt: existingUser.createdAt,
              updatedAt: now,
            },
            org,
          };
        }

        const userId = newId(IdPrefix.user);
        const displayName = input.displayName.trim() || username;
        this.kdb.db
          .insert(users)
          .values({
            id: userId,
            username,
            displayName,
            passwordHash,
            passwordUpdatedAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        const org = createDefaultOrg(this.kdb, userId, orgName, now);
        return { user: { id: userId, username, displayName, createdAt: now, updatedAt: now }, org };
      })
      .immediate();

    return { ...result, token: this.createSessionToken(result.user.id, now) };
  }

  async resetAdminCredentials(usernameInput: string, password: string): Promise<User> {
    const username = normalizeAndValidateUsername(usernameInput);
    validatePassword(password);

    const now = Date.now();
    const passwordHash = await Bun.password.hash(password, {
      algorithm: "bcrypt",
      cost: this.passwordHashCost,
    });

    const { user, revokedHashes } = this.kdb.sqlite
      .transaction((): { user: User; revokedHashes: string[] } => {
        const existing = this.kdb.db
          .select()
          .from(users)
          .orderBy(asc(users.createdAt), asc(users.id))
          .limit(1)
          .get();
        if (!existing) throw new Error("No admin user found to reset");
        const displayName = existing.displayName.trim() || "Admin";
        this.kdb.db
          .update(users)
          .set({ username, displayName, passwordHash, passwordUpdatedAt: now, updatedAt: now })
          .where(eq(users.id, existing.id))
          .run();

        const sessionRows = this.kdb.db
          .select({ tokenHash: apiSessions.tokenHash })
          .from(apiSessions)
          .all();
        this.kdb.db.delete(apiSessions).run();
        return {
          user: {
            id: existing.id,
            username,
            displayName,
            createdAt: existing.createdAt,
            updatedAt: now,
          },
          revokedHashes: sessionRows.map((r) => r.tokenHash),
        };
      })
      .immediate();

    for (const tokenHash of revokedHashes) {
      this.notifyLogoutListeners(tokenHash);
    }
    return user;
  }

  async login(usernameInput: string, password: string): Promise<{ user: User; token: string }> {
    const username = usernameInput.trim().toLowerCase();
    const row = this.kdb.db.select().from(users).where(eq(users.username, username)).get();
    if (!row?.passwordHash) throw new Error("Invalid username or password");
    const valid = await Bun.password.verify(password, row.passwordHash);
    if (!valid) throw new Error("Invalid username or password");
    return { user: mapUserRow(row), token: this.createSessionToken(row.id, Date.now()) };
  }

  authenticate(rawToken: string): User | null {
    return this.authenticateSession(rawToken)?.user ?? null;
  }

  authenticateSession(
    rawToken: string,
  ): { user: User; tokenHash: string; expiresAt: number } | null {
    const token = rawToken.trim();
    if (!token) return null;
    const tokenHash = hashToken(token);
    const now = Date.now();

    const session = this.kdb.db
      .select()
      .from(apiSessions)
      .where(and(eq(apiSessions.tokenHash, tokenHash), gt(apiSessions.expiresAt, now)))
      .get();
    if (!session) return null;

    const row = this.kdb.db.select().from(users).where(eq(users.id, session.userId)).get();
    if (!row) return null;

    return {
      tokenHash,
      expiresAt: session.expiresAt,
      user: {
        id: row.id,
        username: row.username,
        displayName: row.displayName,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      },
    };
  }

  checkActiveSessionOrg(tokenHash: string, orgId: string): "ok" | "session_expired" | "not_member" {
    const now = Date.now();
    const session = this.kdb.db
      .select({ userId: apiSessions.userId })
      .from(apiSessions)
      .where(and(eq(apiSessions.tokenHash, tokenHash), gt(apiSessions.expiresAt, now)))
      .get();
    if (!session) return "session_expired";
    return this.isOrgMember(session.userId, orgId) ? "ok" : "not_member";
  }

  logout(rawToken: string): void {
    const token = rawToken.trim();
    if (!token) return;
    const tokenHash = hashToken(token);
    this.kdb.db.delete(apiSessions).where(eq(apiSessions.tokenHash, tokenHash)).run();
    this.notifyLogoutListeners(tokenHash);
  }

  private notifyLogoutListeners(tokenHash: string): void {
    for (const listener of this.logoutListeners) {
      try {
        listener(tokenHash);
      } catch {
        // Isolate logout hook failures
      }
    }
  }

  getUser(userId: string): User | null {
    const row = this.kdb.db.select().from(users).where(eq(users.id, userId)).get();
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      displayName: row.displayName,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  getOrgRole(userId: string, orgId: string): Organization["role"] | null {
    const row = this.kdb.db
      .select({ role: orgMembers.role })
      .from(orgMembers)
      .where(and(eq(orgMembers.orgId, orgId), eq(orgMembers.userId, userId)))
      .get();
    return (row?.role as Organization["role"] | undefined) ?? null;
  }

  isOrgMember(userId: string, orgId: string): boolean {
    return this.getOrgRole(userId, orgId) !== null;
  }

  isOrgAdmin(userId: string, orgId: string): boolean {
    const role = this.getOrgRole(userId, orgId);
    return role === "owner" || role === "admin";
  }

  /**
   * Returns true only if the user holds owner/admin role in the primary (first-created)
   * organization, preventing admins of secondary tenant orgs from mutating instance-wide plugins.
   */
  isInstanceAdmin(userId: string): boolean {
    const primaryOrg = this.kdb.db
      .select({ id: organizations.id })
      .from(organizations)
      .orderBy(asc(organizations.createdAt), asc(organizations.id))
      .limit(1)
      .get();
    if (!primaryOrg) return false;
    return this.isOrgAdmin(userId, primaryOrg.id);
  }

  listOrganizationsForUser(userId: string): Organization[] {
    const rows = this.kdb.db
      .select({
        id: organizations.id,
        name: organizations.name,
        role: orgMembers.role,
        createdAt: organizations.createdAt,
        updatedAt: organizations.updatedAt,
      })
      .from(orgMembers)
      .innerJoin(organizations, eq(orgMembers.orgId, organizations.id))
      .where(eq(orgMembers.userId, userId))
      .all();

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role as Organization["role"],
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  private createSessionToken(userId: string, now: number): string {
    const token = randomBytes(32).toString("hex");
    this.kdb.db
      .insert(apiSessions)
      .values({
        tokenHash: hashToken(token),
        userId,
        expiresAt: now + SESSION_TTL_MS,
        createdAt: now,
      })
      .run();
    return token;
  }
}

function createDefaultOrg(
  kdb: KernelDatabase,
  userId: string,
  name: string,
  now: number,
): Organization {
  const orgId = newId(IdPrefix.org);
  kdb.db.insert(organizations).values({ id: orgId, name, createdAt: now, updatedAt: now }).run();
  kdb.db.insert(orgMembers).values({ orgId, userId, role: "owner", createdAt: now }).run();
  return { id: orgId, name, role: "owner", createdAt: now, updatedAt: now };
}

function mapUserRow(row: typeof users.$inferSelect): User {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function resolvePasswordHashCost(configured?: number): number {
  if (
    configured !== undefined &&
    Number.isInteger(configured) &&
    configured >= 4 &&
    configured <= 31
  ) {
    return configured;
  }
  return process.env.NODE_ENV === "test" ? 4 : 10;
}

function normalizeAndValidateUsername(raw: string): string {
  const username = raw.trim().toLowerCase();
  if (!USERNAME_RE.test(username)) {
    throw new Error(
      "Invalid username: must be 2-32 characters starting with a letter or digit and containing only lowercase letters, numbers, dots, underscores, or hyphens",
    );
  }
  return username;
}

function validatePassword(password: string): void {
  const byteLen = Buffer.byteLength(password, "utf8");
  if (byteLen < 6) {
    throw new Error("Invalid password: must be at least 6 characters");
  }
  if (byteLen > 72) {
    throw new Error("Invalid password: must be no more than 72 bytes");
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
