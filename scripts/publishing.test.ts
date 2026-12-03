import { expect, test } from "bun:test"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const workflow = async (name: string) =>
  Bun.YAML.parse(await Bun.file(new URL(`../.github/workflows/${name}.yml`, import.meta.url)).text()) as any

test("ordinary pushes cannot start another full CI run", async () => {
  const ci = await workflow("ci")
  expect(ci.on.push).toBeUndefined()
  expect(ci.on.pull_request.branches).toEqual(["main", "dev"])
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression.
  expect(ci.jobs["browser-smoke"].if).toBe("${{ inputs.resource_tests }}")
})

test("standard and baseline releases share one verification and publication gate", async () => {
  const publish = await workflow("publish")
  const baseline = await workflow("publish-baseline")
  expect(publish.jobs.verify.with.resource_tests).toBe(false)
  expect(publish.jobs.build.strategy.matrix.platform).toEqual(["linux/amd64", "linux/arm64"])
  expect(publish.jobs.build.strategy.matrix.variant).toContain('"standard", "baseline"')
  expect(publish.jobs.merge.needs).toBe("build")
  expect(baseline.on.push.tags).toEqual(["v*-baseline", "*-baseline"])
  expect(baseline.jobs.publish.uses).toBe("./.github/workflows/publish.yml")
  expect(baseline.jobs.publish.with.baseline_only).toBe(true)
})

test("only tested immutable digests reach public image tags", async () => {
  const publish = await workflow("publish")
  const steps = publish.jobs.build.steps as any[]
  const build = steps.findIndex((step) => step.id === "build")
  const smoke = steps.findIndex((step) => step.name === "Test built runtime")
  const browser = steps.findIndex((step) => step.name === "Test browser fixtures once")
  const digest = steps.findIndex((step) => step.name === "Export tested digest")
  expect(build).toBeGreaterThan(-1)
  expect(smoke).toBeGreaterThan(build)
  expect(browser).toBeGreaterThan(smoke)
  expect(digest).toBeGreaterThan(browser)
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression.
  expect(steps[smoke].env.TEST_IMAGE).toContain("@${{ steps.build.outputs.digest }}")
  expect(steps[browser].if).toContain("linux/amd64")
  expect(steps[browser].if).toContain("standard")
  expect((publish.jobs.merge.steps as any[]).some((step) => step.uses?.startsWith("docker/build-push-action"))).toBe(
    false,
  )
})

test("baseline publishing preserves manual tags without overwriting latest", () => {
  const tags = (ref: string, ...args: string[]) =>
    Bun.spawnSync(["python3", new URL("./release-tags.py", import.meta.url).pathname, ref, ...args], {
      env: { PATH: "/usr/bin:/bin", PYTHONDONTWRITEBYTECODE: "1" },
    })
  expect(JSON.parse(tags("v1.13.0").stdout.toString())).toEqual({
    standard: ["1.13.0", "latest"],
    baseline: ["1.13.0-baseline", "baseline"],
  })
  expect(JSON.parse(tags("v1.13.0-rc.1").stdout.toString())).toEqual({
    standard: ["1.13.0-rc.1"],
    baseline: ["1.13.0-rc.1-baseline", "baseline"],
  })
  for (const ref of ["v1.13.0-baseline", "1.13.0-baseline"]) {
    expect(JSON.parse(tags(ref, "--baseline-only").stdout.toString())).toEqual({
      baseline: ["1.13.0-baseline", "baseline"],
    })
  }
  expect(JSON.parse(tags("dev", "--baseline-only", "--tag", "baseline").stdout.toString())).toEqual({
    baseline: ["baseline"],
  })
  for (const tag of ["latest", "bad\ntag-baseline", "x;exit-baseline"]) {
    expect(tags("dev", "--baseline-only", "--tag", tag).exitCode).not.toBe(0)
  }
  expect(JSON.parse(tags("dev", "--baseline-only", "--tag", "custom").stdout.toString())).toEqual({
    baseline: ["custom", "baseline"],
  })
  expect(tags("dev").exitCode).not.toBe(0)
})

test("nightly tests the built digest and only skips previously published scheduled commits", async () => {
  const nightly = await workflow("publish-nightly")
  const revision = nightly.jobs.revision.steps.find((step: any) => step.id === "revision").run
  expect(revision).toContain('"$GITHUB_EVENT_NAME" == schedule')
  expect(revision).toContain("imagetools inspect")
  expect(revision).toContain(" latest; do")
  expect(revision).toContain('"$image@$digest"')
  expect(revision).toContain('.images["linux/amd64"].config.Labels["org.opencontainers.image.revision"] == $sha')
  expect(revision).toContain('.images["linux/arm64"].config.Labels["org.opencontainers.image.revision"] == $sha')
  expect(nightly.jobs.verify.if).toContain("published != 'true'")
  expect(nightly.jobs.verify.with.resource_tests).toBe(false)
  const smoke = nightly.jobs.build.steps.find((step: any) => step.name === "Test browser fixtures once")
  expect(smoke.if).toContain("linux/amd64")
  // biome-ignore lint/suspicious/noTemplateCurlyInString: literal GitHub Actions expression.
  expect(smoke.env.TEST_IMAGE).toContain("@${{ steps.build.outputs.digest }}")
})

test("smoke commands preserve stdin quoting and do not repeat transport-independent suites", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trawl-publishing-"))
  try {
    const docker = join(directory, "docker")
    await writeFile(
      docker,
      `#!${process.execPath}\nconsole.log(JSON.stringify({args:process.argv.slice(2),stdin:await new Response(Bun.stdin.stream()).text()}))\n`,
    )
    await chmod(docker, 0o700)
    const run = (script: string, extra: Record<string, string> = {}) =>
      Bun.spawnSync(["/bin/bash", new URL(`./${script}`, import.meta.url).pathname, "fixture@sha256:owned"], {
        env: { PATH: `${directory}:/usr/bin:/bin`, ...extra },
      })
    const runtime = run("runtime-smoke.sh")
    expect(runtime.exitCode).toBe(0)
    const command = JSON.parse(runtime.stdout.toString())
    expect(command.args).toContain("fixture@sha256:owned")
    expect(command.args).toContain("--interactive")
    expect(command.stdin).toContain('"cmd":"request.get"')
    expect(command.stdin).toContain('Bun.serve({hostname:"127.0.0.1"')
    expect(Bun.spawnSync(["/bin/sh", "-n"], { stdin: new TextEncoder().encode(command.stdin) }).exitCode).toBe(0)

    const full = run("browser-checks.sh", { TRAWL_POOL_RESOURCE_TESTS: "1", TIER1_TRANSPORT: "wreq" })
    expect(full.exitCode).toBe(0)
    const calls = full.stdout
      .toString()
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).args as string[])
    expect(calls.filter((args) => args.at(-1) === "packages/tiers/tests/hcaptcha.integration.test.ts")).toHaveLength(1)
    expect(calls.filter((args) => args.at(-1) === "apps/api/src/poolResources.integration.test.ts")).toHaveLength(1)
    for (const transport of ["bun", "wreq"]) {
      expect(calls.some((args) => args.includes(`TIER1_TRANSPORT=${transport}`))).toBe(true)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 10_000)

test.each([
  ["amd64", "linux-x64"],
  ["arm64", "linux-arm64"],
])("Docker %s resolves the recommended native catalog asset", async (architecture, platform) => {
  const catalogURL = new URL("../packages/browser/browser-catalog.json", import.meta.url)
  const catalog = await Bun.file(catalogURL).json()
  const recommended = catalog.builds.find((build: { version: string }) => build.version === catalog.recommendedVersion)
  const result = Bun.spawnSync([
    "python3",
    fileURLToPath(new URL("../packages/browser/resolve-asset.py", import.meta.url)),
    fileURLToPath(catalogURL),
    architecture,
  ])
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString().trim().split(" ")).toEqual([
    recommended.assets[platform].url,
    recommended.assets[platform].sha256,
    ...catalog.recommendedVersion.split(/-(.*)/s).filter(Boolean),
  ])
})

test("Docker browser selection rejects unsupported architectures without a fallback", () => {
  const result = Bun.spawnSync([
    "python3",
    fileURLToPath(new URL("../packages/browser/resolve-asset.py", import.meta.url)),
    fileURLToPath(new URL("../packages/browser/browser-catalog.json", import.meta.url)),
    "i686",
  ])
  expect(result.exitCode).not.toBe(0)
  expect(result.stderr.toString()).toContain("Unsupported Docker architecture")
})

test("patched build dependencies preserve archive packaging and asset globbing", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "trawl tooling compat "))
  try {
    const result = Bun.spawnSync([
      "node",
      fileURLToPath(new URL("./fixtures/tooling-compatibility.mjs", import.meta.url)),
      fileURLToPath(new URL("../", import.meta.url)),
      scratch,
    ])
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    const summary = result.stdout.toString().trim().split("\n").at(-1)
    if (!summary) throw new Error("Missing packaging compatibility result")
    expect(JSON.parse(summary)).toEqual({
      tarPackageInstall: true,
      nativeBindingLookup: true,
      readdirGlob: true,
    })
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}, 15_000)
