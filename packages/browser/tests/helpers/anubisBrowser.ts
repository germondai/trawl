import { Camoufox } from "camoufox"
import { prepareBundledCache } from "../../src/pool"

// Match the worker sizing used by the small-container smoke tests.
export const launchAnubisBrowser = async (blockAds = process.env.BROWSER_BLOCK_ADS !== "false") => {
  await prepareBundledCache()
  return Camoufox({
    headless: true,
    geoip: false,
    exclude_addons: blockAds ? [] : ["UBO"],
    i_know_what_im_doing: true,
    config: { "navigator.hardwareConcurrency": 4 },
    firefox_user_prefs: {
      "dom.ipc.processCount": 2,
      "dom.ipc.contentProcessCount": 2,
      "dom.ipc.processPrelaunch": false,
    },
  })
}
