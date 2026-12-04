import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const workflow = async (name: string) =>
  Bun.YAML.parse(await Bun.file(new URL(`../.github/workflows/${name}.yml`, import.meta.url)).text()) as any

const scopeScript = fileURLToPath(new URL("./ci-scope.py", import.meta.url))
const scopeFor = (files: string[], full = false) => {
  const result = Bun.spawnSync(["python3", scopeScript, "--files", ...(full ? ["--full"] : [])], {
    stdin: new TextEncoder().encode(JSON.stringify(files)),
    env: { ...process.env, GITHUB_OUTPUT: "" },
  })
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  return JSON.parse(result.stdout.toString())
}

test("engine changes keep application builds out of the selected checks", async () => {
  for (const files of [
    ["packages/tiers/src/tiers/browser.ts"],
    ["apps/api/src/routes/scrape.ts", "packages/browser/src/launcher.ts"],
  ]) {
    expect(scopeFor(files)).toEqual({
      full: false,
      core: true,
      desktop: false,
      web: false,
      docs: false,
      runtime: true,
      desktop_native: false,
      native_matrix: ["ubuntu-24.04"],
    })
  }
  const ci = await workflow("ci")
  const step = (name: string) => ci.jobs.check.steps.find((entry: any) => entry.name === name)
  expect(step("Check engine and shared packages").run).not.toContain("apps/desktop")
  for (const name of ["Check desktop frontend", "Check website", "Build documentation"]) {
    expect(step(name).if).toContain("outputs.full != 'true'")
    expect(step(name).if).not.toContain("outputs.core")
  }
  expect(step("Verify the full release gate").if).toBe("steps.scope.outputs.full == 'true'")
  expect(step("Check desktop frontend").run).toContain("bun test apps/desktop/tests packages/config/tests")
  expect(step("Check desktop frontend").run).toContain("apps/api/src/workbench.integration.test.ts")
  expect(step("Check desktop frontend").run).toContain("apps/api/src/capturePreview.test.ts")
})

test("application and shared contracts select their actual consumers", () => {
  const desktop = scopeFor(["apps/desktop/app/components/BrowserManager.vue"])
  expect(desktop.desktop).toBe(true)
  expect(desktop.desktop_native).toBe(false)
  expect(desktop.runtime).toBe(false)
  expect(desktop.core).toBe(false)
  const web = scopeFor(["apps/web/app/pages/index.vue"])
  expect(web.web).toBe(true)
  expect(web.desktop).toBe(false)
  expect(web.core).toBe(false)
  expect(scopeFor(["apps/docs/getting-started/apps.md"]).docs).toBe(true)
  const contract = scopeFor(["packages/client/src/index.ts", "packages/config/src/catalog.ts"])
  expect(contract.core).toBe(true)
  expect(contract.desktop).toBe(true)
  expect(contract.desktop_native).toBe(false)
  expect(contract.web).toBe(false)
  expect(scopeFor(["README.md", "apps/desktop/README.md"]).core).toBe(false)
})

test("platform runtime changes exercise all targets without compiling Tauri", async () => {
  for (const file of [
    "packages/runtime/src/serve.ts",
    "native/launcher/src/main.rs",
    "packages/browser/package.json",
    "packages/browser/browser-catalog.json",
    "packages/browser/security/emudhra-onecrl.json",
  ]) {
    const scope = scopeFor([file])
    expect(scope.runtime).toBe(true)
    expect(scope.native_matrix).toHaveLength(5)
    expect(scope.desktop_native).toBe(false)
  }
  const native = await workflow("native")
  expect(native.on.push).toBeUndefined()
  expect(native.on.pull_request.paths).toBeUndefined()
  expect(native.jobs.native.strategy.matrix.runner).toContain("needs.changes.outputs.native_matrix")
  expect(native.on.workflow_dispatch.inputs.checks_only.default).toBe(false)
  for (const name of [
    "Package headless release runtime",
    "Retain headless release runtime",
    "Package desktop installer",
    "Retain desktop installer",
  ]) {
    expect(native.jobs.native.steps.find((entry: any) => entry.name === name).if).toBe(
      "github.event_name == 'workflow_dispatch' && !inputs.checks_only",
    )
  }
  for (const name of [
    "Install Linux desktop dependencies",
    "Build desktop without publishing",
    "Verify macOS app seal and bundled runtime",
    "Check native lifecycle helpers",
    "Check native lifecycle helpers on Windows",
  ]) {
    const step = native.jobs.native.steps.find((entry: any) => entry.name === name)
    expect(step.if).toContain("needs.changes.outputs.desktop_native == 'true'")
  }
})

test("native application inputs, global dependencies and unknown files retain coverage", () => {
  for (const file of [
    "apps/desktop/src-tauri/src/lib.rs",
    "packages/config/locales/en.json",
    "packages/config/src/keybindings.json",
  ]) {
    const native = scopeFor([file])
    expect(native.desktop).toBe(true)
    expect(native.desktop_native).toBe(true)
    expect(native.native_matrix).toHaveLength(5)
  }
  for (const file of [
    "bun.lock",
    "package.json",
    ".github/workflows/ci.yml",
    ".github/workflows/publish.yml",
    "new-build-input.bin",
  ]) {
    const all = scopeFor([file])
    expect(all.full).toBe(true)
    expect(all.desktop_native).toBe(true)
    expect(all.docs).toBe(true)
    expect(all.web).toBe(true)
    expect(all.native_matrix).toHaveLength(5)
  }
  expect(scopeFor(["README.md"], true).full).toBe(true)
})

test("PR scope uses the entire merge-base diff, including deletions and both sides of moves", async () => {
  const directory = await mkdtemp(join(tmpdir(), "trawl-ci-scope-"))
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(
      ["git", "-c", "user.name=CI fixture", "-c", "user.email=fixture@example.invalid", ...args],
      {
        cwd: directory,
      },
    )
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    return result.stdout.toString().trim()
  }
  try {
    git("init")
    await mkdir(join(directory, "apps/desktop/app"), { recursive: true })
    await writeFile(join(directory, "apps/desktop/app/old.ts"), "export const value = 1\n")
    git("add", ".")
    git("commit", "-m", "initial")
    const initial = git("rev-parse", "HEAD")
    await mkdir(join(directory, "packages/tiers/src"), { recursive: true })
    await rename(join(directory, "apps/desktop/app/old.ts"), join(directory, "packages/tiers/src/new.ts"))
    git("add", "-A")
    git("commit", "-m", "move")
    const head = git("rev-parse", "HEAD")
    git("checkout", "-b", "base", initial)
    await mkdir(join(directory, "apps/web/app"), { recursive: true })
    await writeFile(join(directory, "apps/web/app/new.ts"), "export const value = 2\n")
    git("add", ".")
    git("commit", "-m", "unrelated base change")
    const eventPath = join(directory, "event.json")
    const output = join(directory, "github output")
    await writeFile(
      eventPath,
      JSON.stringify({ pull_request: { base: { sha: git("rev-parse", "HEAD") }, head: { sha: head } } }),
    )
    const run = (event: string) =>
      Bun.spawnSync(["python3", scopeScript], {
        cwd: directory,
        env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: output },
      })
    const result = run("pull_request")
    expect(result.exitCode, result.stderr.toString()).toBe(0)
    const scope = JSON.parse(result.stdout.toString())
    expect(scope.desktop).toBe(true)
    expect(scope.core).toBe(true)
    expect(scope.web).toBe(false)
    expect(await readFile(output, "utf8")).toContain("desktop=true\n")
    expect(await readFile(output, "utf8")).toContain('native_matrix=["ubuntu-24.04"]\n')
    expect(JSON.parse(run("workflow_dispatch").stdout.toString()).full).toBe(true)
    expect(JSON.parse(run("push").stdout.toString()).full).toBe(true)
    await writeFile(
      eventPath,
      JSON.stringify({ pull_request: { base: { sha: "--bad-revision" }, head: { sha: head } } }),
    )
    expect(run("pull_request").exitCode).not.toBe(0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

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
