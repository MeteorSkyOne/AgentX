import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { Agent, ConversationSkill, Workspace } from "@agentx/protocol";

interface CodexTomlConfig {
  plugins?: Record<string, { enabled?: boolean }>;
  skills?: {
    config?: Array<{ path?: string; enabled?: boolean }>;
  };
}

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

function resolveWithHome(rawPath: string, codexHome: string, homeDir: string): string {
  let p = rawPath.trim();
  if (p === "~") p = homeDir;
  else if (p.startsWith("~/")) p = join(homeDir, p.slice(2));
  return isAbsolute(p) ? resolve(p) : resolve(codexHome, p);
}

function loadCodexTomlConfig(path: string): { config: CodexTomlConfig; hasConfig: boolean } {
  if (!existsSync(path)) return { config: {}, hasConfig: false };
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = Bun.TOML.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { config: {}, hasConfig: false };
    }
    return { config: parsed as CodexTomlConfig, hasConfig: true };
  } catch {
    return { config: {}, hasConfig: false };
  }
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

function codexPluginPaths(pluginsDir: string, pluginKey: string): string[] {
  const cleanKey = pluginKey.trim().toLowerCase();
  const atIdx = cleanKey.indexOf("@");
  if (atIdx <= 0 || atIdx === cleanKey.length - 1) {
    return [join(pluginsDir, "cache", cleanKey), join(pluginsDir, cleanKey)];
  }
  const plugin = cleanKey.slice(0, atIdx);
  const marketplace = cleanKey.slice(atIdx + 1);
  return [
    join(pluginsDir, "cache", marketplace, plugin),
    join(pluginsDir, marketplace, plugin),
    join(pluginsDir, plugin),
  ];
}

function collectCodexPluginSkillRoots(
  pluginsDir: string,
  config: CodexTomlConfig,
  hasConfig: boolean,
): string[] {
  const plugins = config.plugins;
  if (!hasConfig || !plugins || Object.keys(plugins).length === 0) {
    return findPluginSkillSubdirs(pluginsDir);
  }
  const enabledKeys = Object.entries(plugins)
    .filter(([, entry]) => entry?.enabled === true)
    .map(([key]) => key.trim().toLowerCase())
    .sort();
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of enabledKeys) {
    for (const candidate of codexPluginPaths(pluginsDir, key)) {
      for (const root of findPluginSkillSubdirs(candidate)) {
        const clean = resolve(root);
        if (!seen.has(clean)) {
          seen.add(clean);
          out.push(clean);
        }
      }
    }
  }
  return out;
}

function scanSkillsDir(
  rootDir: string,
  source: string,
  disabledFiles: ReadonlySet<string>,
  out: Map<string, ConversationSkill>,
): void {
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
        const absFull = resolve(full);
        let realFile = absFull;
        try {
          realFile = realpathSync(full);
        } catch {
          // keep absFull
        }
        if (disabledFiles.has(absFull) || disabledFiles.has(realFile)) continue;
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

export async function inspectCodexSkills(
  agent: Agent,
  workspace: Workspace,
  configWorkspace?: Workspace,
): Promise<ConversationSkill[]> {
  const homeDir = agent.env.HOME?.trim() || homedir();
  const codexHome = agent.env.CODEX_HOME?.trim() || join(homeDir, ".codex");
  const { config, hasConfig } = loadCodexTomlConfig(join(codexHome, "config.toml"));

  const disabledFiles = new Set<string>();
  const extraEnabledDirs: string[] = [];
  for (const entry of config.skills?.config ?? []) {
    const rawPath = typeof entry?.path === "string" ? entry.path.trim() : "";
    if (!rawPath) continue;
    const resolvedPath = resolveWithHome(rawPath, codexHome, homeDir);
    if (entry.enabled === false) {
      disabledFiles.add(resolvedPath);
      try {
        disabledFiles.add(realpathSync(resolvedPath));
      } catch {
        // file may not exist or be a broken symlink
      }
    } else {
      extraEnabledDirs.push(dirname(resolvedPath));
    }
  }

  const found = new Map<string, ConversationSkill>();
  if (configWorkspace && configWorkspace.path !== workspace.path) {
    scanSkillsDir(
      join(configWorkspace.path, ".codex", "skills"),
      "workspace",
      disabledFiles,
      found,
    );
    scanSkillsDir(
      join(configWorkspace.path, ".claude", "skills"),
      "workspace",
      disabledFiles,
      found,
    );
    scanSkillsDir(
      join(configWorkspace.path, ".agents", "skills"),
      "workspace",
      disabledFiles,
      found,
    );
  }
  scanSkillsDir(join(workspace.path, ".codex", "skills"), "workspace", disabledFiles, found);
  scanSkillsDir(join(workspace.path, ".claude", "skills"), "workspace", disabledFiles, found);
  scanSkillsDir(join(workspace.path, ".agents", "skills"), "workspace", disabledFiles, found);
  scanSkillsDir(join(codexHome, "skills"), "user", disabledFiles, found);
  scanSkillsDir(join(codexHome, "superpowers", "skills"), "user", disabledFiles, found);
  for (const dir of extraEnabledDirs) {
    scanSkillsDir(dir, "user", disabledFiles, found);
  }
  for (const pluginRoot of collectCodexPluginSkillRoots(
    join(codexHome, "plugins"),
    config,
    hasConfig,
  )) {
    scanSkillsDir(pluginRoot, "plugin", disabledFiles, found);
  }
  scanSkillsDir(join(homeDir, ".claude", "skills"), "user", disabledFiles, found);

  return Array.from(found.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => ({
      ...s,
      agentId: agent.id,
      agentHandle: agent.handle,
      agentName: agent.name,
    }));
}
