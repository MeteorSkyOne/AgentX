import {
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Select,
  Textarea,
} from "@agentx/web-core/ui";
import { Plus } from "lucide-react";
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
    <Card className="p-4">
      <CardHeader className="pb-1">
        <CardTitle className="text-base">New Diagram</CardTitle>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} data-testid="diagram-create-form" className="grid gap-3">
          <div className="flex flex-wrap gap-2">
            <Input
              type="text"
              aria-label="New diagram title"
              placeholder="Diagram title (e.g. System Architecture)"
              value={title}
              onChange={(e) => {
                draftRevisionRef.current += 1;
                setTitle(e.target.value);
              }}
              className="min-w-48 flex-1"
              required
            />
            <Select
              aria-label="New diagram format"
              value={format}
              onChange={(e) => {
                draftRevisionRef.current += 1;
                setFormat(e.target.value as DiagramFormat);
              }}
              className="w-36"
            >
              <option value="mermaid">Mermaid</option>
              <option value="d2">D2</option>
            </Select>
          </div>
          <Input
            type="text"
            aria-label="New diagram description"
            placeholder="Optional description"
            value={description}
            onChange={(e) => {
              draftRevisionRef.current += 1;
              setDescription(e.target.value);
            }}
          />
          <Textarea
            aria-label="New diagram source"
            rows={4}
            value={source}
            onChange={(e) => {
              draftRevisionRef.current += 1;
              setSource(e.target.value);
            }}
            className="font-mono text-xs"
            required
          />
          <div>
            <Button type="submit" size="sm" disabled={creating || !title.trim() || !source.trim()}>
              <Plus className="size-4" />
              {creating ? "Creating..." : "Create Diagram"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
