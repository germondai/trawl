import { expect, test } from "bun:test"

test("Windows upgrades retain the installed NSIS manufacturer key", async () => {
  const base = await Bun.file(new URL("../src-tauri/tauri.conf.json", import.meta.url)).json()
  const file = Bun.file(new URL("../src-tauri/tauri.windows.conf.json", import.meta.url))
  const windows = (await file.exists()) ? await file.json() : {}

  // NSIS discovers the previous directory under Software\<publisher>\<productName>.
  expect(windows.bundle?.publisher).toBe("germondai")
  expect(base.productName).toBe("TRAWL")
})
