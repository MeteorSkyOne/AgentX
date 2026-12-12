import { newId, type PluginStorageContract } from "@agentx/plugin-sdk";
import { Hono } from "hono";
import { CreateNoteInputSchema, type Note } from "../schema.ts";

export const NOTES_PLUGIN_ID = "@agentx/plugin-example-notes";
const SCOPE = "global";
const PREFIX = "note:";

export function listNotes(storage: PluginStorageContract): Note[] {
  return storage
    .listKv<Note>(NOTES_PLUGIN_ID, SCOPE, PREFIX)
    .map((entry) => entry.value)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function getNote(storage: PluginStorageContract, id: string): Note | undefined {
  return storage.getKv<Note>(NOTES_PLUGIN_ID, SCOPE, `${PREFIX}${id}`);
}

export function saveNote(
  storage: PluginStorageContract,
  input: { title: string; body: string },
): Note {
  const note: Note = {
    id: newId("note"),
    title: input.title.trim(),
    body: input.body,
    createdAt: Date.now(),
  };
  storage.setKv(NOTES_PLUGIN_ID, SCOPE, `${PREFIX}${note.id}`, note);
  return note;
}

export function createNotesRouter(storage: PluginStorageContract) {
  return new Hono()
    .get("/notes", (c) => c.json({ notes: listNotes(storage) }))
    .post("/notes", async (c) => {
      const parsed = CreateNoteInputSchema.parse(await c.req.json());
      const note = saveNote(storage, parsed);
      return c.json(note, 201);
    })
    .delete("/notes/:id", (c) => {
      storage.deleteKv(NOTES_PLUGIN_ID, SCOPE, `${PREFIX}${c.req.param("id")}`);
      return c.json({ ok: true });
    });
}

export type NotesRoutes = ReturnType<typeof createNotesRouter>;
