// Proxy pool with sticky-per-domain routing, round-robin fallback, and failure cooldown.
// Sourced from a user-supplied comma-separated list or line-delimited file - TRAWL never
// fetches or trusts any third-party proxy list.

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

export const proxyIdentity = (url: string): string => createHash("sha256").update(url).digest("hex")

const COOLDOWN_MS = 5 * 60 * 1000 // 5 minutes - matches the plan's "time-boxed cooldown"

// Normalizes the per-request `proxy` field at the API boundary into a single URL string.
// Prowlarr's Cardigann flow serializes proxy config as an object {url, username, password};
// other callers send a plain URL string. Playwright's `newContext({proxy})` expects
// `server` to be a string - passing the object through untyped crashes with
// `proxy.server: expected string, got object` (issue #12).
//
// Returns undefined for null/undefined/empty/non-string-non-object inputs.
// Credentials (if present in the object form) are URL-encoded and embedded into the URL
// so downstream code keeps treating proxy as a single string.
export function normalizeProxy(input?: unknown): string | undefined {
  if (input == null) return
  if (typeof input === "string") {
    const trimmed = input.trim()
    return trimmed ? trimmed.replace(/^socks5h:\/\//i, "socks5://") : undefined
  }
  if (typeof input === "object" && input) {
    const endpoint = input as Record<string, unknown>
    const server = normalizeProxy(
      typeof endpoint.url === "string"
        ? endpoint.url
        : typeof endpoint.server === "string"
          ? endpoint.server
          : undefined,
    )
    if (!server) return
    const user = typeof endpoint.username === "string" && endpoint.username.length > 0 ? endpoint.username : undefined
    const pass = typeof endpoint.password === "string" && endpoint.password.length > 0 ? endpoint.password : undefined
    if (!user && !pass) return server
    const schemeMatch = server.match(/^([a-z][a-z0-9+\-.]*:\/\/)(.*)$/i)
    if (!schemeMatch) return server
    const creds = `${encodeURIComponent(user ?? "")}:${encodeURIComponent(pass ?? "")}`
    return `${schemeMatch[1]}${creds}@${schemeMatch[2]}`
  }
  return
}

interface ProxyState {
  url: string
  id: string
  badUntil: number
}

export type ProxySelection = "failover" | "roundrobin" | "random"

export class ProxyPool {
  private proxies: ProxyState[]
  private cursor = 0
  private stickyByDomain = new Map<string, string>()
  private selection: ProxySelection

  constructor(urls: string[], selection: ProxySelection = "failover") {
    this.proxies = urls
      .map(normalizeProxy)
      .filter((url) => url !== undefined)
      .map((url) => ({ url, id: proxyIdentity(url), badUntil: 0 }))
    this.selection = selection
  }

  // Builds a pool from a comma-separated env var and/or a line-delimited file (one proxy
  // per line, '#' comments allowed). A single URL still works - it's just a 1-element list.
  // Returns undefined if neither source yields any proxies, so callers can treat "no proxy
  // configured" the same way they did with the old single-string PROXY_URL/RESIDENTIAL_PROXY_URL.
  static fromEnv(urlListEnv?: string, fileEnv?: string, selection: ProxySelection = "failover") {
    const urls: string[] = []
    if (urlListEnv) {
      urls.push(
        ...urlListEnv
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      )
    }
    if (fileEnv) {
      try {
        const lines = readFileSync(fileEnv, "utf-8")
          .split("\n")
          .map((s) => s.trim())
          .filter((s) => s && !s.startsWith("#"))
        urls.push(...lines)
      } catch (err) {
        console.warn(`[proxy] failed to read proxy list file ${fileEnv}:`, err instanceof Error ? err.message : err)
      }
    }
    return urls.length > 0 ? new ProxyPool(urls, selection) : undefined
  }

  get size(): number {
    return this.proxies.length
  }

  hasAvailable(): boolean {
    const now = Date.now()
    return this.proxies.some((proxy) => proxy.badUntil <= now)
  }

  resolve(id: string): string | undefined {
    return this.proxies.find((proxy) => proxy.id === id && proxy.badUntil <= Date.now())?.url
  }

  private available(): ProxyState[] {
    const now = Date.now()
    return this.proxies.filter((p) => p.badUntil <= now)
  }

  private nextRoundRobin(): ProxyState | undefined {
    const now = Date.now()
    for (let offset = 0; offset < this.proxies.length; offset++) {
      const index = (this.cursor + offset) % this.proxies.length
      const proxy = this.proxies[index]
      if (proxy && proxy.badUntil <= now) {
        this.cursor = (index + 1) % this.proxies.length
        return proxy
      }
    }
  }

  // Selection happens once when a scrape enters a proxy-backed tier. The orchestrator
  // keeps that result fixed for the attempt, including a headful retry. A blocked
  // attempt may call next() again after markBad() to perform its bounded failover.
  next(domain?: string) {
    const available = this.available()
    if (available.length === 0) return

    if (this.selection === "failover" && domain) {
      const sticky = this.stickyByDomain.get(domain)
      if (sticky && available.some((p) => p.url === sticky)) return sticky
    }

    const proxy =
      this.selection === "random" ? available[Math.floor(Math.random() * available.length)] : this.nextRoundRobin()
    if (!proxy) return
    if (this.selection === "failover" && domain) this.stickyByDomain.set(domain, proxy.url)
    return proxy.url
  }

  random() {
    const available = this.available()
    if (available.length === 0) return
    return available[Math.floor(Math.random() * available.length)].url
  }

  // Puts a proxy in cooldown after a tier reports "blocked"/"ip-blocked" for it - skipped
  // by next()/random() until the cooldown expires. Also drops any sticky-domain mapping
  // pointing at it so the next call for that domain picks a different proxy.
  markBad(url: string): void {
    const entry = this.proxies.find((p) => p.url === url)
    if (entry) entry.badUntil = Date.now() + COOLDOWN_MS
    for (const [domain, sticky] of this.stickyByDomain) {
      if (sticky === url) this.stickyByDomain.delete(domain)
    }
  }
}
