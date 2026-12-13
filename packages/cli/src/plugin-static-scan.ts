import { readFileSync, statSync } from "node:fs";
import { PLUGIN_ID_RE } from "./plugin-installer-stage.ts";
import {
  type BindingIndex,
  findMatchingClose,
  indexTopLevelBindings,
  isIdent,
  isPropertyValueTerminator,
  isPunct,
  isStatementTerminator,
  isTsEsModuleMarker,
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
  if (index.hasIdOrManifestMutation) return { kind: "dynamic" };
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

    if (isPunct(afterKey, ",") || i + 1 === closeIdx) {
      if (key === "id") {
        const b = index.bindings.get("id");
        if (b?.kind === "var" && b.exprIdx !== undefined && !index.mutated.has("id")) {
          const valTok = tokens[b.exprIdx];
          if (
            valTok?.kind === "string" &&
            isStatementTerminator(tokens, b.exprIdx + 1) &&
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
        isPropertyValueTerminator(tokens, valIdx + 1) &&
        PLUGIN_ID_RE.test(valTok.value)
      ) {
        lastId = valTok.value;
      } else {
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
  if (index.mutated.has(name) || index.hasIdOrManifestMutation) return { kind: "dynamic" };
  const b = index.bindings.get(name);
  if (b?.kind !== "var" || b.exprIdx === undefined) return { kind: "dynamic" };
  if (isPunct(tokens[b.exprIdx], "{")) {
    const close = findMatchingClose(tokens, b.exprIdx);
    if (close === -1 || !isStatementTerminator(tokens, close + 1)) return { kind: "dynamic" };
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
        const closeObj = findMatchingClose(tokens, valIdx);
        if (closeObj === -1 || !isPropertyValueTerminator(tokens, closeObj + 1)) {
          manifestResult = { kind: "dynamic" };
        } else {
          manifestResult = inspectManifestObject(tokens, valIdx, index);
        }
      } else if (valTok?.kind === "ident" && isPropertyValueTerminator(tokens, valIdx + 1)) {
        manifestResult = resolveManifestIdentifier(tokens, valTok.value, index);
      } else {
        manifestResult = { kind: "dynamic" };
      }
    } else if (key === "default") {
      defaultPropResult = inspectExportExpr(tokens, valIdx, index, new Set(visited), true);
    }
    i = skipObjectPropertyValue(tokens, valIdx, closeIdx);
  }

  return manifestResult ?? defaultPropResult ?? { kind: "not-plugin" };
}

function isStandaloneFunctionOrClass(tokens: readonly JsToken[], startIdx: number): boolean {
  let idx = startIdx;
  if (isIdent(tokens[idx], "async")) idx++;
  if (isIdent(tokens[idx], "function")) {
    idx++;
    if (isPunct(tokens[idx], "*")) idx++;
    if (tokens[idx]?.kind === "ident") idx++;
    if (!isPunct(tokens[idx], "(")) return false;
    const closeParen = findMatchingClose(tokens, idx);
    if (closeParen === -1) return false;
    idx = closeParen + 1;
    // Skip optional return type annotation before `{`
    while (idx < tokens.length && !isPunct(tokens[idx], "{")) idx++;
    if (!isPunct(tokens[idx], "{")) return false;
    const closeBody = findMatchingClose(tokens, idx);
    return closeBody !== -1 && isStatementTerminator(tokens, closeBody + 1);
  }
  if (isIdent(tokens[idx], "class")) {
    idx++;
    while (idx < tokens.length && !isPunct(tokens[idx], "{")) idx++;
    if (!isPunct(tokens[idx], "{")) return false;
    const closeBody = findMatchingClose(tokens, idx);
    return closeBody !== -1 && isStatementTerminator(tokens, closeBody + 1);
  }
  return false;
}

function inspectExportExpr(
  tokens: readonly JsToken[],
  exprIdx: number,
  index: BindingIndex,
  visited: Set<string> = new Set(),
  inPropertyValue = false,
): StaticModuleIdResult {
  const t = tokens[exprIdx];
  if (!t) return { kind: "dynamic" };

  const checkEnd = (idx: number): boolean =>
    inPropertyValue ? isPropertyValueTerminator(tokens, idx) : isStatementTerminator(tokens, idx);

  if (
    isIdent(t, "function") ||
    (isIdent(t, "async") && isIdent(tokens[exprIdx + 1], "function")) ||
    isIdent(t, "class")
  ) {
    if (!isStandaloneFunctionOrClass(tokens, exprIdx)) return { kind: "dynamic" };
    return index.hasManifestAssignment ? { kind: "dynamic" } : { kind: "not-plugin" };
  }

  // Parenthesized plain object literal `({ manifest: ..., setup() {} })` ONLY if sole inner expression
  if (isPunct(t, "(")) {
    const closeParen = findMatchingClose(tokens, exprIdx);
    if (closeParen !== -1 && isPunct(tokens[closeParen + 1], "=>")) {
      return index.hasManifestAssignment ? { kind: "dynamic" } : { kind: "not-plugin" };
    }
    if (closeParen !== -1 && isPunct(tokens[exprIdx + 1], "{") && checkEnd(closeParen + 1)) {
      const closeBrace = findMatchingClose(tokens, exprIdx + 1);
      if (closeBrace !== -1 && closeBrace + 1 === closeParen) {
        return inspectPluginObject(tokens, exprIdx + 1, index, visited);
      }
    }
    return { kind: "dynamic" };
  }
  if (isIdent(t, "async") && isPunct(tokens[exprIdx + 1], "(")) {
    const close = findMatchingClose(tokens, exprIdx + 1);
    if (close !== -1 && isPunct(tokens[close + 1], "=>")) {
      return index.hasManifestAssignment ? { kind: "dynamic" } : { kind: "not-plugin" };
    }
    return { kind: "dynamic" };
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
    checkEnd(exprIdx + 1)
  ) {
    return { kind: "not-plugin" };
  }

  if (isPunct(t, "{")) {
    const closeBrace = findMatchingClose(tokens, exprIdx);
    if (closeBrace === -1 || !checkEnd(closeBrace + 1)) return { kind: "dynamic" };
    return inspectPluginObject(tokens, exprIdx, index, visited);
  }

  if (t.kind === "ident" && (checkEnd(exprIdx + 1) || isIdent(tokens[exprIdx + 1], "as"))) {
    const name = t.value;
    if (visited.has(name) || index.mutated.has(name)) return { kind: "dynamic" };
    visited.add(name);
    const b = index.bindings.get(name);
    if (!b || b.kind === "ambiguous") return { kind: "dynamic" };
    if (b.kind === "function" || b.kind === "class") {
      return index.hasManifestAssignment ? { kind: "dynamic" } : { kind: "not-plugin" };
    }
    if (b.exprIdx !== undefined) {
      return inspectExportExpr(tokens, b.exprIdx, index, visited, false);
    }
    return { kind: "dynamic" };
  }

  // Unknown call expressions (`make({...})`), binary/logical expressions, IIFEs, etc. -> fail closed
  return { kind: "dynamic" };
}

/**
 * Statically analyzes JS/TS module default/CommonJS/TS export bindings to extract `manifest.id`
 * WITHOUT executing any module code. Only a provably sound static syntax subset resolves to
 * `{ kind: "id" }` or `{ kind: "not-plugin" }`; all ambiguous/dynamic forms fail closed to
 * `{ kind: "dynamic" }`.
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
      // 1. `export default <expr>` or TypeScript `export = <expr>`
      if (isIdent(t, "export") && isIdent(tokens[i + 1], "default")) {
        results.push(inspectExportExpr(tokens, i + 2, index));
      } else if (isIdent(t, "export") && isPunct(tokens[i + 1], "=")) {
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
      // 3. `module.exports = <expr>` or `module.exports.<prop> = <expr>`
      else if (
        isIdent(t, "module") &&
        isPunct(tokens[i + 1], ".") &&
        isIdent(tokens[i + 2], "exports")
      ) {
        if (isPunct(tokens[i + 3], "=")) {
          results.push(inspectExportExpr(tokens, i + 4, index));
        } else if (isPunct(tokens[i + 3], ".") && tokens[i + 4]?.kind === "ident") {
          const prop = (tokens[i + 4] as { value: string }).value;
          if (prop === "default" && isPunct(tokens[i + 5], "=")) {
            results.push(inspectExportExpr(tokens, i + 6, index));
          } else if (prop !== "__esModule" && isPunct(tokens[i + 5], "=")) {
            results.push({ kind: "dynamic" });
          }
        } else if (isPunct(tokens[i + 3], "[")) {
          results.push({ kind: "dynamic" });
        }
      }
      // 4. `exports.<prop> = <expr>` or `exports[...] = <expr>`
      else if (isIdent(t, "exports")) {
        if (isPunct(tokens[i + 1], ".") && tokens[i + 2]?.kind === "ident") {
          const prop = (tokens[i + 2] as { value: string }).value;
          if (prop === "default" && isPunct(tokens[i + 3], "=")) {
            results.push(inspectExportExpr(tokens, i + 4, index));
          } else if (prop !== "__esModule" && isPunct(tokens[i + 3], "=")) {
            results.push({ kind: "dynamic" });
          }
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
        if (!isTsEsModuleMarker(tokens, i)) results.push({ kind: "dynamic" });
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
