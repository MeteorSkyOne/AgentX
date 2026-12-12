import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { IdPrefix, newId, type Organization, type User } from "@agentx/protocol";
import { and, eq, gt } from "drizzle-orm";
import type { KernelDatabase } from "../db/database.ts";
import { apiSessions, organizations, orgMembers, users } from "../db/schema.ts";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface AuthServiceOptions {
  setupToken?: string;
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

  constructor(kdb: KernelDatabase, options: AuthServiceOptions = {}) {
    this.kdb = kdb;
    this.setupToken = options.setupToken ?? randomBytes(24).toString("hex");
  }

  getStatus(): { needsSetup: boolean } {
    const existing = this.kdb.db.select({ id: users.id }).from(users).limit(1).get();
    return { needsSetup: !existing };
  }

  async setupAdmin(input: SetupAdminInput): Promise<AuthSessionResult> {
    if (!this.getStatus().needsSetup) {
      throw new Error("Admin account is already set up");
    }
    if (!safeStringEqual(input.setupToken.trim(), this.setupToken)) {
      throw new Error("Invalid setup token");
    }
    const username = input.username.trim().toLowerCase();
    if (username.length < 2) {
      throw new Error("Username must be at least 2 characters");
    }
    if (input.password.length < 6) {
      throw new Error("Password must be at least 6 characters");
    }

    const now = Date.now();
    const userId = newId(IdPrefix.user);
    const orgId = newId(IdPrefix.org);
    const passwordHash = await Bun.password.hash(input.password, { algorithm: "bcrypt", cost: 4 });

    this.kdb.sqlite.transaction(() => {
      this.kdb.db
        .insert(users)
        .values({
          id: userId,
          username,
          displayName: input.displayName.trim() || username,
          passwordHash,
          passwordUpdatedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .run();

      this.kdb.db
        .insert(organizations)
        .values({
          id: orgId,
          name: input.orgName?.trim() || "Default Organization",
          createdAt: now,
          updatedAt: now,
        })
        .run();

      this.kdb.db
        .insert(orgMembers)
        .values({
          orgId,
          userId,
          role: "owner",
          createdAt: now,
        })
        .run();
    })();

    const token = this.createSessionToken(userId, now);
    const user: User = {
      id: userId,
      username,
      displayName: input.displayName.trim() || username,
      createdAt: now,
      updatedAt: now,
    };
    const org: Organization = {
      id: orgId,
      name: input.orgName?.trim() || "Default Organization",
      role: "owner",
      createdAt: now,
      updatedAt: now,
    };
    return { user, token, org };
  }

  async login(usernameInput: string, password: string): Promise<{ user: User; token: string }> {
    const username = usernameInput.trim().toLowerCase();
    const row = this.kdb.db.select().from(users).where(eq(users.username, username)).get();
    if (!row) {
      throw new Error("Invalid username or password");
    }
    const valid = await Bun.password.verify(password, row.passwordHash);
    if (!valid) {
      throw new Error("Invalid username or password");
    }

    const token = this.createSessionToken(row.id, Date.now());
    return {
      user: {
        id: row.id,
        username: row.username,
        displayName: row.displayName,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      },
      token,
    };
  }

  authenticate(rawToken: string): User | null {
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
      id: row.id,
      username: row.username,
      displayName: row.displayName,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  logout(rawToken: string): void {
    const token = rawToken.trim();
    if (!token) return;
    this.kdb.db
      .delete(apiSessions)
      .where(eq(apiSessions.tokenHash, hashToken(token)))
      .run();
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

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function safeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}
