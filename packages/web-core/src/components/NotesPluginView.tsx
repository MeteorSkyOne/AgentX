import { createNotesClient, exampleNotesWebManifest } from "@agentx/plugin-example-notes/web";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useAuthStore } from "../stores/authStore.ts";
import { useSlotStore } from "../stores/slotStore.ts";

export function NotesPluginView() {
  const token = useAuthStore((s) => s.token) ?? undefined;
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const client = createNotesClient("/api/plugins/example-notes", token);

  const notesQuery = useQuery({
    queryKey: ["plugin-notes"],
    queryFn: async () => {
      const res = await client.notes.$get();
      if (!res.ok) throw new Error(`Failed to fetch notes (${res.status})`);
      return res.json();
    },
  });

  const createNote = useMutation({
    mutationFn: async () => {
      const res = await fetch("/api/plugins/example-notes/notes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ title, body }),
      });
      if (!res.ok) throw new Error("Failed to save note");
      return res.json();
    },
    onSuccess: () => {
      setTitle("");
      setBody("");
      void queryClient.invalidateQueries({ queryKey: ["plugin-notes"] });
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
        <button type="submit">Add Note</button>
      </form>
      <ul style={{ listStyle: "none", padding: 0, display: "grid", gap: 8 }}>
        {(notesQuery.data?.notes ?? []).map((note) => (
          <li key={note.id} style={{ border: "1px solid #ddd", borderRadius: 6, padding: 12 }}>
            <strong>{note.title}</strong>
            <div style={{ fontSize: 13, color: "#666", marginTop: 4 }}>{note.body}</div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function registerBuiltinPluginSlots() {
  return useSlotStore.getState().register(exampleNotesWebManifest.slot, {
    id: exampleNotesWebManifest.viewId,
    pluginId: exampleNotesWebManifest.pluginId,
    label: exampleNotesWebManifest.label,
    order: exampleNotesWebManifest.order,
    component: NotesPluginView,
  });
}
