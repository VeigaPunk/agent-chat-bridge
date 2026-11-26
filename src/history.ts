/**
 * On-disk conversation history, one JSON file per conversation.
 *
 * The files hold private message text, so they are written owner-only and
 * replaced atomically. The comments below explain each choice for readers
 * learning the codebase.
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ChatTurn, HistoryStore } from "./types.ts";

function isChatTurn(value: unknown): value is ChatTurn {
  if (typeof value !== "object" || value === null) return false;
  if (!("role" in value) || !("content" in value)) return false;
  return (
    (value.role === "user" || value.role === "assistant") &&
    typeof value.content === "string"
  );
}

/**
 * Read the `turns` array out of a history file, or return `undefined` when the
 * content does not have the shape we wrote: valid JSON with a `turns` array
 * whose items each have a `role` of "user" or "assistant" and string content.
 */
function parseTurns(raw: string): ChatTurn[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Not JSON at all: a truncated write, a hand edit, or disk corruption.
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || !("turns" in parsed)) {
    return undefined;
  }
  const turns = parsed.turns;
  if (!Array.isArray(turns) || !turns.every(isChatTurn)) return undefined;
  return turns;
}

export function createFileHistoryStore(options: {
  dir: string;
  maxTurns: number;
}): HistoryStore {
  const { dir, maxTurns } = options;
  if (!Number.isInteger(maxTurns) || maxTurns < 1) {
    throw new RangeError("maxTurns must be a positive integer");
  }

  /**
   * Map a conversation key to its file name.
   *
   * Hashing makes any key a safe, fixed-length file name on every filesystem:
   * no "/", no "..", no case clashes between case-insensitive filesystems and
   * no length limits. It also means conversation ids do not show up in a
   * plain directory listing.
   */
  const fileFor = (key: string): string =>
    join(dir, `${createHash("sha256").update(key).digest("hex")}.json`);

  const readTurns = async (file: string): Promise<ChatTurn[]> => {
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      // An unknown conversation is normal. Any other failure (permissions, a
      // directory where a file should be, ...) is real and must not be hidden
      // behind an empty history.
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? error.code
          : undefined;
      if (code === "ENOENT") return [];
      throw error;
    }

    const turns = parseTurns(raw);
    if (turns !== undefined) return turns;

    // The file exists but we cannot trust it. Crashing would break this chat
    // for ever, and deleting the file would destroy private data the owner may
    // still want to inspect. Moving it aside lets the chat continue with a
    // fresh history and keeps the old file (still owner-only, because rename
    // keeps the mode) around for inspection.
    await rename(file, `${file}.corrupt-${Date.now()}`);
    return [];
  };

  const writeTurns = async (
    file: string,
    key: string,
    turns: ChatTurn[],
  ): Promise<void> => {
    // Create the directory only when the first history is written, so the
    // process needs no writable data directory just to start.
    await mkdir(dir, { recursive: true, mode: 0o700 });

    // Keeping the key in the file makes it self-describing when the owner
    // inspects the directory by hand.
    const body = `${JSON.stringify({ key, turns }, null, 2)}\n`;

    // Write to a temporary file next to the target, then rename over it: a
    // crash mid-write leaves either the old file or the new one, never a
    // half-written file that load would have to treat as corrupt. The random
    // suffix keeps two writes from ever sharing a temporary name.
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      // 0600 because these files hold private conversations.
      await writeFile(temp, body, { mode: 0o600 });
      await rename(temp, file);
    } catch (error) {
      // Try to leave nothing behind, but report the original failure:
      // a cleanup problem must not hide why the write failed.
      await rm(temp, { force: true }).catch(() => {});
      throw error;
    }
  };

  return {
    load: (key) => readTurns(fileFor(key)),

    // A load-modify-write like this would normally be a race, but the bridge
    // handles one message per conversation at a time: channels deliver
    // messages in order and the keys include the channel name. So two
    // appends for the same key cannot overlap.
    append: async (key, turns) => {
      const file = fileFor(key);
      const combined = [...(await readTurns(file)), ...turns];

      const kept = combined.slice(Math.max(0, combined.length - maxTurns));

      // Drop leading turns until the conversation starts with a user turn,
      // because the Claude Messages API rejects a conversation whose first
      // turn is from the assistant. This also fixes up histories that were
      // stored by an older version of the bridge.
      let start = 0;
      while (start < kept.length && kept[start]?.role !== "user") start += 1;

      await writeTurns(file, key, kept.slice(start));
    },

    clear: async (key) => {
      // `force` makes clearing a conversation that never had history a no-op.
      await rm(fileFor(key), { force: true });
    },
  };
}
