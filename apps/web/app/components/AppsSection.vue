<script setup lang="ts">
import {
  type DownloadPlatform,
  downloadArchitecture,
  downloadPlatform,
  installerUrl,
  latestRelease,
  latestReleaseApi,
} from "~/utils/release-download"

const platform = shallowRef<DownloadPlatform>()
const downloading = shallowRef(false)
const ready = shallowRef(false)
type BrowserHints = {
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string; bitness?: string }>
}

onMounted(() => {
  platform.value = downloadPlatform(navigator.userAgent, navigator.maxTouchPoints)
  ready.value = true
})

async function download(event: MouseEvent) {
  if (!platform.value || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  event.preventDefault()
  if (downloading.value) return
  downloading.value = true
  let destination = latestRelease
  try {
    const hints = (navigator as Navigator & { userAgentData?: BrowserHints }).userAgentData
    const [device, response] = await Promise.all([
      Promise.race([
        hints?.getHighEntropyValues?.(["architecture", "bitness"]).catch(() => undefined),
        new Promise<undefined>((resolve) => setTimeout(resolve, 500)),
      ]),
      fetch(latestReleaseApi, { signal: AbortSignal.timeout(3000) }),
    ])
    if (response.ok) {
      const arch = downloadArchitecture(device?.architecture ?? navigator.userAgent, device?.bitness)
      destination = installerUrl(await response.json(), platform.value, arch, navigator.userAgent)
    }
  } catch {
    // The latest release page remains available when device hints or GitHub fail.
  }
  window.location.assign(destination)
}

const docsUrl = useDocsUrl()
const tools = [
  {
    name: "CLI",
    description: "Install and run the headless engine, or script requests to an existing instance.",
    command: "bun add -g @trawltools/cli",
    path: "/getting-started/cli",
    link: "CLI guide",
  },
  {
    name: "JavaScript SDK",
    description: "Send typed requests to a TRAWL instance from your JavaScript or TypeScript app.",
    command: "bun add @trawltools/client",
    path: "/integrations/javascript-client",
    link: "SDK documentation",
  },
] as const
const copyResult = shallowRef<{ command: string; copied: boolean }>()
let copyTimer: ReturnType<typeof setTimeout> | undefined
let copyRevision = 0
onScopeDispose(() => {
  copyRevision++
  clearTimeout(copyTimer)
})

async function copyCommand(command: string) {
  const revision = ++copyRevision
  let copied = false
  try {
    await navigator.clipboard.writeText(command)
    copied = true
  } catch {
    // The command remains selectable if clipboard access is unavailable.
  }
  if (revision !== copyRevision) return
  clearTimeout(copyTimer)
  copyResult.value = { command, copied }
  copyTimer = setTimeout(() => (copyResult.value = undefined), 1600)
}

const shots = [
  { name: "macOS", file: "macos-overview", width: 1184, height: 822, caption: "Request activity with demo data" },
  {
    name: "Windows",
    file: "windows-workbench",
    width: 1184,
    height: 755,
    caption: "Request editor and response status",
  },
  {
    name: "Linux",
    file: "linux-overview",
    width: 1184,
    height: 746,
    caption: "Local instance overview with demo data",
  },
  {
    name: "Android",
    file: "android-response",
    width: 540,
    height: 1110,
    caption: "JSON response in the request workbench",
  },
]
const activeShot = shallowRef(shots[0]!)
</script>

<template>
  <section id="apps" class="section">
    <div class="container">
      <h2 class="section-title">Install TRAWL</h2>
      <p class="section-lead">
        Use a native app to inspect requests, or run the engine on a server and connect from your own tools.
      </p>
      <div class="install-options">
        <article class="native-apps">
          <h3>Native apps</h3>
          <p>
            Send requests, inspect responses and manage instances. Run the engine locally or connect to a remote
            instance.
          </p>
          <ul class="app-highlights">
            <li>Inspect request timelines, saved responses and live browser sessions.</li>
            <li>Preview navigation with Android Predictive Back and macOS trackpad gestures.</li>
            <li>Set interface zoom, shortcuts, sounds and supported haptics.</li>
          </ul>
          <ul class="app-platforms" aria-label="Supported platforms">
            <li v-for="shot in shots" :key="shot.name">{{ shot.name }}</li>
          </ul>
          <div class="install-actions">
            <a :href="latestRelease" class="btn btn-primary" :aria-busy="downloading" @click="download">
              {{ downloading ? "Finding installer…" : platform ? `Download for ${platform}` : "Download TRAWL" }}
            </a>
            <a :href="`${docsUrl}/getting-started/apps`" class="btn btn-outline">Installation guide</a>
          </div>
        </article>
        <article v-for="tool in tools" :key="tool.command">
          <h3>{{ tool.name }}</h3>
          <p>{{ tool.description }}</p>
          <div class="install-command">
            <pre><code>{{ tool.command }}</code></pre>
            <button
              type="button"
              :disabled="!ready"
              :aria-label="`Copy ${tool.name} install command`"
              @click="copyCommand(tool.command)"
            >
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path v-if="copyResult?.command === tool.command && copyResult.copied" d="m5 12 4 4L19 6" />
                <template v-else>
                  <rect width="12" height="12" x="8" y="8" rx="2" />
                  <path d="M16 4H6a2 2 0 0 0-2 2v10" />
                </template>
              </svg>
              {{ copyResult?.command === tool.command && copyResult.copied ? "Copied" : "Copy" }}
            </button>
          </div>
          <div class="tool-links">
            <a :href="`${docsUrl}${tool.path}`">{{ tool.link }} →</a>
          </div>
        </article>
        <article class="docker-option">
          <div>
            <h3>Docker</h3>
            <p>Run the published TRAWL image on your server with Docker or Compose.</p>
          </div>
          <a href="#code" class="btn btn-outline">Deploy with Docker →</a>
        </article>
        <span class="copy-status" role="status">
          {{
            copyResult ? (copyResult.copied ? "Command copied." : "Copy failed. Select the command to copy it.") : ""
          }}
        </span>
      </div>
    </div>
    <div id="app-gallery" class="container app-previews">
      <fieldset class="gallery-platforms" aria-label="Screenshot platform">
        <button
          v-for="shot in shots"
          :key="shot.file"
          type="button"
          class="btn btn-outline"
          :aria-pressed="activeShot === shot"
          @click="activeShot = shot"
        >
          {{ shot.name }}
        </button>
      </fieldset>
      <figure v-for="shot in shots" :key="shot.file" :class="{ 'is-active': activeShot === shot }">
        <a :href="`/screenshots/${shot.file}.webp`">
          <img
            :src="`/screenshots/${shot.file}.webp`"
            :width="shot.width"
            :height="shot.height"
            :alt="`TRAWL on ${shot.name}. ${shot.caption}.`"
            loading="lazy"
            decoding="async"
          />
        </a>
        <figcaption><strong>{{ shot.name }}</strong> · {{ shot.caption }}</figcaption>
      </figure>
    </div>
  </section>
</template>

<style scoped>
.install-options {
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr);
  gap: 1rem;
}
.native-apps {
  display: flex;
  flex-direction: column;
  grid-row: span 2;
}
.install-options article {
  min-width: 0;
  padding: 1.5rem;
  border: 1px solid var(--border);
  background: var(--surface);
}
.install-options p {
  color: var(--text-muted);
  margin-block: 0.75rem 1rem;
}
.app-highlights {
  display: grid;
  gap: 1rem;
  margin: 0.25rem 0 1.5rem;
  padding-inline-start: 1.75rem;
  color: var(--text-muted);
}
.install-options a:not(.btn) {
  color: var(--text);
}
.install-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
}
.install-actions .btn {
  justify-content: center;
  flex: 1 1 10.5rem;
  min-width: 0;
  padding-inline: 0.5rem;
  text-align: center;
}
.app-platforms {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
  margin: auto 0 1rem;
  padding: 0;
  list-style: none;
}
.app-platforms li {
  border: 1px solid var(--border);
  padding: 0.2rem 0.45rem;
  color: var(--text-muted);
  font-size: 0.85rem;
}
.install-command {
  display: flex;
  align-items: stretch;
  min-width: 0;
  margin-bottom: 0.85rem;
  border: 1px solid var(--border);
}
.install-command pre {
  flex: 1;
  min-width: 0;
  overflow-x: auto;
  padding: 0.6rem 0.75rem;
  margin: 0;
}
.install-command button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  min-width: 5.6rem;
  padding-inline: 0.5rem;
  border: 0;
  border-inline-start: 1px solid var(--border);
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: 0.8rem;
  cursor: pointer;
}
.install-command button:hover {
  background: var(--bg);
}
.tool-links {
  display: flex;
  flex-wrap: wrap;
  gap: 0.35rem 1rem;
}
.docker-option {
  grid-column: 1 / -1;
  display: flex;
  flex-direction: column;
  gap: 1rem;
}
.docker-option .btn {
  justify-content: center;
}
.install-options .docker-option p {
  margin-block: 0.35rem 0;
}
.copy-status {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}
@media (max-width: 48rem) {
  .install-options {
    grid-template-columns: minmax(0, 1fr);
  }
  .native-apps {
    grid-row: auto;
  }
}
@media (min-width: 64rem) {
  .app-highlights {
    flex-grow: 1;
    align-content: space-evenly;
  }
  .install-actions .btn {
    flex: 0 1 auto;
    padding-inline: 1.375rem;
  }
  .docker-option {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
  }
}
.app-previews {
  margin-top: 2rem;
  scroll-margin-top: 6rem;
}
.gallery-platforms {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 0.5rem;
  min-inline-size: 0;
  margin: 0 0 1rem;
  padding: 0;
  border: 0;
}
.gallery-platforms .btn {
  justify-content: center;
  min-width: 0;
  padding-inline: 0.2rem;
  font-size: clamp(0.7rem, 3vw, 0.875rem);
  letter-spacing: normal;
}
.gallery-platforms [aria-pressed="true"] {
  border-color: var(--text);
  background: var(--surface);
}
.app-previews figure {
  min-width: 0;
  margin: 0;
}
.app-previews a {
  display: block;
  overflow: hidden;
  height: clamp(14rem, 58vw, 36rem);
  border: 1px solid var(--border);
  background: var(--surface);
}
.app-previews img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.app-previews figcaption {
  margin-top: 0.4rem;
  color: var(--text-muted);
  font-size: 0.9rem;
}
@media (width < 64rem) {
  .app-previews figure:not(.is-active) {
    display: none;
  }
}
@media (min-width: 64rem) {
  .app-previews {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 1rem;
  }
  .gallery-platforms {
    display: none;
  }
  .app-previews a {
    height: auto;
    aspect-ratio: 3 / 2;
  }
}
</style>
