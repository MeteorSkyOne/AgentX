import { readdirSync, readFileSync, statSync } from "node:fs";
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
    if (name === "node_modules" || name === "dist" || name === ".git") continue;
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

  for (const match of content.matchAll(importRe)) {
    const spec = match[1];
    if (!spec) continue;

    if (rel.startsWith("plugins/") && spec.startsWith("@agentx/kernel")) {
      violations.push(`[boundary] ${rel} must not import "${spec}" (use @agentx/plugin-sdk)`);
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
    if (spec.includes("/legacy/") || spec.startsWith("legacy/")) {
      violations.push(`[boundary] ${rel} must not import from legacy/ ("${spec}")`);
    }
  }
}

if (violations.length > 0) {
  console.error("Architecture guardrail violations found:");
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  process.exit(1);
}

console.log(`Guardrails passed (${files.length} files checked).`);
