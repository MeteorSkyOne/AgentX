import type {
  AuthServiceContract,
  OrchestratorServiceContract,
  RuntimeRegistryContract,
  SlashCommandRegistration,
  SystemRuntimeServiceContract,
} from "../src/index.ts";

// tsc checks these plugin implementations against the public service contracts.
export const auth: AuthServiceContract = {
  isOrgMember: () => true,
  isOrgAdmin: (userId, orgId) => userId === "usr_admin" && orgId === "org_1",
  listOrganizationsForUser: () => [],
};

export const orch: OrchestratorServiceContract = {
  sendMessage: async () => {
    throw new Error("not used");
  },
  getActiveRunCount: () => 2,
  waitForIdle: async () => true,
};

export const runtimes: RuntimeRegistryContract = {
  register: () => () => {},
  get: () => undefined,
  list: () => [],
  resetIdle: async (_kind: string) => {},
};

export const sysRuntime: SystemRuntimeServiceContract = {
  version: "2.0.0",
  buildVersion: "test",
  dataDir: "/tmp/data",
  attachmentsDir: "/tmp/attachments",
  runtimeCommands: { claude: "claude" },
  maxConcurrentRuns: 4,
  startupBind: {
    listenIp: "127.0.0.1",
    listenPort: 8080,
    tlsEnabled: true,
    tlsListenPort: 8443,
    addrOverride: "0.0.0.0:9000",
  },
  requestRestart: async () => false,
};

export const cmd: SlashCommandRegistration = {
  name: "demo",
  description: "Demo",
  supportsTargets: false,
  pluginId: "@agentx/plugin-demo",
  execute: async () => ({ body: "ok" }),
};
