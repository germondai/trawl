import net from "node:net"
import tls from "node:tls"
import {
  isSafeHttpMethod,
  isValidMethod,
  type OrchestratorDeps,
  proxySanitizeHeaders,
  RESPONSE_HOP_BY_HOP_HEADERS,
  ScrapeError,
  scrape,
} from "@trawl/tiers"
import { captures } from "../captures"
import { captureRequestInput } from "../historyCapture"
import { requestId, safeUrl } from "../logger"
import { metrics } from "../metrics"
import { runLoggedScrape } from "../requestLogging"
import { MitmCa } from "./ca"
import { ChallengeCache, type ChallengeMode } from "./challengeCache"
import { decodedBody } from "./decodedBody"
import {
  directForwardHttp,
  directForwardHttps,
  type ForwardResult,
  type ForwardResultBuffered,
  type ForwardResultStream,
} from "./directForward"
import { writeResponse, writeResponseFromBuffer, writeResponseFromStream } from "./httpResponse"
import { registerLocalProxy } from "./localTrust"
import { responseFromBlockedEvidence, responseFromScrapeResult } from "./responsePolicy"

// General forward proxy with browser-backed challenge escalation. HTTPS is
// MITM-terminated, so expose it only to clients that trust this instance's CA.

const MAX_HEADER_BYTES = 64 * 1024

function proxyRequestContext(input: { url: string; method: string; headers: Record<string, string>; body?: Buffer }) {
  if ((input.body?.byteLength ?? 0) > (captures?.policy.artifactBytes ?? 0))
    return { operation: "scrape" as const, parameters: {}, requestReason: "artifact-byte-limit" }
  let body: string | undefined, bodyEncoding: "base64" | undefined
  if (input.body) {
    try {
      body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(input.body)
    } catch {
      body = input.body.toString("base64")
      bodyEncoding = "base64"
    }
  }
  return {
    operation: "scrape" as const,
    bodyEncoding,
    parameters: { url: input.url, method: input.method, headers: proxySanitizeHeaders(input.headers), body },
  }
}

function captureDirect(
  id: string,
  response?: ForwardResultBuffered,
  input?: { url: string; method: string; headers: Record<string, string>; body?: Buffer },
) {
  if (!captures?.enabled) return
  try {
    const entry = metrics.request(id)
    if (!entry) return
    const text =
      response && /^(?:text\/|application\/(?:json|[^;]*xml))/i.test(response.contentType)
        ? decodedBody(response.body, response.headers["content-encoding"], captures.policy.artifactBytes)?.toString(
            "utf8",
          )
        : undefined
    let savedInput: { request?: string; requestReason?: string } = {}
    if (captures.policy.request && input) {
      if ((input.body?.byteLength ?? 0) > captures.policy.artifactBytes)
        savedInput = { requestReason: "artifact-byte-limit" }
      else {
        const context = {
          source: "proxy",
          ...proxyRequestContext(input),
        }
        savedInput = captureRequestInput(captures, context)
        if (response && savedInput.request) {
          const enriched = captureRequestInput(captures, { ...context, response: { headers: response.headers } })
          if (enriched.request) savedInput = enriched
        }
      }
    }
    captures.capture({
      requestId: id,
      requestAt: entry.at,
      html: text,
      contentType: response?.contentType,
      ...savedInput,
    })
  } catch {
    // Optional history never changes proxy delivery or buffering policy.
  }
}

export const shouldBypassTier0 = (alwaysScrape: boolean | undefined, cachedMode: ChallengeMode | undefined): boolean =>
  alwaysScrape === true || cachedMode === "cf"

export interface MitmProxyOptions {
  port: number
  caDir: string
  deps: OrchestratorDeps
  host: string
  maxTier?: 1 | 2 | 3 | 4
  maxTimeout?: number
  alwaysScrape?: boolean
  escalate429?: boolean
  // Re-encode browser-rendered HTML into the upstream declared charset instead
  // of UTF-8, for clients that decode with the indexer's request encoding.
  preserveCharset?: boolean
  debug?: boolean
}

export interface MitmProxyHandle {
  ca: MitmCa
  server: net.Server
  tlsServers: tls.Server[]
  unregisterTrust: () => void
}

type ProxyOptions = MitmProxyOptions & { challengeCache: ChallengeCache }

export function startMitmProxy(options: MitmProxyOptions): MitmProxyHandle {
  const opts: ProxyOptions = { ...options, challengeCache: new ChallengeCache({ ttlMs: 5 * 60 * 1000 }) }
  const ca = new MitmCa(opts.caDir)

  // Per-host loopback TLS terminators. We know the target host from the CONNECT line, so
  // each host gets its own real listening TLS server whose base cert is that host's leaf -
  // no SNI routing needed (Bun's node:tls doesn't invoke SNICallback, and can't drive a
  // handshake via emit("connection"), so a real listening server per host is the reliable
  // path). On CONNECT we bridge the raw client socket to the matching server's loopback
  // port; it terminates TLS natively and hands us the decrypted stream.
  const tlsPorts = new Map<string, Promise<number>>()
  const tlsServers: tls.Server[] = []

  function tlsPortFor(host: string): Promise<number> {
    const existing = tlsPorts.get(host)
    if (existing) return existing
    const p = new Promise<number>((resolve, reject) => {
      const srv = tls.createServer({ key: ca.leafKeyPem, cert: ca.leafCertPem(host) }, (tlsSocket) => {
        tlsSocket.on("error", () => tlsSocket.destroy())
        serveRequests(tlsSocket, host, opts)
      })
      srv.on("error", reject)
      srv.listen(0, "127.0.0.1", () => {
        const address = srv.address()
        if (!address || typeof address === "string") {
          reject(new Error("TLS terminator did not bind to a TCP port"))
          return
        }
        tlsServers.push(srv)
        resolve(address.port)
      })
    })
    tlsPorts.set(host, p)
    return p
  }

  const server = net.createServer((clientSocket) => {
    const chunks: Buffer[] = []
    let total = 0
    const onData = (chunk: Buffer) => {
      chunks.push(chunk)
      total += chunk.length
      const first = Buffer.concat(chunks, total)
      const headerEnd = first.indexOf("\r\n\r\n")
      if (headerEnd < 0) {
        if (total > MAX_HEADER_BYTES) clientSocket.destroy()
        return
      }
      clientSocket.off("data", onData)
      if (headerEnd + 4 > MAX_HEADER_BYTES) {
        clientSocket.destroy()
        return
      }
      const firstLine = first.subarray(0, headerEnd).toString("latin1").split("\r\n", 1)[0] ?? ""
      const [method, target] = firstLine.split(" ")

      if (method === "CONNECT") {
        void handleConnect(clientSocket, target ?? "", tlsPortFor, first.subarray(headerEnd + 4))
      } else {
        handlePlainHttp(clientSocket, first, opts).catch(() => clientSocket.destroy())
      }
    }
    clientSocket.on("data", onData)
    clientSocket.on("error", () => clientSocket.destroy())
  })

  server.on("error", (err) => console.error("[proxy] server error:", err instanceof Error ? err.message : err))
  server.listen(opts.port, opts.host, () => {
    console.log(`[proxy] MITM forward proxy on ${opts.host}:${opts.port}  (CA: ${ca.caCertPath})`)
  })

  const unregisterTrust = registerLocalProxy({ server, configuredPort: opts.port, ca: ca.caCertPem })
  return { ca, server, tlsServers, unregisterTrust }
}

// Graceful shutdown - stops accepting new connections and closes existing ones.
// Called from lifecycle.ts on SIGTERM/SIGINT before the browser pool shutdown.
export async function shutdownMitmProxy(handle: MitmProxyHandle, timeoutMs = 5_000): Promise<void> {
  handle.unregisterTrust()
  const serverClosed = new Promise<void>((resolve) => {
    if (!handle.server.listening) {
      resolve()
      return
    }
    handle.server.close(() => resolve())
  })

  for (const srv of handle.tlsServers) {
    const closeAllConnections = (srv as tls.Server & { closeAllConnections?: () => void }).closeAllConnections
    closeAllConnections?.call(srv)
    srv.close()
  }

  await Promise.race([serverClosed, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs))])
}

// CONNECT host:port → 200, then bridge the raw client socket to the host's loopback TLS
// terminator. We pause first because reading the CONNECT line left the socket flowing -
// pipe() resumes it once the bridge is wired, so the client's ClientHello isn't dropped.
async function handleConnect(
  clientSocket: net.Socket,
  target: string,
  tlsPortFor: (host: string) => Promise<number>,
  initial: Buffer,
): Promise<void> {
  const host = target.split(":")[0] ?? ""
  if (!host) {
    clientSocket.destroy()
    return
  }
  clientSocket.pause()
  let port: number
  try {
    port = await tlsPortFor(host)
  } catch {
    clientSocket.destroy()
    return
  }
  clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n", () => {
    const upstream = net.connect(port, "127.0.0.1", () => {
      if (initial.length) upstream.write(initial)
      clientSocket.pipe(upstream)
      upstream.pipe(clientSocket)
    })
    upstream.on("error", () => clientSocket.destroy())
    clientSocket.on("error", () => upstream.destroy())
    clientSocket.once("close", () => upstream.destroy())
    upstream.once("close", () => clientSocket.end())
  })
}

// Read one HTTP/1.1 request off the decrypted stream, re-issue it through the browser,
// and write the solved response back. We answer one request per TLS connection and close
// (Connection: close) - clients open a fresh CONNECT per request, which keeps parsing
// trivial and lets each request pick up the freshest cached session.
function serveRequests(stream: tls.TLSSocket, host: string, opts: ProxyOptions): void {
  const chunks: Buffer[] = []
  let total = 0

  const onData = (chunk: Buffer) => {
    chunks.push(chunk)
    total += chunk.length
    const buf = Buffer.concat(chunks)
    const headerEnd = buf.indexOf("\r\n\r\n")

    if (headerEnd === -1) {
      if (total > MAX_HEADER_BYTES) stream.destroy()
      return
    }

    const headerText = buf.subarray(0, headerEnd).toString("latin1")
    const lines = headerText.split("\r\n")
    const [method = "GET", path = "/"] = (lines[0] ?? "").split(" ")
    const headers = parseHeaders(lines.slice(1))

    const contentLength = Number(headers["content-length"] ?? "0")
    const bodyStart = headerEnd + 4
    const bodyAvailable = buf.length - bodyStart
    if (contentLength > 0 && bodyAvailable < contentLength) return // wait for full body

    stream.off("data", onData)
    // Raw body bytes - UTF-8 decoding would corrupt binary uploads (PDFs, .torrent
    // POSTs, etc.). proxyRequest() forwards them as Buffer.
    const body = contentLength > 0 ? buf.subarray(bodyStart, bodyStart + contentLength) : undefined
    const url = `https://${headers.host ?? host}${path}`

    // WebSocket upgrade: skip HTTP framing entirely, relay raw bytes between client
    // and upstream after the 101 Switching Protocols handshake. CF bypass doesn't
    // apply (most WS servers aren't behind CF; if they are, client retries through
    // browser which handles WS in-page).
    const upgradeValue = (headers.upgrade ?? "").toLowerCase()
    if (upgradeValue.includes("websocket")) {
      const target = new URL(`https://${headers.host ?? host}`)
      void proxyWebSocket(stream, method, path, headers, target.hostname, target.port ? Number(target.port) : 443, true)
      return
    }

    void proxyRequest(stream, url, method, headers, body, opts)
  }

  stream.on("data", onData)
}

// WebSocket relay for HTTPS-tunneled traffic (CONNECT → MITM-terminated).
// Re-encrypts bytes via a fresh TLS connection to upstream; once the 101
// Switching Protocols handshake completes, both sockets are raw-byte-piped
// in both directions. Connection: close is handled by client disconnect or
// upstream EOF.
async function proxyWebSocket(
  clientSocket: net.Socket,
  method: string,
  path: string,
  headers: Record<string, string>,
  host: string,
  port: number,
  isHttps: boolean,
): Promise<void> {
  const upstream = isHttps
    ? tls.connect({ host, port, servername: host, minVersion: "TLSv1.2" })
    : net.createConnection({ host, port })

  await new Promise<void>((resolve) => {
    const cleanup = () => {
      try {
        clientSocket.destroy()
      } catch {}
      try {
        upstream.destroy()
      } catch {}
    }

    upstream.once("error", () => {
      cleanup()
      resolve()
    })
    clientSocket.once("error", () => {
      cleanup()
      resolve()
    })

    upstream.once(isHttps ? "secureConnect" : "connect", () => {
      // Forward the Upgrade request verbatim, minus hop-by-hop headers.
      const requestLines = [`${method} ${path} HTTP/1.1`]
      for (const [k, v] of Object.entries(headers)) {
        const lower = k.toLowerCase()
        if (RESPONSE_HOP_BY_HOP_HEADERS.has(lower)) continue
        requestLines.push(`${k}: ${v}`)
      }
      requestLines.push("Connection: Upgrade", `Upgrade: ${headers.upgrade ?? "websocket"}`)
      upstream.write(`${requestLines.join("\r\n")}\r\n\r\n`)

      // Read until end of HTTP response headers (\r\n\r\n). For 101 Switching
      // Protocols there is no body - once we see the blank line, both sides
      // speak raw WebSocket frames.
      const chunks: Buffer[] = []
      let totalBytes = 0
      const onData = (chunk: Buffer) => {
        chunks.push(chunk)
        totalBytes += chunk.length
        const combined = Buffer.concat(chunks, totalBytes)
        const headerEnd = combined.indexOf("\r\n\r\n")
        if (headerEnd < 0) {
          if (totalBytes > 64 * 1024) {
            upstream.off("data", onData)
            cleanup()
            resolve()
          }
          return
        }
        upstream.off("data", onData)
        // Forward the entire response (including any bytes past the header
        // terminator - rare for 101 but defensive).
        clientSocket.write(combined.subarray(0, headerEnd + 4))
        if (headerEnd + 4 < combined.length) {
          clientSocket.write(combined.subarray(headerEnd + 4))
        }
        // Both sides now speak raw WebSocket frames - bidirectional byte pipe.
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
        resolve()
      }
      upstream.on("data", onData)
    })

    upstream.once("close", () => {
      try {
        clientSocket.destroy()
      } catch {}
      resolve()
    })
    clientSocket.once("close", () => {
      try {
        upstream.destroy()
      } catch {}
      resolve()
    })
  })
}

// New request entry point used by serveRequests. Tier 0 = direct TCP/TLS forward
// to upstream with challenge detection. On challenge, escalate to the existing
// tier pipeline (`scrape()` from @trawl/tiers - Tier 1 plain HTTP, Tier 2 cached
// browser session, Tier 3 fresh CF solve, Tier 4 residential).
//
async function proxyRequest(
  stream: net.Socket,
  url: string,
  method: string,
  clientHeaders: Record<string, string>,
  body: Buffer | undefined,
  opts: ProxyOptions,
): Promise<void> {
  if (stream.destroyed) return
  let domain: string
  try {
    domain = new URL(url).hostname
  } catch {
    writeResponse(stream, 400, Buffer.from("bad URL"))
    return
  }

  const sanitized = proxySanitizeHeaders(clientHeaders) ?? {}
  // Only safe methods may be escalated after the origin has seen the first request.
  const canEscalate = isSafeHttpMethod(method)
  const challengeCache = canEscalate && !sanitized.cookie && !sanitized.authorization ? opts.challengeCache : undefined
  const cachedMode = challengeCache?.get(domain)
  if (shouldBypassTier0(opts.alwaysScrape, cachedMode)) {
    if (opts.debug && opts.alwaysScrape) console.log(`[proxy] Tier 0 bypassed for ${safeUrl(url)} -> scrape()`)
    return await serveViaScrape(stream, url, method, clientHeaders, body, opts)
  }

  // Tier 0 performs a normal direct request. Small responses are buffered so
  // challenge detection sees the complete HTML; only explicit video/large-file
  // responses are returned as streams by directForward.
  const useHttps = url.startsWith("https://")
  let tier0: ForwardResult
  const tier0Started = Date.now()
  const traceId = requestId()
  const finish = metrics.startRequest(traceId, "proxy", url, method)
  const trace = { id: traceId, finish }
  try {
    metrics.recordTierZeroAttempt()
    const controller = new AbortController()
    const disconnect = () => controller.abort()
    stream.once("close", disconnect)
    try {
      if (useHttps) {
        const parsed = new URL(url)
        tier0 = await directForwardHttps({
          host: parsed.hostname,
          port: parsed.port ? Number(parsed.port) : 443,
          method,
          path: `${parsed.pathname}${parsed.search}`,
          headers: sanitized,
          body,
          skipChallengeDetection: !canEscalate,
          signal: controller.signal,
        })
      } else {
        tier0 = await directForwardHttp({
          url,
          method,
          headers: sanitized,
          body,
          skipChallengeDetection: !canEscalate,
          signal: controller.signal,
        })
      }
    } catch (err) {
      tier0 = { mode: "error", error: err instanceof Error ? err : new Error(String(err)) }
    } finally {
      stream.off("close", disconnect)
    }
    if (stream.destroyed) {
      if (tier0.mode === "stream") tier0.socket.destroy()
      metrics.record({
        requestId: traceId,
        method,
        source: "proxy",
        url,
        durationMs: Date.now() - tier0Started,
        statusCode: 499,
      })
      return
    }

    if (tier0.mode === "error") {
      if (opts.debug) console.log(`[proxy] Tier 0 error for ${safeUrl(url)}: ${tier0.error.message}`)
      if (!canEscalate && tier0.requestSent !== false) {
        metrics.record({
          requestId: traceId,
          method,
          source: "proxy",
          url,
          durationMs: Date.now() - tier0Started,
          statusCode: 502,
        })
        writeResponseFromBuffer(
          stream,
          502,
          { "content-type": "text/plain; charset=utf-8", "proxy-status": "trawl; error=http_protocol_error" },
          Buffer.from("Upstream request failed; request was not replayed"),
          "text/plain; charset=utf-8",
          method,
        )
        return
      }
      return await serveViaScrape(stream, url, method, clientHeaders, body, opts, undefined, trace)
    }

    if (
      canEscalate &&
      opts.escalate429 &&
      tier0.status === 429 &&
      (tier0.mode === "stream" || !tier0.challengeDetected)
    ) {
      if (opts.debug) console.log(`[proxy] Tier 0 HTTP 429 for ${safeUrl(url)} -> optional scrape fallback`)
      // Keep the original response for a failed solve. Rate limiting alone does not
      // establish a persistent challenge on this host, so do not update its cache.
      if (tier0.mode === "stream") {
        tier0.socket.setTimeout(0)
        stream.once("close", () => tier0.mode === "stream" && tier0.socket.destroy())
      }
      return await serveViaScrape(stream, url, method, clientHeaders, body, opts, tier0, trace)
    }

    if (tier0.mode === "stream") {
      if (opts.debug) console.log(`[proxy] Tier 0 stream for ${safeUrl(url)} -> ${tier0.status}`)
      challengeCache?.set(domain, "direct")
      metrics.record({
        requestId: traceId,
        method,
        source: "proxy",
        url,
        durationMs: Date.now() - tier0Started,
        tier: 0,
        statusCode: tier0.status,
      })
      writeResponseFromStream(
        stream,
        tier0.status,
        tier0.headers,
        tier0.socket,
        tier0.contentType,
        body?.length ?? 0,
        tier0.prefix,
        method,
      )
      captureDirect(traceId, undefined, { url, method, headers: clientHeaders, body })
      return
    }

    if (canEscalate && tier0.challengeDetected) {
      if (opts.debug) console.log(`[proxy] Tier 0 challenge for ${safeUrl(url)} -> escalating to scrape()`)
      challengeCache?.set(domain, "cf")
      return await serveViaScrape(stream, url, method, clientHeaders, body, opts, undefined, trace)
    }

    challengeCache?.set(domain, "direct")
    metrics.record({
      requestId: traceId,
      method,
      source: "proxy",
      url,
      durationMs: Date.now() - tier0Started,
      tier: 0,
      statusCode: tier0.status,
    })
    writeResponseFromBuffer(stream, tier0.status, tier0.headers, tier0.body, tier0.contentType, method)
    captureDirect(traceId, tier0, { url, method, headers: clientHeaders, body })
  } finally {
    finish?.()
  }
}

// Tier 1+ fallback: reissue through the existing browser-backed scrape pipeline.
// Used when Tier 0 detects a challenge, encounters a network error, or sees the
// domain in challengeCache as "cf".
function terminalBlockedEvidence(error: ScrapeError) {
  const evidence = error.blockedEvidence
  const terminal = error.timings.at(-1)
  if (
    !evidence?.html ||
    !terminal ||
    terminal.tier !== evidence.tier ||
    terminal.status !== evidence.status ||
    terminal.reason !== evidence.reason
  ) {
    return undefined
  }
  return evidence
}

function writeOriginalResponse(
  stream: net.Socket,
  response: ForwardResultBuffered | ForwardResultStream,
  requestBodyLength: number,
  method: string,
): void {
  if (response.mode === "buffer") {
    writeResponseFromBuffer(stream, response.status, response.headers, response.body, response.contentType, method)
  } else {
    writeResponseFromStream(
      stream,
      response.status,
      response.headers,
      response.socket,
      response.contentType,
      requestBodyLength,
      response.prefix,
      method,
    )
    response.socket.resume()
  }
}

export async function serveViaScrape(
  stream: net.Socket,
  url: string,
  method: string,
  clientHeaders: Record<string, string>,
  body: Buffer | undefined,
  opts: MitmProxyOptions,
  rateLimitResponse?: ForwardResultBuffered | ForwardResultStream,
  trace?: { id: string; finish?: () => void },
): Promise<void> {
  if (stream.destroyed) {
    if (rateLimitResponse?.mode === "stream") rateLimitResponse.socket.destroy()
    return
  }
  const controller = new AbortController()
  const signal = opts.deps.signal ? AbortSignal.any([controller.signal, opts.deps.signal]) : controller.signal
  const disconnect = () => {
    controller.abort(new DOMException("Proxy client disconnected", "AbortError"))
    if (rateLimitResponse?.mode === "stream") rateLimitResponse.socket.destroy()
  }
  stream.once("close", disconnect)
  try {
    if (!isValidMethod(method)) {
      if (trace) metrics.record({ requestId: trace.id, method, source: "proxy", url, durationMs: 0, statusCode: 400 })
      writeResponse(stream, 400, Buffer.from(`unsupported method: ${method}`), "text/plain; charset=utf-8")
      return
    }
    const scrapeResult = await runLoggedScrape(
      "proxy",
      {
        url,
        method,
        headers: proxySanitizeHeaders(clientHeaders) ?? undefined,
        body: body?.toString("utf8"),
        maxTier: isSafeHttpMethod(method) ? opts.maxTier : 1,
        maxTimeout: opts.maxTimeout,
        blockedEvidence: true,
      },
      { ...opts.deps, signal, trustedProxyHeaders: true },
      scrape,
      trace?.id,
      metrics,
      undefined,
      trace?.finish,
      captures,
      rateLimitResponse ? (result) => Boolean(result && result.statusCode < 400) : undefined,
      captures?.policy.request ? proxyRequestContext({ url, method, headers: clientHeaders, body }) : undefined,
    )
    if (signal.aborted || stream.destroyed) {
      if (rateLimitResponse?.mode === "stream") rateLimitResponse.socket.destroy()
      stream.destroy()
      return
    }
    if (rateLimitResponse && scrapeResult.statusCode >= 400) {
      writeOriginalResponse(stream, rateLimitResponse, body?.length ?? 0, method)
      if (trace)
        captureDirect(trace.id, rateLimitResponse.mode === "buffer" ? rateLimitResponse : undefined, {
          url,
          method,
          headers: clientHeaders,
          body,
        })
      return
    }
    if (rateLimitResponse?.mode === "stream") rateLimitResponse.socket.destroy()
    if (opts.debug)
      console.log(
        `[proxy] scrape() tier ${scrapeResult.tier} for ${url} -> ${scrapeResult.statusCode} html=${scrapeResult.html?.length ?? 0}b body=${scrapeResult.body?.length ?? 0}b`,
      )

    if (opts.debug) {
      for (const t of scrapeResult.timings) {
        console.log(`  tier ${t.tier}: ${t.status} (${t.durationMs}ms) ${t.reason ?? ""}`)
      }
    }

    // Browser tiers expose decoded navigation bodies. responseFromScrapeResult
    // removes upstream representation headers that no longer describe those
    // bytes; Tier 1 remains byte-faithful. With preserveCharset, rendered HTML
    // is re-encoded into the declared legacy charset instead of UTF-8.
    const response = responseFromScrapeResult(scrapeResult, { preserveCharset: opts.preserveCharset })
    if (opts.debug) {
      console.log(
        `[proxy] writeResponseFromBuffer status=${scrapeResult.statusCode || 200} payload=${response.body.length}b contentType=${response.contentType}`,
      )
    }
    writeResponseFromBuffer(
      stream,
      scrapeResult.statusCode || 200,
      response.headers,
      response.body,
      response.contentType,
      method,
    )
  } catch (err) {
    if (signal.aborted || stream.destroyed) {
      if (rateLimitResponse?.mode === "stream") rateLimitResponse.socket.destroy()
      stream.destroy()
      return
    }
    if (rateLimitResponse) {
      if (opts.debug)
        console.log(`[proxy] HTTP 429 fallback failed for ${safeUrl(url)} -> preserving original response`)
      writeOriginalResponse(stream, rateLimitResponse, body?.length ?? 0, method)
      if (trace)
        captureDirect(trace.id, rateLimitResponse.mode === "buffer" ? rateLimitResponse : undefined, {
          url,
          method,
          headers: clientHeaders,
          body,
        })
      return
    }
    const evidence = err instanceof ScrapeError ? terminalBlockedEvidence(err) : undefined
    if (evidence) {
      const response = responseFromBlockedEvidence(evidence)
      if (opts.debug) {
        console.log(
          `[proxy] scrape() caught terminal challenge for ${url} (reason: ${evidence.reason}) -> passing through blocked evidence (${response.statusCode})`,
        )
      }
      writeResponseFromBuffer(
        stream,
        response.statusCode,
        response.headers,
        response.body,
        response.contentType,
        method,
      )
      return
    }

    console.error("[proxy] scrape() failed for", safeUrl(url), err instanceof Error ? err.message : err)
    writeResponseFromBuffer(
      stream,
      502,
      { "Content-Type": "text/plain; charset=utf-8", "Proxy-Status": "trawl; error=proxy_internal_error" },
      Buffer.from(`TRAWL proxy error: ${err instanceof Error ? err.message : String(err)}`),
      "text/plain; charset=utf-8",
      method,
    )
  } finally {
    stream.off("close", disconnect)
  }
}

// Minimal plain-HTTP (non-TLS) proxy support, mainly for completeness / http:// targets.
async function handlePlainHttp(clientSocket: net.Socket, first: Buffer, opts: ProxyOptions): Promise<void> {
  // Accumulate full HTTP headers before dispatching - needed to detect Upgrade: websocket
  // and to know where the body starts. The first chunk from the main listener is already
  // a complete request in most cases (curl/Chromium send headers + small body in one packet),
  // so check the boundary inline before waiting for another 'data' event.
  const chunks: Buffer[] = [first]
  let total = first.length
  let onData: ((chunk: Buffer) => void) | undefined

  const tryDispatch = (): boolean => {
    const buf = Buffer.concat(chunks, total)
    const headerEnd = buf.indexOf("\r\n\r\n")
    if (headerEnd < 0) {
      if (total > MAX_HEADER_BYTES) {
        clientSocket.destroy()
        return true
      }
      return false
    }

    const headerText = buf.subarray(0, headerEnd).toString("latin1")
    const lines = headerText.split("\r\n")
    const [method = "GET", absUrl = ""] = (lines[0] ?? "").split(" ")
    const headers = parseHeaders(lines.slice(1))

    // WebSocket upgrade on plain HTTP (ws://): relay raw bytes between client
    // and upstream after the 101 Switching Protocols handshake.
    const upgradeValue = (headers.upgrade ?? "").toLowerCase()
    if (upgradeValue.includes("websocket")) {
      try {
        const parsed = new URL(absUrl)
        const isHttps = parsed.protocol === "wss:"
        proxyWebSocket(
          clientSocket,
          method,
          `${parsed.pathname}${parsed.search}`,
          headers,
          parsed.hostname,
          parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
          isHttps,
        ).catch(() => {})
      } catch {
        clientSocket.destroy()
      }
      return true
    }

    if (!/^https?:\/\//.test(absUrl)) {
      clientSocket.destroy()
      return true
    }

    const contentLength = Number(headers["content-length"] ?? "0")
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      writeResponseFromBuffer(
        clientSocket,
        400,
        { "content-type": "text/plain; charset=utf-8" },
        Buffer.from("invalid Content-Length"),
        "text/plain; charset=utf-8",
      )
      return true
    }
    if (buf.length < headerEnd + 4 + contentLength) return false
    if (onData) clientSocket.off("data", onData)

    const body = contentLength > 0 ? buf.subarray(headerEnd + 4, headerEnd + 4 + contentLength) : undefined
    void proxyRequest(clientSocket, absUrl, method, headers, body, opts)
    return true
  }

  if (tryDispatch()) return

  await new Promise<void>((resolve) => {
    onData = (chunk: Buffer) => {
      chunks.push(chunk)
      total += chunk.length
      if (tryDispatch()) resolve()
    }
    clientSocket.on("data", onData)
    clientSocket.once("error", () => {
      clientSocket.destroy()
      resolve()
    })
  })
}

function parseHeaders(lines: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of lines) {
    const idx = line.indexOf(":")
    if (idx > 0) out[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim()
  }
  return out
}
