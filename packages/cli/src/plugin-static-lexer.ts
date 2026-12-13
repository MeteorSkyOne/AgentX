export type JsToken =
  | { kind: "ident"; value: string; line: number }
  | { kind: "string"; value: string; line: number }
  | { kind: "template-expr"; line: number }
  | { kind: "number"; value: string; line: number }
  | { kind: "regex"; line: number }
  | { kind: "punct"; value: string; line: number };

export interface TopLevelBinding {
  kind: "var" | "function" | "class" | "ambiguous";
  exprIdx?: number;
}

export interface BindingIndex {
  bindings: Map<string, TopLevelBinding>;
  mutated: Set<string>;
  hasManifestAssignment: boolean;
  hasIdOrManifestMutation: boolean;
}

const REGEX_PRECEDING_KEYWORDS = new Set(
  "return throw case typeof void delete in of new yield await export default else do".split(" "),
);

const CONTINUATION_PUNCTS = new Set("& | ? : + - * / % . [ ( = < > ! ^ =>".split(" "));

function canStartRegex(prev: JsToken | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.kind === "punct") {
    return prev.value !== ")" && prev.value !== "]" && prev.value !== "++" && prev.value !== "--";
  }
  return false;
}

function countNewlines(source: string, from: number, to: number): number {
  let count = 0;
  for (let i = from; i < to; i++) {
    if (source[i] === "\n") count++;
  }
  return count;
}

function skipTemplateExpression(source: string, start: number): number {
  let depth = 1;
  let i = start;
  while (i < source.length && depth > 0) {
    const ch = source[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipQuoted(source, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i + 1 < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    i++;
  }
  return i;
}

function skipQuoted(source: string, start: number): number {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && source[i + 1] === "{") {
      i = skipTemplateExpression(source, i + 2);
      continue;
    }
    i++;
    if (ch === quote) break;
  }
  return i;
}

function readStringToken(
  source: string,
  start: number,
  line: number,
): { token: JsToken; next: number; newlines: number } {
  const quote = source[start];
  let i = start + 1;
  let value = "";
  let hasExpr = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\" && i + 1 < source.length) {
      const esc = source[i + 1];
      if (esc === "n") value += "\n";
      else if (esc === "r") value += "\r";
      else if (esc === "t") value += "\t";
      else value += esc;
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && source[i + 1] === "{") {
      hasExpr = true;
      i = skipTemplateExpression(source, i + 2);
      continue;
    }
    i++;
    if (ch === quote) break;
    value += ch;
  }
  return {
    token: hasExpr ? { kind: "template-expr", line } : { kind: "string", value, line },
    next: i,
    newlines: countNewlines(source, start, i),
  };
}

export function tokenizeJs(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  const shebangEnd = source.startsWith("#!") ? source.indexOf("\n") : -1;
  let i = source.startsWith("#!") ? (shebangEnd === -1 ? source.length : shebangEnd + 1) : 0;
  let line = source.startsWith("#!") && shebangEnd !== -1 ? 2 : 1;
  const len = source.length;

  while (i < len) {
    const ch = source[i] ?? "";
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i + 1 < len && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      line += countNewlines(source, start, Math.min(i, len));
      continue;
    }
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      i++;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          i++;
          while (i < len && /[a-z]/i.test(source[i] ?? "")) i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: "regex", line });
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const res = readStringToken(source, i, line);
      tokens.push(res.token);
      line += res.newlines;
      i = res.next;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_$]/.test(source[end] ?? "")) end++;
      tokens.push({ kind: "ident", value: source.slice(i, end), line });
      i = end;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[0-9a-zA-Z._]/.test(source[end] ?? "")) end++;
      tokens.push({ kind: "number", value: source.slice(i, end), line });
      i = end;
      continue;
    }
    if (ch === "." && source[i + 1] === "." && source[i + 2] === ".") {
      tokens.push({ kind: "punct", value: "...", line });
      i += 3;
      continue;
    }
    if (ch === "=" && source[i + 1] === ">") {
      tokens.push({ kind: "punct", value: "=>", line });
      i += 2;
      continue;
    }
    if ((ch === "+" && source[i + 1] === "+") || (ch === "-" && source[i + 1] === "-")) {
      tokens.push({ kind: "punct", value: source.slice(i, i + 2), line });
      i += 2;
      continue;
    }
    tokens.push({ kind: "punct", value: ch, line });
    i++;
  }
  return tokens;
}

export function findMatchingClose(tokens: readonly JsToken[], openIdx: number): number {
  const open = tokens[openIdx];
  if (open?.kind !== "punct") return -1;
  const closeChar = open.value === "{" ? "}" : open.value === "(" ? ")" : "]";
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t?.kind === "punct") {
      if (t.value === open.value) depth++;
      else if (t.value === closeChar) {
        depth--;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

export function isPunct(t: JsToken | undefined, value: string): boolean {
  return t?.kind === "punct" && t.value === value;
}

export function isIdent(t: JsToken | undefined, value?: string): boolean {
  return t?.kind === "ident" && (value === undefined || t.value === value);
}

/** True if `tokens[idx]` cleanly terminates an object property value (never allows `&&`, `||`, `+`, etc.). */
export function isPropertyValueTerminator(tokens: readonly JsToken[], idx: number): boolean {
  const t = tokens[idx];
  if (isPunct(t, ",") || isPunct(t, "}")) return true;
  if (isIdent(t, "as") && isIdent(tokens[idx + 1], "const")) {
    return isPunct(tokens[idx + 2], ",") || isPunct(tokens[idx + 2], "}");
  }
  return false;
}

/** True if `tokens[idx]` cleanly terminates an exported expression or binding initializer. */
export function isStatementTerminator(tokens: readonly JsToken[], idx: number): boolean {
  const t = tokens[idx];
  if (t === undefined || isPunct(t, ";") || isPunct(t, ",") || isPunct(t, "}") || isPunct(t, ")")) {
    return true;
  }
  if (isIdent(t, "as") && isIdent(tokens[idx + 1], "const")) {
    return isStatementTerminator(tokens, idx + 2);
  }
  const prev = tokens[idx - 1];
  if (prev && t.line > prev.line) {
    if (t.kind === "punct" && CONTINUATION_PUNCTS.has(t.value)) return false;
    if (isIdent(t, "in") || isIdent(t, "instanceof")) return false;
    return true;
  }
  return false;
}

export function skipObjectPropertyValue(
  tokens: readonly JsToken[],
  start: number,
  endBrace: number,
): number {
  let depth = 0;
  let i = start;
  while (i < endBrace) {
    const t = tokens[i];
    if (isPunct(t, "{") || isPunct(t, "(") || isPunct(t, "[")) depth++;
    else if (isPunct(t, "}") || isPunct(t, ")") || isPunct(t, "]")) depth--;
    else if (depth === 0 && isPunct(t, ",")) return i + 1;
    i++;
  }
  return endBrace;
}

export function isTsEsModuleMarker(tokens: readonly JsToken[], objIdx: number): boolean {
  const keyTok = tokens[objIdx + 6];
  return (
    isIdent(tokens[objIdx], "Object") &&
    isPunct(tokens[objIdx + 1], ".") &&
    isIdent(tokens[objIdx + 2], "defineProperty") &&
    isPunct(tokens[objIdx + 3], "(") &&
    isIdent(tokens[objIdx + 4], "exports") &&
    isPunct(tokens[objIdx + 5], ",") &&
    keyTok?.kind === "string" &&
    keyTok.value === "__esModule"
  );
}

export function indexTopLevelBindings(tokens: readonly JsToken[]): BindingIndex {
  const bindings = new Map<string, TopLevelBinding>();
  const mutated = new Set<string>();
  let hasManifestAssignment = false;
  let hasIdOrManifestMutation = false;
  let depth = 0;

  const record = (name: string, entry: TopLevelBinding) => {
    bindings.set(name, bindings.has(name) ? { kind: "ambiguous" } : entry);
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (isPunct(t, ".") && isIdent(tokens[i + 1], "manifest") && isPunct(tokens[i + 2], "=")) {
      hasManifestAssignment = true;
      hasIdOrManifestMutation = true;
    }
    if (isPunct(t, ".") && isIdent(tokens[i + 1], "id") && isPunct(tokens[i + 2], "=")) {
      hasIdOrManifestMutation = true;
    }
    if (isPunct(t, "[")) {
      const close = findMatchingClose(tokens, i);
      if (close !== -1 && isPunct(tokens[close + 1], "=")) {
        const inner = tokens[i + 1];
        if (close === i + 2 && inner?.kind === "string") {
          if (inner.value === "manifest") hasManifestAssignment = true;
          if (inner.value === "id" || inner.value === "manifest") hasIdOrManifestMutation = true;
        } else {
          // Dynamic bracket assignment `obj[key] = ...` can mutate `id` or `manifest`.
          hasIdOrManifestMutation = true;
        }
      }
    }

    if (t?.kind === "ident") {
      let k = i + 1;
      while (k < tokens.length) {
        if (isPunct(tokens[k], ".") && tokens[k + 1]?.kind === "ident") {
          k += 2;
        } else if (isPunct(tokens[k], "[")) {
          const close = findMatchingClose(tokens, k);
          if (close === -1) break;
          k = close + 1;
        } else {
          break;
        }
      }
      const isDirectDecl =
        k === i + 1 &&
        (isIdent(tokens[i - 1], "const") ||
          isIdent(tokens[i - 1], "let") ||
          isIdent(tokens[i - 1], "var"));
      if (isPunct(tokens[k], "=") && !isDirectDecl) {
        mutated.add(t.value);
      }
      if (
        ((t.value === "Object" &&
          isPunct(tokens[i + 1], ".") &&
          (isIdent(tokens[i + 2], "assign") || isIdent(tokens[i + 2], "defineProperty"))) ||
          (t.value === "Reflect" &&
            isPunct(tokens[i + 1], ".") &&
            isIdent(tokens[i + 2], "set"))) &&
        isPunct(tokens[i + 3], "(") &&
        !isTsEsModuleMarker(tokens, i)
      ) {
        hasIdOrManifestMutation = true;
        if (tokens[i + 4]?.kind === "ident") {
          mutated.add((tokens[i + 4] as { kind: "ident"; value: string }).value);
        }
      }
    }

    if (depth === 0) {
      if (isIdent(t, "const") || isIdent(t, "let") || isIdent(t, "var")) {
        const nameTok = tokens[i + 1];
        if (nameTok?.kind === "ident") {
          let j = i + 2;
          if (isPunct(tokens[j], ":")) {
            j++;
            let typeDepth = 0;
            while (j < tokens.length) {
              const tt = tokens[j];
              if (isPunct(tt, "{") || isPunct(tt, "(") || isPunct(tt, "[") || isPunct(tt, "<")) {
                typeDepth++;
              } else if (
                isPunct(tt, "}") ||
                isPunct(tt, ")") ||
                isPunct(tt, "]") ||
                isPunct(tt, ">")
              ) {
                typeDepth = Math.max(0, typeDepth - 1);
              } else if (typeDepth === 0 && (isPunct(tt, "=") || isPunct(tt, ";"))) {
                break;
              }
              j++;
            }
          }
          if (isPunct(tokens[j], "=")) {
            record(nameTok.value, { kind: "var", exprIdx: j + 1 });
          } else {
            record(nameTok.value, { kind: "ambiguous" });
          }
        }
      } else if (isIdent(t, "function") && tokens[i + 1]?.kind === "ident") {
        record((tokens[i + 1] as { kind: "ident"; value: string }).value, { kind: "function" });
      } else if (isIdent(t, "class") && tokens[i + 1]?.kind === "ident") {
        record((tokens[i + 1] as { kind: "ident"; value: string }).value, { kind: "class" });
      }
    }

    if (isPunct(t, "{") || isPunct(t, "(") || isPunct(t, "[")) depth++;
    else if (isPunct(t, "}") || isPunct(t, ")") || isPunct(t, "]")) depth = Math.max(0, depth - 1);
  }

  return { bindings, mutated, hasManifestAssignment, hasIdOrManifestMutation };
}
