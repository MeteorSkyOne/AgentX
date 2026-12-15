type MicromarkCode = number | null;
type MicromarkState = (code: MicromarkCode) => MicromarkState | undefined;

interface MicromarkToken {
  type: string;
}

interface MicromarkEffects {
  enter(type: string): MicromarkToken;
  exit(type: string): MicromarkToken;
  consume(code: MicromarkCode): void;
}

type MicromarkTokenizer = (
  effects: MicromarkEffects,
  ok: MicromarkState,
  nok: MicromarkState,
) => MicromarkState;

interface MicromarkExtension {
  text?: Record<number, { name: string; tokenize: MicromarkTokenizer }>;
}

interface FromMarkdownContext {
  enter(node: Record<string, unknown>, token: MicromarkToken): void;
  exit(token: MicromarkToken): void;
  buffer(): void;
  resume(): void;
  sliceSerialize(token: MicromarkToken): string;
  stack: Array<Record<string, unknown>>;
}

interface FromMarkdownExtension {
  enter?: Record<string, (this: FromMarkdownContext, token: MicromarkToken) => void>;
  exit?: Record<string, (this: FromMarkdownContext, token: MicromarkToken) => void>;
}

interface UnifiedProcessorThis {
  data(): object;
}

function isLineEnding(code: MicromarkCode): boolean {
  return code === -5 || code === -4 || code === -3;
}

const tokenize: MicromarkTokenizer = (effects, ok, nok) => {
  let closing = 41;
  let type: "latexMathInline" | "latexMathDisplay" = "latexMathInline";

  const start: MicromarkState = (code) => {
    effects.enter("latexMathInline");
    effects.enter("latexMathData");
    effects.consume(code);
    return opener;
  };

  const opener: MicromarkState = (code) => {
    if (code !== 40 && code !== 91) return nok(code);
    closing = code === 40 ? 41 : 93;
    type = code === 40 ? "latexMathInline" : "latexMathDisplay";
    effects.consume(code);
    return body;
  };

  const body: MicromarkState = (code) => {
    if (code === null) return nok(code);
    if (isLineEnding(code)) {
      effects.exit("latexMathData");
      effects.enter("lineEnding");
      effects.consume(code);
      effects.exit("lineEnding");
      return afterLineEnding;
    }
    effects.consume(code);
    return code === 92 ? escaped : body;
  };

  const afterLineEnding: MicromarkState = (code) => {
    effects.enter("latexMathData");
    return body(code);
  };

  const escaped: MicromarkState = (code) => {
    if (code === null) return nok(code);
    if (isLineEnding(code)) return body(code);
    effects.consume(code);
    if (code !== closing) return body;
    effects.exit("latexMathData");
    const token = effects.exit("latexMathInline");
    token.type = type;
    return ok;
  };

  return start;
};

const syntax: MicromarkExtension = { text: { 92: { name: "latexMath", tokenize } } };

function finishMath(this: FromMarkdownContext, token: MicromarkToken): void {
  this.resume();
  const node = this.stack[this.stack.length - 1];
  if (node?.type !== "inlineMath") return;
  const value = this.sliceSerialize(token).slice(2, -2);
  node.value = value;
  node.data = {
    hName: "code",
    hProperties: {
      className: [
        "language-math",
        token.type === "latexMathDisplay" ? "math-display" : "math-inline",
      ],
    },
    hChildren: [{ type: "text", value }],
  };
  this.exit(token);
}

const fromMarkdown: FromMarkdownExtension = {
  enter: {
    latexMathInline(token) {
      this.enter({ type: "inlineMath", value: "" }, token);
      this.buffer();
    },
    latexMathDisplay(token) {
      this.enter({ type: "inlineMath", value: "" }, token);
      this.buffer();
    },
  },
  exit: {
    latexMathInline: finishMath,
    latexMathDisplay: finishMath,
  },
};

export function remarkLatexMath(this: UnifiedProcessorThis): void {
  const data = this.data() as {
    micromarkExtensions?: MicromarkExtension[];
    fromMarkdownExtensions?: FromMarkdownExtension[];
  };
  if (!data.micromarkExtensions) data.micromarkExtensions = [];
  if (!data.fromMarkdownExtensions) data.fromMarkdownExtensions = [];
  data.micromarkExtensions.push(syntax);
  data.fromMarkdownExtensions.push(fromMarkdown);
}
