import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { Agent, ConversationSkill, Workspace } from "@agentx/protocol";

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
  const visitedDirs = new Set<string>();
  const walk = (dir: string) => {
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === ".git") continue;
      const full = join(dir, name);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile() && name === "SKILL.md") {
        const parsed = parseSkillFile(full, source);
        const key = parsed ? canonicalSkillKey(parsed.name) : "";
        if (parsed && key && !out.has(key)) {
          out.set(key, parsed);
        }
      }
    }
  };
  walk(rootDir);
}

function findPluginSkillSubdirs(baseDir: string): string[] {
  if (!existsSync(baseDir)) return [];
  const roots: string[] = [];
  const visited = new Set<string>();
  const walk = (dir: string) => {
    let realDir: string;
    try {
      realDir = realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(realDir)) return;
    visited.add(realDir);

    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === ".git") continue;
      const full = join(dir, name);
      try {
        if (!statSync(full).isDirectory()) continue;
      } catch {
        continue;
      }
      if (name === "skills") {
        roots.push(full);
      } else {
        walk(full);
      }
    }
  };
  walk(baseDir);
  return roots.sort();
}

function readInstalledClaudePlugins(path: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!existsSync(path)) return out;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      plugins?: Record<string, Array<{ installPath?: string }>>;
    };
    for (const [rawKey, installs] of Object.entries(raw.plugins ?? {})) {
      const key = rawKey.trim().toLowerCase();
      if (!key || !Array.isArray(installs)) continue;
      const paths: string[] = [];
      for (const item of installs) {
        const p = typeof item?.installPath === "string" ? item.installPath.trim() : "";
        if (p) paths.push(p);
      }
      if (paths.length > 0) out.set(key, paths);
    }
  } catch {
    // ignore malformed installed_plugins.json
  }
  return out;
}

function readEnabledClaudePlugins(path: string): {
  enabled: Map<string, boolean>;
  hasExplicitMap: boolean;
} {
  const enabled = new Map<string, boolean>();
  if (!existsSync(path)) return { enabled, hasExplicitMap: false };
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as {
      enabledPlugins?: Record<string, boolean>;
    };
    if (!raw.enabledPlugins || typeof raw.enabledPlugins !== "object") {
      return { enabled, hasExplicitMap: false };
    }
    for (const [rawKey, val] of Object.entries(raw.enabledPlugins)) {
      const key = rawKey.trim().toLowerCase();
      if (key && typeof val === "boolean") enabled.set(key, val);
    }
    return { enabled, hasExplicitMap: true };
  } catch {
    return { enabled, hasExplicitMap: false };
  }
}

function readKnownClaudeMarketplaces(path: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(path)) return out;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<
      string,
      { installLocation?: string }
    >;
    for (const [rawName, val] of Object.entries(raw ?? {})) {
      const name = rawName.trim().toLowerCase();
      const loc = typeof val?.installLocation === "string" ? val.installLocation.trim() : "";
      if (name && loc) out.set(name, loc);
    }
  } catch {
    // ignore malformed known_marketplaces.json
  }
  return out;
}

function claudePluginSkillRoots(claudeHome: string): string[] {
  const installed = readInstalledClaudePlugins(
    join(claudeHome, "plugins", "installed_plugins.json"),
  );
  const { enabled, hasExplicitMap } = readEnabledClaudePlugins(join(claudeHome, "settings.json"));
  if (!hasExplicitMap) {
    for (const key of installed.keys()) enabled.set(key, true);
  }
  const marketplaces = readKnownClaudeMarketplaces(
    join(claudeHome, "plugins", "known_marketplaces.json"),
  );

  const enabledKeys = Array.from(enabled.entries())
    .filter(([, isOn]) => isOn)
    .map(([key]) => key)
    .sort();

  const seen = new Set<string>();
  const roots: string[] = [];
  const addRoots = (next: string[]) => {
    for (const r of next) {
      const clean = resolve(r);
      if (!seen.has(clean)) {
        seen.add(clean);
        roots.push(clean);
      }
    }
  };

  for (const key of enabledKeys) {
    for (const installPath of installed.get(key) ?? []) {
      addRoots(findPluginSkillSubdirs(installPath));
    }
    const atIdx = key.indexOf("@");
    if (atIdx > 0 && atIdx < key.length - 1) {
      const plugin = key.slice(0, atIdx);
      const marketplace = key.slice(atIdx + 1);
      const marketLoc = marketplaces.get(marketplace);
      if (marketLoc) {
        for (const candidate of [
          join(marketLoc, "plugins", plugin),
          join(marketLoc, "external_plugins", plugin),
          join(marketLoc, plugin),
        ]) {
          addRoots(findPluginSkillSubdirs(candidate));
        }
      }
    }
  }
  return roots;
}

export async function inspectClaudeSkills(
  agent: Agent,
  workspace: Workspace,
  configWorkspace?: Workspace,
): Promise<ConversationSkill[]> {
  const found = new Map<string, ConversationSkill>();
  if (configWorkspace && configWorkspace.path !== workspace.path) {
    scanSkillsDir(join(configWorkspace.path, ".claude", "skills"), "workspace", found);
    scanSkillsDir(join(configWorkspace.path, ".agents", "skills"), "workspace", found);
  }
  scanSkillsDir(join(workspace.path, ".claude", "skills"), "workspace", found);
  scanSkillsDir(join(workspace.path, ".agents", "skills"), "workspace", found);

  const homeDir = agent.env.HOME?.trim() || homedir();
  const claudeHome = agent.env.CLAUDE_CONFIG_DIR?.trim() || join(homeDir, ".claude");
  scanSkillsDir(join(claudeHome, "skills"), "user", found);
  for (const pluginRoot of claudePluginSkillRoots(claudeHome)) {
    scanSkillsDir(pluginRoot, "plugin", found);
  }

  return Array.from(found.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => ({
      ...s,
      agentId: agent.id,
      agentHandle: agent.handle,
      agentName: agent.name,
    }));
}
