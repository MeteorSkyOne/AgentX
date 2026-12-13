import { useRef, useState } from "react";
import type { CreateDiagramInput, DiagramFormat } from "../schema.ts";

const DEFAULT_MERMAID_SOURCE = "flowchart TD\n  Start[Start] --> Done[Done]";

export interface DiagramCreateFormProps {
  creating: boolean;
  onCreate: (input: CreateDiagramInput) => Promise<boolean>;
}

/**
 * Isolated Create Diagram form with independent draft revision tracking so typing the next
 * diagram draft while a previous POST is in flight is never wiped when POST #1 resolves.
 */
export function DiagramCreateForm({ creating, onCreate }: DiagramCreateFormProps) {
  const [title, setTitle] = useState("");
  const [format, setFormat] = useState<DiagramFormat>("mermaid");
  const [description, setDescription] = useState("");
  const [source, setSource] = useState(DEFAULT_MERMAID_SOURCE);
  const draftRevisionRef = useRef(0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !source.trim()) return;
    const submittedRev = draftRevisionRef.current;
    const ok = await onCreate({
      title: title.trim(),
      format,
      description: description.trim(),
      source,
    });
    if (ok && draftRevisionRef.current === submittedRev) {
      setTitle("");
      setDescription("");
      setSource(DEFAULT_MERMAID_SOURCE);
    }
  };

  return (
    <form
      onSubmit={handleSubmit}
      data-testid="diagram-create-form"
      style={{
        border: "1px solid #e5e7eb",
        borderRadius: 6,
        padding: 12,
        display: "grid",
        gap: 8,
      }}
    >
      <strong>New Diagram</strong>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input
          type="text"
          aria-label="New diagram title"
          placeholder="Diagram title (e.g. System Architecture)"
          value={title}
          onChange={(e) => {
            draftRevisionRef.current += 1;
            setTitle(e.target.value);
          }}
          style={{ flex: 1, minWidth: 200, padding: 6 }}
          required
        />
        <select
          aria-label="New diagram format"
          value={format}
          onChange={(e) => {
            draftRevisionRef.current += 1;
            setFormat(e.target.value as DiagramFormat);
          }}
          style={{ padding: 6 }}
        >
          <option value="mermaid">Mermaid</option>
          <option value="d2">D2</option>
        </select>
      </div>
      <input
        type="text"
        aria-label="New diagram description"
        placeholder="Optional description"
        value={description}
        onChange={(e) => {
          draftRevisionRef.current += 1;
          setDescription(e.target.value);
        }}
        style={{ padding: 6 }}
      />
      <textarea
        aria-label="New diagram source"
        rows={4}
        value={source}
        onChange={(e) => {
          draftRevisionRef.current += 1;
          setSource(e.target.value);
        }}
        style={{
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
          fontSize: 12,
          padding: 8,
        }}
        required
      />
      <div>
        <button type="submit" disabled={creating || !title.trim() || !source.trim()}>
          {creating ? "Creating..." : "Create Diagram"}
        </button>
      </div>
    </form>
  );
}
