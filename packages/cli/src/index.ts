import { createInterface } from "node:readline/promises"
import { readText } from "@trawl/runtime"
import { runCli } from "./cli"

const controller = new AbortController()
const cancel = () => {
  controller.abort()
  process.stdin.destroy()
}
process.once("SIGINT", cancel)
const code = await runCli(process.argv.slice(2), {
  out: (value) => process.stdout.write(value),
  err: (value) => process.stderr.write(value),
  input: () => readText(process.stdin),
  confirm: process.stdin.isTTY
    ? async (question) => {
        const prompt = createInterface({ input: process.stdin, output: process.stderr })
        try {
          return /^(y|yes)$/i.test((await prompt.question(`${question} [y/N] `, { signal: controller.signal })).trim())
        } finally {
          prompt.close()
        }
      }
    : undefined,
  interactive: process.stdout.isTTY,
  terminalColumns: process.stderr.isTTY ? process.stderr.columns : undefined,
  signal: controller.signal,
})
process.removeListener("SIGINT", cancel)
process.exitCode = code
