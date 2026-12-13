import ts from "typescript";

export interface ScopeLookup {
  isShadowed: (name: string) => boolean;
  isFreshLocalObject: (name: string) => boolean;
}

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

export function getMemberAccessPropName(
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

export function isPureStaticInitializer(expr: ts.Expression): boolean {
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

function isStrictIdentityOperator(kind: ts.SyntaxKind): boolean {
  return (
    kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
  );
}

function isComparisonOperator(kind: ts.SyntaxKind): boolean {
  return (
    isStrictIdentityOperator(kind) ||
    kind === ts.SyntaxKind.EqualsEqualsToken ||
    kind === ts.SyntaxKind.ExclamationEqualsToken ||
    kind === ts.SyntaxKind.LessThanToken ||
    kind === ts.SyntaxKind.LessThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanToken ||
    kind === ts.SyntaxKind.GreaterThanEqualsToken
  );
}

function isFreshObjectLiteral(expr: ts.Expression): boolean {
  const e = unwrapExpr(expr);
  if (!ts.isObjectLiteralExpression(e)) return false;
  return e.properties.every((prop) => {
    if (ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) return false;
    if (prop.name && getPropertyNameText(prop.name) === "__proto__") return false;
    return true;
  });
}

export function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
  }
}

export function collectHoistedVars(node: ts.Node, out: Set<string>): void {
  if (
    ts.isVariableDeclarationList(node) &&
    (node.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) === 0
  ) {
    for (const decl of node.declarations) collectBindingNames(decl.name, out);
  }
  if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
  ts.forEachChild(node, (child) => collectHoistedVars(child, out));
}

interface ScopeFrame {
  names: Set<string>;
  freshLocalObjects: Set<string>;
}

function makeFrame(): ScopeFrame {
  return { names: new Set(), freshLocalObjects: new Set() };
}

function collectNonFunctionFrame(node: ts.Node): ScopeFrame | null {
  if (ts.isBlock(node)) {
    const frame = makeFrame();
    for (const stmt of node.statements) {
      if (
        ts.isVariableStatement(stmt) &&
        (stmt.declarationList.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0
      ) {
        const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const decl of stmt.declarationList.declarations) {
          collectBindingNames(decl.name, frame.names);
          if (
            isConst &&
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            isFreshObjectLiteral(decl.initializer)
          ) {
            frame.freshLocalObjects.add(decl.name.text);
          }
        }
      } else if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) && stmt.name) {
        frame.names.add(stmt.name.text);
      }
    }
    return frame.names.size > 0 ? frame : null;
  }
  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer) &&
    (node.initializer.flags & (ts.NodeFlags.Const | ts.NodeFlags.Let)) !== 0
  ) {
    const frame = makeFrame();
    for (const decl of node.initializer.declarations) collectBindingNames(decl.name, frame.names);
    return frame;
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    const frame = makeFrame();
    collectBindingNames(node.variableDeclaration.name, frame.names);
    return frame;
  }
  return null;
}

export function walkWithLexicalScopes(
  sourceFile: ts.SourceFile,
  onNode: (node: ts.Node, lookup: ScopeLookup) => boolean,
): void {
  const scopes: ScopeFrame[] = [];
  const lookup: ScopeLookup = {
    isShadowed: (name) => scopes.some((s) => s.names.has(name)),
    isFreshLocalObject: (name) => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const frame = scopes[i];
        if (frame?.names.has(name)) return frame.freshLocalObjects.has(name);
      }
      return false;
    },
  };
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) {
      const fnNameFrame = ts.isFunctionExpression(node) && node.name ? makeFrame() : null;
      if (fnNameFrame && ts.isFunctionExpression(node) && node.name) {
        fnNameFrame.names.add(node.name.text);
        scopes.push(fnNameFrame);
      }
      const stop = onNode(node, lookup);
      if (!stop) {
        const paramFrame = makeFrame();
        const paramSet = new Set<ts.Node>(node.parameters);
        const bodyNode = "body" in node ? node.body : undefined;
        ts.forEachChild(node, (child) => {
          if (paramSet.has(child)) {
            const param = child as ts.ParameterDeclaration;
            scopes.push(paramFrame);
            ts.forEachChild(param, visit);
            collectBindingNames(param.name, paramFrame.names);
            scopes.pop();
          } else if (bodyNode && child === bodyNode) {
            const bodyVarFrame = makeFrame();
            collectHoistedVars(bodyNode, bodyVarFrame.names);
            scopes.push(paramFrame);
            if (bodyVarFrame.names.size > 0) scopes.push(bodyVarFrame);
            visit(bodyNode);
            if (bodyVarFrame.names.size > 0) scopes.pop();
            scopes.pop();
          } else {
            visit(child);
          }
        });
      }
      if (fnNameFrame) scopes.pop();
      return;
    }
    const frame = collectNonFunctionFrame(node);
    if (frame) scopes.push(frame);
    const stop = onNode(node, lookup);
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

export function isPureReadOnlyReference(
  ident: ts.Identifier,
  bindingRole?: "plugin" | "manifest" | "ambiguous",
): boolean {
  let cur: ts.Node = ident;
  const props: string[] = [];
  while (cur.parent) {
    const p = cur.parent;
    if (
      (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) &&
      p.expression === cur
    ) {
      const prop = getMemberAccessPropName(p);
      if (prop === null) return false;
      props.push(prop);
      cur = p;
      continue;
    }
    if (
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

  if (props.length === 0) {
    return (
      ts.isTypeOfExpression(parent) ||
      (ts.isBinaryExpression(parent) && isStrictIdentityOperator(parent.operatorToken.kind))
    );
  }
  const isReadOnlyConsumer =
    ts.isTypeOfExpression(parent) ||
    (ts.isBinaryExpression(parent) && isComparisonOperator(parent.operatorToken.kind));
  if (!isReadOnlyConsumer) return false;

  if (bindingRole === "plugin" && props.length === 2) {
    return props[0] === "manifest" && props[1] === "id";
  }
  if (bindingRole === "manifest" && props.length === 1) {
    return props[0] === "id";
  }
  return false;
}
