import { afterEach, describe, expect, test } from "bun:test"
import * as vision from "../src/solvers/vision"

const realFetch = globalThis.fetch
const saved = {
  VISION_URL: process.env.VISION_URL,
  VISION_MODEL: process.env.VISION_MODEL,
  VISION_API_KEY: process.env.VISION_API_KEY,
}

afterEach(() => {
  globalThis.fetch = realFetch
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

function setEnv(env: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

function reply(content: string, status = 200) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status })
}

describe("parseVisionAnswer", () => {
  test("reads clicks on the 0-1000 grid as normalized points", async () => {
    expect(vision.parseVisionAnswer('{"type":"click","points":[{"x":205,"y":648},{"x":535,"y":690}]}')).toEqual({
      type: "click",
      points: [
        { x: 0.205, y: 0.648 },
        { x: 0.535, y: 0.69 },
      ],
    })
  })

  test("accepts answers already in 0-1, pairs and fenced replies with prose", async () => {
    const text = 'Sure!\n```json\n{"type":"drag","moves":[{"from":[0.2,0.7],"to":{"x":0.6,"y":0.3}}]}\n```'
    expect(vision.parseVisionAnswer(text)).toEqual({
      type: "drag",
      moves: [{ from: { x: 0.2, y: 0.7 }, to: { x: 0.6, y: 0.3 } }],
    })
  })

  test("ignores reasoning blocks before the answer", async () => {
    const text = '<think>{"type":"unsupported"} maybe not</think>{"type":"grid","tiles":[2,5,5,9]}'
    expect(vision.parseVisionAnswer(text)).toEqual({ type: "grid", tiles: [2, 5, 9] })
  })

  test("rejects malformed, out-of-range and unknown answers", async () => {
    expect(vision.parseVisionAnswer('{"type":"click","points":[{"x":1200,"y":10}]}')).toBeUndefined()
    expect(vision.parseVisionAnswer('{"type":"click","points":[{"x":-1,"y":10}]}')).toBeUndefined()
    expect(vision.parseVisionAnswer('{"type":"click","points":[]}')).toBeUndefined()
    expect(vision.parseVisionAnswer('{"type":"grid","tiles":[0,40]}')).toBeUndefined()
    expect(vision.parseVisionAnswer('{"type":"type","text":"abc"}')).toBeUndefined()
    expect(vision.parseVisionAnswer("I cannot help with that.")).toBeUndefined()
  })

  test("restores a dropped y key", async () => {
    expect(vision.parseVisionAnswer('```json {"type":"click","points":[{"x":401, 739}, {"x":456, 921}]} ```')).toEqual({
      type: "click",
      points: [
        { x: 0.401, y: 0.739 },
        { x: 0.456, y: 0.921 },
      ],
    })
    expect(vision.parseVisionAnswer('{"type":"click","points":[{"x":270}]}')).toBeUndefined()
  })

  test("recovers click points from JSON that models break in other ways", async () => {
    // Replies seen from qwen3.7-plus, qwen3.7-max and qwen3.5-omni-plus.
    expect(vision.parseVisionAnswer('{"type":"click","points":[{"x":670,540],"label":"break in data"}]}')).toEqual({
      type: "click",
      points: [{ x: 0.67, y: 0.54 }],
    })
    expect(
      vision.parseVisionAnswer('{"type": "click", "points": [{"x": 245, y": 638}, {"x": 490, "y": 700}]}'),
    ).toEqual({
      type: "click",
      points: [
        { x: 0.245, y: 0.638 },
        { x: 0.49, y: 0.7 },
      ],
    })
    expect(vision.parseVisionAnswer('{"type":"click","points":[{"x":345,528},{"x":607,59]}')).toEqual({
      type: "click",
      points: [
        { x: 0.345, y: 0.528 },
        { x: 0.607, y: 0.059 },
      ],
    })
  })

  test("does not salvage broken answers of other types or out-of-range points", async () => {
    expect(vision.parseVisionAnswer('{"type":"drag","moves":[{"from":[1,2}]}')).toBeUndefined()
    expect(vision.parseVisionAnswer('{"type":"click","points":[{"x":4000,540]}')).toBeUndefined()
    expect(vision.parseVisionAnswer("click somewhere near x 500")).toBeUndefined()
  })

  test("reads a bare list of points and answers without a type", async () => {
    // qwen3.8-omni-flash answered with just the list.
    expect(vision.parseVisionAnswer('[{"x":547,"y":238},{"x":571,"y":619}]')).toEqual({
      type: "click",
      points: [
        { x: 0.547, y: 0.238 },
        { x: 0.571, y: 0.619 },
      ],
    })
    expect(vision.parseVisionAnswer('[{"type":"grid","tiles":[4]}]')).toEqual({ type: "grid", tiles: [4] })
    expect(vision.parseVisionAnswer('{"moves":[{"from":[100,900],"to":[600,300]}]}')).toEqual({
      type: "drag",
      moves: [{ from: { x: 0.1, y: 0.9 }, to: { x: 0.6, y: 0.3 } }],
    })
    expect(vision.parseVisionAnswer('{"tiles":[1,9]}')).toEqual({ type: "grid", tiles: [1, 9] })
  })

  test("skips brackets in prose before the answer", async () => {
    expect(vision.parseVisionAnswer('I see [two] breaks. {"type":"click","points":[{"x":100,"y":200}]}')).toEqual({
      type: "click",
      points: [{ x: 0.1, y: 0.2 }],
    })
    expect(
      vision.parseVisionAnswer('Pieces {left} and [right]: {"type":"drag","moves":[{"from":[1,2],"to":[3,4]}]}'),
    ).toEqual({ type: "drag", moves: [{ from: { x: 0.001, y: 0.002 }, to: { x: 0.003, y: 0.004 } }] })
  })

  test("keeps the unsupported signal", async () => {
    expect(vision.parseVisionAnswer('{"type":"unsupported"}')).toEqual({ type: "unsupported" })
  })
})

describe("askVision", () => {
  test("stays disabled without both VISION_URL and VISION_MODEL", async () => {
    let called = false
    globalThis.fetch = (async () => {
      called = true
      return reply('{"type":"unsupported"}')
    }) as unknown as typeof fetch
    setEnv({ VISION_URL: "http://vision.test/v1/chat/completions", VISION_MODEL: undefined })
    expect(vision.visionConfigured()).toBeFalse()
    expect(await vision.askVision(new Uint8Array([1]), "image/png", "s", "u")).toBeUndefined()
    setEnv({ VISION_URL: undefined, VISION_MODEL: "qwen-vl" })
    expect(vision.visionConfigured()).toBeFalse()
    expect(called).toBeFalse()
  })

  test("sends the screenshot, model and bearer key to the configured endpoint", async () => {
    setEnv({
      VISION_URL: "http://vision.test/v1/chat/completions",
      VISION_MODEL: "qwen-vl",
      VISION_API_KEY: "secret",
    })
    const seen: { url?: string; headers?: Record<string, string>; body?: any } = {}
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.url = String(url)
      seen.headers = init?.headers as Record<string, string>
      seen.body = JSON.parse(String(init?.body))
      return reply('{"type":"click","points":[{"x":500,"y":250}]}')
    }) as typeof fetch

    const answer = await vision.askVision(new Uint8Array([1, 2, 3]), "image/jpeg", "system prompt", "solve it")

    expect(answer).toEqual({ type: "click", points: [{ x: 0.5, y: 0.25 }] })
    expect(seen.url).toBe("http://vision.test/v1/chat/completions")
    expect(seen.headers?.Authorization).toBe("Bearer secret")
    expect(seen.body.model).toBe("qwen-vl")
    expect(seen.body.messages[0]).toEqual({ role: "system", content: "system prompt" })
    expect(seen.body.messages[1].content[0].image_url.url).toBe("data:image/jpeg;base64,AQID")
    expect(seen.body.messages[1].content[1]).toEqual({ type: "text", text: "solve it" })
  })

  test("returns nothing on HTTP errors and unusable replies", async () => {
    setEnv({ VISION_URL: "http://vision.test/x", VISION_MODEL: "m", VISION_API_KEY: undefined })
    globalThis.fetch = (async () => reply("", 500)) as unknown as typeof fetch
    expect(await vision.askVision(new Uint8Array([1]), "image/png", "s", "u")).toBeUndefined()
    globalThis.fetch = (async () => reply("no idea")) as unknown as typeof fetch
    expect(await vision.askVision(new Uint8Array([1]), "image/png", "s", "u")).toBeUndefined()
  })

  test("retries a rate-limited endpoint with the same screenshot", async () => {
    setEnv({ VISION_URL: "http://vision.test/x", VISION_MODEL: "m" })
    const bodies: string[] = []
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      bodies.push(String(init?.body))
      return bodies.length === 1
        ? new Response("slow down", { status: 429, headers: { "retry-after": "0" } })
        : reply('{"type":"grid","tiles":[3]}')
    }) as unknown as typeof fetch

    expect(await vision.askVision(new Uint8Array([9]), "image/png", "s", "u")).toEqual({ type: "grid", tiles: [3] })
    expect(bodies).toHaveLength(2)
    expect(bodies[1]).toBe(bodies[0])
  })

  test("does not retry past the call budget", async () => {
    setEnv({ VISION_URL: "http://vision.test/x", VISION_MODEL: "m" })
    let calls = 0
    globalThis.fetch = (async () => {
      calls++
      return new Response("slow down", { status: 429, headers: { "retry-after": "8" } })
    }) as unknown as typeof fetch

    expect(await vision.askVision(new Uint8Array([9]), "image/png", "s", "u", undefined, 5000)).toBeUndefined()
    expect(calls).toBe(1)
  })

  test("stops waiting when the request is cancelled", async () => {
    setEnv({ VISION_URL: "http://vision.test/x", VISION_MODEL: "m" })
    globalThis.fetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      )) as unknown as typeof fetch
    const controller = new AbortController()
    const pending = vision.askVision(new Uint8Array([1]), "image/png", "s", "u", controller.signal)
    controller.abort()
    expect(await pending).toBeUndefined()
  })
})

test("vision cancels terminal error bodies", async () => {
  setEnv({ VISION_URL: "http://vision.test/x", VISION_MODEL: "m" })
  let cancelled = false
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("error"))
        },
        cancel() {
          cancelled = true
        },
      }),
      { status: 400 },
    )) as unknown as typeof fetch
  expect(await vision.askVision(new Uint8Array([1]), "image/png", "s", "u")).toBeUndefined()
  expect(cancelled).toBeTrue()
})

test("vision bounds declared and streamed response sizes", async () => {
  setEnv({ VISION_URL: "http://vision.test/x", VISION_MODEL: "m" })
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '{"type":"unsupported"}' } }] }), {
      headers: { "content-length": "512001" },
    })) as unknown as typeof fetch
  expect(await vision.askVision(new Uint8Array([1]), "image/png", "s", "u")).toBeUndefined()
  let cancelled = false
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(512001))
        },
        cancel() {
          cancelled = true
        },
      }),
    )) as unknown as typeof fetch
  expect(await vision.askVision(new Uint8Array([1]), "image/png", "s", "u")).toBeUndefined()
  expect(cancelled).toBeTrue()
})

test("vision rejects oversized images before sending them", async () => {
  setEnv({ VISION_URL: "http://vision.test/x", VISION_MODEL: "m" })
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return reply('{"type":"unsupported"}')
  }) as unknown as typeof fetch
  expect(await vision.askVision(new Uint8Array(4 * 1024 * 1024 + 1), "image/png", "s", "u")).toBeUndefined()
  expect(calls).toBe(0)
})

test("vision sends one or several images over HTTP and rejects invalid batches", async () => {
  const requests: unknown[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      expect(request.method).toBe("POST")
      expect(request.headers.get("content-type")).toBe("application/json")
      requests.push(await request.json())
      return reply('{"type":"unsupported"}')
    },
  })
  setEnv({ VISION_URL: `http://127.0.0.1:${server.port}`, VISION_MODEL: "fixture", VISION_API_KEY: undefined })
  try {
    const first = new Uint8Array([0, 1])
    const second = new Uint8Array([2, 3])
    const third = new Uint8Array([4, 5])
    for (const image of [first, [first, second, third]])
      expect(await vision.askVision(image, "image/png", "Owned fixture", "Inspect the images")).toEqual({
        type: "unsupported",
      })
    expect(requests).toEqual([
      expect.objectContaining({
        model: "fixture",
        messages: [
          { role: "system", content: "Owned fixture" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: "data:image/png;base64,AAE=" } },
              { type: "text", text: "Inspect the images" },
            ],
          },
        ],
      }),
      expect.objectContaining({
        model: "fixture",
        messages: [
          { role: "system", content: "Owned fixture" },
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: "data:image/png;base64,AAE=" } },
              { type: "image_url", image_url: { url: "data:image/png;base64,AgM=" } },
              { type: "image_url", image_url: { url: "data:image/png;base64,BAU=" } },
              { type: "text", text: "Inspect the images" },
            ],
          },
        ],
      }),
    ])
    for (const images of [[], [first, new Uint8Array(vision.MAX_VISION_IMAGE_BYTES + 1)]])
      expect(await vision.askVision(images, "image/png", "Owned fixture", "Inspect the images")).toBeUndefined()
    expect(
      await vision.askVision([first, second], "image/png", "Owned fixture", "Inspect the images", AbortSignal.abort()),
    ).toBeUndefined()
    expect(requests).toHaveLength(2)
  } finally {
    await server.stop(true)
  }
})

test("vision cancels a stalled response body at the deadline", async () => {
  setEnv({ VISION_URL: "http://vision.test/x", VISION_MODEL: "m" })
  let cancelled = false
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream({
        cancel() {
          cancelled = true
        },
      }),
    )) as unknown as typeof fetch
  expect(await vision.askVision(new Uint8Array([1]), "image/png", "s", "u", undefined, 50)).toBeUndefined()
  expect(cancelled).toBeTrue()
})

test("vision does not shorten a provider's Retry-After to fit the budget", async () => {
  setEnv({ VISION_URL: "http://vision.test/x", VISION_MODEL: "m" })
  let calls = 0
  globalThis.fetch = (async () => {
    calls++
    return new Response("limited", { status: 429, headers: { "retry-after": "60" } })
  }) as unknown as typeof fetch
  expect(await vision.askVision(new Uint8Array([1]), "image/png", "s", "u", undefined, 20_000)).toBeUndefined()
  expect(calls).toBe(1)
})
