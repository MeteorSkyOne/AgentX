declare module "*.css";

declare module "react-syntax-highlighter/dist/esm/prism-light" {
  import type { ComponentType, CSSProperties } from "react";

  export interface SyntaxHighlighterProps {
    language?: string;
    style?: Record<string, CSSProperties>;
    PreTag?: string;
    codeTagProps?: { style?: CSSProperties };
    customStyle?: CSSProperties;
    wrapLongLines?: boolean;
    children?: string;
  }

  const PrismLight: ComponentType<SyntaxHighlighterProps> & {
    registerLanguage?: (name: string, language: unknown) => void;
  };
  export default PrismLight;
}

declare module "react-syntax-highlighter/dist/esm/styles/prism/*" {
  import type { CSSProperties } from "react";

  const style: Record<string, CSSProperties>;
  export default style;
}

declare module "react-syntax-highlighter/dist/esm/languages/prism/*" {
  const grammar: unknown;
  export default grammar;
}
