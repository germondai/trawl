import assert from "node:assert/strict"
import { access, copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { join, sep } from "node:path"
import { pathToFileURL } from "node:url"

const workspace = process.argv[2]
const desktop = createRequire(join(workspace, "apps/desktop/package.json"))
const nuxt = createRequire(desktop.resolve("nuxt/package.json"))
const nitroServer = createRequire(nuxt.resolve("@nuxt/nitro-server/package.json"))
const nitro = createRequire(nitroServer.resolve("nitropack/package.json"))
const nft = createRequire(nitro.resolve("@vercel/nft/package.json"))
const nodePreGyp = createRequire(nft.resolve("@mapbox/node-pre-gyp/package.json"))
const archiver = createRequire(nitro.resolve("archiver"))
const { default: glob } = await import(pathToFileURL(archiver.resolve("readdir-glob")).href)
const root = process.argv[3]
if (!root) throw new Error("A scratch directory is required")
const deadline = setTimeout(() => {
  console.error("Packaging compatibility fixture timed out")
  process.exit(1)
}, 10_000)
const previousDirectory = process.cwd()
try {
  process.chdir(root)
  const source = join(root, "source")
  await mkdir(join(source, "package"), { recursive: true })
  await mkdir(join(source, "nested"))
  await writeFile(join(source, "package/owned_fixture.node"), "owned archive fixture")
  await writeFile(join(source, "nested/asset[1].txt"), "owned glob fixture")
  await writeFile(join(source, "package/.private-config"), "must not be packaged")
  const gyp = {
    package_json: {
      name: "owned-fixture",
      version: "1.0.0",
      main: "index.js",
      binary: {
        module_name: "owned_fixture",
        module_path: join("source", "package"),
        host: pathToFileURL(root + sep).href,
        package_name: "fixture.tgz",
        remote_path: ".",
      },
    },
    opts: { module_root: root },
    todo: [],
  }
  const run = (command) =>
    new Promise((resolve, reject) => {
      nodePreGyp(`./lib/${command}.js`)(gyp, [], (error) => (error ? reject(error) : resolve()))
    })
  await writeFile(join(root, "package.json"), JSON.stringify(gyp.package_json))
  await run("package")
  await copyFile(join(root, "build/stage/fixture.tgz"), join(root, "fixture.tgz"))
  await rm(join(source, "package"), { recursive: true })
  await run("install")
  assert.equal(await readFile(join(source, "package/owned_fixture.node"), "utf8"), "owned archive fixture")
  await assert.rejects(access(join(source, "package/.private-config")))
  assert.equal(
    nodePreGyp("./lib/pre-binding.js").find(join(root, "package.json"), gyp.opts),
    join(source, "package/owned_fixture.node"),
  )
  const matches = []
  await new Promise((resolve, reject) => {
    glob(source, { pattern: "**/*.txt", nodir: true })
      .on("match", (entry) => matches.push(entry.relative.split(sep).join("/")))
      .on("end", resolve)
      .on("error", reject)
  })
  assert.deepEqual(matches, ["nested/asset[1].txt"])
  console.log(JSON.stringify({ tarPackageInstall: true, nativeBindingLookup: true, readdirGlob: true }))
} finally {
  clearTimeout(deadline)
  process.chdir(previousDirectory)
}
