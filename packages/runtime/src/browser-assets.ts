import catalog from "../../browser/browser-catalog.json"
import type { Download } from "./assets"

export interface BrowserBuild {
  engine: "camoufox"
  name: string
  version: string
  channel?: "release" | "nightly"
  deprecated?: boolean
  bundledSecurity?: boolean
  securityModuleHash?: string
  securityManifestHashes: Record<string, string>
  assets: Record<string, Download>
}
// Docker and managed installations share this verified artifact catalog.
export const browserVersion = catalog.recommendedVersion
export const supportedBrowsers = catalog.builds as readonly BrowserBuild[]
const recommendedBrowser = supportedBrowsers.find((build) => build.version === browserVersion)
if (!recommendedBrowser) throw new Error("The browser catalog has no recommended build")
export const browserAssets = recommendedBrowser.assets
export const browserBuild = (version: string | undefined) =>
  supportedBrowsers.find((build) => build.version === version)
export function browserBuildLabels(
  version: string,
  platform = `${process.platform}-${process.arch}`,
  catalog: readonly BrowserBuild[] = supportedBrowsers,
) {
  const build = catalog.find((build) => build.version === version)
  const builds = catalog.filter((build) => build.assets[platform] && !build.deprecated && build.channel !== "nightly")
  return {
    latest: builds.at(-1)?.version === version,
    recommended: builds.some((build) => build.version === version) && version === browserVersion,
    deprecated: build?.deprecated === true,
    nightly: build?.channel === "nightly",
  }
}
export const geoipAsset: Download = {
  // Retain the verified snapshot independently of upstream release pruning.
  url: "https://github.com/germondai/trawl/releases/download/resources-geoip-273fb3dc0053/GeoLite2-City.mmdb",
  size: 50342380,
  sha256: "273fb3dc005316d03d7a2c6c9759bce437d4648975023aaedf21f11eb25b8755",
}
export const uboAsset: Download = {
  size: 6371851,
  url: "https://github.com/gorhill/uBlock/releases/download/1.76.6/uBlock0_1.76.6.firefox.signed.xpi",
  sha256: "debffadf7d5117bd2d4e9218e27bfdf3112544fd2e87f14882d274a11dc95375",
}
