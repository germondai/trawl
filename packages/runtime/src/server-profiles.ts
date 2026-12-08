import { lstat } from "node:fs/promises"
import { join } from "node:path"
import { readTextFile } from "./input"
import type { RuntimePaths } from "./paths"
import { atomicJson, privateDirectory } from "./store"
import { protectWindowsStorage } from "./windows-permissions"

interface ServerProfile {
  name: string
  baseURL: string
}

interface ServerProfiles {
  version: 1
  default: string
  servers: ServerProfile[]
}

function profilePath(paths: RuntimePaths) {
  return join(paths.home, "cli-servers.json")
}

function profileName(value: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value))
    throw new Error(
      "Server names must be 1–64 letters, numbers, hyphens or underscores, starting with a letter or number",
    )
  const name = value.toLowerCase()
  return name === "localhost" ? "local" : name
}

function profileURL(value: string) {
  if (value.length > 8192 || !/^https?:\/\//i.test(value) || /[\p{Cc}]/u.test(value))
    throw new Error("Server URL must be an absolute HTTP(S) URL without credentials, query or fragment")
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error("Invalid server URL")
  }
  if (url.username || url.password || url.href.includes("?") || url.href.includes("#") || url.href.length > 8192)
    throw new Error("Server URL must be an absolute HTTP(S) URL without credentials, query or fragment")
  return url.href.replace(/\/+$/, "")
}

export async function readServerProfiles(paths: RuntimePaths): Promise<ServerProfiles> {
  const path = profilePath(paths)
  try {
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 1048576)
      throw new Error("Invalid CLI server profiles file")
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0)
      throw new Error("CLI server profiles must be accessible only to their owner (chmod 600)")
    if (process.platform === "win32") await protectWindowsStorage(path, false)
    const raw = await readTextFile(path)
    let saved: ServerProfiles
    try {
      saved = JSON.parse(raw)
    } catch {
      throw new Error("CLI server profiles contain invalid JSON")
    }
    if (saved?.version !== 1 || typeof saved.default !== "string" || !Array.isArray(saved.servers))
      throw new Error("Invalid CLI server profiles")
    const names = new Set(["local"])
    const servers = saved.servers.map((profile) => {
      if (!profile || typeof profile.name !== "string" || typeof profile.baseURL !== "string")
        throw new Error("Invalid CLI server profile")
      const name = profileName(profile.name)
      if (names.has(name)) throw new Error("Duplicate CLI server profile")
      names.add(name)
      return { name, baseURL: profileURL(profile.baseURL) }
    })
    const selected = profileName(saved.default)
    if (!names.has(selected)) throw new Error("Default CLI server does not exist")
    return { version: 1, default: selected, servers }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, default: "local", servers: [] }
    throw error
  }
}

export async function editServerProfiles(
  paths: RuntimePaths,
  action: "add" | "remove" | "use",
  inputName: string,
  url?: string,
) {
  const name = profileName(inputName)
  const path = profilePath(paths)
  if (action !== "use" && name === "local") throw new Error("The built-in local server cannot be added or removed")
  await privateDirectory(paths.home)
  const { default: lockfile } = await import("proper-lockfile")
  const release = await lockfile.lock(path, {
    realpath: false,
    retries: { retries: 5, minTimeout: 100, maxTimeout: 500 },
  })
  try {
    const profiles = await readServerProfiles(paths)
    const existing = profiles.servers.find((profile) => profile.name === name)
    if (action === "add") {
      if (existing) throw new Error(`Server "${name}" already exists`)
      if (!url) throw new Error("Usage: trawl server add <name> --url <url>")
      profiles.servers.push({ name, baseURL: profileURL(url) })
    } else {
      if (name !== "local" && !existing) throw new Error(`Unknown server "${name}". Run trawl server list.`)
      if (action === "use") profiles.default = name
      else {
        profiles.servers = profiles.servers.filter((profile) => profile.name !== name)
        if (profiles.default === name) profiles.default = "local"
      }
    }
    if (Buffer.byteLength(JSON.stringify(profiles, null, 2)) > 1048575)
      throw new Error("CLI server profiles exceed 1 MiB")
    await atomicJson(path, profiles)
    return {
      name,
      default: profiles.default,
      baseURL: profiles.servers.find((profile) => profile.name === name)?.baseURL,
    }
  } finally {
    await release()
  }
}

export async function selectServerProfile(
  paths: RuntimePaths,
  selection?: string,
): Promise<{ local: true } | { local: false; baseURL: string }> {
  if (selection && /^https?:\/\//i.test(selection)) return { baseURL: profileURL(selection), local: false }
  const requested = selection ? profileName(selection) : undefined
  if (requested === "local") return { local: true }
  const profiles = await readServerProfiles(paths)
  const name = requested ?? profiles.default
  if (name === "local") return { local: true }
  const profile = profiles.servers.find((entry) => entry.name === name)
  if (!profile) throw new Error(`Unknown server "${name}". Run trawl server list.`)
  return { baseURL: profile.baseURL, local: false }
}
