import { describe, expect, test } from "bun:test"
import { encodeLegacyCharset, SINGLE_BYTE_ENCODINGS } from "../src/utils/legacyEncoding"

const encode = (text: string, charset: string): Uint8Array => {
  const encoded = encodeLegacyCharset(text, charset)
  if (!encoded) throw new Error(`encodeLegacyCharset returned undefined for ${charset}`)
  return encoded
}

describe("encodeLegacyCharset", () => {
  test("round-trips windows-1251 bytes through decode and re-encode", () => {
    // "Рик и Морти" encoded as windows-1251.
    const original = Uint8Array.from([0xd0, 0xe8, 0xea, 0x20, 0xe8, 0x20, 0xcc, 0xee, 0xf0, 0xf2, 0xe8])
    const text = new TextDecoder("windows-1251").decode(original)
    expect(encode(text, "windows-1251")).toEqual(original)
  })

  test("resolves label aliases and case to the same table", () => {
    const cyrillic = "Рик"
    expect(encode(cyrillic, "windows-1251")).toEqual(encode(cyrillic, "CP1251"))
    expect(encode(cyrillic, "CP1251")).toEqual(Uint8Array.from([0xd0, 0xe8, 0xea]))
  })

  test("encodes windows-1250 Czech and windows-1252 accented text", () => {
    const czech = "Příliš žluťoučký"
    expect(new TextDecoder("windows-1250").decode(encode(czech, "windows-1250"))).toBe(czech)
    const latin = "Résumé naïve façade"
    expect(new TextDecoder("windows-1252").decode(encode(latin, "windows-1252"))).toBe(latin)
  })

  test("encodes koi8-r and ibm866", () => {
    const text = "Рик и Морти"
    for (const charset of ["koi8-r", "ibm866"]) {
      expect(new TextDecoder(charset).decode(encode(text, charset))).toBe(text)
    }
  })

  test("keeps ASCII bytes untouched", () => {
    const html = "<html><body>Search results 123</body></html>"
    expect(new TextDecoder().decode(encode(html, "windows-1251"))).toBe(html)
  })

  test("substitutes unrepresentable characters with numeric character references", () => {
    // windows-1251 has no Latin accented letters and no astral characters.
    const decoded = new TextDecoder("windows-1251").decode(encode("Рик 😀 ó", "windows-1251"))
    expect(decoded).toBe("Рик &#x1f600; &#xf3;")
  })

  test("substitutes the replacement character instead of guessing a byte", () => {
    // No windows-1251 byte decodes to U+FFFD, so it cannot map back to a byte.
    const ref = new TextEncoder().encode("&#xfffd;")
    expect(encode("Рик�", "windows-1251")).toEqual(Uint8Array.from([0xd0, 0xe8, 0xea, ...ref]))
  })

  test("returns undefined for utf-8", () => {
    expect(encodeLegacyCharset("Рик", "utf-8")).toBeUndefined()
    expect(encodeLegacyCharset("Рик", "UTF8")).toBeUndefined()
  })

  test("returns undefined for unsupported charsets", () => {
    expect(encodeLegacyCharset("Рик", "x-unknown-charset")).toBeUndefined()
    expect(encodeLegacyCharset("Рик", "")).toBeUndefined()
  })

  test("returns undefined for multi-byte encodings", () => {
    expect(encodeLegacyCharset("第1話", "shift_jis")).toBeUndefined()
    expect(encodeLegacyCharset("中文", "gbk")).toBeUndefined()
  })

  test("encodes an empty string", () => {
    expect(encode("", "windows-1251")).toEqual(new Uint8Array(0))
  })

  test("pins the WHATWG iso-8859-1 -> windows-1252 superset", () => {
    // Browsers decode iso-8859-1/latin1 labels with the windows-1252 table, so
    // re-encoding must use the same table for a faithful round trip.
    expect(encode("€", "iso-8859-1")).toEqual(Uint8Array.from([0x80]))
    expect(encode("é", "latin1")).toEqual(Uint8Array.from([0xe9]))
  })

  test("round-trips every representable byte of every supported single-byte encoding", () => {
    for (const encoding of SINGLE_BYTE_ENCODINGS) {
      const allBytes = Uint8Array.from({ length: 256 }, (_, index) => index)
      const decoded = new TextDecoder(encoding).decode(allBytes)
      expect(decoded.length).toBe(256)
      for (let byte = 0x80; byte < 0x100; byte++) {
        const char = decoded[byte]
        // Undefined table slots decode to the replacement character and have
        // no byte of their own; every other byte must re-encode exactly.
        if (char === "�") continue
        expect(encode(char, encoding)).toEqual(Uint8Array.from([byte]))
      }
    }
  })
})
