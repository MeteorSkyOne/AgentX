import { z } from "zod";

export const NoteSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  body: z.string(),
  createdAt: z.number().int().nonnegative(),
});
export type Note = z.infer<typeof NoteSchema>;

export const CreateNoteInputSchema = z.object({
  title: z.string().min(1).max(200),
  body: z.string().default(""),
});
export type CreateNoteInput = z.infer<typeof CreateNoteInputSchema>;
