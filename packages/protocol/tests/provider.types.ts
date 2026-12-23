import type { AgentRuntimeProvider } from "../src/index.ts";

// tsc checks the inspection hooks without calling a mock provider.
export const providerShape: Pick<
  AgentRuntimeProvider,
  "getLimits" | "listSkills" | "listCommands" | "resetIdle"
> = {
  getLimits: async ({ agent, force }) => ({
    agentId: agent.id,
    kind: agent.kind,
    available: Boolean(force ?? true),
    windows: [],
    fetchedAt: Date.now(),
  }),
  listSkills: async () => [],
  listCommands: async () => [
    { name: "askdemo", description: "Ask demo command", source: "extension" },
  ],
  resetIdle: async () => {},
};
