import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

  return (
    <div style={{ padding: 24, maxWidth: 720 }}>
      <h2 style={{ margin: "0 0 12px" }}>Plugin Slot: Example Notes</h2>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (title.trim()) createNote.mutate();
        }}
        style={{ display: "flex", gap: 8, marginBottom: 16 }}
      >
        <input
          placeholder="Note title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          style={{ flex: 1, padding: 8 }}
        />
        <input
          placeholder="Body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          style={{ flex: 2, padding: 8 }}
        />
        <button type="submit" disabled={createNote.isPending}>
          Add Note
        </button>
      </form>
      <ul style={{ listStyle: "none", padding: 0, display: "grid", gap: 8 }}>
        {(notesQuery.data?.notes ?? []).map((note) => (
          <li
            key={note.id}
            style={{
              border: "1px solid #ddd",
              borderRadius: 6,
              padding: 12,
              display: "flex",
              justifyContent: "space-between",
              alignItems: "flex-start",
              gap: 12,
            }}
          >
            <div>
              <strong>{note.title}</strong>
              <div style={{ fontSize: 13, color: "#666", marginTop: 4 }}>{note.body}</div>
            </div>
            <button type="button" onClick={() => deleteNote.mutate(note.id)}>
              Delete
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
