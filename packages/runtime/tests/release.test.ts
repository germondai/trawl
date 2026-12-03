import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import AdmZip from "adm-zip"
import { requiredRuntimeFiles } from "../src/assets"
import { runtimePaths } from "../src/paths"
import { installReleaseRuntime, selectRuntimeAsset } from "../src/release"

const name = "trawl-runtime-linux-arm64.zip"
const url = `https://github.com/germondai/trawl/releases/download/v2.0.0/${name}`
const sha256 = "a".repeat(64)
const asset = { name, state: "uploaded", size: 512, digest: `sha256:${sha256}`, browser_download_url: url }

test("selects the matching release asset and requires GitHub's digest", () => {
  expect(selectRuntimeAsset({ tag_name: "v2.0.0", assets: [asset] }, "linux", "arm64")).toEqual({
    url,
    size: 512,
    sha256,
  })
  for (const changed of [{ digest: null }, { browser_download_url: "https://example.com/runtime.zip" }]) {
    expect(() =>
      selectRuntimeAsset({ tag_name: "v2.0.0", assets: [{ ...asset, ...changed }] }, "linux", "arm64"),
    ).toThrow("verification metadata")
  }
  expect(() => selectRuntimeAsset({ tag_name: "v2.0.0", assets: [asset] }, "win32", "x64")).toThrow(
    "does not provide a runtime",
  )
})

test("installs a verified release archive and preserves it if a replacement fails verification", async () => {
  const home = await mkdtemp(join(tmpdir(), "trawl-release-test-"))
  const paths = runtimePaths(home)
  const platform = process.platform
  const arch = process.arch
  const filename = `trawl-runtime-${platform}-${arch}.zip`
  const download = `https://github.com/germondai/trawl/releases/download/v2.0.0/${filename}`
  const zip = new AdmZip()
  const contents = Buffer.from("runtime fixture")
  const files = Object.fromEntries(
    requiredRuntimeFiles().map((file) => [file, createHash("sha256").update(contents).digest("hex")]),
  )
  for (const file of Object.keys(files)) zip.addFile(file, contents)
  zip.addFile("manifest.json", Buffer.from(JSON.stringify({ version: 1, platform, arch, files })))
  const payload = new Uint8Array(zip.toBuffer())
  const digest = createHash("sha256").update(payload).digest("hex")
  const fetch = globalThis.fetch
  let corrupt = false
  globalThis.fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]) => {
      if (String(input) === download) return new Response(payload)
      expect(String(input)).toBe("https://api.github.com/repos/germondai/trawl/releases/latest")
      return Response.json({
        tag_name: "v2.0.0",
        assets: [
          {
            name: filename,
            size: payload.length,
            digest: `sha256:${corrupt ? "0".repeat(64) : digest}`,
            browser_download_url: download,
            state: "uploaded",
          },
        ],
      })
    },
    { preconnect: fetch.preconnect },
  )
  try {
    await installReleaseRuntime(paths)
    const installed = join(paths.runtime, requiredRuntimeFiles()[0])
    expect(await readFile(installed, "utf8")).toBe("runtime fixture")
    corrupt = true
    await expect(installReleaseRuntime(paths)).rejects.toThrow("SHA-256 verification")
    expect(await readFile(installed, "utf8")).toBe("runtime fixture")
  } finally {
    globalThis.fetch = fetch
    await rm(home, { recursive: true, force: true })
  }
})
