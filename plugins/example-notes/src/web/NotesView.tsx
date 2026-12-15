import { Badge, Button, Card, Input } from "@agentx/web-core/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, StickyNote, Trash2 } from "lucide-react";
import { useState } from "react";
import { createNotesClient } from "./client.ts";

export interface NotesViewProps {
  token?: string | null;
  orgId?: string | null;
}

export function NotesView({ token, orgId }: NotesViewProps) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const client = createNotesClient(
    "/api/plugins/example-notes",
    token ?? undefined,
    orgId ?? undefined,
  );

  const notesQuery = useQuery({
    queryKey: ["plugin-notes", orgId, token],
    enabled: Boolean(token),
    queryFn: async () => {
      const res = await client.notes.$get();
      if (!res.ok) throw new Error(`Failed to fetch notes (${res.status})`);
      return res.json();
    },
  });

  const createNote = useMutation({
    mutationFn: async () => {
      const res = await client.notes.$post({ json: { title, body } });
      if (!res.ok) throw new Error(`Failed to save note (${res.status})`);
      return res.json();
    },
    onSuccess: () => {
      setTitle("");
      setBody("");
      void queryClient.invalidateQueries({ queryKey: ["plugin-notes", orgId, token] });
    },
  });

  const deleteNote = useMutation({
    mutationFn: async (id: string) => {
      const res = await client.notes[":id"].$delete({ param: { id } });
      if (!res.ok) throw new Error(`Failed to delete note (${res.status})`);
      return res.json();
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["plugin-notes", orgId, token] });
    },
  });

  const notes = notesQuery.data?.notes ?? [];
  const activeError =
    notesQuery.error?.message ?? createNote.error?.message ?? deleteNote.error?.message ?? null;

  return (
    <div
      data-testid="example-notes-view"
      className="mx-auto grid max-w-3xl gap-4 bg-background p-4 text-foreground md:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <StickyNote className="h-5 w-5 text-primary" />
          <h2 className="font-display text-lg font-bold">Plugin Slot: Example Notes</h2>
        </div>
        <Badge variant="secondary">{notes.length} notes</Badge>
      </div>

      <Card className="p-3.5">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (title.trim()) createNote.mutate();
          }}
          className="flex flex-wrap gap-2 sm:flex-nowrap"
        >
          <Input
            placeholder="Note title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="min-w-0 flex-1"
          />
          <Input
            placeholder="Body"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="min-w-0 flex-[2]"
          />
          <Button type="submit" disabled={createNote.isPending}>
            <Plus className="h-4 w-4" />
            Add Note
          </Button>
        </form>
      </Card>

      {activeError ? (
        <div
          role="alert"
          className="rounded-xl border-2 border-destructive/40 bg-destructive/10 px-3 py-2 text-xs font-semibold text-destructive"
        >
          {activeError}
        </div>
      ) : null}

      <ul className="grid list-none gap-2.5 p-0">
        {notes.map((note) => (
          <li key={note.id}>
            <Card className="flex-row items-start justify-between gap-3 p-3.5">
              <div className="min-w-0">
                <strong className="font-display text-sm font-bold text-foreground">
                  {note.title}
                </strong>
                {note.body ? (
                  <p className="mt-1 text-sm break-words text-muted-foreground">{note.body}</p>
                ) : null}
              </div>
              <Button
                type="button"
                variant="destructive"
                size="sm"
                onClick={() => deleteNote.mutate(note.id)}
              >
                <Trash2 className="h-3.5 w-3.5" />
                Delete
              </Button>
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}
