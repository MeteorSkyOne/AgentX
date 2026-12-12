import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
const MAX_SOURCE_LINES = 450;

const violations: string[] = [];

function walk(dir: string): string[] {
  const results: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return results;
  }
  for (const name of entries) {
    if (name === "node_modules" || name === "dist" || name === "dist-web" || name === ".git")
      continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      results.push(...walk(full));
    } else if (/\.(ts|tsx)$/.test(name)) {
      results.push(full);
    }
  }
  return results;
}

interface WorkspacePkg {
  name: string;
  dir: string;
  relDir: string;
  deps: Set<string>;
}

function discoverWorkspacePackages(): Map<string, WorkspacePkg> {
  const map = new Map<string, WorkspacePkg>();
  for (const parent of ["packages", "plugins"]) {
    const parentDir = join(ROOT, parent);
    if (!existsSync(parentDir)) continue;
    for (const entry of readdirSync(parentDir)) {
      const pkgDir = join(parentDir, entry);
      const pkgJsonPath = join(pkgDir, "package.json");
      if (!existsSync(pkgJsonPath)) continue;
      const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as {
        name?: string;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
      };
      if (!pkgJson.name) continue;
      const deps = new Set<string>();
      for (const bag of [pkgJson.dependencies, pkgJson.devDependencies, pkgJson.peerDependencies]) {
        if (!bag) continue;
        for (const dep of Object.keys(bag)) {
          if (dep.startsWith("@agentx/")) deps.add(dep);
        }
      }
      map.set(pkgJson.name, {
        name: pkgJson.name,
        dir: pkgDir,
        relDir: relative(ROOT, pkgDir).replaceAll("\\", "/"),
        deps,
      });
    }
  }
  return map;
}

function extractPkgName(spec: string): string | null {
  if (!spec.startsWith("@agentx/")) return null;
  const parts = spec.split("/");
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : null;
}

const workspacePkgs = discoverWorkspacePackages();
const pkgByRelPrefix = Array.from(workspacePkgs.values());

const files = [
  ...walk(join(ROOT, "packages")),
  ...walk(join(ROOT, "plugins")),
  ...walk(join(ROOT, "scripts")),
];

const importRe = /(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+["']([^"']+)["']/g;

for (const file of files) {
  const rel = relative(ROOT, file).replaceAll("\\", "/");
  const content = readFileSync(file, "utf8");
  const lines = content.split("\n").length;

  const isTest = /\.(test|spec)\.(ts|tsx)$/.test(rel) || rel.includes("/tests/");
  if (!isTest && lines > MAX_SOURCE_LINES) {
    violations.push(`[max-lines] ${rel}: ${lines} lines (limit: ${MAX_SOURCE_LINES})`);
  }

  const ownerPkg = pkgByRelPrefix.find((p) => rel.startsWith(`${p.relDir}/`));

  for (const match of content.matchAll(importRe)) {
    const spec = match[1];
    if (!spec) continue;

    if (spec.includes("/legacy/") || spec.startsWith("legacy/")) {
      violations.push(`[boundary] ${rel} must not import from legacy/ ("${spec}")`);
    }

    const importedPkg = extractPkgName(spec);
    if (importedPkg && ownerPkg && importedPkg !== ownerPkg.name) {
      ownerPkg.deps.add(importedPkg);
    }

    if (rel.startsWith("plugins/") && spec.startsWith("@agentx/kernel")) {
      violations.push(`[boundary] ${rel} must not import "${spec}" (use @agentx/plugin-sdk)`);
    }
    if (rel.startsWith("plugins/") && spec.startsWith("@agentx/cli")) {
      violations.push(`[boundary] ${rel} must not import "${spec}"`);
    }
    if (rel.startsWith("packages/protocol/") && spec.startsWith("@agentx/")) {
      violations.push(`[boundary] ${rel} must not import internal package "${spec}"`);
    }
    if (
      rel.startsWith("packages/core/") &&
      spec.startsWith("@agentx/") &&
      !spec.startsWith("@agentx/protocol")
    ) {
      violations.push(`[boundary] ${rel} may only import @agentx/protocol, found "${spec}"`);
    }
    if (
      rel.startsWith("packages/web-core/") &&
      spec.startsWith("@agentx/plugin-") &&
      !spec.startsWith("@agentx/plugin-sdk")
    ) {
      violations.push(
        `[boundary] ${rel} must not statically import business plugin "${spec}" (use UI Slot registry)`,
      );
    }
  }
}

// Enforce full internal package DAG acyclicity via DFS.
const visitState = new Map<string, "visiting" | "visited">();
const stack: string[] = [];

function checkCycles(pkgName: string): void {
  const st = visitState.get(pkgName);
  if (st === "visited") return;
  if (st === "visiting") {
    const start = stack.indexOf(pkgName);
    violations.push(
      `[dag-cycle] Circular package dependency: ${[...stack.slice(start), pkgName].join(" -> ")}`,
    );
    return;
  }
  visitState.set(pkgName, "visiting");
  stack.push(pkgName);
  const pkg = workspacePkgs.get(pkgName);
  if (pkg) {
    for (const dep of pkg.deps) {
      if (workspacePkgs.has(dep)) {
        checkCycles(dep);
      }
    }
  }
  stack.pop();
  visitState.set(pkgName, "visited");
}

for (const pkgName of workspacePkgs.keys()) {
  checkCycles(pkgName);
}

if (violations.length > 0) {
  console.error("Architecture guardrail violations found:");
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(
  `Guardrails passed (${files.length} files, ${workspacePkgs.size} workspace packages checked).`,
);
