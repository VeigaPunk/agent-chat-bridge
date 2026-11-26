/** Longest text message both WhatsApp agents and Telegram bots accept. */
export const MAX_MESSAGE_CHARS = 4096;

/** Reply a channel sends when it receives something that is not text. */
export const TEXT_ONLY_NOTICE = "I can only read text messages for now.";

/**
 * Split `text` into chunks of at most `limit` UTF-16 code units, preferring to
 * break at a blank line, then a line break, then a space. Returns `[]` for
 * blank input. Surrounding whitespace at each break is dropped.
 */
export function splitText(text: string, limit: number = MAX_MESSAGE_CHARS): string[] {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    // One extra unit so a separator sitting exactly at `limit` is found.
    const window = rest.slice(0, limit + 1);
    let cut = window.lastIndexOf("\n\n");
    if (cut <= 0) cut = window.lastIndexOf("\n");
    if (cut <= 0) cut = window.lastIndexOf(" ");
    if (cut <= 0) {
      cut = limit;
      // Do not cut a surrogate pair in half.
      const last = rest.charCodeAt(cut - 1);
      if (cut > 1 && last >= 0xd800 && last <= 0xdbff) cut -= 1;
    }
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}
