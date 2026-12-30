import { expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

test("smoke preview retry policy rejects permanent and invalid responses", async () => {
  const child = Bun.spawn(
    [
      "python3",
      "-c",
      `
import faulthandler, sys
faulthandler.enable()
faulthandler.dump_traceback_later(8)
print("Smoke HTTP fixture interpreter:", sys.executable, sys.version.split()[0], file=sys.stderr, flush=True)
import urllib.request
from io import BytesIO
from urllib.error import HTTPError
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
from smoke_http import read_binary

responses = []
calls = []
image = b"\\xff\\xd8owned fixture"
request = urllib.request.Request("http://fixture.invalid/preview")
transient = (409, b'{"error":"Page preview timed out"}', "no-store")
valid = (200, image, "no-store")
class Reply(BytesIO):
    def __init__(self, body, cache):
        super().__init__(body)
        self.headers = {"Cache-Control": cache}

def open_response(req, timeout):
    assert req is request and timeout == 15
    calls.append(req.selector)
    status, body, cache = responses.pop(0)
    if status != 200:
        raise HTTPError(req.full_url, status, "Owned fixture", {}, BytesIO(body))
    return Reply(body, cache)

def run(sequence, expected, *, preview=True, fail=False):
    responses[:] = sequence
    calls.clear()
    try:
        value = read_binary(request, 1024, preview=preview)
    except AssertionError:
        assert fail
    else:
        assert not fail and value == image
    assert len(calls) == expected, calls
try:
    with patch("smoke_http.time.sleep") as sleep, patch("smoke_http.urllib.request.urlopen", side_effect=open_response), patch("socket.socket", side_effect=AssertionError("Unit fixture must not open sockets")):
        run([transient, valid], 2)
        sleep.assert_called_once_with(1)
        sleep.reset_mock()
        run([transient] * 4, 4, fail=True)
        assert sleep.call_count == 3
        for response in [(401, b"denied", "no-store"), (409, b'{"error":"Page changed"}', "no-store"), (409, b"[]", "no-store"), (409, b"malformed", "no-store"), (429, b"limited", "no-store")]:
            sleep.reset_mock()
            run([response], 1, fail=True)
            sleep.assert_not_called()
        run([transient], 1, preview=False, fail=True)
        for response in [(200, b"", "no-store"), (200, image, "public"), (200, b"x" * 1025, "no-store")]:
            run([response], 1, fail=True)
finally:
    faulthandler.cancel_dump_traceback_later()

`,
      join(import.meta.dir, "../packages/runtime/scripts"),
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "pipe" },
  )
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill("SIGKILL")
  }, 10_000)
  try {
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
    expect(exitCode, `${timedOut ? "Smoke HTTP fixture exceeded its 10s process deadline\n" : ""}${stderr}`).toBe(0)
  } finally {
    clearTimeout(timer)
  }
}, 15_000)

const workflow = async (name: string) =>
  Bun.YAML.parse(await Bun.file(new URL(`../.github/workflows/${name}.yml`, import.meta.url)).text()) as any

test("developer, CI and Docker Bun pins stay aligned", async () => {
  const root = await Bun.file(new URL("../package.json", import.meta.url)).json()
  const version = /^bun@(\d+\.\d+\.\d+)$/.exec(root.packageManager)?.[1]
  expect(version).toBeDefined()
  for (const name of ["ci", "native"]) {
    const config = await workflow(name)
    const steps = Object.values(config.jobs).flatMap((job: any) => job.steps ?? [])
    const setup = steps.filter((step: any) => step.uses === "oven-sh/setup-bun@v2")
    expect(setup.length).toBeGreaterThan(0)
    for (const step of setup) expect(step.with["bun-version"]).toBe(version)
  }
  for (const path of [
    "apps/api/Dockerfile",
    "apps/api/Dockerfile.baseline",
    "apps/web/Dockerfile",
    "apps/docs/Dockerfile",
    "apps/telemetry/Dockerfile",
  ]) {
    const source = await Bun.file(new URL(`../${path}`, import.meta.url)).text()
    const tags = [...source.matchAll(/oven\/bun:(\d+\.\d+\.\d+)/g)].map((match) => match[1])
    expect(tags.length).toBeGreaterThan(0)
    expect(new Set(tags)).toEqual(new Set([version]))
    if (path.endsWith(".baseline")) expect(/^ARG BUN_VERSION=(.+)$/m.exec(source)?.[1]).toBe(version)
  }
})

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
  const packageDistributions = new Function(
    "github",
    "inputs",
    `return (${native.jobs.native.env.TRAWL_PACKAGE_DISTRIBUTIONS.replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, "")})`,
  )
  expect(packageDistributions({ event_name: "workflow_dispatch" }, { checks_only: false })).toBe(true)
  expect(packageDistributions({ event_name: "workflow_dispatch" }, { checks_only: true })).toBe(false)
  expect(packageDistributions({ event_name: "push" }, {})).toBe(false)
  for (const [head, base, headRepository, expected] of [
    ["dev", "main", "germondai/trawl", true],
    ["feature", "dev", "germondai/trawl", false],
    ["feature", "main", "germondai/trawl", false],
    ["dev", "main", "contributor/trawl", false],
  ] as const) {
    expect(
      packageDistributions(
        {
          event_name: "pull_request",
          repository: "germondai/trawl",
          event: { pull_request: { head: { ref: head, repo: { full_name: headRepository } }, base: { ref: base } } },
        },
        {},
      ),
    ).toBe(expected)
  }
  for (const name of [
    "Package headless release runtime",
    "Retain headless release runtime",
    "Package desktop installer",
    "Retain desktop installer",
  ]) {
    expect(native.jobs.native.steps.find((entry: any) => entry.name === name).if).toBe(
      "env.TRAWL_PACKAGE_DISTRIBUTIONS == 'true'",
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
  // eslint-disable-next-line no-template-curly-in-string -- literal GitHub Actions expression.
  expect(ci.jobs["browser-smoke"].if).toBe("${{ inputs.resource_tests && !inputs.container_matrix }}")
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
  // eslint-disable-next-line no-template-curly-in-string -- literal GitHub Actions expression.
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
  // eslint-disable-next-line no-template-curly-in-string -- literal GitHub Actions expression.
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
