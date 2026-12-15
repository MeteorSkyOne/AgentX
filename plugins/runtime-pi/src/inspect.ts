import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { Agent, AgentProviderLimits, ConversationSkill, Workspace } from "@agentx/protocol";

function canonicalSkillKey(name: string): string {
  return name.trim().toLowerCase().replaceAll("_", "-");
}

function normalizeSkillCommandName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
}

function parseSkillFile(filePath: string, source: string): ConversationSkill | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  const normalized = raw.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  const fallbackName = basename(join(filePath, ".."));
  let displayName = fallbackName;
  let description = "";
  let prompt = normalized;
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (match) {
    prompt = normalized.slice(match[0].length);
    for (const line of (match[1] ?? "").split("\n")) {
      const colon = line.indexOf(":");
      if (colon <= 0) continue;
      const key = line.slice(0, colon).trim().toLowerCase();
      const val = line
        .slice(colon + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (key === "user-invocable" && ["false", "no", "0", "off"].includes(val.toLowerCase())) {
        return null;
      }
      if (key === "name" && val) {
        displayName = val;
      } else if (key === "description") {
        description = val;
      }
    }
  }
  const name = normalizeSkillCommandName(displayName);
  if (!name) return null;
  return { name, displayName, description, prompt: prompt.trim(), filePath, source };
}

function scanSkillsDir(rootDir: string, source: string, out: Map<string, ConversationSkill>): void {
  if (!existsSync(rootDir)) return;
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === ".git") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && entry.name === "SKILL.md") {
        const parsed = parseSkillFile(full, source);
        const key = parsed ? canonicalSkillKey(parsed.name) : "";
        if (parsed && key && !out.has(key)) {
          out.set(key, parsed);
        }
      }
    }
  };
  walk(rootDir, 0);
}

export async function inspectPiLimits(agent: Agent): Promise<AgentProviderLimits> {
  return {
    agentId: agent.id,
    kind: "pi",
    available: false,
    windows: [],
    error: "Pi runtime does not expose provider rate limits",
    fetchedAt: Date.now(),
  };
}

export async function inspectPiSkills(
  agent: Agent,
  workspace: Workspace,
  configWorkspace?: Workspace,
): Promise<ConversationSkill[]> {
  const found = new Map<string, ConversationSkill>();
  if (configWorkspace && configWorkspace.path !== workspace.path) {
    scanSkillsDir(join(configWorkspace.path, ".pi", "skills"), "workspace", found);
    scanSkillsDir(join(configWorkspace.path, ".agents", "skills"), "workspace", found);
  }
  scanSkillsDir(join(workspace.path, ".pi", "skills"), "workspace", found);
  scanSkillsDir(join(workspace.path, ".agents", "skills"), "workspace", found);
  const piHome = agent.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
  scanSkillsDir(join(piHome, "skills"), "user", found);
  scanSkillsDir(join(homedir(), ".agents", "skills"), "user", found);
  return Array.from(found.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => ({
      ...s,
      agentId: agent.id,
      agentHandle: agent.handle,
      agentName: agent.name,
    }));
}
