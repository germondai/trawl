import { sleep } from "../utils/deadline"

// Vision model client for image puzzles that have no audio or algorithmic path.
//
// Bring-your-own: set VISION_URL to an OpenAI-compatible chat completions endpoint that
// accepts image input, and VISION_MODEL to the model name it should use. Both are
// required; without them the vision paths stay disabled and nothing leaves the host.
//   OpenAI:              VISION_URL=https://api.openai.com/v1/chat/completions
//   OpenRouter:          VISION_URL=https://openrouter.ai/api/v1/chat/completions
//   Local (vLLM/Ollama): VISION_URL=http://localhost:8000/v1/chat/completions
//
// The model sees a screenshot and answers with normalized coordinates; the solver maps
// them back onto the widget and performs the clicks or drags with the browser's mouse.

function visionConfig() {
  return {
    url: process.env.VISION_URL?.trim() ?? "",
    key: process.env.VISION_API_KEY?.trim() ?? "",
    model: process.env.VISION_MODEL?.trim() ?? "",
  }
}

export function visionConfigured(): boolean {
  const { url, model } = visionConfig()
  return Boolean(url && model)
}

/** A point on the screenshot, normalized to 0-1 from the top-left corner. */
export interface VisionPoint {
  x: number
  y: number
}

export type VisionAnswer =
  | { type: "click"; points: VisionPoint[] }
  | { type: "drag"; moves: { from: VisionPoint; to: VisionPoint }[] }
  | { type: "grid"; tiles: number[] }
  | { type: "unsupported" }

const MAX_POINTS = 12
export const MAX_VISION_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_RESPONSE_BYTES = 512_000
const RETRY_STATUSES = new Set([429, 502, 503, 504])
const MAX_ATTEMPTS = 3
// Do not start a retry that could not finish: a model call takes seconds.
const MIN_CALL_MS = 3000

async function responseJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES || !response.body)
    throw new Error("Invalid vision response size")
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  const abort = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener("abort", abort, { once: true })
  try {
    signal.throwIfAborted()
    while (true) {
      const next = await reader.read()
      signal.throwIfAborted()
      if (next.done) break
      size += next.value.byteLength
      if (size > MAX_RESPONSE_BYTES) throw new Error("Vision response limit exceeded")
      chunks.push(next.value)
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } finally {
    signal.removeEventListener("abort", abort)
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

// Honour Retry-After; a delay outside the call budget is rejected by the caller.
function retryDelay(header: string | null, attempt: number): number {
  const seconds = header?.trim() ? Number(header) : NaN
  const fromHeader = Number.isFinite(seconds)
    ? seconds * 1000
    : header && Number.isFinite(Date.parse(header))
      ? Date.parse(header) - Date.now()
      : NaN
  const delay = Number.isFinite(fromHeader) && fromHeader >= 0 ? fromHeader : 2000 * attempt
  return Math.max(250, delay)
}

// Models are asked for integers on a 0-1000 grid (the native grounding scale of Qwen-VL
// and Gemini). Some answer in 0-1 instead; accept that when every value fits it.
function normalizer(values: number[]): ((value: number) => number) | undefined {
  if (!values.length || values.some((value) => !Number.isFinite(value) || value < 0)) return
  if (values.every((value) => value <= 1)) return (value) => value
  if (values.every((value) => value <= 1000)) return (value) => value / 1000
  return
}

function readPoint(raw: unknown): { x: number; y: number } | undefined {
  if (Array.isArray(raw) && raw.length === 2) return { x: Number(raw[0]), y: Number(raw[1]) }
  if (raw && typeof raw === "object") {
    const { x, y } = raw as { x?: unknown; y?: unknown }
    return { x: Number(x), y: Number(y) }
  }
  return
}

// The first JSON object or array in the reply that parses. Models wrap answers in prose,
// code fences or reasoning blocks despite being told not to, and prose can contain
// brackets of its own, so each opening bracket is tried in turn.
function extractObject(text: string): unknown {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "")
  let tries = 0
  for (let start = cleaned.search(/[[{]/); start >= 0 && tries < 20; tries++) {
    let depth = 0
    let inString = false
    for (let i = start; i < cleaned.length; i++) {
      const char = cleaned[i]
      if (inString) {
        if (char === "\\") i++
        else if (char === '"') inString = false
      } else if (char === '"') inString = true
      else if (char === "{" || char === "[") depth++
      else if ((char === "}" || char === "]") && --depth === 0) {
        const candidate = cleaned.slice(start, i + 1)
        try {
          return JSON.parse(candidate)
        } catch {
          // A common slip drops the "y" key: {"x":401, 739}. Restore it before moving on.
          try {
            return JSON.parse(candidate.replace(/"x"\s*:\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*}/g, '"x":$1,"y":$2}'))
          } catch {}
        }
        break
      }
    }
    const next = cleaned.slice(start + 1).search(/[[{]/)
    start = next < 0 ? -1 : start + 1 + next
  }
  return
}

// Last resort for click answers whose JSON is broken beyond the key repair, as some models
// write ({"x":670,540], {"x": 245, y": 638}): read the x/y number pairs in order. The
// values still go through the same range checks.
function salvageClick(text: string): VisionAnswer | undefined {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/gi, "")
  if (!/"type"\s*:\s*"click"/i.test(cleaned)) return
  const pairs = [...cleaned.matchAll(/"x"\s*:\s*(-?\d+(?:\.\d+)?)\s*,\s*(?:"?y"?\s*:\s*)?(-?\d+(?:\.\d+)?)/g)]
  if (!pairs.length) return
  return interpret({ type: "click", points: pairs.map(([, x, y]) => ({ x: Number(x), y: Number(y) })) })
}

export function parseVisionAnswer(text: string): VisionAnswer | undefined {
  return interpret(extractObject(text)) ?? salvageClick(text)
}

function interpret(parsed: unknown): VisionAnswer | undefined {
  // A bare list is a list of click points, unless it only wraps a complete answer.
  const raw = (
    Array.isArray(parsed)
      ? parsed.length === 1 && parsed[0] && typeof parsed[0] === "object" && "type" in parsed[0]
        ? parsed[0]
        : { points: parsed }
      : parsed
  ) as Record<string, unknown> | undefined
  if (!raw || typeof raw !== "object") return
  // Without a type, the keys say what the answer is.
  const type = String(
    raw.type ??
      (Array.isArray(raw.points)
        ? "click"
        : Array.isArray(raw.moves)
          ? "drag"
          : Array.isArray(raw.tiles)
            ? "grid"
            : ""),
  ).toLowerCase()

  if (type === "unsupported") return { type }

  if (type === "grid") {
    const tiles = Array.isArray(raw.tiles) ? raw.tiles.map(Number) : []
    const valid = [...new Set(tiles.filter((tile) => Number.isInteger(tile) && tile >= 1 && tile <= 16))]
    return valid.length ? { type, tiles: valid.slice(0, MAX_POINTS) } : undefined
  }

  if (type === "click") {
    const read = (Array.isArray(raw.points) ? raw.points : []).map(readPoint)
    const points = read.filter((point): point is VisionPoint => point !== undefined)
    if (!points.length || points.length !== read.length || points.length > MAX_POINTS) return
    const scale = normalizer(points.flatMap((point) => [point.x, point.y]))
    if (!scale) return
    return { type, points: points.map((point) => ({ x: scale(point.x), y: scale(point.y) })) }
  }

  if (type === "drag") {
    const moves: { from: VisionPoint; to: VisionPoint }[] = []
    for (const move of Array.isArray(raw.moves) ? raw.moves : []) {
      const { from, to } = (move ?? {}) as { from?: unknown; to?: unknown }
      const start = readPoint(from)
      const end = readPoint(to)
      if (!start || !end) return
      moves.push({ from: start, to: end })
    }
    if (!moves.length || moves.length > MAX_POINTS) return
    const scale = normalizer(moves.flatMap((move) => [move.from.x, move.from.y, move.to.x, move.to.y]))
    if (!scale) return
    return {
      type,
      moves: moves.map((move) => ({
        from: { x: scale(move.from.x), y: scale(move.from.y) },
        to: { x: scale(move.to.x), y: scale(move.to.y) },
      })),
    }
  }

  return
}

/**
 * Sends one screenshot with instructions and returns the parsed answer, or undefined when
 * the endpoint fails, times out or replies with something that is not a usable answer.
 */
export async function askVision(
  image: Uint8Array,
  mimeType: string,
  system: string,
  instruction: string,
  signal?: AbortSignal,
  timeoutMs = 45_000,
): Promise<VisionAnswer | undefined> {
  const { url, key, model } = visionConfig()
  if (!url || !model || signal?.aborted || timeoutMs <= 0 || image.byteLength > MAX_VISION_IMAGE_BYTES) return
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (key) headers.Authorization = `Bearer ${key}`
  const deadline = Date.now() + timeoutMs
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs))
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const payload = JSON.stringify({
    model,
    temperature: 0,
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:${mimeType};base64,${Buffer.from(image).toString("base64")}` } },
          { type: "text", text: instruction },
        ],
      },
    ],
  })
  let res: Response | undefined
  try {
    for (let attempt = 1; ; attempt++) {
      res = await fetch(url, {
        method: "POST",
        headers,
        signal: requestSignal,
        body: payload,
      })
      // A rate-limited or briefly unavailable endpoint is retried with the same screenshot:
      // asking for a new challenge instead would discard work the model has not seen.
      if (!RETRY_STATUSES.has(res.status) || attempt >= MAX_ATTEMPTS) break
      const wait = retryDelay(res.headers.get("retry-after"), attempt)
      if (Date.now() + wait > deadline - MIN_CALL_MS) break
      console.log(`[vision] endpoint answered HTTP ${res.status}, retrying in ${Math.round(wait / 100) / 10}s`)
      await res.body?.cancel().catch(() => {})
      await sleep(wait, requestSignal)
    }
    if (!res.ok) {
      console.log(`[vision] endpoint answered HTTP ${res.status}`)
      return
    }
    const body = (await responseJson(res, requestSignal)) as { choices?: { message?: { content?: unknown } }[] }
    const content = body.choices?.[0]?.message?.content
    const text = Array.isArray(content)
      ? content.map((part) => (part as { text?: string })?.text ?? "").join("")
      : String(content ?? "")
    const answer = parseVisionAnswer(text)
    if (!answer) console.log(`[vision] unusable reply: ${text.slice(0, 160).replace(/\s+/g, " ")}`)
    return answer
  } catch (err) {
    if (!signal?.aborted) console.log("[vision] request failed:", err instanceof Error ? err.message : err)
    return
  } finally {
    await res?.body?.cancel().catch(() => {})
  }
}

/**
 * Sends one screenshot with instructions and returns the raw text response.
 * Used for simple questions like "what number is shown?"
 */
export async function askVisionRaw(
  image: Uint8Array,
  mimeType: string,
  system: string,
  instruction: string,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<string | undefined> {
  const { url, key, model } = visionConfig()
  if (!url || !model || signal?.aborted || timeoutMs <= 0 || image.byteLength > MAX_VISION_IMAGE_BYTES) return
  const headers: Record<string, string> = { "Content-Type": "application/json" }
  if (key) headers.Authorization = `Bearer ${key}`
  const timeout = AbortSignal.timeout(Math.max(1, timeoutMs))
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  const payload = JSON.stringify({
    model,
    temperature: 0,
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:${mimeType};base64,${Buffer.from(image).toString("base64")}` } },
          { type: "text", text: instruction },
        ],
      },
    ],
  })
  let res: Response | undefined
  try {
    res = await fetch(url, {
      method: "POST",
      headers,
      signal: requestSignal,
      body: payload,
    })
    if (!res.ok) return
    const body = (await responseJson(res, requestSignal)) as { choices?: { message?: { content?: unknown } }[] }
    const content = body.choices?.[0]?.message?.content
    return Array.isArray(content)
      ? content.map((part) => (part as { text?: string })?.text ?? "").join("")
      : String(content ?? "")
  } catch {
    return
  } finally {
    await res?.body?.cancel().catch(() => {})
  }
}
