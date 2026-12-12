import { randomBytes } from "node:crypto";
import { z } from "zod";

export const IdPrefix = {
  user: "usr",
  org: "org",
  project: "prj",
  workspace: "wks",
  channel: "chn",
  thread: "thr",
  message: "msg",
  attachment: "att",
  agent: "agt",
  run: "run",
  queue: "que",
  inputRequest: "ir",
  event: "evt",
  team: "team",
  plugin: "plg",
} as const;

export type IdPrefixKey = keyof typeof IdPrefix;

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * Generates a compact, URL-safe, lexicographically sortable prefixed ID.
 */
export function newId(prefix: (typeof IdPrefix)[IdPrefixKey] | string): string {
  const ts = Date.now().toString(36).padStart(9, "0");
  const bytes = randomBytes(12);
  let rand = "";
  for (const byte of bytes) {
    rand += ALPHABET[byte % ALPHABET.length];
  }
  return `${prefix}_${ts}${rand}`;
}

export const TimestampMsSchema = z.number().int().nonnegative();
export const NonEmptyIdSchema = z.string().min(1).max(128);
