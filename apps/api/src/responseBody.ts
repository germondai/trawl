import type { ResponseBodyMode } from "@trawl/types"

export const RESPONSE_BODY_MODES: readonly ResponseBodyMode[] = ["auto", "raw", "base64"]

// The orchestrator keeps the winning tier's representation bytes as a Uint8Array/Buffer
// because the MITM proxy forwards them verbatim. Handing that to JSON.stringify on the
// native API serializes every byte as a JSON number - an object keyed by index for
// Uint8Array ({"0":60,"1":33,...}) or {type:"Buffer",data:[...]} for Buffer - which costs
// 4-14 output bytes per input byte, and for text pages it duplicates `html` anyway.
//
//   auto   (default) omit `body` when `html` already carries the content; binary results
//          (html "") keep the legacy byte-array shape so existing callers keep working
//   raw    always return the legacy byte-array shape
//   base64 return `body` as a base64 string and set `bodyEncoding: "base64"`
//
// Only the JSON response is shaped here; the proxy keeps using the bytes in-process.
export function serializeResponseBody<T extends { html: string; body?: Uint8Array }>(
  result: T,
  mode: ResponseBodyMode = "auto",
): Omit<T, "body"> & { body?: Uint8Array | string; bodyEncoding?: "base64" } {
  const { body, ...rest } = result
  if (body === undefined) return rest
  if (mode === "base64")
    return {
      ...rest,
      body: Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString("base64"),
      bodyEncoding: "base64",
    }
  if (mode === "auto" && result.html.length > 0) return rest
  return result
}
