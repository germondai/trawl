import { expect, test } from "bun:test"
import { downloadArchitecture, downloadPlatform, installerUrl, latestRelease } from "../app/utils/release-download"

const release = {
  tag_name: "v2.0.0",
  assets: [
    "TRAWL_2.0.0_aarch64.dmg",
    "TRAWL_2.0.0_x64.dmg",
    "TRAWL_2.0.0_x64-setup.exe",
    "app-aarch64-release.apk",
  ].map((name) => ({
    name,
    state: "uploaded",
    browser_download_url: `https://github.com/germondai/trawl/releases/download/v2.0.0/${name}`,
  })),
}

test("detects Android before Linux and leaves desktop-mode iPad on the release page", () => {
  expect(downloadPlatform("Linux; Android 15")).toBe("Android")
  expect(downloadPlatform("Macintosh; Intel Mac OS X", 5)).toBeUndefined()
  expect(downloadArchitecture("arm", "64")).toBe("arm64")
})

test("chooses a matching installer and falls back for unknown or untrusted assets", () => {
  expect(installerUrl(release, "macOS", "arm64")).toBe(release.assets[0]?.browser_download_url)
  expect(installerUrl(release, "Windows", "x64")).toBe(release.assets[2]?.browser_download_url)
  expect(installerUrl(release, "Android", "arm64")).toBe(release.assets[3]?.browser_download_url)
  expect(installerUrl(release, "macOS")).toBe(latestRelease)
  const debName = "TRAWL_2.0.0_amd64.deb"
  const debUrl = `https://github.com/germondai/trawl/releases/download/v2.0.0/${debName}`
  const linux = { ...release, assets: [{ name: debName, state: "uploaded", browser_download_url: debUrl }] }
  expect(installerUrl(linux, "Linux", "x64")).toBe(latestRelease)
  expect(installerUrl(linux, "Linux", "x64", "Ubuntu")).toBe(debUrl)
  const forged = { ...release, assets: [{ ...release.assets[0], browser_download_url: "https://example.test/" }] }
  expect(installerUrl(forged, "macOS", "arm64")).toBe(latestRelease)
})
