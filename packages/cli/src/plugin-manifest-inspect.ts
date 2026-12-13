import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { type PluginManifest, PluginManifestSchema } from "@agentx/plugin-sdk";
import { PLUGIN_ID_RE } from "./plugin-installer-stage.ts";

export {
  extractStaticModuleManifestId,
  type StaticModuleIdResult,
} from "./plugin-static-scan.ts";

export type ManifestFileInspection =
  | { state: "missing" }
  | { state: "valid"; id: string; manifest: PluginManifest }
  | { state: "corrupt"; reason: string };

export interface MinimalHintDeclaration {
  id: string;
  mcpTools: string[];
  version?: string;
  serverEntry?: string;
  webEntry?: string;
}

export type DeclarationFileInspection =
  | { state: "missing" }
  | { state: "valid"; id: string; manifest: PluginManifest }
  | ({ state: "hint" } & MinimalHintDeclaration)
  | { state: "corrupt"; reason: string };

const ALLOWED_HINT_KEYS = new Set(["id", "name", "version", "description", "contributes", "entry"]);

export function inspectManifestJson(filePath: string): ManifestFileInspection {
  if (!existsSync(filePath)) return { state: "missing" };
  try {
    const parsed = PluginManifestSchema.safeParse(JSON.parse(readFileSync(filePath, "utf8")));
    if (!parsed.success) {
      return { state: "corrupt", reason: "invalid plugin.json schema" };
    }
    return { state: "valid", id: parsed.data.id, manifest: parsed.data };
  } catch {
    return { state: "corrupt", reason: "malformed plugin.json" };
  }
}

function tryParseMinimalMcpHint(raw: unknown): MinimalHintDeclaration | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!ALLOWED_HINT_KEYS.has(key)) return null;
  }
  if (typeof rec.id !== "string" || !PLUGIN_ID_RE.test(rec.id)) return null;
  if (rec.name !== undefined && (typeof rec.name !== "string" || !rec.name.trim())) return null;
  if (rec.description !== undefined && typeof rec.description !== "string") return null;
  let version: string | undefined;
  if (rec.version !== undefined) {
    if (typeof rec.version !== "string" || !rec.version.trim()) return null;
    version = rec.version.trim();
  }
  const contributes = rec.contributes;
  if (!contributes || typeof contributes !== "object" || Array.isArray(contributes)) return null;
  const tools = (contributes as Record<string, unknown>).mcpTools;
  if (!Array.isArray(tools)) return null;
  const validTools = tools.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
  if (validTools.length === 0) return null;

  let serverEntry: string | undefined;
  let webEntry: string | undefined;
  if (rec.entry !== undefined) {
    if (!rec.entry || typeof rec.entry !== "object" || Array.isArray(rec.entry)) return null;
    const entryRec = rec.entry as Record<string, unknown>;
    if (entryRec.server !== undefined) {
      if (typeof entryRec.server !== "string" || !entryRec.server.trim()) return null;
      serverEntry = entryRec.server.trim();
    }
    if (entryRec.web !== undefined) {
      if (typeof entryRec.web !== "string" || !entryRec.web.trim()) return null;
      webEntry = entryRec.web.trim();
    }
  }
  return { id: rec.id, mcpTools: validTools, version, serverEntry, webEntry };
}

export function inspectDeclarationObject(
  raw: unknown,
  allowMinimalHint: boolean,
  label: string,
): DeclarationFileInspection {
  const parsed = PluginManifestSchema.safeParse(raw);
  if (parsed.success) {
    return { state: "valid", id: parsed.data.id, manifest: parsed.data };
  }
  if (allowMinimalHint) {
    const hint = tryParseMinimalMcpHint(raw);
    if (hint) {
      return { state: "hint", ...hint };
    }
  }
  return { state: "corrupt", reason: `invalid ${label} schema` };
}

export function inspectDeclarationFile(
  filePath: string,
  allowMinimalHint: boolean,
  label = basename(filePath),
): DeclarationFileInspection {
  if (!existsSync(filePath)) return { state: "missing" };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return { state: "corrupt", reason: `malformed ${label}` };
  }
  return inspectDeclarationObject(raw, allowMinimalHint, label);
}

export function inspectPackageJsonAgentx(
  pkgPath: string,
  allowMinimalHint = true,
): DeclarationFileInspection {
  if (!existsSync(pkgPath)) return { state: "missing" };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(pkgPath, "utf8"));
  } catch {
    return { state: "corrupt", reason: "malformed package.json" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { state: "corrupt", reason: "invalid package.json" };
  }
  const agentx = (raw as Record<string, unknown>).agentx;
  if (agentx === undefined) return { state: "missing" };
  return inspectDeclarationObject(agentx, allowMinimalHint, "package.json#agentx");
}

export function inspectStandaloneSidecarManifest(
  pluginsDir: string,
  fileName: string,
  allowMinimalHint = true,
): { path: string; inspection: DeclarationFileInspection } | null {
  const base = fileName.replace(/\.(ts|js|mjs)$/, "");
  const candidates = [
    join(pluginsDir, `${fileName}.plugin.json`),
    join(pluginsDir, `${base}.plugin.json`),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return {
        path: candidate,
        inspection: inspectDeclarationFile(candidate, allowMinimalHint, basename(candidate)),
      };
    }
  }
  return null;
}

export function createHintPlaceholderManifest(
  hint: {
    id: string;
    mcpTools: string[];
    serverEntry?: string;
  },
  persistedProvides?: readonly string[],
): PluginManifest {
  return PluginManifestSchema.parse({
    id: hint.id,
    name: hint.id,
    version: "0.0.0",
    engineVersion: "^2.0.0",
    mode: "in-process",
    provides: persistedProvides ? [...persistedProvides] : [],
    inject: { required: [], optional: [] },
    permissions: [],
    ...(hint.serverEntry ? { entry: { server: hint.serverEntry } } : {}),
    contributes: { mcpTools: hint.mcpTools },
  });
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalizeJson(v);
    }
    return out;
  }
  return value;
}

function sortedUnique(items: readonly string[]): string[] {
  return Array.from(new Set(items)).sort();
}

function normalizeContributes(contributes: PluginManifest["contributes"]): unknown {
  const rec = (contributes ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(rec).sort()) {
    const v = rec[key];
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      if (v.length === 0) continue;
      if (v.every((item) => typeof item === "string")) {
        out[key] = sortedUnique(v as string[]);
      } else {
        out[key] = v.map(canonicalizeJson);
      }
      continue;
    }
    out[key] = canonicalizeJson(v);
  }
  return out;
}

export function findHintMismatch(
  hint: MinimalHintDeclaration,
  exported: PluginManifest,
  sourceLabel = "entrypoint",
  sameEntry?: (declaredEntry: string, exportedEntry: string) => boolean,
): string | null {
  if (exported.id !== hint.id) {
    return `Plugin manifest ID mismatch: declared "${hint.id}" but ${sourceLabel} exports "${exported.id}"`;
  }
  if (hint.version !== undefined && exported.version !== hint.version) {
    return `Plugin manifest version mismatch: declared "${hint.version}" but ${sourceLabel} exports "${exported.version}"`;
  }
  if (hint.serverEntry !== undefined && exported.entry?.server !== undefined) {
    const matches = sameEntry
      ? sameEntry(hint.serverEntry, exported.entry.server)
      : hint.serverEntry === exported.entry.server.trim();
    if (!matches) {
      return `Plugin manifest entry.server mismatch: declared "${hint.serverEntry}" but ${sourceLabel} exports "${exported.entry.server}"`;
    }
  }
  if (hint.webEntry !== undefined && exported.entry?.web !== undefined) {
    const matches = sameEntry
      ? sameEntry(hint.webEntry, exported.entry.web)
      : hint.webEntry === exported.entry.web.trim();
    if (!matches) {
      return `Plugin manifest entry.web mismatch: declared "${hint.webEntry}" but ${sourceLabel} exports "${exported.entry.web}"`;
    }
  }
  return null;
}

export interface ManifestMismatchOptions {
  compareEntry?: (
    field: "server" | "web",
    declaredEntry: string | undefined,
    exportedEntry: string | undefined,
  ) => boolean;
}

export function findManifestMismatch(
  declared: PluginManifest,
  exported: PluginManifest,
  sourceLabel = "entrypoint",
  options: ManifestMismatchOptions = {},
): string | null {
  if (declared.id !== exported.id) {
    return `Plugin manifest ID mismatch: declared "${declared.id}" but ${sourceLabel} exports "${exported.id}"`;
  }
  if (declared.version !== exported.version) {
    return `Plugin manifest version mismatch: declared "${declared.version}" but ${sourceLabel} exports "${exported.version}"`;
  }
  if (declared.mode !== exported.mode) {
    return `Plugin manifest mode mismatch: declared "${declared.mode}" but ${sourceLabel} exports "${exported.mode}"`;
  }
  if (
    JSON.stringify(sortedUnique(declared.provides)) !==
    JSON.stringify(sortedUnique(exported.provides))
  ) {
    return `Plugin manifest provides mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(sortedUnique(declared.inject.required)) !==
    JSON.stringify(sortedUnique(exported.inject.required))
  ) {
    return `Plugin manifest inject.required mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(sortedUnique(declared.inject.optional)) !==
    JSON.stringify(sortedUnique(exported.inject.optional))
  ) {
    return `Plugin manifest inject.optional mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(sortedUnique(declared.permissions)) !==
    JSON.stringify(sortedUnique(exported.permissions))
  ) {
    return `Plugin manifest permissions mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(normalizeContributes(declared.contributes)) !==
    JSON.stringify(normalizeContributes(exported.contributes))
  ) {
    return `Plugin manifest contributes mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(canonicalizeJson(declared.configJsonSchema)) !==
    JSON.stringify(canonicalizeJson(exported.configJsonSchema))
  ) {
    return `Plugin manifest configJsonSchema mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (
    JSON.stringify(canonicalizeJson(declared.process)) !==
    JSON.stringify(canonicalizeJson(exported.process))
  ) {
    return `Plugin manifest process config mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  const compareEntry =
    options.compareEntry ?? ((_field, a, b) => (a ?? undefined) === (b ?? undefined));
  if (!compareEntry("web", declared.entry?.web, exported.entry?.web)) {
    return `Plugin manifest entry.web mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  if (!compareEntry("server", declared.entry?.server, exported.entry?.server)) {
    return `Plugin manifest entry.server mismatch between declared manifest and ${sourceLabel} for "${declared.id}"`;
  }
  return null;
}
