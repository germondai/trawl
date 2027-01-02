import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Importing the API initializes its optional history store and telemetry.
process.env.METRICS_DB_PATH = ":memory:"
process.env.TELEMETRY_ENABLED = "false"
const { MetricsStore } = await import("../apps/api/src/metrics")

const requests = 50_000
const expired = 100
const runs = 5

function measure(indexed: boolean) {
  const directory = mkdtempSync(join(tmpdir(), "trawl-retention-benchmark-"))
  const path = join(directory, "events.sqlite")
  let database: Database | undefined
  try {
    new MetricsStore(true, path, false).close()
    database = new Database(path)
    const db = database
    db.run("PRAGMA foreign_keys = ON")
    if (!indexed) db.run("DROP INDEX attempts_event")
    const now = Date.now()
    const cutoff = now - 30 * 24 * 60 * 60_000
    db.transaction(() => {
      db.query(
        `WITH RECURSIVE seq(id) AS (VALUES(1) UNION ALL SELECT id + 1 FROM seq WHERE id < ?)
        INSERT INTO events(id, at, domain, source, duration_ms, success, request_id)
        SELECT id, CASE WHEN id <= ? THEN ? ELSE ? END, 'owned.example', 'native', 1, 1, 'fixture-' || id FROM seq`,
      ).run(requests, expired, cutoff - 1, now)
      for (const tier of [1, 2])
        db.query("INSERT INTO tier_attempts(at, event_id, tier) SELECT at, id, ? FROM events").run(tier)
    })()
    const explain = db.query("EXPLAIN QUERY PLAN DELETE FROM events WHERE at < ?")
    const plan = (explain.all(cutoff) as { detail: string }[]).map(({ detail }) => detail)
    explain.finalize()

    const started = performance.now()
    db.transaction(() => db.query("DELETE FROM events WHERE at < ?").run(cutoff))()
    const durationMs = performance.now() - started

    const remaining = db.query("SELECT COUNT(*) AS count FROM events").get() as { count: number }
    const attempts = db.query("SELECT COUNT(*) AS count FROM tier_attempts").get() as { count: number }
    const orphans = db
      .query("SELECT COUNT(*) AS count FROM tier_attempts WHERE event_id NOT IN (SELECT id FROM events)")
      .get() as { count: number }
    if (remaining.count !== requests - expired || attempts.count !== 2 * remaining.count || orphans.count !== 0)
      throw new Error("History retention lost current requests or failed to cascade expired attempts")
    return { durationMs, plan }
  } finally {
    database?.close()
    rmSync(directory, { recursive: true, force: true })
  }
}

const baseline: ReturnType<typeof measure>[] = []
const indexed: ReturnType<typeof measure>[] = []
for (let run = 0; run < runs; run++) {
  // Alternate order so one schema does not always pay the first-run costs.
  for (const withIndex of run % 2 ? [true, false] : [false, true])
    (withIndex ? indexed : baseline).push(measure(withIndex))
}
const summarize = (samples: ReturnType<typeof measure>[]) => ({
  medianMs: samples.map(({ durationMs }) => durationMs).sort((a, b) => a - b)[Math.floor(samples.length / 2)],
  samplesMs: samples.map(({ durationMs }) => durationMs),
  plan: samples[0]?.plan,
})
console.log(
  JSON.stringify(
    {
      scope: "Local request-history deletion using the MetricsStore schema. No network requests or challenge solving.",
      measuredAt: new Date().toISOString(),
      runtime: { bun: Bun.version, revision: Bun.revision, platform: process.platform, arch: process.arch },
      dataset: { requests, attemptsPerRequest: 2, expiredRequests: expired, runsPerSchema: runs },
      baseline: summarize(baseline),
      indexed: summarize(indexed),
    },
    null,
    2,
  ),
)
