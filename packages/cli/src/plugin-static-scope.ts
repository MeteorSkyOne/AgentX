import ts from "typescript";

export function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

export function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === kind));
}

export function getPropertyNameText(name: ts.PropertyName | undefined): string | null {
  if (!name) return null;
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  return null;
}

function isComparisonOperator(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsEqualsToken ||
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    kind === ts.SyntaxKind.LessThanToken ||
    kind === ts.SyntaxKind.LessThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanToken ||
    kind === ts.SyntaxKind.GreaterThanEqualsToken
  );
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
  }
}

function collectHoistedVars(node: ts.Node, out: Set<string>): void {
  if (
    ts.isVariableDeclarationList(node) &&
    (node.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0
  ) {
    for (const decl of node.declarations) collectBindingNames(decl.name, out);
  }
  if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
  ts.forEachChild(node, (child) => collectHoistedVars(child, out));
}

function collectInnerScopeDecls(node: ts.Node): Set<string> | null {
  if (ts.isFunctionLike(node)) {
    const names = new Set<string>();
    if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) && node.name) {
      names.add(node.name.text);
    }
    for (const param of node.parameters) collectBindingNames(param.name, names);
    if ("body" in node && node.body) collectHoistedVars(node.body, names);
    return names;
  }
  if (ts.isBlock(node)) {
    const names = new Set<string>();
    for (const stmt of node.statements) {
      if (
        ts.isVariableStatement(stmt) &&
        (stmt.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0
      ) {
        for (const decl of stmt.declarationList.declarations) collectBindingNames(decl.name, names);
      } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
        names.add(stmt.name.text);
      }
    }
    return names.size > 0 ? names : null;
  }
  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer) &&
    (node.initializer.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0
  ) {
    const names = new Set<string>();
    for (const decl of node.initializer.declarations) collectBindingNames(decl.name, names);
    return names;
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    const names = new Set<string>();
    collectBindingNames(node.variableDeclaration.name, names);
    return names;
  }
  return null;
}

export function walkWithLexicalScopes(
  sourceFile: ts.SourceFile,
  onNode: (node: ts.Node, isShadowed: (name: string) => boolean) => boolean,
): void {
  const scopes: Set<string>[] = [];
  const isShadowed = (name: string): boolean => scopes.some((s) => s.has(name));
  const visit = (node: ts.Node): void => {
    const frame = collectInnerScopeDecls(node);
    if (frame) scopes.push(frame);
    const stop = onNode(node, isShadowed);
    if (!stop) ts.forEachChild(node, visit);
    if (frame) scopes.pop();
  };
  ts.forEachChild(sourceFile, visit);
}

export function isValueReferenceIdentifier(ident: ts.Identifier): boolean {
  const parent = ident.parent;
  if (!parent) return false;
  if (
    (ts.isVariableDeclaration(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isParameter(parent) ||
      ts.isImportClause(parent) ||
      ts.isNamespaceImport(parent) ||
      ts.isNamespaceExport(parent) ||
      ts.isPropertyAccessExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isTypeParameterDeclaration(parent)) &&
    parent.name === ident
  ) {
    return false;
  }
  if (ts.isBindingElement(parent) && (parent.name === ident || parent.propertyName === ident)) {
    return false;
  }
  if (ts.isImportSpecifier(parent)) return false;
  if (ts.isLabeledStatement(parent) && parent.label === ident) return false;
  if (ts.isBreakOrContinueStatement(parent) && parent.label === ident) return false;
  if (ts.isTypeReferenceNode(parent) || ts.isQualifiedName(parent)) return false;
  if (ts.isExportSpecifier(parent)) {
    const decl = parent.parent.parent;
    if (decl.moduleSpecifier) return false;
    return (parent.propertyName ?? parent.name) === ident;
  }
  return true;
}

export function isPureReadOnlyReference(ident: ts.Identifier): boolean {
  let cur: ts.Node = ident;
  while (cur.parent) {
    const p = cur.parent;
    if (
      (ts.isPropertyAccessExpression(p) && p.expression === cur) ||
      ts.isParenthesizedExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isNonNullExpression(p)
    ) {
      cur = p;
      continue;
    }
    break;
  }
  const parent = cur.parent;
  if (!parent) return false;
  if (ts.isTypeOfExpression(parent)) return true;
  return ts.isBinaryExpression(parent) && isComparisonOperator(parent.operatorToken.kind);
}
