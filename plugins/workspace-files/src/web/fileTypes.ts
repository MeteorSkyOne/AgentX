import type { editor } from "monaco-editor";
import { monacoLanguageForPath } from "./monacoSetup.ts";

export function isMarkdownFilePath(path: string): boolean {
  const fileName = path.trim().split(/[\\/]/).pop()?.toLowerCase() ?? "";
  return (
    fileName.endsWith(".md") ||
    fileName.endsWith(".markdown") ||
    fileName.endsWith(".mdx") ||
    monacoLanguageForPath(path) === "markdown"
  );
}

export function isPdfFilePath(path: string): boolean {
  const fileName = path.trim().split(/[\\/]/).pop()?.toLowerCase() ?? "";
  return fileName.endsWith(".pdf");
}

const IMAGE_EXTENSIONS = new Set([
  "avif",
  "bmp",
  "gif",
  "ico",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "webp",
]);

export function isImageFilePath(path: string): boolean {
  const fileName = path.trim().split(/[\\/]/).pop()?.toLowerCase() ?? "";
  const ext = fileName.includes(".") ? (fileName.split(".").pop() ?? "") : "";
  return IMAGE_EXTENSIONS.has(ext);
}

export function isBinaryPreviewFilePath(path: string): boolean {
  return isPdfFilePath(path) || isImageFilePath(path);
}

export function workspaceEditorCopyText(
  editorInstance: editor.ICodeEditor,
  includeContent: boolean,
  filePath: string,
): string | null {
  const model = editorInstance.getModel();
  const selections = editorInstance.getSelections();
  if (!model || !selections?.length) return null;

  return selections
    .map((selection) => {
      const start = selection.startLineNumber;
      const end =
        selection.endLineNumber > start && selection.endColumn === 1
          ? selection.endLineNumber - 1
          : selection.endLineNumber;
      const location = `${filePath}:${start === end ? start : `${start}-${end}`}`;
      if (!includeContent) return location;

      const content = selection.isEmpty()
        ? model.getLineContent(start)
        : model.getValueInRange(selection);
      const lines = content.split(/\r\n|\r|\n/).slice(0, end - start + 1);
      return `${location}\n${lines.map((line, idx) => `${start + idx}: ${line}`).join("\n")}`;
    })
    .join("\n");
}
