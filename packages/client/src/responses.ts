import type {
  BlockedEvidence,
  BrowserSession,
  CapturedResponseEntry,
  ConsoleLogEntry,
  Cookie,
  DashboardSnapshot,
  ExtractResponse,
  FaviconEntry,
  HealthResponse,
  NetworkLogEntry,
  PageMetadata,
  PoolStats,
  PoolSummary,
  ReadResponse,
  RuntimeMemory,
  ScrapeResponse,
  ServerInfoResponse,
  StatsResponse,
  TierResult,
  WafDetection,
} from "../../types/src/api"

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export const isBytes = (value: unknown): value is Uint8Array =>
  ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]"

const finiteNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)
const positiveNumber = (value: unknown): value is number => finiteNumber(value) && value >= 0
const optionalString = (value: unknown): boolean => value === undefined || typeof value === "string"
const isByte = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 255
const isNavigationBody = (value: unknown): boolean =>
  isRecord(value) &&
  (value.type === "Buffer"
    ? Array.isArray(value.data) && value.data.every(isByte)
    : Object.entries(value).every(([key, byte]) => /^(0|[1-9][0-9]*)$/.test(key) && isByte(byte)))
const stringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((item) => typeof item === "string")
const isTier = (value: unknown): value is TierResult["tier"] =>
  typeof value === "number" && [1, 2, 3, 4].includes(value)
const label = (value: unknown): value is string => typeof value === "string" && value.length <= 256
const requestId = (value: unknown): boolean =>
  value === undefined || (typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value))
export const isWafDetection = (value: unknown): value is WafDetection =>
  isRecord(value) &&
  value.engine === "wafmeow" &&
  label(value.version) &&
  typeof value.state === "string" &&
  ["complete", "incomplete", "unavailable"].includes(value.state) &&
  Array.isArray(value.products) &&
  value.products.length <= 256 &&
  value.products.every(label) &&
  (value.sourceTier === undefined ||
    (typeof value.sourceTier === "number" && [1, 2, 3, 4].includes(value.sourceTier))) &&
  (value.durationMs === undefined || positiveNumber(value.durationMs)) &&
  (value.reason === undefined ||
    (typeof value.reason === "string" &&
      ["not-installed", "timeout", "busy", "failed", "no-response"].includes(value.reason))) &&
  (value.detailsTruncated === undefined || typeof value.detailsTruncated === "boolean") &&
  (value.incompleteProducts === undefined ||
    (Array.isArray(value.incompleteProducts) &&
      value.incompleteProducts.length <= 256 &&
      value.incompleteProducts.every(label))) &&
  (value.matches === undefined ||
    (Array.isArray(value.matches) &&
      value.matches.length <= 32 &&
      value.matches.every(
        (match) =>
          isRecord(match) &&
          label(match.product) &&
          typeof match.schema === "number" &&
          Number.isSafeInteger(match.schema) &&
          match.schema >= 1 &&
          Array.isArray(match.fingerprints) &&
          match.fingerprints.length <= 16 &&
          match.fingerprints.every(
            (ref) =>
              isRecord(ref) &&
              typeof ref.fingerprint === "number" &&
              Number.isSafeInteger(ref.fingerprint) &&
              ref.fingerprint >= 1 &&
              ref.evidence === 0,
          ),
      ))) &&
  (value.diagnostics === undefined ||
    (Array.isArray(value.diagnostics) &&
      value.diagnostics.length <= 16 &&
      value.diagnostics.every(
        (item) =>
          isRecord(item) &&
          typeof item.code === "string" &&
          ["body_truncated", "missing_response", "invalid_engine", "invalid_evidence", "transport_error"].includes(
            item.code,
          ) &&
          (item.evidence === 0 || item.evidence === -1),
      )))

const optionalCaptchaOutcomes = (value: unknown): boolean =>
  value === undefined ||
  (Array.isArray(value) &&
    value.every(
      (item) => isRecord(item) && label(item.kind) && (item.outcome === "solved" || item.outcome === "failed"),
    ))

export const isTierResult = (value: unknown): value is TierResult =>
  isRecord(value) &&
  isTier(value.tier) &&
  typeof value.status === "string" &&
  ["success", "blocked", "needs-js", "timeout", "error", "skipped"].includes(value.status) &&
  positiveNumber(value.durationMs) &&
  optionalString(value.reason) &&
  optionalCaptchaOutcomes(value.captchas)

export const isBlockedEvidence = (value: unknown): value is BlockedEvidence =>
  isRecord(value) &&
  isTier(value.tier) &&
  value.tier !== 1 &&
  (value.status === "blocked" || value.status === "timeout") &&
  typeof value.url === "string" &&
  typeof value.html === "string" &&
  optionalString(value.reason) &&
  (value.statusCode === undefined || finiteNumber(value.statusCode)) &&
  (value.htmlTruncated === undefined || typeof value.htmlTruncated === "boolean") &&
  optionalString(value.screenshot)

const isConsoleLog = (value: unknown): value is ConsoleLogEntry =>
  isRecord(value) &&
  typeof value.level === "string" &&
  ["SEVERE", "WARNING", "INFO", "DEBUG"].includes(value.level) &&
  typeof value.message === "string" &&
  finiteNumber(value.timestamp) &&
  typeof value.source === "string"

const isNetworkLog = (value: unknown): value is NetworkLogEntry =>
  isRecord(value) &&
  typeof value.name === "string" &&
  (value.entryType === "navigation" || value.entryType === "resource") &&
  positiveNumber(value.startTime) &&
  positiveNumber(value.duration) &&
  typeof value.initiatorType === "string" &&
  [value.transferSize, value.encodedBodySize, value.decodedBodySize].every(
    (size) => size === null || positiveNumber(size),
  )

const isCapturedResponse = (value: unknown): value is CapturedResponseEntry =>
  isRecord(value) &&
  typeof value.url === "string" &&
  finiteNumber(value.status) &&
  stringRecord(value.headers) &&
  (value.body === null || typeof value.body === "string") &&
  typeof value.base64Encoded === "boolean" &&
  typeof value.truncated === "boolean" &&
  optionalString(value.error)

const isFavicon = (value: unknown): value is FaviconEntry =>
  isRecord(value) && typeof value.url === "string" && [value.contentType, value.data, value.error].every(optionalString)

const captchaCounts = (value: Record<string, unknown>): boolean =>
  [value.attempts, value.solved, value.failed].every(positiveNumber)

export const isDashboardSnapshot = (value: unknown): value is DashboardSnapshot =>
  isRecord(value) &&
  (value.maximumMs === undefined || positiveNumber(value.maximumMs)) &&
  (value.captchas === undefined ||
    (isRecord(value.captchas) &&
      captchaCounts(value.captchas) &&
      Array.isArray(value.captchas.kinds) &&
      value.captchas.kinds.every((row) => isRecord(row) && label(row.kind) && captchaCounts(row)))) &&
  ["requests", "successes", "failures", "averageMs", "rangeMinutes", "retainedEvents", "bucketMs"].every((key) =>
    positiveNumber(value[key]),
  ) &&
  (value.startedAt === null || typeof value.startedAt === "string") &&
  isRecord(value.bySource) &&
  Object.values(value.bySource).every(positiveNumber) &&
  isRecord(value.byTier) &&
  Object.values(value.byTier).every(
    (tier) => isRecord(tier) && positiveNumber(tier.attempts) && positiveNumber(tier.successes),
  ) &&
  Array.isArray(value.timeline) &&
  value.timeline.every(
    (row) =>
      isRecord(row) &&
      typeof row.minute === "string" &&
      [row.requests, row.failures, row.averageMs].every(positiveNumber),
  ) &&
  Array.isArray(value.domains) &&
  value.domains.every(
    (row) => isRecord(row) && typeof row.domain === "string" && [row.requests, row.failures].every(positiveNumber),
  ) &&
  Array.isArray(value.recentEvents) &&
  value.recentEvents.every(
    (row) =>
      isRecord(row) &&
      [row.at, row.domain, row.source].every((value) => typeof value === "string") &&
      positiveNumber(row.durationMs) &&
      typeof row.success === "boolean" &&
      [row.tier, row.statusCode].every((value) => value === null || positiveNumber(value)) &&
      [row.category, row.severity].every((value) => value === null || typeof value === "string") &&
      optionalCaptchaOutcomes(row.captchas),
  )

export const isSession = (value: unknown): value is BrowserSession =>
  isRecord(value) &&
  typeof value.id === "string" &&
  finiteNumber(value.createdAt) &&
  finiteNumber(value.expiresAt) &&
  typeof value.busy === "boolean" &&
  typeof value.keepPage === "boolean" &&
  (value.publicOnly === undefined || typeof value.publicOnly === "boolean")

export const isCookie = (value: unknown): value is Cookie =>
  isRecord(value) &&
  typeof value.name === "string" &&
  typeof value.value === "string" &&
  typeof value.domain === "string" &&
  typeof value.path === "string" &&
  finiteNumber(value.expires) &&
  typeof value.httpOnly === "boolean" &&
  typeof value.secure === "boolean" &&
  optionalString(value.sameSite)

export const isScrapeResponse = (value: unknown): value is ScrapeResponse =>
  isRecord(value) &&
  requestId(value.requestId) &&
  typeof value.url === "string" &&
  typeof value.html === "string" &&
  finiteNumber(value.statusCode) &&
  typeof value.userAgent === "string" &&
  isTier(value.tier) &&
  typeof value.sessionCached === "boolean" &&
  positiveNumber(value.totalMs) &&
  Array.isArray(value.cookies) &&
  value.cookies.every(isCookie) &&
  Array.isArray(value.timings) &&
  value.timings.every(isTierResult) &&
  (value.waf === undefined || isWafDetection(value.waf)) &&
  (value.captchasSolved === undefined ||
    (Array.isArray(value.captchasSolved) && value.captchasSolved.every((kind) => typeof kind === "string"))) &&
  (value.captchaDiagnostics === undefined ||
    (Array.isArray(value.captchaDiagnostics) &&
      value.captchaDiagnostics.every(
        (item) => isRecord(item) && typeof item.kind === "string" && typeof item.status === "string",
      ))) &&
  (value.proxyUsed === undefined || typeof value.proxyUsed === "boolean") &&
  (value.body === undefined ||
    (value.bodyEncoding === "base64" ? typeof value.body === "string" : isNavigationBody(value.body))) &&
  (value.bodyEncoding === undefined || value.bodyEncoding === "base64") &&
  (value.responseHeaders === undefined || stringRecord(value.responseHeaders)) &&
  [value.contentType, value.screenshot, value.mhtml, value.certificateError].every(optionalString) &&
  (value.consoleLogs === undefined || (Array.isArray(value.consoleLogs) && value.consoleLogs.every(isConsoleLog))) &&
  (value.networkLogs === undefined || (Array.isArray(value.networkLogs) && value.networkLogs.every(isNetworkLog))) &&
  (value.redirectChain === undefined ||
    (Array.isArray(value.redirectChain) && value.redirectChain.every((url) => typeof url === "string"))) &&
  (value.capturedResponses === undefined ||
    (Array.isArray(value.capturedResponses) && value.capturedResponses.every(isCapturedResponse))) &&
  (value.favicons === undefined || (Array.isArray(value.favicons) && value.favicons.every(isFavicon)))

export const isServerInfo = (value: unknown): value is ServerInfoResponse =>
  isRecord(value) &&
  typeof value.msg === "string" &&
  typeof value.version === "string" &&
  typeof value.uptime === "number"

const isSessionCacheHealth = (value: unknown): boolean =>
  isRecord(value) &&
  (value.driver === "redis" || value.driver === "memory") &&
  typeof value.enabled === "boolean" &&
  typeof value.connected === "boolean" &&
  (value.state === "disabled" ||
    value.state === "connecting" ||
    value.state === "connected" ||
    value.state === "unavailable") &&
  (value.lastConnectedAt === null || typeof value.lastConnectedAt === "string") &&
  positiveNumber(value.connectFailures) &&
  isRecord(value.lookups) &&
  [value.lookups.hit, value.lookups.miss, value.lookups.error].every(positiveNumber) &&
  isRecord(value.writes) &&
  [value.writes.ok, value.writes.error].every(positiveNumber)

const isPoolStats = (value: unknown): value is PoolStats =>
  isRecord(value) &&
  [value.total, value.busy, value.available, value.restarts, value.avgRestarts, value.stalled, value.live].every(
    positiveNumber,
  ) &&
  [
    value.sleeping,
    value.queueDepth,
    value.longestBusyMs,
    value.acquired,
    value.exhausted,
    value.acquireWaitMsTotal,
  ].every((count) => count === undefined || positiveNumber(count)) &&
  (value.draining === undefined || typeof value.draining === "boolean")

const isPoolSummary = (value: unknown): value is PoolSummary =>
  isRecord(value) &&
  [value.browsers, value.available, value.busy, value.stalled, value.live, value.restarts].every(positiveNumber) &&
  [value.queueDepth, value.longestBusyMs].every((count) => count === undefined || positiveNumber(count)) &&
  (value.draining === undefined || typeof value.draining === "boolean")

const isRuntimeMemory = (value: unknown): value is RuntimeMemory =>
  isRecord(value) &&
  [value.currentBytes, value.limitBytes].every((bytes) => bytes === null || positiveNumber(bytes)) &&
  (value.workingSetBytes === undefined || positiveNumber(value.workingSetBytes)) &&
  [value.recommendedLimitBytes, value.oomEvents, value.oomKills].every(positiveNumber) &&
  typeof value.underProvisioned === "boolean"

export const isHealth = (value: unknown): value is HealthResponse =>
  isRecord(value) &&
  (value.status === "ok" || value.status === "starting") &&
  typeof value.uptime === "number" &&
  isPoolStats(value.pool) &&
  (value.memory === undefined || isRuntimeMemory(value.memory)) &&
  (value.cache === undefined || isSessionCacheHealth(value.cache))

export const isStats = (value: unknown): value is StatsResponse =>
  isRecord(value) && isPoolSummary(value) && (value.headful === null || isPoolSummary(value.headful))

const isPageMetadata = (value: unknown): value is PageMetadata =>
  isRecord(value) &&
  requestId(value.requestId) &&
  (value.waf === undefined || isWafDetection(value.waf)) &&
  typeof value.url === "string" &&
  finiteNumber(value.statusCode) &&
  isTier(value.tier) &&
  typeof value.contentType === "string" &&
  positiveNumber(value.totalMs)

export const isReadResponse = (value: unknown): value is ReadResponse =>
  isPageMetadata(value) &&
  isRecord(value) &&
  typeof value.text === "string" &&
  typeof value.title === "string" &&
  (value.format === "markdown" || value.format === "text") &&
  positiveNumber(value.characters) &&
  typeof value.truncated === "boolean" &&
  [value.byline, value.excerpt, value.siteName, value.language].every(optionalString)

export const isExtractResponse = (value: unknown): value is ExtractResponse =>
  isPageMetadata(value) &&
  isRecord(value) &&
  positiveNumber(value.matched) &&
  typeof value.truncated === "boolean" &&
  Array.isArray(value.items) &&
  value.items.every(
    (item) => isRecord(item) && Object.values(item).every((value) => value === null || typeof value === "string"),
  )
