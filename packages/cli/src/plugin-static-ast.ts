import ts from "typescript";
import {
  getPropertyNameText,
  hasModifier,
  isPureReadOnlyReference,
  isValueReferenceIdentifier,
  unwrapExpr,
  walkWithLexicalScopes,
} from "./plugin-static-scope.ts";

export { getPropertyNameText, hasModifier, unwrapExpr };

export type TopLevelBinding =
  | { kind: "var"; init: ts.Expression }
  | { kind: "function"; node: ts.FunctionDeclaration }
  | { kind: "class"; node: ts.ClassDeclaration }
  | { kind: "ambiguous" };

export interface ScanState {
  bindings: Map<string, TopLevelBinding>;
  mutatedNames: Set<string>;
  hasIdMutation: boolean;
  hasManifestMutation: boolean;
  hasDynamicExport: boolean;
  topLevelCjsExports: ts.Expression[];
  safeCjsIdentNodes: Set<ts.Identifier>;
  usedBindings: Set<string>;
  safeBindingRefNodes: Set<ts.Identifier>;
}

function getMemberAccessPropName(
  node: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  const arg = unwrapExpr(node.argumentExpression);
  if (
    ts.isStringLiteral(arg) ||
    ts.isNoSubstitutionTemplateLiteral(arg) ||
    ts.isNumericLiteral(arg)
  ) {
    return arg.text;
  }
  return null;
}

function getModuleExportsRootIdent(expr: ts.Expression): ts.Identifier | null {
  const e = unwrapExpr(expr);
  if (!ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e)) return null;
  const base = unwrapExpr(e.expression);
  if (ts.isIdentifier(base) && base.text === "module" && getMemberAccessPropName(e) === "exports") {
    return base;
  }
  return null;
}

function getExportsObjRootIdent(expr: ts.Expression): ts.Identifier | null {
  const e = unwrapExpr(expr);
  if (ts.isIdentifier(e) && e.text === "exports") return e;
  return getModuleExportsRootIdent(e);
}

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function recordBindingName(
  name: ts.BindingName,
  bindings: Map<string, TopLevelBinding>,
  init?: ts.Expression,
): void {
  if (ts.isIdentifier(name)) {
    bindings.set(
      name.text,
      bindings.has(name.text) || !init ? { kind: "ambiguous" } : { kind: "var", init },
    );
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) recordBindingName(el.name, bindings);
  }
}

export function indexTopLevelBindings(sourceFile: ts.SourceFile): Map<string, TopLevelBinding> {
  const bindings = new Map<string, TopLevelBinding>();
  for (const stmt of sourceFile.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        recordBindingName(decl.name, bindings, decl.initializer);
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      bindings.set(
        stmt.name.text,
        bindings.has(stmt.name.text) ? { kind: "ambiguous" } : { kind: "function", node: stmt },
      );
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      bindings.set(
        stmt.name.text,
        bindings.has(stmt.name.text) ? { kind: "ambiguous" } : { kind: "class", node: stmt },
      );
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      if (stmt.importClause.name) bindings.set(stmt.importClause.name.text, { kind: "ambiguous" });
      const nb = stmt.importClause.namedBindings;
      if (nb) {
        if (ts.isNamespaceImport(nb)) bindings.set(nb.name.text, { kind: "ambiguous" });
        else for (const spec of nb.elements) bindings.set(spec.name.text, { kind: "ambiguous" });
      }
    }
  }
  return bindings;
}

function markWriteTarget(
  target: ts.Expression,
  state: ScanState,
  isShadowed: (name: string) => boolean,
  topLevelPlainAssignRight?: ts.Expression,
): void {
  const lhs = unwrapExpr(target);
  const modExpIdent = getModuleExportsRootIdent(lhs);
  if (modExpIdent && !isShadowed("module")) {
    if (topLevelPlainAssignRight) {
      state.safeCjsIdentNodes.add(modExpIdent);
      state.topLevelCjsExports.push(topLevelPlainAssignRight);
    } else {
      state.hasDynamicExport = true;
    }
    return;
  }
  if (ts.isPropertyAccessExpression(lhs) || ts.isElementAccessExpression(lhs)) {
    const base = unwrapExpr(lhs.expression);
    const prop = getMemberAccessPropName(lhs);
    if (
      ts.isIdentifier(base) &&
      base.text === "module" &&
      !isShadowed("module") &&
      (prop === null || prop === "exports")
    ) {
      state.hasDynamicExport = true;
      return;
    }
    const exportsRoot = getExportsObjRootIdent(base);
    if (exportsRoot && !isShadowed(exportsRoot.text)) {
      if (prop === "__esModule" && topLevelPlainAssignRight) {
        state.safeCjsIdentNodes.add(exportsRoot);
        return;
      }
      if (prop === "default" && topLevelPlainAssignRight) {
        state.safeCjsIdentNodes.add(exportsRoot);
        state.topLevelCjsExports.push(topLevelPlainAssignRight);
        return;
      }
      state.hasDynamicExport = true;
      return;
    }
    if (prop === "id") state.hasIdMutation = true;
    else if (prop === "manifest" || prop === "__proto__") state.hasManifestMutation = true;
    else if (prop === null) {
      state.hasIdMutation = true;
      state.hasManifestMutation = true;
    }
    return;
  }
  if (ts.isIdentifier(lhs)) {
    if (!isShadowed(lhs.text)) {
      state.mutatedNames.add(lhs.text);
      if (lhs.text === "exports" || lhs.text === "module") state.hasDynamicExport = true;
    }
    return;
  }
  if (ts.isObjectLiteralExpression(lhs)) {
    for (const prop of lhs.properties) {
      if (ts.isShorthandPropertyAssignment(prop) && !isShadowed(prop.name.text)) {
        state.mutatedNames.add(prop.name.text);
      } else if (ts.isPropertyAssignment(prop))
        markWriteTarget(prop.initializer, state, isShadowed);
      else if (ts.isSpreadAssignment(prop)) markWriteTarget(prop.expression, state, isShadowed);
    }
    return;
  }
  if (ts.isArrayLiteralExpression(lhs)) {
    for (const el of lhs.elements) {
      if (ts.isSpreadElement(el)) markWriteTarget(el.expression, state, isShadowed);
      else if (!ts.isOmittedExpression(el)) markWriteTarget(el, state, isShadowed);
    }
  }
}

function getReflectOrObjectMutatorName(callee: ts.Expression): string | null {
  const e = unwrapExpr(callee);
  if (!ts.isPropertyAccessExpression(e) && !ts.isElementAccessExpression(e)) return null;
  const base = unwrapExpr(e.expression);
  if (!ts.isIdentifier(base)) return null;
  const prop = getMemberAccessPropName(e);
  if (
    base.text === "Object" &&
    (prop === "assign" ||
      prop === "defineProperty" ||
      prop === "defineProperties" ||
      prop === "setPrototypeOf")
  ) {
    return `Object.${prop}`;
  }
  if (
    base.text === "Reflect" &&
    (prop === "set" ||
      prop === "defineProperty" ||
      prop === "deleteProperty" ||
      prop === "setPrototypeOf")
  ) {
    return `Reflect.${prop}`;
  }
  return null;
}

function getTsEsModuleDefinePropertyRoot(
  call: ts.CallExpression,
  isShadowed: (name: string) => boolean,
): ts.Identifier | null {
  const target = call.arguments[0];
  const propArg = call.arguments[1];
  if (!target || !propArg) return null;
  const exportsRoot = getExportsObjRootIdent(target);
  if (!exportsRoot || isShadowed(exportsRoot.text)) return null;
  const key = unwrapExpr(propArg);
  return (ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)) &&
    key.text === "__esModule"
    ? exportsRoot
    : null;
}

export function scanMutationsAndCjsExports(sourceFile: ts.SourceFile, state: ScanState): void {
  const topLevelExprStmts = new Set<ts.Expression>();
  for (const stmt of sourceFile.statements) {
    if (ts.isExpressionStatement(stmt)) topLevelExprStmts.add(unwrapExpr(stmt.expression));
  }

  walkWithLexicalScopes(sourceFile, (node, isShadowed) => {
    if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) {
      const isTopLevelPlain =
        topLevelExprStmts.has(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      markWriteTarget(node.left, state, isShadowed, isTopLevelPlain ? node.right : undefined);
    } else if (
      (ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer)
    ) {
      markWriteTarget(node.initializer, state, isShadowed);
    } else if (
      (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken ||
        node.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      markWriteTarget(node.operand, state, isShadowed);
    } else if (ts.isDeleteExpression(node)) {
      markWriteTarget(node.expression, state, isShadowed);
    } else if (ts.isCallExpression(node)) {
      const mutator = getReflectOrObjectMutatorName(node.expression);
      if (mutator) {
        const esModRoot =
          mutator === "Object.defineProperty"
            ? getTsEsModuleDefinePropertyRoot(node, isShadowed)
            : null;
        if (esModRoot) {
          state.safeCjsIdentNodes.add(esModRoot);
        } else {
          const target = node.arguments[0];
          const expRoot = target ? getExportsObjRootIdent(target) : null;
          if (expRoot && !isShadowed(expRoot.text)) {
            state.hasDynamicExport = true;
          } else if (
            !(
              mutator === "Object.assign" &&
              target &&
              ts.isObjectLiteralExpression(unwrapExpr(target))
            )
          ) {
            state.hasIdMutation = true;
            state.hasManifestMutation = true;
          }
        }
      }
    }
    return false;
  });

  walkWithLexicalScopes(sourceFile, (node, isShadowed) => {
    if (state.hasDynamicExport) return true;
    if (
      ts.isIdentifier(node) &&
      (node.text === "module" || node.text === "exports") &&
      !isShadowed(node.text) &&
      isValueReferenceIdentifier(node) &&
      !state.safeCjsIdentNodes.has(node)
    ) {
      state.hasDynamicExport = true;
      return true;
    }
    return false;
  });
}

export function hasEscapedUsedBinding(sourceFile: ts.SourceFile, state: ScanState): boolean {
  if (state.usedBindings.size === 0) return false;
  let escaped = false;
  walkWithLexicalScopes(sourceFile, (node, isShadowed) => {
    if (escaped) return true;
    if (
      ts.isIdentifier(node) &&
      state.usedBindings.has(node.text) &&
      !isShadowed(node.text) &&
      isValueReferenceIdentifier(node) &&
      !state.safeBindingRefNodes.has(node) &&
      !isPureReadOnlyReference(node)
    ) {
      escaped = true;
      return true;
    }
    return false;
  });
  return escaped;
}
