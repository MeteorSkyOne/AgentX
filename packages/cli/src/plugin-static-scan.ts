import { readFileSync, statSync } from "node:fs";
import { PLUGIN_ID_RE } from "./plugin-installer-stage.ts";
import {
  type BindingIndex,
  findMatchingClose,
  indexTopLevelBindings,
  isIdent,
  isPunct,
  isTerminatorAfterValue,
  type JsToken,
  skipObjectPropertyValue,
  tokenizeJs,
} from "./plugin-static-lexer.ts";

export type StaticModuleIdResult =
  | { kind: "not-plugin" }
  | { kind: "id"; id: string }
  | { kind: "dynamic" };

const MAX_STATIC_SCAN_BYTES = 2 * 1024 * 1024;

function isDefaultExportName(t: JsToken | undefined): boolean {
  return (t?.kind === "ident" || t?.kind === "string") && t.value === "default";
}

function inspectManifestObject(
  tokens: readonly JsToken[],
  openBraceIdx: number,
  index: BindingIndex,
): StaticModuleIdResult {
  const closeIdx = findMatchingClose(tokens, openBraceIdx);
  if (closeIdx === -1) return { kind: "dynamic" };

  let lastId: string | null = null;
  let i = openBraceIdx + 1;
  while (i < closeIdx) {
    const t = tokens[i];
    if (isPunct(t, ",")) {
      i++;
      continue;
    }
    // Any object spread or computed key can overwrite `id` dynamically -> fail closed.
    if (isPunct(t, "...") || isPunct(t, "[")) return { kind: "dynamic" };

    if (
      (isIdent(t, "get") || isIdent(t, "set")) &&
      (tokens[i + 1]?.kind === "ident" || tokens[i + 1]?.kind === "string") &&
      isPunct(tokens[i + 2], "(")
    ) {
      return { kind: "dynamic" };
    }

    if (t?.kind !== "ident" && t?.kind !== "string" && t?.kind !== "number") {
      return { kind: "dynamic" };
    }
    const key = t.value;
    const afterKey = tokens[i + 1];

    // Shorthand property `{ id, ... }`
    if (isPunct(afterKey, ",") || i + 1 === closeIdx) {
      if (key === "id") {
        const b = index.bindings.get("id");
        if (b?.kind === "var" && b.exprIdx !== undefined && !index.mutated.has("id")) {
          const valTok = tokens[b.exprIdx];
          if (
            valTok?.kind === "string" &&
            isTerminatorAfterValue(tokens, b.exprIdx + 1) &&
            PLUGIN_ID_RE.test(valTok.value)
          ) {
            lastId = valTok.value;
          } else {
            return { kind: "dynamic" };
          }
        } else {
          return { kind: "dynamic" };
        }
      }
      i = isPunct(afterKey, ",") ? i + 2 : closeIdx;
      continue;
    }

    if (isPunct(afterKey, "(")) {
      i = skipObjectPropertyValue(tokens, i + 1, closeIdx);
      continue;
    }
    if (!isPunct(afterKey, ":")) return { kind: "dynamic" };

    const valIdx = i + 2;
    if (key === "id") {
      const valTok = tokens[valIdx];
      if (
        valTok?.kind === "string" &&
        isTerminatorAfterValue(tokens, valIdx + 1) &&
        PLUGIN_ID_RE.test(valTok.value)
      ) {
        lastId = valTok.value;
      } else {
        // Non-literal, concat (`"pro" + "be"`), template-expr, identifier, etc. -> dynamic
        return { kind: "dynamic" };
      }
    }
    i = skipObjectPropertyValue(tokens, valIdx, closeIdx);
  }

  return lastId ? { kind: "id", id: lastId } : { kind: "dynamic" };
}

function resolveManifestIdentifier(
  tokens: readonly JsToken[],
  name: string,
  index: BindingIndex,
): StaticModuleIdResult {
  if (index.mutated.has(name)) return { kind: "dynamic" };
  const b = index.bindings.get(name);
  if (b?.kind !== "var" || b.exprIdx === undefined) return { kind: "dynamic" };
  if (isPunct(tokens[b.exprIdx], "{")) {
    return inspectManifestObject(tokens, b.exprIdx, index);
  }
  return { kind: "dynamic" };
}

function inspectPluginObject(
  tokens: readonly JsToken[],
  openBraceIdx: number,
  index: BindingIndex,
  visited: Set<string>,
): StaticModuleIdResult {
  const closeIdx = findMatchingClose(tokens, openBraceIdx);
  if (closeIdx === -1) return { kind: "dynamic" };

  let manifestResult: StaticModuleIdResult | null = null;
  let defaultPropResult: StaticModuleIdResult | null = null;
  let i = openBraceIdx + 1;
  while (i < closeIdx) {
    const t = tokens[i];
    if (isPunct(t, ",")) {
      i++;
      continue;
    }
    if (isPunct(t, "...") || isPunct(t, "[")) return { kind: "dynamic" };

    if (
      (isIdent(t, "async") &&
        (tokens[i + 1]?.kind === "ident" || tokens[i + 1]?.kind === "string")) ||
      ((isIdent(t, "get") || isIdent(t, "set")) &&
        (tokens[i + 1]?.kind === "ident" || tokens[i + 1]?.kind === "string") &&
        isPunct(tokens[i + 2], "("))
    ) {
      if (
        (isIdent(t, "get") || isIdent(t, "set")) &&
        ((tokens[i + 1] as { value: string }).value === "manifest" ||
          (tokens[i + 1] as { value: string }).value === "default")
      ) {
        return { kind: "dynamic" };
      }
      i = skipObjectPropertyValue(tokens, i + 2, closeIdx);
      continue;
    }

    if (t?.kind !== "ident" && t?.kind !== "string" && t?.kind !== "number") {
      return { kind: "dynamic" };
    }
    const key = t.value;
    const afterKey = tokens[i + 1];

    if (isPunct(afterKey, ",") || i + 1 === closeIdx) {
      if (key === "manifest") {
        manifestResult = resolveManifestIdentifier(tokens, "manifest", index);
      } else if (key === "default") {
        defaultPropResult = { kind: "dynamic" };
      }
      i = isPunct(afterKey, ",") ? i + 2 : closeIdx;
      continue;
    }
    if (isPunct(afterKey, "(")) {
      i = skipObjectPropertyValue(tokens, i + 1, closeIdx);
      continue;
    }
    if (!isPunct(afterKey, ":")) return { kind: "dynamic" };

    const valIdx = i + 2;
    if (key === "manifest") {
      const valTok = tokens[valIdx];
      if (isPunct(valTok, "{")) {
        manifestResult = inspectManifestObject(tokens, valIdx, index);
      } else if (valTok?.kind === "ident" && isTerminatorAfterValue(tokens, valIdx + 1)) {
        manifestResult = resolveManifestIdentifier(tokens, valTok.value, index);
      } else {
        manifestResult = { kind: "dynamic" };
      }
    } else if (key === "default") {
      // CJS interop wrapper `{ default: plugin }`
      defaultPropResult = inspectExportExpr(tokens, valIdx, index, new Set(visited));
    }
    i = skipObjectPropertyValue(tokens, valIdx, closeIdx);
  }

  return manifestResult ?? defaultPropResult ?? { kind: "not-plugin" };
}

function inspectExportExpr(
  tokens: readonly JsToken[],
  exprIdx: number,
  index: BindingIndex,
  visited: Set<string> = new Set(),
): StaticModuleIdResult {
  const t = tokens[exprIdx];
  if (!t) return { kind: "dynamic" };

  if (
    isIdent(t, "function") ||
    (isIdent(t, "async") && isIdent(tokens[exprIdx + 1], "function")) ||
    isIdent(t, "class")
  ) {
    return index.hasManifestAssignment ? { kind: "dynamic" } : { kind: "not-plugin" };
  }

  if (isPunct(t, "(")) {
    const close = findMatchingClose(tokens, exprIdx);
    if (close !== -1 && isPunct(tokens[close + 1], "=>")) {
      return index.hasManifestAssignment ? { kind: "dynamic" } : { kind: "not-plugin" };
    }
    if (close !== -1 && isPunct(tokens[exprIdx + 1], "{")) {
      return inspectPluginObject(tokens, exprIdx + 1, index, visited);
    }
  }
  if (isIdent(t, "async") && isPunct(tokens[exprIdx + 1], "(")) {
    const close = findMatchingClose(tokens, exprIdx + 1);
    if (close !== -1 && isPunct(tokens[close + 1], "=>")) {
      return index.hasManifestAssignment ? { kind: "dynamic" } : { kind: "not-plugin" };
    }
  }
  if (t.kind === "ident" && isPunct(tokens[exprIdx + 1], "=>")) {
    return index.hasManifestAssignment ? { kind: "dynamic" } : { kind: "not-plugin" };
  }

  if (
    (t.kind === "number" ||
      t.kind === "string" ||
      isIdent(t, "true") ||
      isIdent(t, "false") ||
      isIdent(t, "null")) &&
    isTerminatorAfterValue(tokens, exprIdx + 1)
  ) {
    return { kind: "not-plugin" };
  }

  if (isPunct(t, "{")) {
    return inspectPluginObject(tokens, exprIdx, index, visited);
  }

  if (
    t.kind === "ident" &&
    isPunct(tokens[exprIdx + 1], "(") &&
    isPunct(tokens[exprIdx + 2], "{")
  ) {
    const closeParen = findMatchingClose(tokens, exprIdx + 1);
    const closeBrace = findMatchingClose(tokens, exprIdx + 2);
    if (closeParen !== -1 && closeBrace !== -1 && closeBrace + 1 === closeParen) {
      return inspectPluginObject(tokens, exprIdx + 2, index, visited);
    }
  }

  if (t.kind === "ident" && isTerminatorAfterValue(tokens, exprIdx + 1)) {
    const name = t.value;
    if (visited.has(name) || index.mutated.has(name)) return { kind: "dynamic" };
    visited.add(name);
    const b = index.bindings.get(name);
    if (!b || b.kind === "ambiguous") return { kind: "dynamic" };
    if (b.kind === "function" || b.kind === "class") {
      return index.hasManifestAssignment ? { kind: "dynamic" } : { kind: "not-plugin" };
    }
    if (b.exprIdx !== undefined) {
      return inspectExportExpr(tokens, b.exprIdx, index, visited);
    }
    return { kind: "dynamic" };
  }

  return { kind: "dynamic" };
}

/**
 * Statically analyzes JS/TS module default/CommonJS export bindings to extract `manifest.id`
 * WITHOUT executing any module code. Conservatively returns `{ kind: "dynamic" }` for any
 * re-exports, spreads, computed keys, string concatenations, or ambiguous bindings.
 */
export function extractStaticModuleManifestId(entryPath: string): StaticModuleIdResult {
  try {
    const st = statSync(entryPath);
    if (!st.isFile() || st.size > MAX_STATIC_SCAN_BYTES) return { kind: "dynamic" };
  } catch {
    return { kind: "not-plugin" };
  }

  let source: string;
  try {
    source = readFileSync(entryPath, "utf8");
  } catch {
    return { kind: "dynamic" };
  }

  const tokens = tokenizeJs(source);
  const index = indexTopLevelBindings(tokens);
  const results: StaticModuleIdResult[] = [];
  let depth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (depth === 0) {
      // 1. `export default <expr>`
      if (isIdent(t, "export") && isIdent(tokens[i + 1], "default")) {
        results.push(inspectExportExpr(tokens, i + 2, index));
      }
      // 2. `export { ... } [from "..."]`
      else if (isIdent(t, "export") && isPunct(tokens[i + 1], "{")) {
        const close = findMatchingClose(tokens, i + 1);
        if (close === -1) {
          results.push({ kind: "dynamic" });
        } else {
          const isReexport = isIdent(tokens[close + 1], "from");
          for (let j = i + 2; j < close; j++) {
            const localTok = tokens[j];
            if (isPunct(localTok, ",")) continue;
            if (localTok?.kind === "ident" || localTok?.kind === "string") {
              if (isIdent(tokens[j + 1], "as") && isDefaultExportName(tokens[j + 2])) {
                results.push(
                  isReexport ? { kind: "dynamic" } : inspectExportExpr(tokens, j, index),
                );
                j += 2;
              } else if (isDefaultExportName(localTok) && isReexport) {
                results.push({ kind: "dynamic" });
              }
            }
          }
        }
      }
      // 3. `module.exports = <expr>` or `module.exports.default = <expr>`
      else if (
        isIdent(t, "module") &&
        isPunct(tokens[i + 1], ".") &&
        isIdent(tokens[i + 2], "exports")
      ) {
        if (isPunct(tokens[i + 3], "=")) {
          results.push(inspectExportExpr(tokens, i + 4, index));
        } else if (
          isPunct(tokens[i + 3], ".") &&
          isIdent(tokens[i + 4], "default") &&
          isPunct(tokens[i + 5], "=")
        ) {
          results.push(inspectExportExpr(tokens, i + 6, index));
        } else if (isPunct(tokens[i + 3], "[")) {
          results.push({ kind: "dynamic" });
        }
      }
      // 4. `exports.default = <expr>` or `exports["default"] = <expr>`
      else if (isIdent(t, "exports")) {
        if (
          isPunct(tokens[i + 1], ".") &&
          isIdent(tokens[i + 2], "default") &&
          isPunct(tokens[i + 3], "=")
        ) {
          results.push(inspectExportExpr(tokens, i + 4, index));
        } else if (isPunct(tokens[i + 1], "[")) {
          results.push({ kind: "dynamic" });
        }
      }
      // 5. `Object.assign(module.exports, ...)` / `Object.defineProperty(exports, ...)`
      else if (
        isIdent(t, "Object") &&
        isPunct(tokens[i + 1], ".") &&
        (isIdent(tokens[i + 2], "assign") || isIdent(tokens[i + 2], "defineProperty")) &&
        isPunct(tokens[i + 3], "(") &&
        (isIdent(tokens[i + 4], "exports") ||
          (isIdent(tokens[i + 4], "module") &&
            isPunct(tokens[i + 5], ".") &&
            isIdent(tokens[i + 6], "exports")))
      ) {
        results.push({ kind: "dynamic" });
      }
    }

    if (isPunct(t, "{") || isPunct(t, "(") || isPunct(t, "[")) depth++;
    else if (isPunct(t, "}") || isPunct(t, ")") || isPunct(t, "]")) depth = Math.max(0, depth - 1);
  }

  if (results.length === 0) return { kind: "not-plugin" };
  if (results.some((r) => r.kind === "dynamic")) return { kind: "dynamic" };
  const ids = new Set(
    results.filter((r): r is { kind: "id"; id: string } => r.kind === "id").map((r) => r.id),
  );
  if (ids.size === 0) return { kind: "not-plugin" };
  if (ids.size === 1) {
    const [only] = ids;
    if (only) return { kind: "id", id: only };
  }
  return { kind: "dynamic" };
}
