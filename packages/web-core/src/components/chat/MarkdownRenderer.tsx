import { type ComponentProps, memo, type ReactNode, useEffect, useMemo } from "react";
import Markdown, { type Components, defaultUrlTransform, type UrlTransform } from "react-markdown";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { useSlotStore } from "../../stores/slotStore.ts";
import { emitWebAction } from "../../stores/webEventHub.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import {
  buildMentionLabels,
  displayMentionLabels,
  type MentionLabels,
  MentionLabelsContext,
  messageBodyClassName,
} from "./markdownHelpers.ts";
import { ensureKatexCss, hasMathSyntax } from "./markdownPlugins.ts";
import {
  markdownLinkTarget,
  markdownWorkspaceFilePath,
  rehypePreserveWorkspaceLineLinks,
  resolveMarkdownRelativeHref,
  WorkspaceImage,
} from "./markdownWorkspaceLinks.tsx";
import { remarkLatexMath } from "./remarkLatexMath.ts";
import {
  parseWorkspacePathTarget,
  splitWorkspacePathTargets,
  type WorkspacePathTarget,
} from "./workspacePaths.ts";

export {
  buildMentionLabels,
  displayMentionLabels,
  type MentionLabels,
  MentionLabelsContext,
  messageBodyClassName,
};

const MENTION_RE = /(@[A-Za-z0-9][A-Za-z0-9_-]*)/g;
const SINGLE_MENTION_RE = /^@[A-Za-z0-9][A-Za-z0-9_-]*$/;

interface RendererOptions {
  workspacePath?: string;
  workspaceId?: string;
  relativeLinkBasePath?: string;
  onOpenWorkspacePath?: (target: WorkspacePathTarget) => void;
  onFetchWorkspaceFile?: (path: string) => Promise<Blob>;
  mentionLabels?: MentionLabels;
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

function renderMentions(
  text: string,
  keyPrefix: string,
  mentionLabels?: MentionLabels,
): ReactNode[] {
  const parts = text.split(MENTION_RE);
  if (parts.length === 1) return [text];
  const seen = new Map<string, number>();
  return parts.map((part) => {
    if (SINGLE_MENTION_RE.test(part)) {
      const handle = part.slice(1);
      const count = (seen.get(handle) ?? 0) + 1;
      seen.set(handle, count);
      const label = mentionLabels?.[handle.toLowerCase()]?.trim();
      const display = label ? `@${label}` : `@${handle}`;
      return (
        <span
          key={`${keyPrefix}-mention-${handle}-${count}`}
          data-mention={handle}
          className="rounded bg-primary/10 px-1 py-0.5 font-medium text-primary"
          title={display === part ? undefined : part}
        >
          {display}
        </span>
      );
    }
    return part;
  });
}

function WorkspacePathButton({
  target,
  onOpen,
  className,
  children,
}: {
  target: WorkspacePathTarget;
  onOpen: (target: WorkspacePathTarget) => void;
  className?: string;
  children?: ReactNode;
}) {
  const location = target.lineNumber
    ? `:${target.lineNumber}${target.column ? `:${target.column}` : ""}`
    : "";
  return (
    <button
      type="button"
      className={[
        "inline max-w-full cursor-pointer rounded-sm border-0 bg-transparent p-0 text-left font-[inherit] text-primary underline decoration-primary/40 underline-offset-2 [overflow-wrap:anywhere] hover:text-primary/80 hover:decoration-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1",
        className,
      ]
        .filter(Boolean)
        .join(" ")}
      data-workspace-path={target.path}
      data-workspace-line={target.lineNumber}
      data-workspace-column={target.column}
      title={`Open ${target.path}${location}`}
      aria-label={`Open ${target.path}${location}`}
      onClick={() => onOpen(target)}
    >
      {children ?? target.label}
    </button>
  );
}

function renderInlineText(
  text: string,
  options: RendererOptions,
  openHandler: ((target: WorkspacePathTarget) => void) | undefined,
  keyPrefix: string,
): ReactNode[] {
  if (!options.workspacePath || !openHandler) {
    return renderMentions(text, keyPrefix, options.mentionLabels);
  }
  const seen = new Map<string, number>();
  return splitWorkspacePathTargets(text, options.workspacePath).flatMap((segment) => {
    if (typeof segment === "string") {
      const n = (seen.get("str") ?? 0) + 1;
      seen.set("str", n);
      return renderMentions(segment, `${keyPrefix}-${n}`, options.mentionLabels);
    }
    const count = (seen.get(segment.label) ?? 0) + 1;
    seen.set(segment.label, count);
    return (
      <WorkspacePathButton
        key={`${keyPrefix}-path-${segment.label}-${count}`}
        target={segment}
        onOpen={openHandler}
      />
    );
  });
}

function renderInlineChildren(
  children: ReactNode,
  options: RendererOptions,
  openHandler: ((target: WorkspacePathTarget) => void) | undefined,
  keyPrefix: string,
): ReactNode {
  if (typeof children === "string") {
    return renderInlineText(children, options, openHandler, keyPrefix);
  }
  if (Array.isArray(children)) {
    return children.map((child, i) =>
      typeof child === "string"
        ? renderInlineText(child, options, openHandler, `${keyPrefix}-${i}`)
        : child,
    );
  }
  return children;
}

function singleTextChild(children: ReactNode): string | null {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.length === 1 && typeof children[0] === "string") {
    return children[0];
  }
  return null;
}

function isMarkdownCodeBlock(className: string | undefined, children: ReactNode): boolean {
  if (/\blanguage-/.test(className ?? "")) return true;
  const text = singleTextChild(children);
  return Boolean(text?.includes("\n"));
}

function createComponents(options: RendererOptions): Components {
  const openHandler: ((target: WorkspacePathTarget) => void) | undefined =
    options.onOpenWorkspacePath ??
    (options.workspaceId
      ? (target) => {
          emitWebAction("workspace:openPath", {
            workspaceId: options.workspaceId ?? "",
            path: target.path,
            line: target.lineNumber,
            column: target.column,
          });
        }
      : undefined);

  return {
    img: ({ src, alt = "", node: _node, ...props }) => {
      const path =
        typeof src === "string" && options.onFetchWorkspaceFile
          ? markdownWorkspaceFilePath(src, options)
          : null;
      if (path && options.onFetchWorkspaceFile) {
        return (
          <WorkspaceImage
            {...props}
            alt={alt}
            path={path}
            fetchFile={options.onFetchWorkspaceFile}
          />
        );
      }
      return <img src={src} alt={alt} {...props} />;
    },
    pre: ({ children }) => <>{children}</>,
    code: ({ node: _node, ...props }) => {
      const isBlockCode = isMarkdownCodeBlock(props.className, props.children);
      const inlineText = !isBlockCode ? singleTextChild(props.children) : null;
      const target =
        inlineText && inlineText.trim() === inlineText && options.workspacePath
          ? parseWorkspacePathTarget(inlineText, options.workspacePath)
          : null;
      if (target && openHandler) {
        return (
          <WorkspacePathButton
            target={target}
            onOpen={openHandler}
            className="font-mono text-[0.875em]"
          >
            <code className={props.className}>{props.children}</code>
          </WorkspacePathButton>
        );
      }
      return (
        <CodeBlock
          block={isBlockCode}
          token={options.token}
          orgId={options.orgId}
          projectId={options.projectId}
          {...props}
        />
      );
    },
    a: ({ href, children, node: _node, ...props }) => {
      if (href && /^https?:\/\/|^mailto:|^tel:/i.test(href)) {
        return (
          <a href={href} target="_blank" rel="noopener noreferrer" {...props}>
            {children}
          </a>
        );
      }
      const target = href ? markdownLinkTarget(href, options) : null;
      if (target && openHandler) {
        return (
          <WorkspacePathButton target={target} onOpen={openHandler}>
            {children}
          </WorkspacePathButton>
        );
      }
      return <>{children}</>;
    },
    p: ({ children, node: _node, ...props }) => (
      <p {...props}>{renderInlineChildren(children, options, openHandler, "p")}</p>
    ),
    li: ({ children, node: _node, ...props }) => (
      <li {...props}>{renderInlineChildren(children, options, openHandler, "li")}</li>
    ),
    td: ({ children, node: _node, ...props }) => (
      <td {...props}>{renderInlineChildren(children, options, openHandler, "td")}</td>
    ),
    table: ({ children, className, node: _node, ...props }) => (
      <div className="min-w-0 w-full max-w-full overflow-x-auto">
        <table
          {...props}
          className={["table-fixed w-full max-w-full", className].filter(Boolean).join(" ")}
        >
          {children}
        </table>
      </div>
    ),
  };
}

const SANITIZE_SCHEMA: Parameters<typeof rehypeSanitize>[0] = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? [])],
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ["className", /^language-/, "math-inline", "math-display"],
    ],
    div: [...(defaultSchema.attributes?.div ?? []), ["className", "math", "math-display"]],
    span: [...(defaultSchema.attributes?.span ?? []), ["className", "math", "math-inline"]],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "mailto"],
    src: ["http", "https"],
  },
};

const REMARK_PLUGINS: NonNullable<ComponentProps<typeof Markdown>["remarkPlugins"]> = [
  remarkGfm,
  remarkMath,
  remarkLatexMath,
];

const REHYPE_PLUGINS: NonNullable<ComponentProps<typeof Markdown>["rehypePlugins"]> = [
  rehypeRaw,
  rehypePreserveWorkspaceLineLinks,
  [rehypeSanitize, SANITIZE_SCHEMA],
  rehypeKatex,
];

const DANGEROUS_URL_SCHEME_RE = /^\s*(?:javascript|vbscript|data):/i;

function createMarkdownUrlTransform(
  workspacePath?: string,
  relativeLinkBasePath?: string,
): UrlTransform {
  return (url, key, node) => {
    if (DANGEROUS_URL_SCHEME_RE.test(url)) return "";
    if (key === "href" && node.tagName === "a") {
      const candidate = relativeLinkBasePath
        ? resolveMarkdownRelativeHref(url, relativeLinkBasePath)
        : url;
      if (parseWorkspacePathTarget(candidate, workspacePath ?? "/")) return url;
      return defaultUrlTransform(url);
    }
    return defaultUrlTransform(url);
  };
}

export interface MarkdownRendererProps {
  text: string;
  workspacePath?: string;
  workspaceId?: string;
  relativeLinkBasePath?: string;
  onOpenWorkspacePath?: (target: WorkspacePathTarget) => void;
  onFetchWorkspaceFile?: (path: string) => Promise<Blob>;
  mentionLabels?: MentionLabels;
  token?: string | null;
  orgId?: string | null;
  projectId?: string | null;
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  text,
  workspacePath,
  workspaceId,
  relativeLinkBasePath,
  onOpenWorkspacePath,
  onFetchWorkspaceFile,
  mentionLabels,
  token = null,
  orgId = null,
  projectId = null,
}: MarkdownRendererProps) {
  const registeredFetcher = useSlotStore((s) => s.workspaceFileFetcher);
  const effectiveFetchWorkspaceFile = useMemo(
    () =>
      onFetchWorkspaceFile ??
      (workspaceId && registeredFetcher
        ? (filePath: string) => registeredFetcher(workspaceId, filePath)
        : undefined),
    [onFetchWorkspaceFile, workspaceId, registeredFetcher],
  );

  useEffect(() => {
    if (hasMathSyntax(text)) {
      ensureKatexCss();
    }
  }, [text]);

  const components = useMemo(
    () =>
      createComponents({
        workspacePath,
        workspaceId,
        relativeLinkBasePath,
        onOpenWorkspacePath,
        onFetchWorkspaceFile: effectiveFetchWorkspaceFile,
        mentionLabels,
        token,
        orgId,
        projectId,
      }),
    [
      workspacePath,
      workspaceId,
      relativeLinkBasePath,
      onOpenWorkspacePath,
      effectiveFetchWorkspaceFile,
      mentionLabels,
      token,
      orgId,
      projectId,
    ],
  );

  const urlTransform = useMemo(
    () => createMarkdownUrlTransform(workspacePath, relativeLinkBasePath),
    [workspacePath, relativeLinkBasePath],
  );

  return (
    <Markdown
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={REHYPE_PLUGINS}
      components={components}
      urlTransform={urlTransform}
    >
      {text}
    </Markdown>
  );
});
