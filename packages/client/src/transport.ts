import { $fetch, type FetchResponse } from "ofetch"
import { TrawlError } from "./errors"
import { isBytes, isRecord } from "./responses"
import { parseEvents, type StreamEvent, type StreamOptions, validStreamCursor } from "./stream"
import type { RequestOptions, TrawlOptions } from "./types"

function baseURL(input = "http://localhost:8191"): string {
  const relative = input.startsWith("/") && !input.startsWith("//")
  const url = new URL(input, relative ? "http://trawl.invalid" : undefined)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new TypeError("baseURL must be an HTTP(S) URL without credentials, query or fragment")
  if (input.startsWith("//")) throw new TypeError("baseURL must not be a protocol-relative URL")
  return (relative ? url.pathname : url.href).replace(/\/+$/, "")
}

function checkTimeout(value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 2_147_483_647))
    throw new TypeError("timeoutMs must be an integer from 1 to 2147483647")
}

function checkMaximum(value: number): void {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647)
    throw new TypeError("maxResponseBytes must be an integer from 1 to 2147483647")
}

async function waitFor<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let cancel = () => {}
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(new Error("Request stopped"))
    signal.addEventListener("abort", cancel, { once: true })
    if (signal.aborted) cancel()
  })
  try {
    return await Promise.race([operation, stopped])
  } finally {
    signal.removeEventListener("abort", cancel)
  }
}

function closeReader(reader: ReadableStreamDefaultReader<Uint8Array> | undefined, cancel: boolean): void {
  if (!reader) return
  if (cancel)
    try {
      void reader.cancel().catch(() => {})
    } catch {}
  try {
    reader.releaseLock()
  } catch {}
}

async function readBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
  maximum: number,
  label: string,
): Promise<Uint8Array> {
  let buffer = new Uint8Array(0)
  let used = 0
  let chunks = 0
  while (true) {
    const chunk = await waitFor(reader.read(), signal)
    if (chunk.done) return buffer.slice(0, used)
    if (!isBytes(chunk.value)) throw new TrawlError(`Invalid ${label} byte stream`, { kind: "protocol" })
    // Eager providers must yield so deadlines and caller cancellation can run.
    if (++chunks % 256 === 0) await waitFor(new Promise<void>((resolve) => setTimeout(resolve, 0)), signal)
    const size = used + chunk.value.byteLength
    if (size > maximum) throw new TrawlError(`${label} exceeds the ${maximum} byte client limit`, { kind: "protocol" })
    if (size > buffer.byteLength) {
      const grown = new Uint8Array(Math.min(maximum, Math.max(65536, size, buffer.byteLength * 2)))
      grown.set(buffer.subarray(0, used))
      buffer = grown
    }
    buffer.set(chunk.value, used)
    used = size
  }
}

interface TransportRequest extends RequestOptions {
  method?: "GET" | "POST" | "DELETE"
  body?: object
}

export class Transport {
  #http: ReturnType<typeof $fetch.create>
  #timeoutMs: number | undefined
  #maxResponseBytes: number

  constructor(options: TrawlOptions) {
    checkTimeout(options.timeoutMs)
    this.#maxResponseBytes = options.maxResponseBytes ?? 64 * 1024 * 1024
    checkMaximum(this.#maxResponseBytes)
    const headers = new Headers(options.headers)
    if (options.apiKey !== undefined) {
      if (!options.apiKey.trim()) throw new TypeError("apiKey must not be empty")
      headers.set("authorization", `Bearer ${options.apiKey.trim()}`)
    }
    this.#timeoutMs = options.timeoutMs
    this.#http = $fetch.create(
      { baseURL: baseURL(options.baseURL), headers, retry: 0, redirect: "manual", ignoreResponseError: true },
      { fetch: (options.fetch ?? globalThis.fetch) as typeof globalThis.fetch },
    )
  }

  #open(
    path: string,
    signal: AbortSignal,
    options: Pick<TransportRequest, "method" | "body"> & { headers?: HeadersInit } = {},
  ): Promise<FetchResponse<ReadableStream<Uint8Array>>> {
    const pending = this.#http.raw<ReadableStream<Uint8Array>, "stream">(path, {
      ...options,
      responseType: "stream",
      signal,
    })
    void pending.then(
      (response) => {
        // A custom fetch may deliver a body after the caller has already left.
        if (signal.aborted)
          try {
            void response._data?.cancel().catch(() => {})
          } catch {}
      },
      () => {},
    )
    return waitFor(pending, signal)
  }

  async request<T>(path: string, options: TransportRequest, valid: (value: unknown) => value is T): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs
    checkTimeout(timeoutMs)
    const maximum = options.maxResponseBytes ?? this.#maxResponseBytes
    checkMaximum(maximum)
    const controller = new AbortController()
    let timedOut = false
    let consumed = false
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const abort = () => controller.abort()
    options.signal?.addEventListener("abort", abort, { once: true })
    if (options.signal?.aborted) abort()
    const timer = timeoutMs
      ? setTimeout(() => {
          if (!controller.signal.aborted) {
            timedOut = true
            controller.abort()
          }
        }, timeoutMs)
      : undefined
    try {
      if (controller.signal.aborted) throw new TrawlError("TRAWL request aborted", { kind: "aborted" })
      const response = await this.#open(path, controller.signal, {
        method: options.method ?? "GET",
        body: options.body,
      })
      reader = response._data?.getReader()
      if (Number(response.headers.get("content-length")) > maximum)
        throw new TrawlError(`TRAWL response exceeds the ${maximum} byte client limit`, { kind: "protocol" })
      let data: unknown
      if (reader) {
        const text = new TextDecoder().decode(await readBytes(reader, controller.signal, maximum, "TRAWL response"))
        try {
          // Keep ofetch's protection when parsed data is later merged by callers.
          data = JSON.parse(text, (key, value: unknown) =>
            key === "__proto__" || (key === "constructor" && isRecord(value) && "prototype" in value)
              ? undefined
              : value,
          )
        } catch {
          data = text
        }
      }
      consumed = true
      if (controller.signal.aborted) throw new Error("Request cancelled")
      const id = response.headers.get("x-trawl-request-id")
      if (response.status < 200 || response.status >= 300) {
        const message = isRecord(data)
          ? typeof data.error === "string"
            ? data.error
            : typeof data.message === "string"
              ? data.message
              : undefined
          : undefined
        throw new TrawlError(message || `TRAWL API returned HTTP ${response.status}`, {
          kind: "api",
          status: response.status,
          data,
          retryAfter: response.headers.get("retry-after") ?? undefined,
          ...(id && /^[a-zA-Z0-9_-]{1,80}$/.test(id) ? { requestId: id } : {}),
        })
      }
      if (!valid(data))
        throw new TrawlError("Unexpected TRAWL API response", { kind: "protocol", status: response.status, data })
      return data
    } catch (error) {
      if (error instanceof TrawlError) throw error
      if (controller.signal.aborted)
        throw new TrawlError(timedOut ? "TRAWL request timed out" : "TRAWL request aborted", {
          kind: timedOut ? "timeout" : "aborted",
        })
      throw new TrawlError("Could not reach the TRAWL API", { kind: "network" })
    } finally {
      clearTimeout(timer)
      if (!consumed) controller.abort()
      options.signal?.removeEventListener("abort", abort)
      closeReader(reader, !consumed)
    }
  }

  async bytes(path: string, options: RequestOptions = {}, maximum: number = 8 * 1024 * 1024): Promise<Uint8Array> {
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs ?? 15000
    checkTimeout(timeoutMs)
    const controller = new AbortController()
    let timedOut = false
    let completed = false
    const abort = () => controller.abort()
    options.signal?.addEventListener("abort", abort, { once: true })
    if (options.signal?.aborted) abort()
    const timer = setTimeout(() => {
      if (!controller.signal.aborted) {
        timedOut = true
        controller.abort()
      }
    }, timeoutMs)
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    try {
      if (controller.signal.aborted) throw new Error("Aborted")
      const response = await this.#open(path, controller.signal, { method: "GET" })
      reader = response._data?.getReader()
      if (response.status < 200 || response.status >= 300)
        throw new TrawlError(`Artifact API returned HTTP ${response.status}`, { kind: "api", status: response.status })
      if (!reader) throw new TrawlError("Artifact API returned no body", { kind: "protocol" })
      if (Number(response.headers.get("content-length")) > maximum)
        throw new TrawlError(`Artifact exceeds the ${maximum / 1048576} MiB client limit`, { kind: "protocol" })
      const bytes = await readBytes(reader, controller.signal, maximum, "Artifact")
      completed = true
      return bytes
    } catch (error) {
      if (controller.signal.aborted)
        throw new TrawlError(timedOut ? "Artifact read timed out" : "Artifact read aborted", {
          kind: timedOut ? "timeout" : "aborted",
        })
      if (error instanceof TrawlError) throw error
      throw new TrawlError("Could not read the saved artifact", { kind: "network" })
    } finally {
      clearTimeout(timer)
      if (!completed) controller.abort()
      options.signal?.removeEventListener("abort", abort)
      closeReader(reader, !completed)
    }
  }

  async *events<T>(
    path: string,
    options: StreamOptions,
    valid: (value: unknown) => value is T,
  ): AsyncGenerator<StreamEvent<T>> {
    if (options.cursor !== undefined && !validStreamCursor(options.cursor)) throw new TypeError("Invalid stream cursor")
    const connectMs = options.connectTimeoutMs ?? this.#timeoutMs ?? 15_000
    const idleMs = options.idleTimeoutMs ?? 35_000
    checkTimeout(connectMs)
    checkTimeout(idleMs)
    const controller = new AbortController()
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    const abort = () => {
      controller.abort()
      closeReader(reader, true)
      reader = undefined
    }
    options.signal?.addEventListener("abort", abort, { once: true })
    if (options.signal?.aborted) abort()
    let timedOut = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const clearDeadline = () => {
      clearTimeout(timer)
      timer = undefined
    }
    const deadline = (ms: number) => {
      clearDeadline()
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, ms)
    }
    try {
      if (controller.signal.aborted) throw new Error("Aborted")
      deadline(connectMs)
      const response = await this.#open(path, controller.signal, {
        method: "GET",
        headers: options.cursor ? { "Last-Event-ID": options.cursor } : {},
      })
      clearDeadline()
      if (response._data?.getReader) reader = response._data.getReader()
      if (!response.ok)
        throw new TrawlError(`TRAWL stream returned HTTP ${response.status}`, {
          kind: "api",
          status: response.status,
          retryAfter: response.headers.get("retry-after") ?? undefined,
        })
      if (!response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream") || !reader)
        throw new TrawlError("Expected an event stream", { kind: "protocol" })
      const source = reader
      let chunks = 0
      const read = async () => {
        if (controller.signal.aborted) throw new Error("Aborted")
        if (timer === undefined) deadline(idleMs)
        const chunk = await waitFor(source.read(), controller.signal)
        if (chunk.done || chunk.value?.byteLength) clearDeadline()
        if (++chunks % 256 === 0)
          await waitFor(new Promise<void>((resolve) => setTimeout(resolve, 0)), controller.signal)
        return chunk
      }
      for await (const entry of parseEvents(read, valid)) {
        if (controller.signal.aborted) throw new Error("Aborted")
        yield entry
      }
      throw new TrawlError("TRAWL event stream closed", { kind: "network" })
    } catch (error) {
      if (controller.signal.aborted)
        throw new TrawlError(timedOut ? "TRAWL stream timed out" : "TRAWL stream aborted", {
          kind: timedOut ? "timeout" : "aborted",
        })
      if (error instanceof TrawlError) throw error
      throw new TrawlError("Could not read the TRAWL stream", { kind: "network" })
    } finally {
      clearDeadline()
      controller.abort()
      options.signal?.removeEventListener("abort", abort)
      closeReader(reader, true)
    }
  }
}
