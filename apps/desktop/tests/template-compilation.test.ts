import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { compileTemplate, parse } from "vue/compiler-sfc"

for (const [name, directory] of [
  ["desktop", new URL("../app/", import.meta.url)],
  ["web", new URL("../../web/app/", import.meta.url)],
] as const) {
  const root = fileURLToPath(directory)
  const files = readdirSync(root, { recursive: true })
    .filter((file) => file.endsWith(".vue"))
    .sort()
  for (const file of files) {
    test(`${name} template compiles: ${file}`, () => {
      const filename = join(root, file)
      const source = readFileSync(filename, "utf8")
      const parsed = parse(source, { filename })
      expect(parsed.errors).toEqual([])
      if (!parsed.descriptor.template) return
      const result = compileTemplate({
        source: parsed.descriptor.template.content,
        filename,
        id: "template-validation",
        compilerOptions: { expressionPlugins: ["typescript"] },
      })
      expect(result.errors).toEqual([])
    })
  }
}
