import { useLayoutStore } from "@agentx/web-core";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DiagramFormat } from "../schema.ts";
import type { DiagramsClient } from "./client.ts";
import { renderMermaidClient, shouldFallbackToClientMermaid } from "./mermaidClient.ts";

export function useDiagramPreview(params: {
  client: DiagramsClient;
  token: string | null;
  projectId: string | null;
  selectedId: string | null;
  format: DiagramFormat;
  source: string;
}) {
  const { client, token, projectId, selectedId, format, source } = params;
  const theme = useLayoutStore((s) => s.theme);
  const [svg, setSvg] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ownerKey = token && projectId ? `${token}\0${projectId}` : "";
  const ownerKeyRef = useRef(ownerKey);
  ownerKeyRef.current = ownerKey;

  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const renderNow = useCallback(
    async (targetFormat: DiagramFormat, targetSource: string) => {
      if (!token || !projectId) return;
      abortRef.current?.abort();
      if (!targetSource.trim()) {
        setSvg(null);
        setError("Diagram source is required");
        setLoading(false);
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      const expectedOwner = `${token}\0${projectId}`;
      const seq = ++seqRef.current;

      setLoading(true);
      setError(null);

      try {
        const res = await client.renderDiagram(
          { format: targetFormat, source: targetSource, projectId },
          controller.signal,
        );
        if (ownerKeyRef.current !== expectedOwner || seqRef.current !== seq) return;
        setSvg(res.svg);
        setError(null);
      } catch (err) {
        if (controller.signal.aborted) return;
        if (ownerKeyRef.current !== expectedOwner || seqRef.current !== seq) return;
        const serverMsg = err instanceof Error ? err.message : "Failed to render diagram";
        if (targetFormat === "mermaid" && shouldFallbackToClientMermaid(err)) {
          try {
            const clientSvg = await renderMermaidClient(targetSource, theme);
            if (
              controller.signal.aborted ||
              ownerKeyRef.current !== expectedOwner ||
              seqRef.current !== seq
            ) {
              return;
            }
            setSvg(clientSvg);
            setError(null);
            return;
          } catch {
            if (ownerKeyRef.current !== expectedOwner || seqRef.current !== seq) return;
          }
        }
        setSvg(null);
        setError(serverMsg);
      } finally {
        if (ownerKeyRef.current === expectedOwner && seqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [client, projectId, theme, token],
  );

  useEffect(() => {
    seqRef.current += 1;
    abortRef.current?.abort();
    if (!ownerKey) {
      setSvg(null);
      setError(null);
      setLoading(false);
      return;
    }
    setSvg(null);
    setError(null);
    setLoading(false);
  }, [ownerKey]);

  useEffect(() => {
    if (!selectedId || !token || !projectId) {
      abortRef.current?.abort();
      setSvg(null);
      setError(null);
      setLoading(false);
      return;
    }
    const timer = setTimeout(() => {
      void renderNow(format, source);
    }, 60);
    return () => clearTimeout(timer);
  }, [format, projectId, renderNow, selectedId, source, token]);

  return { svg, loading, error, renderNow };
}
