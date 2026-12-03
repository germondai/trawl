const repository = "https://github.com/germondai/trawl"
export const latestRelease = `${repository}/releases/latest`
export const latestReleaseApi = "https://api.github.com/repos/germondai/trawl/releases/latest"

export type DownloadPlatform = "macOS" | "Windows" | "Linux" | "Android"
export type DownloadArchitecture = "arm64" | "armv7" | "x64"

export function downloadPlatform(userAgent: string, touchPoints = 0): DownloadPlatform | undefined {
  if (/Android/i.test(userAgent)) return "Android"
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && touchPoints > 1)) return
  if (/Windows/i.test(userAgent)) return "Windows"
  if (/Macintosh|Mac OS X/i.test(userAgent)) return "macOS"
  if (/Linux/i.test(userAgent)) return "Linux"
}

export function downloadArchitecture(value: string, bitness?: string): DownloadArchitecture | undefined {
  if (/aarch64|arm64/i.test(value) || (value === "arm" && bitness === "64")) return "arm64"
  if (/armv7|armeabi-v7a/i.test(value) || (value === "arm" && bitness === "32")) return "armv7"
  if (/x86_64|amd64|x64/i.test(value) || (value === "x86" && bitness === "64")) return "x64"
}

const extensions: Record<DownloadPlatform, readonly string[]> = {
  macOS: [".dmg"],
  Windows: ["-setup.exe", ".exe", ".msi"],
  Linux: [".appimage"],
  Android: [".apk"],
}

export function installerUrl(
  release: unknown,
  platform: DownloadPlatform,
  arch?: DownloadArchitecture,
  userAgent = "",
): string {
  if (typeof release !== "object" || release === null) return latestRelease
  const { assets, tag_name: tag } = release as { assets?: unknown; tag_name?: unknown }
  if (typeof tag !== "string" || !/^v\d+\.\d+\.\d+$/.test(tag) || !Array.isArray(assets)) return latestRelease
  const prefix = `${repository}/releases/download/${tag}/`
  const formats =
    platform === "Linux" && /Debian|Ubuntu/i.test(userAgent) ? [".deb", ".appimage"] : extensions[platform]
  for (const extension of formats) {
    const matching = assets.filter((asset) => {
      if (!asset || typeof asset.name !== "string" || asset.state !== "uploaded") return false
      const name = asset.name.toLowerCase()
      const apk = platform === "Android" && /^(trawl|app)[_.-]/.test(name)
      if ((!apk && !/^trawl[_.-]/.test(name)) || !name.endsWith(extension) || /portable|debug/.test(name)) return false
      if (asset.browser_download_url !== prefix + encodeURIComponent(asset.name)) return false
      return /[_.-]universal[_.-]/.test(name) || (arch && downloadArchitecture(name) === arch)
    })
    if (matching.length === 1) return matching[0].browser_download_url
    if (matching.length > 1) return latestRelease
  }
  return latestRelease
}
