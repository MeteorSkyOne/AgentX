import {
  type AuthServiceContract,
  newId,
  type PluginStorageContract,
  type User,
} from "@agentx/plugin-sdk";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { validator } from "hono/validator";
import { CreateNoteInputSchema, type Note } from "../schema.ts";

export const NOTES_PLUGIN_ID = "@agentx/plugin-example-notes";
const PREFIX = "note:";

export function notesScope(orgId?: string): string {
  return orgId ? `org:${orgId}` : "global";
}

export function listNotes(storage: PluginStorageContract, orgId?: string): Note[] {
  return storage
    .listKv<Note>(NOTES_PLUGIN_ID, notesScope(orgId), PREFIX)
    .map((entry) => entry.value)
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function getNote(
  storage: PluginStorageContract,
  id: string,
  orgId?: string,
): Note | undefined {
  return storage.getKv<Note>(NOTES_PLUGIN_ID, notesScope(orgId), `${PREFIX}${id}`);
}

export function saveNote(
  storage: PluginStorageContract,
  input: { title: string; body: string },
  orgId?: string,
): Note {
  const note: Note = {
    id: newId("note"),
    title: input.title.trim(),
    body: input.body,
    createdAt: Date.now(),
  };
  storage.setKv(NOTES_PLUGIN_ID, notesScope(orgId), `${PREFIX}${note.id}`, note);
  return note;
}

export function createNotesRouter(storage: PluginStorageContract, auth?: AuthServiceContract) {
  const resolveOrgId = (c: {
    req: { query: (k: string) => string | undefined; header: (k: string) => string | undefined };
    env: unknown;
  }): string | undefined => {
    const requested = c.req.query("orgId")?.trim() || c.req.header("x-agentx-org-id")?.trim();
    const envObj = c.env as { hostVars?: { user?: User } } | undefined;
    const user = envObj?.hostVars?.user;
    if (auth && user) {
      const targetOrgId = requested || auth.listOrganizationsForUser(user.id)[0]?.id;
      if (!targetOrgId || !auth.isOrgMember(user.id, targetOrgId)) {
        throw new HTTPException(403, { message: "forbidden" });
      }
      return targetOrgId;
    }
    return requested || undefined;
  };

  return new Hono()
    .get("/notes", (c) => {
      const orgId = resolveOrgId(c);
      return c.json({ notes: listNotes(storage, orgId) });
    })
    .post(
      "/notes",
      validator("json", (value) => {
        const parsed = CreateNoteInputSchema.safeParse(value);
        if (!parsed.success) {
          throw new HTTPException(400, { message: "validation_error" });
        }
        return parsed.data;
      }),
      (c) => {
        const orgId = resolveOrgId(c);
        const note = saveNote(storage, c.req.valid("json"), orgId);
        return c.json(note, 201);
      },
    )
    .delete("/notes/:id", (c) => {
      const orgId = resolveOrgId(c);
      storage.deleteKv(NOTES_PLUGIN_ID, notesScope(orgId), `${PREFIX}${c.req.param("id")}`);
      return c.json({ ok: true });
    });
}

export type NotesRoutes = ReturnType<typeof createNotesRouter>;
