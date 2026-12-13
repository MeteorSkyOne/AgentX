import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type PluginDefinition,
  type PluginManifest,
  PluginManifestSchema,
  type PluginSource,
} from "@agentx/plugin-sdk";
import { findManifestMismatch, inspectPackageJsonAgentx } from "./plugin-ownership.ts";

export const PLUGIN_INSTALL_META_FILE = ".agentx-install.json";
export const PLUGIN_ID_RE = /^(@[a-z0-9-]+\/)?[a-z0-9-]+$/;
const NPM_SPEC_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[^\s]+)?$/;

export function pluginIdToDirName(pluginId: string): string {
  if (!PLUGIN_ID_RE.test(pluginId)) {
    throw new Error(`Invalid plugin ID "${pluginId}"`);
  }
  return pluginId.replace("/", "__");
}

export function classifyPluginSource(rawSpec: string): {
  source: Exclude<PluginSource, "builtin">;
  target: string;
} {
  const spec = rawSpec.trim();
  if (!spec) throw new Error("Plugin source is required");
  if (spec.startsWith("-")) {
    throw new Error(`Invalid plugin source "${spec}": must not start with "-"`);
  }

  if (spec.startsWith("git+")) {
    const target = spec.slice(4).trim();
    if (!target || target.startsWith("-")) {
      throw new Error(`Invalid git plugin source "${spec}"`);
    }
    return { source: "git", target };
  }
  if (spec.startsWith("npm:")) {
    const target = spec.slice(4).trim();
    if (!NPM_SPEC_RE.test(target)) {
      throw new Error(`Invalid npm package spec "${spec}"`);
    }
    return { source: "npm", target };
  }
  if (/^(https?|ssh|git):\/\//i.test(spec) || /^git@[^:]+:.+/i.test(spec)) {
    return { source: "git", target: spec };
  }
  if (spec.startsWith("file://")) {
    const localPath = fileURLToPath(spec);
    if (isBareGitRepoDir(localPath) || localPath.endsWith(".git")) {
      return { source: "git", target: spec };
    }
    return { source: "local", target: localPath };
  }

  const resolvedLocal = resolve(spec);
  if (
    spec.startsWith("/") ||
    spec.startsWith("./") ||
    spec.startsWith("../") ||
    existsSync(resolvedLocal)
  ) {
    if (!existsSync(resolvedLocal)) {
      throw new Error(`Local plugin path does not exist: "${resolvedLocal}"`);
    }
    if (
      isBareGitRepoDir(resolvedLocal) ||
      (resolvedLocal.endsWith(".git") && statSync(resolvedLocal).isDirectory())
    ) {
      return { source: "git", target: resolvedLocal };
    }
    return { source: "local", target: resolvedLocal };
  }

  if (NPM_SPEC_RE.test(spec)) {
    return { source: "npm", target: spec };
  }
  throw new Error(
    `Unrecognized plugin source "${spec}" (expected local path, git URL, or npm package)`,
  );
}

function isBareGitRepoDir(dirPath: string): boolean {
  try {
    if (!statSync(dirPath).isDirectory()) return false;
    return (
      existsSync(join(dirPath, "HEAD")) &&
      existsSync(join(dirPath, "objects")) &&
      !existsSync(join(dirPath, "plugin.json")) &&
      !existsSync(join(dirPath, "index.ts")) &&
      !existsSync(join(dirPath, "index.js"))
    );
  } catch {
    return false;
  }
}

async function runBoundedCommand(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string>; timeoutMs: number },
): Promise<{ stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
  }, options.timeoutMs);

  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (timedOut) {
      throw new Error(`Command "${cmd[0]}" timed out after ${options.timeoutMs}ms`);
    }
    if (code !== 0) {
      const detail = (stderr || stdout).trim().slice(0, 500);
      throw new Error(`Command "${cmd.join(" ")}" failed (exit ${code}): ${detail}`);
    }
    return { stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

export function assertNoEscapingSymlinks(rootDir: string): void {
  const rootReal = realpathSync(rootDir);
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        if (!existsSync(full)) {
          throw new Error(`Plugin contains broken symlink "${relative(rootDir, full)}"`);
        }
        const targetReal = realpathSync(full);
        const rel = relative(rootReal, targetReal);
        if (rel.startsWith("..") || isAbsolute(rel)) {
          throw new Error(`Plugin symlink "${relative(rootDir, full)}" escapes plugin directory`);
        }
        continue;
      }
      if (lst.isDirectory()) {
        visit(full);
      }
    }
  };
  visit(rootReal);
}

function assertConfinedFile(rootDir: string, relPath: string, label: string): string {
  const trimmed = relPath.trim();
  if (!trimmed || isAbsolute(trimmed)) {
    throw new Error(
      `Plugin ${label} "${relPath}" must be a relative path inside the plugin directory`,
    );
  }
  const rootReal = realpathSync(rootDir);
  const full = resolve(rootReal, trimmed);
  const preRel = relative(rootReal, full);
  if (!preRel || preRel.startsWith("..") || isAbsolute(preRel)) {
    throw new Error(`Declared plugin ${label} "${relPath}" escapes plugin directory`);
  }
  if (!existsSync(full)) {
    throw new Error(`Declared plugin ${label} "${relPath}" does not exist`);
  }
  const targetReal = realpathSync(full);
  const rel = relative(rootReal, targetReal);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Declared plugin ${label} "${relPath}" escapes plugin directory`);
  }
  if (!statSync(targetReal).isFile()) {
    throw new Error(`Declared plugin ${label} "${relPath}" is not a regular file`);
  }
  return targetReal;
}

async function importStageModuleManifest(
  stageDir: string,
  serverRel: string,
  label: string,
): Promise<{ entryAbs: string; manifest: PluginManifest }> {
  const entryAbs = assertConfinedFile(stageDir, serverRel, label);
  const mod = (await import(`${pathToFileURL(entryAbs).href}?install=${Date.now()}`)) as {
    default?: Partial<PluginDefinition<unknown>>;
  };
  if (!mod.default?.manifest || typeof mod.default.setup !== "function") {
    throw new Error(`Plugin entrypoint "${serverRel}" must default-export { manifest, setup }`);
  }
  return { entryAbs, manifest: PluginManifestSchema.parse(mod.default.manifest) };
}

function findDefaultServerEntry(stageDir: string): string | undefined {
  return ["index.ts", "index.mjs", "index.js"].find((f) => existsSync(join(stageDir, f)));
}

async function validateDeclaredInProcessEntry(
  stageDir: string,
  manifest: PluginManifest,
): Promise<void> {
  if (manifest.mode !== "in-process") return;
  const serverRel = manifest.entry?.server ?? findDefaultServerEntry(stageDir);
  if (!serverRel) {
    throw new Error('In-process plugin is missing entry file ("entry.server" or index.ts/js)');
  }
  const { manifest: moduleManifest } = await importStageModuleManifest(
    stageDir,
    serverRel,
    "entry.server",
  );
  const mismatch = findManifestMismatch(manifest, moduleManifest, `"${serverRel}"`);
  if (mismatch) throw new Error(mismatch);
}

export async function discoverAndValidateManifest(stageDir: string): Promise<PluginManifest> {
  const manifestPath = join(stageDir, "plugin.json");
  let manifest: PluginManifest;

  if (existsSync(manifestPath)) {
    const raw: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest = PluginManifestSchema.parse(raw);
    await validateDeclaredInProcessEntry(stageDir, manifest);
  } else {
    const pkgCheck = inspectPackageJsonAgentx(join(stageDir, "package.json"), true);
    if (pkgCheck.state === "corrupt") {
      throw new Error(`Failed to parse plugin manifest "package.json#agentx": ${pkgCheck.reason}`);
    }
    if (pkgCheck.state === "valid") {
      manifest = pkgCheck.manifest;
      await validateDeclaredInProcessEntry(stageDir, manifest);
    } else {
      const entryFile =
        (pkgCheck.state === "hint" ? pkgCheck.serverEntry : undefined) ??
        findDefaultServerEntry(stageDir);
      if (!entryFile) {
        throw new Error(
          'Plugin directory must contain "plugin.json", "package.json#agentx", or an index.ts/mjs/js entrypoint',
        );
      }
      const imported = await importStageModuleManifest(stageDir, entryFile, "entrypoint");
      manifest = imported.manifest;
      if (pkgCheck.state === "hint" && manifest.id !== pkgCheck.id) {
        throw new Error(
          `Plugin manifest ID mismatch: package.json#agentx declares "${pkgCheck.id}" but "${entryFile}" exports "${manifest.id}"`,
        );
      }
      if (manifest.mode === "in-process" && manifest.entry?.server) {
        const finalEntryAbs = assertConfinedFile(stageDir, manifest.entry.server, "entry.server");
        if (finalEntryAbs !== imported.entryAbs) {
          const { manifest: finalManifest } = await importStageModuleManifest(
            stageDir,
            manifest.entry.server,
            "entry.server",
          );
          const mismatch = findManifestMismatch(
            manifest,
            finalManifest,
            `"${manifest.entry.server}"`,
          );
          if (mismatch) throw new Error(mismatch);
        }
      }
    }
  }

  if (manifest.entry?.web) {
    const webFile = assertConfinedFile(stageDir, manifest.entry.web, "entry.web");
    const ext = extname(webFile).toLowerCase();
    if (ext !== ".js" && ext !== ".mjs") {
      throw new Error(`Plugin entry.web "${manifest.entry.web}" must be a .js or .mjs file`);
    }
  }

  return manifest;
}

function parseNpmPackageName(spec: string): string {
  if (spec.startsWith("@")) {
    const secondAt = spec.indexOf("@", 1);
    return secondAt === -1 ? spec : spec.slice(0, secondAt);
  }
  const atIdx = spec.indexOf("@");
  return atIdx === -1 ? spec : spec.slice(0, atIdx);
}

export async function stageFromLocal(localPath: string, stageDir: string): Promise<void> {
  const st = statSync(localPath);
  if (st.isFile()) {
    const ext = extname(localPath).toLowerCase();
    if (![".ts", ".js", ".mjs"].includes(ext)) {
      throw new Error(`Unsupported single-file plugin "${basename(localPath)}"`);
    }
    cpSync(localPath, join(stageDir, `index${ext}`));
    return;
  }
  if (!st.isDirectory()) {
    throw new Error(`Local plugin path "${localPath}" is neither a file nor a directory`);
  }
  cpSync(localPath, stageDir, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      const name = basename(src);
      return name !== ".git" && name !== PLUGIN_INSTALL_META_FILE;
    },
  });
}

export async function stageFromGit(
  gitUrl: string,
  stageDir: string,
  opts: { npmRegistry?: string; timeoutMs: number },
): Promise<void> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  await runBoundedCommand(["git", "clone", "--depth", "1", "--", gitUrl, stageDir], {
    env,
    timeoutMs: opts.timeoutMs,
  });
  rmSync(join(stageDir, ".git"), { recursive: true, force: true });

  const pkgPath = join(stageDir, "package.json");
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, string>;
    };
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
      const pkgManagerEnv: Record<string, string> = {
        ...env,
        BUN_BE_BUN: "1",
      };
      if (opts.npmRegistry) {
        pkgManagerEnv.NPM_CONFIG_REGISTRY = opts.npmRegistry;
      }
      await runBoundedCommand([process.execPath, "install", "--production", "--no-save"], {
        cwd: stageDir,
        env: pkgManagerEnv,
        timeoutMs: opts.timeoutMs,
      });
    }
  }
}

export async function stageFromNpm(
  npmSpec: string,
  stageDir: string,
  opts: { npmRegistry?: string; timeoutMs: number },
): Promise<void> {
  const npmRoot = mkdtempSync(join(resolve(stageDir, ".."), ".npm-stage-"));
  try {
    writeFileSync(
      join(npmRoot, "package.json"),
      JSON.stringify({ name: "agentx-npm-stage", private: true }),
    );
    if (opts.npmRegistry) {
      writeFileSync(
        join(npmRoot, "bunfig.toml"),
        `[install]\nregistry = ${JSON.stringify(opts.npmRegistry)}\nlinker = "hoisted"\n`,
      );
    } else {
      writeFileSync(join(npmRoot, "bunfig.toml"), `[install]\nlinker = "hoisted"\n`);
    }
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) env[k] = v;
    }
    env.BUN_BE_BUN = "1";
    env.BUN_INSTALL_CACHE_DIR = join(npmRoot, ".bun-cache");
    if (opts.npmRegistry) {
      env.NPM_CONFIG_REGISTRY = opts.npmRegistry;
    }

    await runBoundedCommand(
      [process.execPath, "add", "--no-save", "--exact", "--no-cache", "--", npmSpec],
      { cwd: npmRoot, env, timeoutMs: opts.timeoutMs },
    );

    const pkgName = parseNpmPackageName(npmSpec);
    const pkgDir = join(npmRoot, "node_modules", ...pkgName.split("/"));
    if (!existsSync(pkgDir)) {
      throw new Error(`Installed npm package "${pkgName}" was not found in node_modules`);
    }
    cpSync(pkgDir, stageDir, { recursive: true, dereference: true });

    const nmRoot = join(npmRoot, "node_modules");
    const pkgParts = pkgName.split("/");
    const isScoped = pkgParts.length === 2 && (pkgParts[0] ?? "").startsWith("@");
    const scopeDir = isScoped ? (pkgParts[0] ?? "") : "";
    const shortName = isScoped ? (pkgParts[1] ?? "") : (pkgParts[0] ?? "");
    const nmEntries = readdirSync(nmRoot).filter((n) => !n.startsWith("."));

    for (const entry of nmEntries) {
      if (!isScoped && entry === shortName) continue;
      if (isScoped && entry === scopeDir) {
        const scopePath = join(nmRoot, scopeDir);
        const scopedChildren = readdirSync(scopePath).filter(
          (child) => !child.startsWith(".") && child !== shortName,
        );
        if (scopedChildren.length > 0) {
          mkdirSync(join(stageDir, "node_modules", scopeDir), { recursive: true });
          for (const child of scopedChildren) {
            cpSync(join(scopePath, child), join(stageDir, "node_modules", scopeDir, child), {
              recursive: true,
              dereference: true,
            });
          }
        }
        continue;
      }
      mkdirSync(join(stageDir, "node_modules"), { recursive: true });
      cpSync(join(nmRoot, entry), join(stageDir, "node_modules", entry), {
        recursive: true,
        dereference: true,
      });
    }
  } finally {
    rmSync(npmRoot, { recursive: true, force: true });
  }
}
