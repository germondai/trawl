import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import type { Page } from "patchright"
import * as subprocess from "../src/solvers/subprocess"

const realFetch = globalThis.fetch
const saved = {
  url: process.env.STT_URL,
  model: process.env.STT_MODEL,
  key: process.env.STT_API_KEY,
  format: process.env.STT_FORMAT,
  ffmpeg: process.env.FFMPEG_PATH,
}

afterEach(() => {
  globalThis.fetch = realFetch
  for (const [name, value] of [
    ["STT_URL", saved.url],
    ["STT_MODEL", saved.model],
    ["STT_API_KEY", saved.key],
    ["STT_FORMAT", saved.format],
    ["FFMPEG_PATH", saved.ffmpeg],
  ] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

// Settings are read when the module loads, so each case imports a fresh copy.
let copy = 0
async function loadStt(env: Record<string, string>) {
  Object.assign(process.env, { STT_FORMAT: "" }, env)
  return (await import(`../src/solvers/stt?case=${++copy}`)) as typeof import("../src/solvers/stt")
}

function captureFetch(reply: string) {
  const seen: { url: string; form?: FormData; headers?: Record<string, string> } = { url: "" }
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.url = String(url)
    seen.form = init?.body as FormData
    seen.headers = init?.headers as Record<string, string>
    return new Response(reply)
  }) as typeof fetch
  return seen
}

describe("STT_MODEL for in-memory audio", () => {
  test("sends the configured model and keeps the container extension in the file name", async () => {
    process.env.FFMPEG_PATH = "trawl-fixture-missing-ffmpeg"
    const stt = await loadStt({ STT_URL: "http://stt.test/v1/audio/transcriptions", STT_MODEL: "qwen-asr" })
    const seen = captureFetch("Type one of the two following words spoken by me. Target. Knowledge.")

    const text = await stt.transcribeAudioBytes(new Uint8Array([1, 2, 3, 4]))

    expect(seen.url).toBe("http://stt.test/v1/audio/transcriptions")
    expect(seen.form?.get("model")).toBe("qwen-asr")
    const file = seen.form?.get("file")
    if (!(file instanceof File)) throw new Error("Missing audio upload")
    expect(file.name).toBe("audio.aac")
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(seen.form?.get("response_format")).toBe("text")
    expect(text).toBe("type one of the two following words spoken by me. target. knowledge.")
  })

  test("defaults to whisper-1 when STT_MODEL is unset", async () => {
    delete process.env.STT_MODEL
    const stt = await loadStt({ STT_URL: "http://stt.test/v1/audio/transcriptions" })
    const seen = captureFetch("ok")

    await stt.transcribeAudioBytes(new Uint8Array([1]), undefined, "clip.wav")

    expect(seen.form?.get("model")).toBe("whisper-1")
    expect((seen.form?.get("file") as File | null)?.name).toBe("clip.wav")
  })

  test("sends the bearer key only to the configured endpoint", async () => {
    const stt = await loadStt({ STT_URL: "http://stt.test/x", STT_API_KEY: "secret" })
    const seen = captureFetch("ok")

    await stt.transcribeAudioBytes(new Uint8Array([1]))

    expect(seen.headers?.Authorization).toBe("Bearer secret")
  })

  test("returns nothing when the recogniser answers with an error", async () => {
    const stt = await loadStt({ STT_URL: "http://stt.test/x" })
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch

    expect(await stt.transcribeAudioBytes(new Uint8Array([1]))).toBeUndefined()
  })
})

// Uncompressed stereo silence, with a different sample rate from the requested output.
function wavFixture(rate = 48_000, seconds = 0.1) {
  const pcm = Buffer.alloc(Math.ceil(rate * seconds) * 4)
  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 4, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

const ffmpegTest = Bun.which("ffmpeg") ? test : test.skip
const conversionDirectories = async () =>
  (await readdir(tmpdir())).filter((name) => name.startsWith("trawl-stt-")).sort()

describe("STT_FORMAT", () => {
  test("rejects an unsupported format before any request", async () => {
    await expect(loadStt({ STT_FORMAT: "../wav" })).rejects.toThrow("STT_FORMAT must be empty, wav or flac")
  })

  ffmpegTest("converts in-memory audio to real mono 16 kHz PCM WAV and cleans up", async () => {
    const before = await conversionDirectories()
    let file: File | undefined
    let uploadHeaders = ""
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        uploadHeaders = (await request.clone().text()).split("\r\n\r\n")[0] ?? ""
        file = (await request.formData()).get("file") as File
        return new Response("ok")
      },
    })
    try {
      const stt = await loadStt({ STT_URL: server.url.href, STT_FORMAT: ".wav" })
      expect(await stt.transcribeAudioBytes(wavFixture(), undefined, "source.audio")).toBe("ok")
      expect(file?.name).toBe("audio.wav")
      const bytes = Buffer.from(await (file as File).arrayBuffer())
      expect(bytes.toString("ascii", 0, 4)).toBe("RIFF")
      expect(bytes.toString("ascii", 8, 16)).toBe("WAVEfmt ")
      expect(bytes.readUInt16LE(20)).toBe(1)
      expect(bytes.readUInt16LE(22)).toBe(1)
      expect(bytes.readUInt32LE(24)).toBe(16_000)
      expect(bytes.readUInt16LE(34)).toBe(16)
      expect(uploadHeaders).toMatch(/content-type: audio\/wav/i)
      expect(stt.sttSettings.STT_FORMAT).toBe("wav")
      expect(await conversionDirectories()).toEqual(before)
    } finally {
      server.stop(true)
    }
  })

  ffmpegTest("converts downloaded audio to FLAC while preserving the page download lifecycle", async () => {
    const stt = await loadStt({ STT_URL: "http://stt.test/x", STT_FORMAT: "flac" })
    const seen = captureFetch("ok")
    let disposed = false
    const page = {
      request: {
        get: async () => ({
          body: async () => wavFixture(),
          status: () => 200,
          headers: () => ({ "content-type": "audio/wav" }),
          dispose: async () => {
            disposed = true
          },
        }),
      },
    } as unknown as Page
    expect(await stt.transcribeAudio("https://audio.example/fixture", undefined, page, 1000)).toBe("ok")
    const file = seen.form?.get("file") as File
    expect(file.name).toBe("audio.flac")
    expect(file.type).toBe("audio/flac")
    expect(Buffer.from(await file.arrayBuffer()).toString("ascii", 0, 4)).toBe("fLaC")
    expect(disposed).toBe(true)
  })

  test("does not submit oversized input or already-cancelled work", async () => {
    const stt = await loadStt({ STT_URL: "http://stt.test/x", STT_FORMAT: "wav" })
    const seen = captureFetch("must not be called")
    expect(await stt.transcribeAudioBytes(new Uint8Array(2 * 1024 * 1024 + 1))).toBeUndefined()
    expect(await stt.transcribeAudioBytes(wavFixture(), AbortSignal.abort())).toBeUndefined()
    expect(seen.url).toBe("")
  })

  test.each(["caller", "deadline"])("cleans up active conversion after %s cancellation", async (reason) => {
    const caller = new AbortController()
    const deadline = new AbortController()
    const started = Promise.withResolvers<string>()
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      expect(ms).toBe(15_000)
      return deadline.signal
    })
    const converter = spyOn(subprocess, "runFfmpeg").mockImplementation((args, signal) => {
      const input = args[args.indexOf("-i") + 1]
      if (!input) throw new Error("Missing converter input")
      const work = subprocess.runSubprocess([process.execPath, "-e", "setInterval(() => {}, 1000)"], signal)
      started.resolve(input)
      return work
    })
    let pending: Promise<string | undefined> | undefined
    try {
      const stt = await loadStt({ STT_URL: "http://stt.test/x", STT_FORMAT: "wav" })
      const seen = captureFetch("must not be called")
      pending = stt.transcribeAudioBytes(wavFixture(), caller.signal)
      const input = await started.promise
      expect(await Bun.file(input).exists()).toBe(true)
      const controller = reason === "caller" ? caller : deadline
      controller.abort()
      expect(await pending).toBeUndefined()
      expect(await Bun.file(input).exists()).toBe(false)
      expect(seen.url).toBe("")
    } finally {
      caller.abort()
      await pending
      converter.mockRestore()
      timeout.mockRestore()
    }
  })

  ffmpegTest("rejects invalid media and oversized converted output without submitting partial audio", async () => {
    const before = await conversionDirectories()
    const stt = await loadStt({ STT_URL: "http://stt.test/x", STT_FORMAT: "wav" })
    const seen = captureFetch("must not be called")
    expect(await stt.transcribeAudioBytes(new Uint8Array([1, 2, 3]))).toBeUndefined()
    expect(await stt.transcribeAudioBytes(wavFixture(1000, 200))).toBeUndefined()
    expect(seen.url).toBe("")
    expect(await conversionDirectories()).toEqual(before)
  })
})

describe("language for in-memory audio", () => {
  test("tells Whisper which language the clip is in", async () => {
    const stt = await loadStt({ STT_URL: "http://stt.test/v1/audio/transcriptions" })
    const seen = captureFetch("dois quatro cinco")
    await stt.transcribeAudioBytes(new Uint8Array([1]), undefined, "clip.wav", "pt")
    expect(seen.form?.get("language")).toBe("pt")
  })

  test("defaults to English", async () => {
    const stt = await loadStt({ STT_URL: "http://stt.test/v1/audio/transcriptions" })
    const seen = captureFetch("one two three")
    await stt.transcribeAudioBytes(new Uint8Array([1]))
    expect(seen.form?.get("language")).toBe("en")
  })
})
