import { chatFileCaption, parseChatFileMarker } from "./files";

/**
 * Every character ECMAScript `String.prototype.trim` removes: the space
 * separators, line terminators and zero-width no-break space of the language
 * definition. The SQLite marker-candidate query passes this exact set to
 * `ltrim`, so a body the matcher trims to a marker is classified as a marker
 * candidate there too: no padded marker can fill the bounded ordinary branch,
 * and no ordinary row is suppressed. A unit test pins the set against `trim`.
 */
export const SEARCH_TRIM_CHARS =
  "\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003"
  + "\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

/**
 * Whether a message body matches the prepared needle.
 *
 * The body is trimmed once and the same trimmed text is parsed and read for its
 * caption, so padding before the marker cannot turn the encoded line into a
 * caption. A valid chat-file marker matches only on its decoded display
 * filename and readable caption; the encoding line (`norfold-file:v1:<base64url>`)
 * is never treated as searchable text. Ordinary text keeps the original
 * whole-body substring behaviour.
 *
 * Every comparison is literal and case-insensitive: `%`, `_` and `*` carry no
 * wildcard meaning.
 */
export function messageMatchesSearch(body: string, needle: string): boolean {
  if (typeof body !== "string") return false;
  const text = body.trim();
  const file = parseChatFileMarker(text);
  if (file) {
    return file.name.toLocaleLowerCase().includes(needle)
      || chatFileCaption(text).toLocaleLowerCase().includes(needle);
  }
  return body.toLocaleLowerCase().includes(needle);
}

/** Trim and lowercase a raw query. Empty means nothing can match. */
export function searchNeedle(query: string): string {
  return query.trim().toLocaleLowerCase();
}
