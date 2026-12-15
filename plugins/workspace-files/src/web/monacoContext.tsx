import type { editor } from "monaco-editor";
import { type ComponentType, createContext, type ReactNode, useContext } from "react";

export interface MonacoEditorProps {
  height?: string | number;
  width?: string | number;
  language?: string;
  path?: string;
  value?: string;
  theme?: string;
  options?: editor.IStandaloneEditorConstructionOptions;
  onChange?: (value: string | undefined) => void;
  onMount?: (editor: unknown, monaco: unknown) => void;
  loading?: ReactNode;
}

export interface MonacoDiffEditorProps {
  height?: string | number;
  width?: string | number;
  language?: string;
  original?: string;
  modified?: string;
  originalModelPath?: string;
  modifiedModelPath?: string;
  keepCurrentOriginalModel?: boolean;
  keepCurrentModifiedModel?: boolean;
  theme?: string;
  options?: editor.IDiffEditorConstructionOptions;
  onMount?: (diffEditor: unknown, monaco: unknown) => void;
  loading?: ReactNode;
}

export interface MonacoTestOverrides {
  Editor?: ComponentType<MonacoEditorProps>;
  DiffEditor?: ComponentType<MonacoDiffEditorProps>;
}

const MonacoTestContext = createContext<MonacoTestOverrides | null>(null);

export function MonacoTestProvider({
  Editor,
  DiffEditor,
  children,
}: MonacoTestOverrides & { children: ReactNode }) {
  return (
    <MonacoTestContext.Provider value={{ Editor, DiffEditor }}>
      {children}
    </MonacoTestContext.Provider>
  );
}

export function useMonacoTestOverrides(): MonacoTestOverrides | null {
  return useContext(MonacoTestContext);
}
