import { readFileSync, statSync } from "node:fs";
import { extname } from "node:path";
import ts from "typescript";
import { PLUGIN_ID_RE } from "./plugin-installer-stage.ts";
import {
  getPropertyNameText,
  hasEscapedUsedBinding,
  hasModifier,
  indexTopLevelBindings,
  type ScanState,
  scanMutationsAndCjsExports,
  unwrapExpr,
} from "./plugin-static-ast.ts";

export type StaticModuleIdResult =
  | { kind: "not-plugin" }
  | { kind: "id"; id: string }
  | { kind: "dynamic" };

const MAX_STATIC_SCAN_BYTES = 2 * 1024 * 1024;

function getScriptKind(filePath: string): ts.ScriptKind {
  switch (extname(filePath).toLowerCase()) {
    case ".tsx":
      return ts.ScriptKind.TSX;
    case ".jsx":
      return ts.ScriptKind.JSX;
    case ".ts":
    case ".mts":
    case ".cts":
      return ts.ScriptKind.TS;
    default:
      return ts.ScriptKind.JS;
  }
}

function recordSafeBindingUse(ident: ts.Identifier, state: ScanState): void {
  state.usedBindings.add(ident.text);
  state.safeBindingRefNodes.add(ident);
}

function isPureStaticInitializer(expr: ts.Expression): boolean {
  const e = unwrapExpr(expr);
  if (
    ts.isStringLiteral(e) ||
    ts.isNoSubstitutionTemplateLiteral(e) ||
    ts.isNumericLiteral(e) ||
    e.kind === ts.SyntaxKind.TrueKeyword ||
    e.kind === ts.SyntaxKind.FalseKeyword ||
    e.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(e) && e.text === "undefined") ||
    ts.isFunctionExpression(e) ||
    ts.isArrowFunction(e)
  ) {
    return true;
  }
  if (
    ts.isPrefixUnaryExpression(e) &&
    (e.operator === ts.SyntaxKind.PlusToken ||
      e.operator === ts.SyntaxKind.MinusToken ||
      e.operator === ts.SyntaxKind.ExclamationToken ||
      e.operator === ts.SyntaxKind.TildeToken)
  ) {
    return isPureStaticInitializer(e.operand);
  }
  if (ts.isArrayLiteralExpression(e)) {
    return e.elements.every(
      (el) =>
        !ts.isSpreadElement(el) && (ts.isOmittedExpression(el) || isPureStaticInitializer(el)),
    );
  }
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.every((prop) => {
      if (ts.isSpreadAssignment(prop)) return false;
      if (prop.name && ts.isComputedPropertyName(prop.name)) return false;
      if (getPropertyNameText(prop.name) === "__proto__") return false;
      if (ts.isMethodDeclaration(prop)) return true;
      if (ts.isPropertyAssignment(prop)) return isPureStaticInitializer(prop.initializer);
      return false;
    });
  }
  return false;
}

function mergeDualCandidates(
  manifestResult: StaticModuleIdResult | null,
  defaultResult: StaticModuleIdResult | null,
  hasManifestMutation: boolean,
): StaticModuleIdResult {
  if (manifestResult && defaultResult) {
    if (
      manifestResult.kind === "id" &&
      defaultResult.kind === "id" &&
      manifestResult.id === defaultResult.id
    ) {
      return manifestResult;
    }
    return { kind: "dynamic" };
  }
  return (
    manifestResult ??
    defaultResult ??
    (hasManifestMutation ? { kind: "dynamic" } : { kind: "not-plugin" })
  );
}

function resolveStaticStringExpr(
  expr: ts.Expression,
  state: ScanState,
  visited: Set<string>,
): string | null {
  const e = unwrapExpr(expr);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isIdentifier(e)) {
    if (visited.has(e.text) || state.mutatedNames.has(e.text)) return null;
    const binding = state.bindings.get(e.text);
    if (binding?.kind !== "var") return null;
    const nextVisited = new Set(visited);
    nextVisited.add(e.text);
    return resolveStaticStringExpr(binding.init, state, nextVisited);
  }
  return null;
}

function inspectManifestExpr(
  expr: ts.Expression,
  state: ScanState,
  visited: Set<string>,
): StaticModuleIdResult {
  if (state.hasIdMutation || state.hasManifestMutation) return { kind: "dynamic" };
  const e = unwrapExpr(expr);
  if (ts.isIdentifier(e)) {
    if (visited.has(e.text) || state.mutatedNames.has(e.text)) return { kind: "dynamic" };
    const binding = state.bindings.get(e.text);
    if (binding?.kind !== "var") return { kind: "dynamic" };
    recordSafeBindingUse(e, state);
    const nextVisited = new Set(visited);
    nextVisited.add(e.text);
    return inspectManifestExpr(binding.init, state, nextVisited);
  }
  if (!ts.isObjectLiteralExpression(e)) return { kind: "dynamic" };

  let lastId: string | null = null;
  for (const prop of e.properties) {
    if (ts.isSpreadAssignment(prop)) return { kind: "dynamic" };
    if (prop.name && ts.isComputedPropertyName(prop.name)) return { kind: "dynamic" };
    const key = getPropertyNameText(prop.name);
    if (key === "__proto__") return { kind: "dynamic" };
    if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
      if (key === "id") return { kind: "dynamic" };
      continue;
    }
    if (key !== "id") continue;
    const targetExpr = ts.isShorthandPropertyAssignment(prop)
      ? prop.name
      : ts.isPropertyAssignment(prop)
        ? prop.initializer
        : null;
    if (!targetExpr) return { kind: "dynamic" };
    const resolved = resolveStaticStringExpr(targetExpr, state, new Set());
    if (!resolved || !PLUGIN_ID_RE.test(resolved)) return { kind: "dynamic" };
    lastId = resolved;
  }
  return lastId ? { kind: "id", id: lastId } : { kind: "dynamic" };
}

function inspectPluginObject(
  obj: ts.ObjectLiteralExpression,
  state: ScanState,
  visited: Set<string>,
): StaticModuleIdResult {
  let manifestResult: StaticModuleIdResult | null = null;
  let defaultResult: StaticModuleIdResult | null = null;
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) return { kind: "dynamic" };
    if (prop.name && ts.isComputedPropertyName(prop.name)) return { kind: "dynamic" };
    const key = getPropertyNameText(prop.name);
    if (key === "__proto__") return { kind: "dynamic" };
    if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
      if (key === "manifest" || key === "default") return { kind: "dynamic" };
      continue;
    }
    if (key === "manifest") {
      const targetExpr = ts.isShorthandPropertyAssignment(prop)
        ? prop.name
        : ts.isPropertyAssignment(prop)
          ? prop.initializer
          : null;
      manifestResult = targetExpr
        ? inspectManifestExpr(targetExpr, state, new Set())
        : { kind: "dynamic" };
    } else if (key === "default") {
      const targetExpr = ts.isShorthandPropertyAssignment(prop)
        ? prop.name
        : ts.isPropertyAssignment(prop)
          ? prop.initializer
          : null;
      defaultResult = targetExpr
        ? inspectExportExpr(targetExpr, state, new Set(visited))
        : { kind: "dynamic" };
    }
  }
  return mergeDualCandidates(manifestResult, defaultResult, state.hasManifestMutation);
}

function inspectClassNode(
  cls: ts.ClassLikeDeclaration,
  state: ScanState,
  visited: Set<string>,
): StaticModuleIdResult {
  if (cls.heritageClauses?.some((c) => c.token === ts.SyntaxKind.ExtendsKeyword)) {
    return { kind: "dynamic" };
  }
  let manifestResult: StaticModuleIdResult | null = null;
  let defaultResult: StaticModuleIdResult | null = null;
  for (const member of cls.members) {
    if (ts.isClassStaticBlockDeclaration(member)) return { kind: "dynamic" };
    if (!hasModifier(member, ts.SyntaxKind.StaticKeyword)) continue;
    if (member.name && ts.isComputedPropertyName(member.name)) return { kind: "dynamic" };
    const key = getPropertyNameText(member.name);
    if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
      if (key === "manifest" || key === "default") return { kind: "dynamic" };
      continue;
    }
    if (ts.isPropertyDeclaration(member)) {
      if (key === "manifest") {
        manifestResult = member.initializer
          ? inspectManifestExpr(member.initializer, state, new Set())
          : { kind: "dynamic" };
      } else if (key === "default") {
        defaultResult = member.initializer
          ? inspectExportExpr(member.initializer, state, new Set(visited))
          : { kind: "dynamic" };
      } else if (member.initializer && !isPureStaticInitializer(member.initializer)) {
        return { kind: "dynamic" };
      }
    }
  }
  return mergeDualCandidates(manifestResult, defaultResult, state.hasManifestMutation);
}

function inspectExportExpr(
  expr: ts.Expression,
  state: ScanState,
  visited: Set<string> = new Set(),
): StaticModuleIdResult {
  const e = unwrapExpr(expr);
  if (
    ts.isStringLiteral(e) ||
    ts.isNoSubstitutionTemplateLiteral(e) ||
    ts.isNumericLiteral(e) ||
    e.kind === ts.SyntaxKind.TrueKeyword ||
    e.kind === ts.SyntaxKind.FalseKeyword ||
    e.kind === ts.SyntaxKind.NullKeyword
  ) {
    return { kind: "not-plugin" };
  }
  if (ts.isFunctionExpression(e) || ts.isArrowFunction(e)) {
    return state.hasManifestMutation ? { kind: "dynamic" } : { kind: "not-plugin" };
  }
  if (ts.isClassExpression(e)) return inspectClassNode(e, state, visited);
  if (ts.isObjectLiteralExpression(e)) return inspectPluginObject(e, state, visited);
  if (ts.isIdentifier(e)) {
    if (visited.has(e.text) || state.mutatedNames.has(e.text)) return { kind: "dynamic" };
    const binding = state.bindings.get(e.text);
    if (!binding || binding.kind === "ambiguous") return { kind: "dynamic" };
    recordSafeBindingUse(e, state);
    if (binding.kind === "function") {
      return state.hasManifestMutation ? { kind: "dynamic" } : { kind: "not-plugin" };
    }
    const nextVisited = new Set(visited);
    nextVisited.add(e.text);
    if (binding.kind === "class") return inspectClassNode(binding.node, state, nextVisited);
    return inspectExportExpr(binding.init, state, nextVisited);
  }
  return { kind: "dynamic" };
}

/**
 * Statically analyzes JS/TS module exports using the TypeScript AST parser to extract
 * `manifest.id` WITHOUT executing any module code. Only a provably sound static subset
 * resolves to `{ kind: "id" }` or `{ kind: "not-plugin" }`; all ambiguous, mutated,
 * escaped, or dynamic forms fail closed to `{ kind: "dynamic" }`.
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

  const sourceFile = ts.createSourceFile(
    entryPath,
    source,
    ts.ScriptTarget.Latest,
    true,
    getScriptKind(entryPath),
  );
  const parseDiagnostics = (sourceFile as unknown as { parseDiagnostics?: readonly unknown[] })
    .parseDiagnostics;
  if (parseDiagnostics && parseDiagnostics.length > 0) return { kind: "dynamic" };

  const state: ScanState = {
    bindings: indexTopLevelBindings(sourceFile),
    mutatedNames: new Set(),
    hasIdMutation: false,
    hasManifestMutation: false,
    hasDynamicExport: false,
    topLevelCjsExports: [],
    safeCjsIdentNodes: new Set(),
    usedBindings: new Set(),
    safeBindingRefNodes: new Set(),
  };
  scanMutationsAndCjsExports(sourceFile, state);
  if (state.hasDynamicExport) return { kind: "dynamic" };

  const results: StaticModuleIdResult[] = [];
  for (const stmt of sourceFile.statements) {
    if (ts.isExportAssignment(stmt)) {
      results.push(inspectExportExpr(stmt.expression, state));
    } else if (
      ts.isFunctionDeclaration(stmt) &&
      hasModifier(stmt, ts.SyntaxKind.ExportKeyword) &&
      hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
    ) {
      if (stmt.name) recordSafeBindingUse(stmt.name, state);
      results.push(state.hasManifestMutation ? { kind: "dynamic" } : { kind: "not-plugin" });
    } else if (
      ts.isClassDeclaration(stmt) &&
      hasModifier(stmt, ts.SyntaxKind.ExportKeyword) &&
      hasModifier(stmt, ts.SyntaxKind.DefaultKeyword)
    ) {
      if (stmt.name) recordSafeBindingUse(stmt.name, state);
      results.push(inspectClassNode(stmt, state, new Set()));
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause) {
      if (ts.isNamespaceExport(stmt.exportClause)) {
        if (stmt.exportClause.name.text === "default") results.push({ kind: "dynamic" });
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          if (spec.name.text !== "default") continue;
          if (stmt.moduleSpecifier) {
            results.push({ kind: "dynamic" });
          } else {
            const localIdent = spec.propertyName ?? spec.name;
            results.push(
              ts.isIdentifier(localIdent)
                ? inspectExportExpr(localIdent, state)
                : { kind: "dynamic" },
            );
          }
        }
      }
    }
  }
  for (const cjsExpr of state.topLevelCjsExports) {
    results.push(inspectExportExpr(cjsExpr, state));
  }

  if (hasEscapedUsedBinding(sourceFile, state)) return { kind: "dynamic" };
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
