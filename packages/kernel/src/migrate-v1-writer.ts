import type { KernelDatabase } from "./db/database.ts";
import {
  agents,
  attachments,
  channels,
  conversationMembers,
  messages,
  organizations,
  orgMembers,
  projects,
  threads,
  userPreferences,
  users,
  workspaces,
} from "./db/schema.ts";

export interface PreparedV1Data {
  users: Array<typeof users.$inferInsert>;
  userPreferences: Array<typeof userPreferences.$inferInsert>;
  organizations: Array<typeof organizations.$inferInsert>;
  orgMembers: Array<typeof orgMembers.$inferInsert>;
  workspaces: Array<typeof workspaces.$inferInsert>;
  projects: Array<typeof projects.$inferInsert>;
  channels: Array<typeof channels.$inferInsert>;
  threads: Array<typeof threads.$inferInsert>;
  agents: Array<typeof agents.$inferInsert>;
  conversationMembers: Array<typeof conversationMembers.$inferInsert>;
  messages: Array<typeof messages.$inferInsert>;
  attachments: Array<typeof attachments.$inferInsert>;
}

/** Writes all transformed v1 core records into the v2 target database inside one atomic transaction. */
export function writePreparedV1Data(target: KernelDatabase, data: PreparedV1Data): void {
  target.sqlite.transaction(() => {
    for (const row of data.users) target.db.insert(users).values(row).run();
    for (const row of data.userPreferences) target.db.insert(userPreferences).values(row).run();
    for (const row of data.organizations) target.db.insert(organizations).values(row).run();
    for (const row of data.orgMembers) target.db.insert(orgMembers).values(row).run();
    for (const row of data.workspaces) target.db.insert(workspaces).values(row).run();
    for (const row of data.projects) target.db.insert(projects).values(row).run();
    for (const row of data.channels) target.db.insert(channels).values(row).run();
    for (const row of data.threads) target.db.insert(threads).values(row).run();
    for (const row of data.agents) target.db.insert(agents).values(row).run();
    for (const row of data.conversationMembers) {
      target.db.insert(conversationMembers).values(row).run();
    }
    for (const row of data.messages) target.db.insert(messages).values(row).run();
    for (const row of data.attachments) target.db.insert(attachments).values(row).run();
  })();
}
