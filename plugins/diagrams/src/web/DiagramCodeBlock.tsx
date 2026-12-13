import { useEffect, useMemo, useState } from "react";
import type { DiagramFormat } from "../schema.ts";
import { createDiagramsClient } from "./client.ts";
import { DiagramPreview } from "./DiagramPreview.tsx";

const CACHE_MAX_ENTRIES = 128;
const CACHE_TTL_MS = 10 * 60 * 1000;

interface CachedSvg {
  svg: string;
  expiresAt: number;
}

const blockSvgCache = new Map<string, CachedSvg>();
let blockSvgCacheToken: string | null = null;

export function clearDiagramCodeBlockCache(): void {
  blockSvgCache.clear();
  blockSvgCacheToken = null;
}

function syncCacheAuthScope(token: string | null): void {
  if (blockSvgCacheToken !== token) {
    blockSvgCache.clear();
    blockSvgCacheToken = token;
  }
}

function readCachedSvg(key: string): string | null {
  const hit = blockSvgCache.get(key);
  if (!hit) return null;
  if (Date.now() >= hit.expiresAt) {
    blockSvgCache.delete(key);
    return null;
  }
  blockSvgCache.delete(key);
  blockSvgCache.set(key, hit);
  return hit.svg;
}

function writeCachedSvg(key: string, svg: string): void {
  blockSvgCache.delete(key);
  blockSvgCache.set(key, { svg, expiresAt: Date.now() + CACHE_TTL_MS });
  while (blockSvgCache.size > CACHE_MAX_ENTRIES) {
    const oldest = blockSvgCache.keys().next().value;
    if (oldest === undefined) break;
    blockSvgCache.delete(oldest);
  }
}

export interface DiagramCodeBlockProps {
  language?: string;
  source?: string;
  token?: string | null;
  projectId?: string | null;
}

export function DiagramCodeBlock({
  language = "mermaid",
  source = "",
  token = null,
  projectId = null,
}: DiagramCodeBlockProps) {
  const format: DiagramFormat = language.toLowerCase() === "d2" ? "d2" : "mermaid";
  const client = useMemo(() => createDiagramsClient(() => token), [token]);
  const [svg, setSvg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const trimmed = source.trim();
    if (!trimmed) {
      setSvg(null);
      setError("Diagram source is required");
      setLoading(false);
      return;
    }
    syncCacheAuthScope(token);
    if (!token) {
      setSvg(null);
      setError("Sign in to render diagrams");
      setLoading(false);
      return;
    }

    const cacheKey = `${format}\0${source}`;
    const cached = readCachedSvg(cacheKey);
    if (cached) {
      setSvg(cached);
      setError(null);
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);
    setSvg(null);

    void client
      .renderDiagram({ format, source, ...(projectId ? { projectId } : {}) }, controller.signal)
      .then((res) => {
        if (!active) return;
        writeCachedSvg(cacheKey, res.svg);
        setSvg(res.svg);
        setError(null);
      })
      .catch((err) => {
        if (!active || controller.signal.aborted) return;
        setSvg(null);
        setError(err instanceof Error ? err.message : `Failed to render ${format} diagram`);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [client, format, projectId, source, token]);

  return (
    <div data-testid={`chat-diagram-block-${format}`} style={{ margin: "4px 0" }}>
      <DiagramPreview
        format={format}
        source={source}
        svg={svg}
        loading={loading}
        error={error}
        testIdPrefix={`chat-diagram-${format}`}
      />
    </div>
  );
}
