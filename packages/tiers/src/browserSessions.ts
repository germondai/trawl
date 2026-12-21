import { type BrowserHandle, closeTemporaryContext, newFreshContext } from "@trawl/browser"
import type { BrowserSession, Cookie, CreateBrowserSession } from "@trawl/types"
import type { FrameLocator, Locator, Page } from "patchright"
import type { AcquireOptions } from "./orchestrator"
import { type CaptchaType, type SolveResult, solvePageCaptchas } from "./solvers"
import { toCookies } from "./utils/cookies"
import { RequestBudget, sleep } from "./utils/deadline"
import { type Box, moveMouse, notePointer, type Point, type Size, viewportOf } from "./utils/pointer"
import { normalizeProxy } from "./utils/proxyRotator"
import { RequestValidationError } from "./utils/sanitize"

type Context = Awaited<ReturnType<typeof newFreshContext>>
interface Entry {
  info: BrowserSession
  options: CreateBrowserSession
  context?: Context
  page?: Page
  browser?: BrowserHandle["browser"]
  browserId?: number
  busy: boolean
  requestId?: string
  releaseRetention?: () => void
  stopObservation?: () => void
  requestReplacement?: (reason: string) => void
  closing?: Promise<void>
  opening?: Promise<Context>
  sessionStorage: Map<string, [string, string][]>
}
interface Options {
  observeSessionPage?: (
    page: Page,
    sessionId: string,
    browser: Pick<BrowserHandle, "id" | "headful">,
    busy: () => boolean,
  ) => () => void
  acquireBrowser(domain: string, budgetMs: number, options: AcquireOptions): Promise<BrowserHandle>
  releaseBrowser(handle: BrowserHandle): void
  maxSessions?: number
  ttlMs?: number
  now?: () => number
  defaultProxy?: (id: string) => string | undefined
  requireProxy?: boolean
  trustedProxyCa?: (proxy: string) => Promise<string | undefined>
  networkProxy?: (upstream?: string) => Promise<string>
  directNetworkProxy?: (upstream?: string) => Promise<string>
}

export function validateSessionId(id: unknown): asserts id is string {
  // URL paths normalize . and .. instead of treating them as session IDs.
  if (typeof id !== "string" || !/^(?!\.{1,2}$)[a-zA-Z0-9._-]{1,128}$/.test(id)) {
    throw new RequestValidationError(
      "session ID must contain 1-128 letters, numbers, dots, underscores or hyphens and must not be . or ..",
      400,
    )
  }
}

function stopObservation(entry: Entry) {
  const stop = entry.stopObservation
  entry.stopObservation = undefined
  try {
    stop?.()
  } catch {}
}

// The document a selector is resolved in: the page, or the innermost of the iframes named by
// `frames`, CSS selectors for the iframe elements, outermost first.
function scopeOf(page: Page, frames: readonly string[] = []): Page | FrameLocator {
  return frames.reduce<Page | FrameLocator>((scope, frame) => scope.frameLocator(frame), page)
}

// A request that runs into its deadline retires its session. Waits whose failure the request
// survives give up this long before the deadline, so it can still answer.
const marginOf = (budget: RequestBudget) => Math.min(500, budget.remaining() / 4)

// Playwright's click leaves the pointer in the middle of the element. A click that navigated
// away or removed the element leaves nothing to measure, and the position is then unknown. The
// measurement waits only briefly for the element, and not at all when the deadline is near.
async function centerOf(element: Locator, budget: RequestBudget): Promise<Point | undefined> {
  const timeout = Math.min(100, budget.remaining() - marginOf(budget))
  if (timeout < 1) return undefined
  try {
    const box = await element.boundingBox({ timeout })
    return box ? { x: box.x + box.width / 2, y: box.y + box.height / 2 } : undefined
  } catch {
    return undefined
  }
}

async function clickAndTrack(page: Page, element: Locator, budget: RequestBudget, click: () => Promise<void>) {
  notePointer(page, undefined)
  const before = await centerOf(element, budget)
  await click()
  if (!before) return
  const after = await centerOf(element, budget)
  // A click can move or replace its own target. Its new position is not the pointer position.
  if (after && before.x === after.x && before.y === after.y) notePointer(page, before)
}

function locatorError(error: unknown, name: string): never {
  if (error instanceof Error && /strict mode violation/i.test(error.message))
    throw new RequestValidationError(`${name} matches more than one element; make it specific`, 422)
  if (error instanceof Error && error.name === "TimeoutError")
    throw new RequestValidationError(`${name} was not found or is not visible`, 422)
  throw error
}

// Scrolls the element a hover or mouse targets into view and measures it. One that does not show
// up fails with 422 before the deadline, leaving the session usable.
async function shownBox(element: Locator, budget: RequestBudget, name: string, scroll = true): Promise<Box> {
  const until = Date.now() + budget.remaining() - marginOf(budget)
  const timeout = () => Math.max(1, until - Date.now())
  try {
    if (scroll) await element.scrollIntoViewIfNeeded({ timeout: timeout() })
    const box = await element.boundingBox({ timeout: timeout() })
    if (box && box.width >= 1 && box.height >= 1) return box
  } catch (error) {
    locatorError(error, name)
  }
  throw new RequestValidationError(`${name} was not found or is not visible`, 422)
}

async function hoverCandidateBox(
  element: Locator,
  budget: RequestBudget,
  name = "Hover target",
  scroll = true,
): Promise<Box> {
  const box = await shownBox(element, budget, name, scroll)
  const timeout = Math.max(1, budget.remaining() - marginOf(budget))
  let measured: { rect: Box; visible: Box } | null
  try {
    measured = await element.evaluate(
      (target) => {
        const document = target.ownerDocument
        const view = document.defaultView
        const viewport = document.compatMode === "BackCompat" ? document.body : document.documentElement
        if (!view || !viewport || viewport.clientWidth <= 0 || viewport.clientHeight <= 0) return null
        const rect = target.getBoundingClientRect()
        let left = Math.max(0, rect.left)
        let top = Math.max(0, rect.top)
        let right = Math.min(viewport.clientWidth, rect.right)
        let bottom = Math.min(viewport.clientHeight, rect.bottom)
        const viewportIntersection = { left, top, right, bottom }
        // Camoufox's IntersectionObserver ignores ancestor clipping, so measure the DOM boxes directly.
        const parentOf = (element: Element): Element | null => {
          const root = element.getRootNode()
          return element.parentElement ?? (root instanceof ShadowRoot ? root.host : null)
        }
        let parent = parentOf(target)
        while (parent) {
          const style = view.getComputedStyle(parent)
          const clipX = /^(auto|scroll|hidden|clip)$/.test(style.overflowX)
          const clipY = /^(auto|scroll|hidden|clip)$/.test(style.overflowY)
          if (clipX || clipY) {
            const layout = parent as HTMLElement
            const bounds = parent.getBoundingClientRect()
            // SVG elements have no offset dimensions. Their rendered bounds still give a
            // candidate region; the actual pointer hit is confirmed after moving.
            const hasLayout = layout.offsetWidth > 0 && layout.offsetHeight > 0
            const scaleX = hasLayout ? bounds.width / layout.offsetWidth : 1
            const scaleY = hasLayout ? bounds.height / layout.offsetHeight : 1
            if (clipX) {
              left = Math.max(left, hasLayout ? bounds.left + parent.clientLeft * scaleX : bounds.left)
              right = Math.min(
                right,
                hasLayout ? bounds.left + (parent.clientLeft + parent.clientWidth) * scaleX : bounds.right,
              )
            }
            if (clipY) {
              top = Math.max(top, hasLayout ? bounds.top + parent.clientTop * scaleY : bounds.top)
              bottom = Math.min(
                bottom,
                hasLayout ? bounds.top + (parent.clientTop + parent.clientHeight) * scaleY : bounds.bottom,
              )
            }
          }
          parent = parentOf(parent)
        }
        // Fixed and absolute descendants can escape an ancestor's overflow clip. If those
        // boxes do not overlap, try the measured target in the viewport and confirm the hit.
        if (right <= left || bottom <= top) ({ left, top, right, bottom } = viewportIntersection)
        return {
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          visible: { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) },
        }
      },
      undefined,
      { timeout },
    )
  } catch (error) {
    locatorError(error, name)
  }
  if (
    !measured ||
    measured.rect.width <= 0 ||
    measured.rect.height <= 0 ||
    measured.visible.width <= 0 ||
    measured.visible.height <= 0
  )
    throw new RequestValidationError(`${name} was not found or is not visible`, 422)
  const scaleX = box.width / measured.rect.width
  const scaleY = box.height / measured.rect.height
  return {
    x: box.x + (measured.visible.x - measured.rect.x) * scaleX,
    y: box.y + (measured.visible.y - measured.rect.y) * scaleY,
    width: measured.visible.width * scaleX,
    height: measured.visible.height * scaleY,
  }
}

// Where a frame's own pixels lie in the viewport. `left`, `top`, `width` and `height` are its
// content box, inside the border and padding, which are not part of the framed document. They count
// the frame's own pixels, as the framed document's clientX and clientY do, and `scaleX` and
// `scaleY` convert those to viewport pixels: a CSS transform on the frame or an ancestor scales
// its bounding box, but not its layout sizes.
async function frameLayout(frame: Locator, box: Size, timeout: number) {
  try {
    const layout = await frame.evaluate(
      (element) => {
        const style = getComputedStyle(element)
        const [left, right, top, bottom] = [
          style.paddingLeft,
          style.paddingRight,
          style.paddingTop,
          style.paddingBottom,
        ].map((value) => Number.parseFloat(value) || 0)
        return {
          left: element.clientLeft + left,
          top: element.clientTop + top,
          width: element.clientWidth - left - right,
          height: element.clientHeight - top - bottom,
          offsetWidth: (element as HTMLElement).offsetWidth,
          offsetHeight: (element as HTMLElement).offsetHeight,
        }
      },
      undefined,
      { timeout },
    )
    const sizes = [layout?.left, layout?.top, layout?.width, layout?.height, layout?.offsetWidth, layout?.offsetHeight]
    if (
      !sizes.every(Number.isFinite) ||
      layout.width < 0 ||
      layout.height < 0 ||
      layout.offsetWidth <= 0 ||
      layout.offsetHeight <= 0
    )
      throw new Error("Unavailable frame dimensions")
    // Layout sizes are whole pixels; a difference under one is rounding, not scaling.
    const scale = (drawn: number, laid: number) => (Math.abs(drawn - laid) < 1 ? 1 : drawn / laid)
    return {
      left: layout.left,
      top: layout.top,
      width: layout.width,
      height: layout.height,
      scaleX: scale(box.width, layout.offsetWidth),
      scaleY: scale(box.height, layout.offsetHeight),
    }
  } catch {
    throw new RequestValidationError("Frame content dimensions could not be measured; retry after navigation", 422)
  }
}

// Contexts are owned by this process. Redis clearance cookies cannot preserve
// localStorage, browser identity or a running context across a restart.
export class BrowserSessions {
  private readonly closing = new Set<Entry>()
  private readonly entries = new Map<string, Entry>()
  private readonly now: () => number
  private readonly maxSessions: number
  private readonly ttlMs: number
  private timer?: ReturnType<typeof setInterval>
  private stopped = false

  constructor(private readonly deps: Options) {
    this.now = deps.now ?? Date.now
    this.maxSessions = deps.maxSessions ?? 4
    this.ttlMs = deps.ttlMs ?? 3_600_000
    if (
      !Number.isSafeInteger(this.maxSessions) ||
      this.maxSessions < 1 ||
      !Number.isSafeInteger(this.ttlMs) ||
      this.ttlMs < 1
    )
      throw new Error("Browser session capacity and TTL must be positive integers")
  }

  async create(
    options: CreateBrowserSession = {},
    reuseExisting = false,
    budget?: RequestBudget,
  ): Promise<BrowserSession> {
    budget?.check()
    if (this.stopped) throw new RequestValidationError("Session manager is shutting down", 503)
    if (options.publicOnly && !this.deps.networkProxy)
      throw new RequestValidationError("Public-only sessions are unavailable", 503)
    const id = options.id ?? crypto.randomUUID()
    validateSessionId(id)
    if (reuseExisting) {
      await this.sweep()
      const existing = this.entries.get(id)
      if (existing) return this.info(existing)
    }
    const selectedProxy = options.proxy ?? this.deps.defaultProxy?.(id)
    const proxy = normalizeProxy(selectedProxy) ?? selectedProxy
    if (proxy !== undefined) {
      try {
        const url = new URL(proxy)
        if (!["http:", "https:", "socks5:"].includes(url.protocol) || !url.hostname) throw new Error()
      } catch {
        throw new RequestValidationError("Session proxy must be a valid HTTP, HTTPS or SOCKS5 URL", 400)
      }
    }
    if (this.deps.requireProxy && !proxy)
      throw new RequestValidationError("Minimum tier 4 requires a session proxy", 400)
    await this.sweep()
    if (this.stopped) throw new RequestValidationError("Session manager is shutting down", 503)
    const existing = this.entries.get(id)
    if (existing) {
      if (reuseExisting) return this.info(existing)
      throw new RequestValidationError("Session already exists", 409)
    }
    if ([...this.closing].some((entry) => entry.info.id === id))
      throw new RequestValidationError("Session is closing; retry after cleanup completes", 409)
    if (this.entries.size + this.closing.size >= this.maxSessions)
      throw new RequestValidationError("Browser session limit reached", 429)
    const now = this.now()
    const entry: Entry = {
      info: {
        id,
        createdAt: now,
        expiresAt: now + this.ttlMs,
        busy: false,
        keepPage: Boolean(options.keepPage),
        ...(options.publicOnly ? { publicOnly: true } : {}),
      },
      options: { ...options, proxy },
      busy: false,
      sessionStorage: new Map(),
    }
    this.entries.set(id, entry)
    if (!this.timer) {
      this.timer = setInterval(
        () => {
          void this.sweep()
        },
        Math.min(this.ttlMs, 30_000),
      )
      this.timer.unref?.()
    }
    const ownsBudget = budget === undefined
    budget ??= new RequestBudget(30_000)
    try {
      await this.use(id, "", budget, async () => {})
      return this.info(entry)
    } catch (error) {
      await this.remove(entry)
      throw error
    } finally {
      if (ownsBudget) budget.dispose()
    }
  }

  async list(): Promise<BrowserSession[]> {
    await this.sweep()
    return [...this.entries.values()].map((entry) => this.info(entry))
  }

  async ensure(id: string, maxAgeMs?: number, budget?: RequestBudget): Promise<BrowserSession> {
    budget?.check()
    validateSessionId(id)
    if (maxAgeMs !== undefined && (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0))
      throw new RequestValidationError("Session maximum age must be positive", 400)
    await this.sweep()
    budget?.check()
    const entry = this.entries.get(id)
    if (entry && maxAgeMs !== undefined && this.now() - entry.info.createdAt > maxAgeMs) {
      const options = { ...entry.options }
      await this.destroy(id)
      return this.create({ ...options, id }, true, budget)
    }
    return entry ? this.info(entry) : this.create({ id }, true, budget)
  }

  options(id: string): Readonly<CreateBrowserSession> {
    return { ...this.require(id).options }
  }

  async destroy(id: string): Promise<void> {
    const entry = this.require(id)
    if (entry.busy) throw new RequestValidationError("Session is busy; retry after its request completes", 409)
    await this.remove(entry)
  }

  publicNetworkProxy(id: string): Options["networkProxy"] {
    return this.require(id).options.publicOnly ? this.deps.networkProxy : undefined
  }

  async evaluate(
    id: string,
    expression: string,
    budget: RequestBudget,
    onPage?: (requestId?: string) => void,
  ): Promise<unknown> {
    const result = await this.onKeptPage(id, budget, async (page) => {
      onPage?.(this.require(id).requestId)
      // Camoufox isolates ordinary evaluations from the site's globals and functions.
      return page.evaluate(expression.startsWith("mw:") ? expression : `mw:${expression}`)
    })
    // Playwright reports a JS undefined as-is; JSON responses carry null instead.
    return result === undefined ? null : result
  }

  async cookies(id: string, budget: RequestBudget): Promise<Cookie[]> {
    return this.use(id, "", budget, async (_handle, context) => toCookies(await context.cookies()))
  }

  async solveCaptchas(id: string, budget: RequestBudget, awaitTypes?: CaptchaType[]): Promise<SolveResult> {
    return this.onKeptPage(id, budget, (page) =>
      solvePageCaptchas(page, budget.remaining(), budget.signal, undefined, undefined, 0, awaitTypes),
    )
  }

  async click(
    id: string,
    budget: RequestBudget,
    options: { selector?: string; text?: string; x?: number; y?: number },
  ): Promise<void> {
    return this.onKeptPage(id, budget, async (page) => {
      if (options.selector) {
        const selector = options.selector
        await clickAndTrack(page, page.locator(selector), budget, () =>
          page.click(selector, { timeout: budget.remaining() }),
        )
      } else if (options.text) {
        const element = page.getByText(options.text, { exact: true })
        await clickAndTrack(page, element, budget, () => element.click({ timeout: budget.remaining() }))
      } else if (options.x !== undefined && options.y !== undefined) {
        await page.mouse.click(options.x, options.y)
        notePointer(page, { x: options.x, y: options.y })
      }
    })
  }

  async type(id: string, budget: RequestBudget, selector: string, text: string): Promise<void> {
    return this.onKeptPage(id, budget, async (page) => {
      const field = page.locator(selector)
      await clickAndTrack(page, field, budget, () => field.click({ timeout: budget.remaining() }))
      await field.fill("", { timeout: budget.remaining() })
      // Real key events, one character at a time; a field filled in one step fires none.
      const characters = [...text]
      for (const [index, character] of characters.entries()) {
        await page.keyboard.type(character)
        const share = budget.remaining() / (2 * (characters.length - index))
        await sleep(Math.max(0, Math.min(40 + Math.random() * 110, share)), budget.signal)
      }
    })
  }

  // Moves the real mouse onto an element along a human-shaped path and leaves it resting there,
  // so the page records trusted pointer movement and the element sees it enter. `frame` names
  // the iframes the element is in. Returns where the pointer rests, in viewport pixels.
  async hover(
    id: string,
    budget: RequestBudget,
    target: { selector?: string; text?: string },
    options: { frame?: readonly string[]; steps?: number } = {},
  ): Promise<Point> {
    return this.onKeptPage(id, budget, async (page) => {
      const scope = scopeOf(page, options.frame)
      const element = target.selector
        ? scope.locator(target.selector)
        : scope.getByText(target.text as string, { exact: true })
      const box = await hoverCandidateBox(element, budget)
      const viewport = await viewportOf(page)
      // Rest somewhere inside the visible part of the element, not dead centre.
      let left = Math.max(0, Math.ceil(box.x))
      let top = Math.max(0, Math.ceil(box.y))
      let right = Math.min(viewport.width - 1, Math.ceil(box.x + box.width) - 1)
      let bottom = Math.min(viewport.height - 1, Math.ceil(box.y + box.height) - 1)
      const frames = options.frame ?? []
      for (let index = 0; index < frames.length; index++) {
        const frame = scopeOf(page, frames.slice(0, index)).locator(frames[index])
        // Scrolling a containing frame now would invalidate the target's measured position.
        const visible = await hoverCandidateBox(frame, budget, "Frame", false)
        left = Math.max(left, Math.ceil(visible.x))
        top = Math.max(top, Math.ceil(visible.y))
        right = Math.min(right, Math.ceil(visible.x + visible.width) - 1)
        bottom = Math.min(bottom, Math.ceil(visible.y + visible.height) - 1)
      }
      if (right < left || bottom < top)
        throw new RequestValidationError("Hover target was not found or is not visible", 422)
      const to = {
        x: Math.round(left + Math.max(0, right - left) * (0.3 + Math.random() * 0.4)),
        y: Math.round(top + Math.max(0, bottom - top) * (0.3 + Math.random() * 0.4)),
      }
      await moveMouse(page, to, { signal: budget.signal, maxMs: budget.remaining() / 2, steps: options.steps })
      try {
        // A bare :hover selector only matches links in quirks mode; :scope keeps other targets eligible.
        if (
          !(await element.evaluate((target, selector) => target.matches(selector), ":scope:hover", {
            timeout: Math.max(1, budget.remaining() - marginOf(budget)),
          }))
        )
          throw new RequestValidationError("Hover target does not receive pointer events", 422)
      } catch (error) {
        locatorError(error, "Hover target")
      }
      return to
    })
  }

  // Moves the real mouse to a point along a human-shaped path. The point is in viewport pixels,
  // or relative to the innermost iframe named by `frame`, counted from its content edge as the
  // frame's own clientX and clientY are. Returns where the pointer rests, in viewport pixels.
  async mouse(
    id: string,
    budget: RequestBudget,
    point: Point,
    options: { frame?: readonly string[]; steps?: number } = {},
  ): Promise<Point> {
    return this.onKeptPage(id, budget, async (page) => {
      let to = point
      let frameContent: Box | undefined
      const frames = options.frame ?? []
      if (frames.length) {
        const frame = scopeOf(page, frames.slice(0, -1)).locator(frames[frames.length - 1])
        const box = await shownBox(frame, budget, "Frame")
        const layout = await frameLayout(frame, box, Math.max(1, budget.remaining() - marginOf(budget)))
        if (point.x >= layout.width || point.y >= layout.height)
          throw new RequestValidationError(
            `x and y must fall inside the frame's ${Math.floor(layout.width)}x${Math.floor(layout.height)} content`,
            400,
          )
        to = {
          x: box.x + (layout.left + point.x) * layout.scaleX,
          y: box.y + (layout.top + point.y) * layout.scaleY,
        }
        frameContent = {
          x: box.x + layout.left * layout.scaleX,
          y: box.y + layout.top * layout.scaleY,
          width: layout.width * layout.scaleX,
          height: layout.height * layout.scaleY,
        }
      }
      const viewport = await viewportOf(page)
      if (to.x < 0 || to.y < 0 || to.x >= viewport.width || to.y >= viewport.height)
        throw new RequestValidationError(
          `x and y must fall inside the ${viewport.width}x${viewport.height} viewport`,
          400,
        )
      // Firefox dispatches whole viewport pixels, including points derived from scaled frames.
      const left = Math.max(0, Math.ceil(frameContent?.x ?? 0))
      const top = Math.max(0, Math.ceil(frameContent?.y ?? 0))
      const right = Math.min(
        viewport.width - 1,
        frameContent ? Math.ceil(frameContent.x + frameContent.width) - 1 : viewport.width - 1,
      )
      const bottom = Math.min(
        viewport.height - 1,
        frameContent ? Math.ceil(frameContent.y + frameContent.height) - 1 : viewport.height - 1,
      )
      if (right < left || bottom < top)
        throw new RequestValidationError("Frame has no reachable whole viewport pixel", 422)
      to = {
        x: Math.max(left, Math.min(right, Math.round(to.x))),
        y: Math.max(top, Math.min(bottom, Math.round(to.y))),
      }
      await moveMouse(page, to, { signal: budget.signal, maxMs: budget.remaining() / 2, steps: options.steps })
      return to
    })
  }

  async use<T>(
    id: string,
    domain: string,
    budget: RequestBudget,
    operation: (
      handle: BrowserHandle,
      context: Context,
      storage: Map<string, [string, string][]>,
      page?: Page,
    ) => Promise<T>,
    requirePublicOnly = false,
    requestId?: string,
  ): Promise<T> {
    const entry = this.require(id)
    if (requirePublicOnly && !entry.options.publicOnly)
      throw new RequestValidationError("MCP requires a publicOnly session; create one through POST /sessions", 400)
    if (entry.busy) throw new RequestValidationError("Session is busy; retry after its request completes", 409)
    entry.busy = true
    let handle: BrowserHandle | undefined
    let opening: Promise<Context> | undefined
    try {
      const acquired = await budget.run<BrowserHandle>(() =>
        this.deps
          .acquireBrowser(domain, budget.remaining(), {
            signal: budget.signal,
            headful: entry.options.headful,
            browserId: entry.browserId,
          })
          .then((acquired) => {
            if (budget.signal.aborted) {
              this.deps.releaseBrowser(acquired)
              budget.check()
            }
            return acquired
          }),
      )
      handle = acquired
      budget.check()
      if (this.stopped || this.entries.get(id) !== entry)
        throw new RequestValidationError("Session is no longer available", 410)
      if (entry.browser && entry.browser !== handle.browser) {
        throw new RequestValidationError("Session browser was replaced; create a new session", 410)
      }
      if (!entry.context) {
        entry.releaseRetention = handle.retainBrowser?.()
        entry.requestReplacement = handle.requestBrowserReplacement
        const proxy = entry.options.proxy
        const trustedCa = proxy ? await budget.run(async () => this.deps.trustedProxyCa?.(proxy)) : undefined
        const pendingContext = newFreshContext(handle.browser, {
          proxy: entry.options.publicOnly
            ? await budget.run(async () => this.deps.networkProxy?.(proxy))
            : this.deps.directNetworkProxy
              ? await budget.run(() => this.deps.directNetworkProxy!(proxy))
              : proxy,
          ignoreHttpsErrors: entry.options.ignoreCertificateErrors || Boolean(trustedCa),
          requestReplacement: handle.requestBrowserReplacement,
        })
        opening = pendingContext
        entry.opening = pendingContext
        entry.context = await budget.run(() => pendingContext)
        entry.browser = handle.browser
        entry.browserId = handle.id
        entry.context.once?.("close", () => {
          stopObservation(entry)
          if (this.entries.get(id) === entry) this.entries.delete(id)
          entry.releaseRetention?.()
        })
      }
      if (this.stopped || this.entries.get(id) !== entry)
        throw new RequestValidationError("Session is no longer available", 410)
      const context = entry.context
      if (entry.options.keepPage && (!entry.page || entry.page.isClosed())) {
        stopObservation(entry)
        const page: Page = await budget.run(() => context.newPage())
        entry.page = page
        entry.requestId = undefined
        try {
          entry.stopObservation = this.deps.observeSessionPage?.(
            page,
            id,
            { id: handle.id, headful: handle.headful },
            () => entry.busy,
          )
        } catch {}
      }
      // A failed navigation/setup leaves uncertain page provenance unassigned.
      if (domain) entry.requestId = undefined
      // A scrape moves the mouse without recording where it leaves it, waiting out anti-bot checks
      // or solving CAPTCHAs, so the pointer is unknown during and after one.
      const forgetPointer = () => {
        if (domain && entry.page) notePointer(entry.page, undefined)
      }
      forgetPointer()
      const result = await budget
        .run(() => operation(acquired, context, entry.sessionStorage, entry.page))
        .finally(forgetPointer)
      if (domain) entry.requestId = requestId
      return result
    } catch (error) {
      // A timed out operation can still be mutating storage. Retire its context
      // before releasing the lease; never reuse an uncertain session.
      if (
        budget.signal.aborted ||
        this.stopped ||
        this.entries.get(id) !== entry ||
        !entry.context ||
        (handle && entry.browser !== handle.browser)
      ) {
        await this.remove(entry, handle, opening)
      }
      throw error
    } finally {
      const context = entry.context
      if (context && this.entries.get(id) === entry) {
        let cleanupFailed = false
        await closeTemporaryContext(
          {
            close: async () => {
              try {
                if (entry.options.keepPage) {
                  // The retained page holds its own sessionStorage, so no snapshot is
                  // needed here; only stray extra pages are closed.
                  const retained = entry.page && !entry.page.isClosed() ? entry.page : undefined
                  await Promise.all(
                    context
                      .pages()
                      .filter((page: Page) => page !== retained)
                      .map((page: { close(): Promise<void> }) => page.close()),
                  )
                  if (context.pages().some((page: Page) => page !== retained)) cleanupFailed = true
                } else {
                  const page = context.pages()[0]
                  if (page) {
                    for (const frame of page.frames()) {
                      const snapshot = await frame.evaluate(() => {
                        if (!/^https?:$/.test(location.protocol)) return null
                        try {
                          return { origin: location.origin, values: Object.entries(sessionStorage) }
                        } catch (error) {
                          if (error instanceof DOMException && error.name === "SecurityError") return null
                          throw error
                        }
                      })
                      if (snapshot) entry.sessionStorage.set(snapshot.origin, snapshot.values)
                    }
                    const chars = [...entry.sessionStorage].reduce(
                      (total, [origin, values]) =>
                        total + origin.length + values.reduce((n, [key, value]) => n + key.length + value.length, 0),
                      0,
                    )
                    if (entry.sessionStorage.size > 32 || chars > 5_000_000) cleanupFailed = true
                  }
                  await Promise.all(context.pages().map((page: { close(): Promise<void> }) => page.close()))
                  if (context.pages().length) cleanupFailed = true
                }
              } catch {
                cleanupFailed = true
              }
            },
          },
          () => {
            cleanupFailed = true
          },
          "session page cleanup timed out",
        )
        if (cleanupFailed) await this.remove(entry, handle)
      }
      if (budget.signal.aborted && this.entries.get(id) === entry) await this.remove(entry, handle)
      entry.busy = false
      entry.info.expiresAt = this.now() + this.ttlMs
      if (handle) this.deps.releaseBrowser(handle)
    }
  }

  // Runs an operation on the retained page.
  private async onKeptPage<T>(id: string, budget: RequestBudget, operation: (page: Page) => Promise<T>): Promise<T> {
    if (!this.require(id).options.keepPage)
      throw new RequestValidationError("Session does not retain a page; create it with keepPage", 400)
    return this.use(id, "", budget, async (_handle, _context, _storage, page) => {
      if (!page) throw new RequestValidationError("Session page is unavailable", 410)
      return operation(page)
    })
  }

  async shutdown(): Promise<void> {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await Promise.all([...this.entries.values(), ...this.closing].map((entry) => this.remove(entry)))
  }

  private info(entry: Entry): BrowserSession {
    return { ...entry.info, busy: entry.busy }
  }

  private require(id: string): Entry {
    validateSessionId(id)
    const entry = this.entries.get(id)
    if (!entry) throw new RequestValidationError("Session not found; create a new session", 404)
    if (!entry.busy && this.now() >= entry.info.expiresAt) {
      void this.remove(entry)
      throw new RequestValidationError("Session expired; create a new session", 404)
    }
    return entry
  }

  private async remove(entry: Entry, handle?: BrowserHandle, opening?: Promise<Context>): Promise<void> {
    stopObservation(entry)
    if (this.entries.get(entry.info.id) === entry) this.entries.delete(entry.info.id)
    if (entry.closing) return entry.closing
    entry.sessionStorage.clear()
    this.closing.add(entry)
    const target = opening ?? entry.opening ?? entry.context
    const replacement = handle?.requestBrowserReplacement ?? entry.requestReplacement
    const resource = target
      ? Promise.resolve(target).then((context) => ({
          close: async () => {
            try {
              await context.close()
            } catch {
              replacement?.("session context cleanup failed")
            }
          },
        }))
      : undefined
    entry.closing = closeTemporaryContext(resource, replacement, "session context cleanup timed out").finally(() => {
      entry.releaseRetention?.()
      this.closing.delete(entry)
    })
    await entry.closing
  }

  private async sweep(): Promise<void> {
    await Promise.all(
      [...this.entries.values()]
        .filter((entry) => !entry.busy && this.now() >= entry.info.expiresAt)
        .map((entry) => this.remove(entry)),
    )
  }
}
