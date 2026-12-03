import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { type Download, diskPreflight, downloadVerified, extractVerifiedZip, installRuntime } from "./assets"
import type { RuntimePaths } from "./paths"
import type { ProgressReporter } from "./progress"
import { privateDirectory } from "./store"

const repository = "germondai/trawl"
const releaseEndpoint = `https://api.github.com/repos/${repository}/releases/latest`

export function selectRuntimeAsset(release: unknown, platform = process.platform, arch = process.arch): Download {
  if (!release || typeof release !== "object") throw new Error("Invalid TRAWL release metadata")
  const { tag_name: tag, assets } = release as { tag_name?: unknown; assets?: unknown }
  if (typeof tag !== "string" || !/^v\d+\.\d+\.\d+$/.test(tag) || !Array.isArray(assets))
    throw new Error("Invalid TRAWL release metadata")
  const name = `trawl-runtime-${platform}-${arch}.zip`
  const matches = assets.filter((asset) => asset?.name === name)
  if (matches.length !== 1) throw new Error(`Release ${tag} does not provide a runtime for ${platform}/${arch}`)
  const { state, size, digest, browser_download_url: url } = matches[0]
  const expected = `https://github.com/${repository}/releases/download/${tag}/${name}`
  if (
    state !== "uploaded" ||
    url !== expected ||
    !Number.isSafeInteger(size) ||
    size < 1 ||
    size > 2 * 1024 ** 3 ||
    typeof digest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/.test(digest)
  )
    throw new Error("Runtime release asset has invalid or missing verification metadata")
  return { url: expected, size, sha256: digest.slice(7) }
}

export async function installReleaseRuntime(paths: RuntimePaths, signal?: AbortSignal, progress?: ProgressReporter) {
  progress?.({ phase: "checking" })
  const response = await fetch(releaseEndpoint, {
    redirect: "error",
    headers: { Accept: "application/vnd.github+json", "User-Agent": "trawl-cli" },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new Error(`Could not read the TRAWL release (HTTP ${response.status})`)
  const asset = selectRuntimeAsset(await response.json())
  await privateDirectory(paths.home)
  await diskPreflight(paths.home, asset.size + 2 * 1024 ** 3)
  const directory = await mkdtemp(join(paths.home, ".release-"))
  try {
    const archive = join(directory, "runtime.zip")
    const source = join(directory, "runtime")
    await downloadVerified(asset, archive, signal, (completed, total) =>
      progress?.({ phase: "download", completed, total, unit: "bytes" }),
    )
    await extractVerifiedZip(archive, source, signal, (completed, total) =>
      progress?.({ phase: "extract", completed, total, unit: "files" }),
    )
    signal?.throwIfAborted()
    await installRuntime(source, paths, progress)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
