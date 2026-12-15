import { type ComponentPropsWithoutRef, useEffect, useState } from "react";
import { parseWorkspacePathTarget, type WorkspacePathTarget } from "./workspacePaths.ts";

const BINARY_PREVIEW_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "ico",
  "avif",
  "pdf",
]);

function isBinaryPreviewFilePath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase();
  return Boolean(ext && BINARY_PREVIEW_EXTENSIONS.has(ext));
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parentWorkspaceDirectoryPath(path: string): string {
  const normalized = path
    .trim()
    .replaceAll("\\", "/")
    .replace(/^\/+|\/+$/g, "");
  const slashIndex = normalized.lastIndexOf("/");
  return slashIndex === -1 ? "" : normalized.slice(0, slashIndex);
}

function normalizeJoinedWorkspacePath(basePath: string, hrefPath: string): string | null {
  const segments: string[] = [];
  const combined = basePath ? `${basePath}/${hrefPath}` : hrefPath;

  for (const segment of combined.replaceAll("\\", "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  return segments.length > 0 ? segments.join("/") : null;
}

function isRelativeMarkdownPath(path: string): boolean {
  return Boolean(path) && !/^(?:[a-z][a-z0-9+.-]*:|#|\/)/i.test(path);
}

function splitMarkdownHrefLocation(href: string): { path: string; location: string } | null {
  const match = /^(.*?)(:[1-9][0-9]*(?::[1-9][0-9]*)?)?$/.exec(href);
  if (!match) return null;
  const path = match[1] ?? "";
  if (!path) return null;
  return { path, location: match[2] ?? "" };
}

export function resolveMarkdownRelativeHref(href: string, basePath: string): string {
  const trimmed = href.trim();
  const parsed = splitMarkdownHrefLocation(trimmed);
  if (!parsed) return href;
  if (!isRelativeMarkdownPath(parsed.path)) return href;

  const baseDirectory = parentWorkspaceDirectoryPath(basePath);
  const resolvedPath = normalizeJoinedWorkspacePath(baseDirectory, parsed.path);
  return resolvedPath ? `${resolvedPath}${parsed.location}` : href;
}

export function markdownWorkspaceFilePath(
  src: string,
  options: { workspacePath?: string; relativeLinkBasePath?: string },
): string | null {
  const trimmed = src.trim();
  if (!trimmed || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(trimmed)) return null;
  const path = safeDecodeURIComponent(trimmed.replace(/[?#].*$/, ""));
  if (!path) return null;
  if (path.startsWith("/")) {
    const root = options.workspacePath?.trim().replace(/\/+$/, "");
    const relative = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
    return normalizeJoinedWorkspacePath("", relative);
  }
  const baseDirectory = options.relativeLinkBasePath
    ? parentWorkspaceDirectoryPath(options.relativeLinkBasePath)
    : "";
  return normalizeJoinedWorkspacePath(baseDirectory, path);
}

export function markdownLinkTarget(
  href: string,
  options: { workspacePath?: string; relativeLinkBasePath?: string },
): WorkspacePathTarget | null {
  const targetHref = options.relativeLinkBasePath
    ? resolveMarkdownRelativeHref(href, options.relativeLinkBasePath)
    : href;
  const target = parseWorkspacePathTarget(targetHref, options.workspacePath);
  if (target || !options.workspacePath) return target;
  const path = markdownWorkspaceFilePath(href, options);
  return path && isBinaryPreviewFilePath(path) ? { path, label: path } : null;
}

const DANGEROUS_SCHEME_RE = /^\s*(?:javascript|vbscript|data):/i;

interface HastNodeLike {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNodeLike[];
}

function visitHastElements(node: HastNodeLike): void {
  if (node.type === "element" && node.tagName === "a") {
    const href = node.properties?.href;
    if (
      typeof href === "string" &&
      !DANGEROUS_SCHEME_RE.test(href) &&
      !href.includes("/") &&
      parseWorkspacePathTarget(href, "/")
    ) {
      node.properties = { ...node.properties, href: `./${href}` };
    }
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      visitHastElements(child);
    }
  }
}

/**
 * Root-level `file:line` hrefs (e.g. `README.md:12`) have no `/` before `:`,
 * so `rehype-sanitize` treats the filename as an unknown URL protocol and strips `href`.
 * Prefixing `./` before sanitization preserves the relative workspace link safely.
 */
export function rehypePreserveWorkspaceLineLinks() {
  return (tree: HastNodeLike) => {
    visitHastElements(tree);
  };
}

export function WorkspaceImage({
  path,
  fetchFile,
  alt = "",
  ...props
}: ComponentPropsWithoutRef<"img"> & {
  path: string;
  fetchFile: (path: string) => Promise<Blob>;
}) {
  const [objectURL, setObjectURL] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let nextURL: string | null = null;
    setObjectURL(null);
    fetchFile(path)
      .then((blob) => {
        if (cancelled) return;
        nextURL = URL.createObjectURL(blob);
        setObjectURL(nextURL);
      })
      .catch(() => {
        // Leave the image empty so the browser shows alt text.
      });
    return () => {
      cancelled = true;
      if (nextURL) {
        URL.revokeObjectURL(nextURL);
      }
    };
  }, [fetchFile, path]);

  return <img {...props} alt={alt} src={objectURL ?? undefined} data-workspace-path={path} />;
}
