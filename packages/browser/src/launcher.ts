import { join } from "node:path"
import { Camoufox as official } from "camoufox"
import { geoipDeps } from "camoufox/dist/geolocation.js"
import { ProxyHelper, publicIP, validateIP } from "camoufox/dist/ip.js"
import { Geolocation, SELECTOR } from "camoufox/dist/locales.js"

export async function launchCamoufox(options: NonNullable<Parameters<typeof official>[0]> = {}) {
  if (process.env.TRAWL_MANAGED_INSTANCE !== "1") return official(options)
  const directory = process.env.CAMOUFOX_INSTALL_DIR
  if (!directory) throw new Error("A managed browser directory is required")
  const config = { ...(options.config ?? {}) }
  if (options.geoip) {
    const ip =
      typeof options.geoip === "string"
        ? options.geoip
        : await publicIP(
            typeof options.proxy === "string"
              ? options.proxy
              : options.proxy
                ? ProxyHelper.asString(options.proxy)
                : undefined,
          )
    validateIP(ip)
    const reader = await geoipDeps.openDatabase(join(directory, "GeoLite2-City.mmdb"))
    try {
      const record = reader.get(ip)
      const country = record?.country?.iso_code
      const location = record?.location
      if (
        typeof country !== "string" ||
        !/^[A-Z]{2}$/.test(country) ||
        !Number.isFinite(location?.longitude) ||
        Math.abs(location.longitude) > 180 ||
        !Number.isFinite(location?.latitude) ||
        Math.abs(location.latitude) > 90 ||
        typeof location?.time_zone !== "string" ||
        !location.time_zone
      )
        throw new Error("The managed GeoIP database has no valid location for the resolved IP")
      const locale = await SELECTOR.fromRegion(country)
      Object.assign(
        config,
        new Geolocation(locale, location.longitude, location.latitude, location.time_zone).asConfig(),
      )
    } finally {
      reader.close?.()
    }
  }
  // Keep the existing verified GeoIP database and explicit executable; the launcher must not fetch a replacement.
  return official({
    ...options,
    config,
    geoip: false,
    executable_path:
      process.platform === "darwin"
        ? join(directory, "Camoufox.app/Contents/MacOS/camoufox")
        : join(directory, process.platform === "win32" ? "camoufox.exe" : "camoufox-bin"),
  })
}
