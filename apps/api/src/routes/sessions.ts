import { PoolExhaustedError } from "@trawl/browser"
import {
  CAPTCHA_TYPES,
  type CaptchaType,
  normalizeProxy,
  RequestBudget,
  RequestValidationError,
  validateSessionId,
} from "@trawl/tiers"
import type { CreateBrowserSession, SessionEvalRequest } from "@trawl/types"
import { Elysia } from "elysia"
import { captures } from "../captures"
import { getDeps, getPool } from "../deps"
import { metrics } from "../metrics"
import { recordSessionEval } from "../sessionActivity"

function objectBody(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    throw new RequestValidationError("Request body must be a JSON object", 400)
  return body as Record<string, unknown>
}

function maxTimeout(body: unknown): number | undefined {
  const value = (body as { maxTimeout?: unknown }).maxTimeout
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1)
    throw new RequestValidationError("maxTimeout must be a positive number", 400)
  return value
}

function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string" || !value.trim())
    throw new RequestValidationError(`${name} must be a non-empty string`, 400)
  return value
}

function optionalCoordinate(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    throw new RequestValidationError(`${name} must be a non-negative number`, 400)
  return value
}

// One iframe selector, or a list of them from the outermost frame to the innermost.
function optionalFrames(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  const frames = typeof value === "string" ? [value] : value
  if (
    !Array.isArray(frames) ||
    frames.length < 1 ||
    frames.length > 8 ||
    !frames.every((frame) => typeof frame === "string" && frame.trim())
  )
    throw new RequestValidationError("frame must be an iframe selector or a list of 1 to 8 of them", 400)
  return frames
}

function optionalSteps(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 500)
    throw new RequestValidationError("steps must be an integer from 1 to 500", 400)
  return value
}

export function sessionsRoute(deps = getDeps, poolReady: () => unknown = getPool) {
  const sessions = () => {
    if (!poolReady()) throw new RequestValidationError("Browser pool initializing", 503)
    const manager = deps().sessions
    if (!manager) throw new RequestValidationError("Browser sessions are unavailable", 503)
    return manager
  }
  return new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof RequestValidationError || error instanceof PoolExhaustedError) {
        set.status = error instanceof RequestValidationError ? error.statusCode : 429
        return { error: error.message }
      }
      set.status = 500
      return { error: error instanceof Error ? error.message : String(error) }
    })
    .post("/sessions", async ({ body, set }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body))
        throw new RequestValidationError("Request body must be a JSON object", 400)
      const input = body as CreateBrowserSession
      if (input.id !== undefined) validateSessionId(input.id)
      for (const field of ["headful", "ignoreCertificateErrors", "keepPage", "publicOnly"] as const) {
        if (input[field] !== undefined && typeof input[field] !== "boolean")
          throw new RequestValidationError(`${field} must be a boolean`, 400)
      }
      if (input.proxy !== undefined && typeof input.proxy !== "string")
        throw new RequestValidationError("proxy must be a URL string", 400)
      if (input.proxy !== undefined && !input.proxy.trim())
        throw new RequestValidationError("proxy must not be empty", 400)
      const result = await sessions().create({
        id: input.id,
        proxy: normalizeProxy(input.proxy),
        headful: input.headful,
        ignoreCertificateErrors: input.ignoreCertificateErrors,
        keepPage: input.keepPage,
        publicOnly: input.publicOnly,
      })
      set.status = 201
      return result
    })
    .get("/sessions", async () => ({ sessions: await sessions().list() }))
    .post("/sessions/:id/eval", async ({ params, body }) => {
      if (typeof body !== "object" || body === null || Array.isArray(body))
        throw new RequestValidationError("Request body must be a JSON object", 400)
      const input = body as SessionEvalRequest
      if (typeof input.expression !== "string" || !input.expression.trim())
        throw new RequestValidationError("expression must be a non-empty string", 400)
      if (
        input.maxTimeout !== undefined &&
        (typeof input.maxTimeout !== "number" || !Number.isFinite(input.maxTimeout) || input.maxTimeout < 1)
      )
        throw new RequestValidationError("maxTimeout must be a positive number", 400)
      const budget = new RequestBudget(input.maxTimeout ?? deps().defaultMaxTimeout ?? 60_000)
      try {
        validateSessionId(params.id)
        let pageRequestId: string | undefined
        return {
          value: await recordSessionEval(
            metrics,
            captures,
            params.id,
            input.expression,
            () =>
              sessions().evaluate(params.id, input.expression, budget, (id) => {
                pageRequestId = id
              }),
            () => pageRequestId,
          ),
        }
      } finally {
        budget.dispose()
      }
    })
    .get("/sessions/:id/cookies", async ({ params }) => {
      const budget = new RequestBudget(deps().defaultMaxTimeout ?? 60_000)
      try {
        return { cookies: await sessions().cookies(params.id, budget) }
      } finally {
        budget.dispose()
      }
    })
    .post("/sessions/:id/click", async ({ params, body }) => {
      const input = objectBody(body) as { selector?: unknown; text?: unknown; x?: unknown; y?: unknown }
      const target = {
        selector: optionalText(input.selector, "selector"),
        text: optionalText(input.text, "text"),
        x: optionalCoordinate(input.x, "x"),
        y: optionalCoordinate(input.y, "y"),
      }
      if (!target.selector && !target.text && (target.x === undefined || target.y === undefined))
        throw new RequestValidationError("click requires selector, text, or x/y coordinates", 400)
      const budget = new RequestBudget(maxTimeout(body) ?? deps().defaultMaxTimeout ?? 30_000)
      try {
        await sessions().click(params.id, budget, target)
        return { status: "ok" }
      } finally {
        budget.dispose()
      }
    })
    .post("/sessions/:id/type", async ({ params, body }) => {
      const input = objectBody(body) as { selector?: unknown; text?: unknown }
      const selector = optionalText(input.selector, "selector")
      if (!selector) throw new RequestValidationError("selector must be a non-empty string", 400)
      if (typeof input.text !== "string") throw new RequestValidationError("text must be a string", 400)
      const budget = new RequestBudget(maxTimeout(body) ?? deps().defaultMaxTimeout ?? 30_000)
      try {
        await sessions().type(params.id, budget, selector, input.text)
        return { status: "ok" }
      } finally {
        budget.dispose()
      }
    })
    .post("/sessions/:id/hover", async ({ params, body }) => {
      const input = objectBody(body) as { selector?: unknown; text?: unknown; frame?: unknown; steps?: unknown }
      const target = { selector: optionalText(input.selector, "selector"), text: optionalText(input.text, "text") }
      if (!target.selector && !target.text) throw new RequestValidationError("hover requires selector or text", 400)
      const options = { frame: optionalFrames(input.frame), steps: optionalSteps(input.steps) }
      const budget = new RequestBudget(maxTimeout(body) ?? deps().defaultMaxTimeout ?? 30_000)
      try {
        return { status: "ok", ...(await sessions().hover(params.id, budget, target, options)) }
      } finally {
        budget.dispose()
      }
    })
    .post("/sessions/:id/mouse", async ({ params, body }) => {
      const input = objectBody(body) as { x?: unknown; y?: unknown; frame?: unknown; steps?: unknown }
      const x = optionalCoordinate(input.x, "x")
      const y = optionalCoordinate(input.y, "y")
      if (x === undefined || y === undefined)
        throw new RequestValidationError("mouse requires x and y coordinates", 400)
      const options = { frame: optionalFrames(input.frame), steps: optionalSteps(input.steps) }
      const budget = new RequestBudget(maxTimeout(body) ?? deps().defaultMaxTimeout ?? 30_000)
      try {
        return { status: "ok", ...(await sessions().mouse(params.id, budget, { x, y }, options)) }
      } finally {
        budget.dispose()
      }
    })
    .post("/sessions/:id/solveCaptchas", async ({ params, body }) => {
      const input = (body === undefined ? {} : objectBody(body)) as { awaitTypes?: unknown }
      const known = CAPTCHA_TYPES as readonly unknown[]
      if (
        input.awaitTypes !== undefined &&
        (!Array.isArray(input.awaitTypes) || !input.awaitTypes.every((type) => known.includes(type)))
      )
        throw new RequestValidationError(`awaitTypes must be an array of: ${CAPTCHA_TYPES.join(", ")}`, 400)
      const budget = new RequestBudget(maxTimeout(input) ?? deps().defaultMaxTimeout ?? 180_000)
      try {
        const result = await sessions().solveCaptchas(params.id, budget, input.awaitTypes as CaptchaType[] | undefined)
        return { attempted: result.attempted, solved: result.solved }
      } finally {
        budget.dispose()
      }
    })
    .delete("/sessions/:id", async ({ params }) => {
      await sessions().destroy(params.id)
      return { status: "ok" }
    })
}
