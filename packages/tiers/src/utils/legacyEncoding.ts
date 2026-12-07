// Legacy charset re-encoding for browser-rendered HTML.
//
// The browser decodes a legacy-encoded page (e.g. windows-1251) into Unicode and
// serializes the DOM as UTF-8. Clients that decode responses with the indexer's
// own request encoding instead of the response Content-Type (Prowlarr's
// Request.Encoding) then corrupt every non-ASCII title. Re-encoding the rendered
// DOM into the declared legacy charset keeps the bytes consistent with the
// declaration such clients use.
//
// Only single-byte WHATWG encodings are supported: their full byte->char table
// can be rebuilt from TextDecoder itself, so encoding always matches the exact
// table the browser used to decode the page. Multi-byte encodings and UTF-8
// return undefined and callers keep the existing UTF-8 serialization.

// Canonical (TextDecoder .encoding) names of the single-byte encodings.
export const SINGLE_BYTE_ENCODINGS = new Set([
  "ibm866",
  "iso-8859-2",
  "iso-8859-3",
  "iso-8859-4",
  "iso-8859-5",
  "iso-8859-6",
  "iso-8859-7",
  "iso-8859-8",
  "iso-8859-8-i",
  "iso-8859-10",
  "iso-8859-13",
  "iso-8859-14",
  "iso-8859-15",
  "iso-8859-16",
  "koi8-r",
  "koi8-u",
  "macintosh",
  "windows-874",
  "windows-1250",
  "windows-1251",
  "windows-1252",
  "windows-1253",
  "windows-1254",
  "windows-1255",
  "windows-1256",
  "windows-1257",
  "windows-1258",
  "x-mac-cyrillic",
])

// char -> byte for the encoding's high table (0x80-0xFF), built once per encoding.
const reverseTables = new Map<string, Map<string, number>>()

const REPLACEMENT = "�"
const asciiEncoder = new TextEncoder()

function reverseTable(encoding: string): Map<string, number> | undefined {
  const cached = reverseTables.get(encoding)
  if (cached) return cached
  const decoder = new TextDecoder(encoding)
  const bytes = Uint8Array.from({ length: 256 }, (_, index) => index)
  const decoded = decoder.decode(bytes)
  if (decoded.length !== 256) return undefined
  const table = new Map<string, number>()
  for (let byte = 0x80; byte < 0x100; byte++) {
    const char = decoded[byte]
    // Undefined table slots decode to the replacement character; it has no
    // byte of its own and stays unrepresentable.
    if (char && char !== REPLACEMENT && !table.has(char)) table.set(char, byte)
  }
  reverseTables.set(encoding, table)
  return table
}

function concat(parts: (Uint8Array | string)[]): Uint8Array {
  const byteParts = parts.map((part) => (typeof part === "string" ? asciiEncoder.encode(part) : part))
  const total = byteParts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of byteParts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

/**
 * Encode a Unicode string into a legacy single-byte charset.
 *
 * Returns undefined when the charset is not supported for encoding: unsupported
 * labels, UTF-8, and multi-byte encodings. Characters outside the charset are
 * emitted as numeric character references (&#x...;), which is valid inside HTML
 * documents and keeps the response in the declared charset. Note that parsers
 * do not decode references inside raw-text elements (<script>, <style>);
 * characters added there by scripts stay unrepresentable, which matches what
 * the original legacy encoding could carry anyway.
 */
export function encodeLegacyCharset(text: string, charset: string): Uint8Array | undefined {
  let canonical: string
  try {
    canonical = new TextDecoder(charset).encoding
  } catch {
    return undefined
  }
  if (canonical === "utf-8" || !SINGLE_BYTE_ENCODINGS.has(canonical)) return undefined
  const table = reverseTable(canonical)
  if (!table) return undefined

  const bytes: number[] = []
  const parts: (Uint8Array | string)[] = []
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0
    if (codePoint <= 0x7f) {
      bytes.push(codePoint)
      continue
    }
    const byte = table.get(char)
    if (byte === undefined) {
      parts.push(Uint8Array.from(bytes), `&#x${codePoint.toString(16)};`)
      bytes.length = 0
      continue
    }
    bytes.push(byte)
  }
  parts.push(Uint8Array.from(bytes))
  return concat(parts)
}
