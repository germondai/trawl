import { invoke } from "@tauri-apps/api/core"
import { nextTick, watch } from "vue"
import type { HistoryDirection } from "~/utils/native-history-gesture"
import type { Page } from "~/utils/page-history"

interface Step {
  id: number
  page: Page
}
interface BackEvent {
  phase: "start" | "progress" | "cancel" | "commit"
  progress: number
  edge: -1 | 1
}
interface Snapshot {
  header: HTMLElement
  scroll: HTMLElement
  scrollTop: number
}
const eventName = "trawl-predictive-back"

interface PredictiveBackOptions {
  android: boolean
  enabled: boolean
  animate: () => boolean
  workspace: () => HTMLElement | null
  current: () => Step
  destination: (direction: HistoryDirection) => Step | undefined
  navigate: (direction: HistoryDirection) => void
}

export function createPredictiveBackPreview(
  options: PredictiveBackOptions,
  root: Pick<Document, "querySelector" | "createElement">,
  motion: Pick<MediaQueryList, "matches">,
) {
  const snapshots = new Map<Page, Snapshot>()
  let preview:
    | {
        workspace: HTMLElement
        layer: HTMLElement
        from: number
        to: number
        toPage: Page
        scrollTop: number
        edge: -1 | 1
        progress: number
        phase: "tracking" | "cancelling" | "finishing" | "committing"
      }
    | undefined
  let tracking: HistoryDirection | null = null
  let settle: ReturnType<typeof setTimeout> | undefined
  const clear = () => {
    clearTimeout(settle)
    if (!preview) return
    const { workspace, layer } = preview
    delete workspace.dataset.predictiveBack
    workspace.style.removeProperty("--predictive-back-offset")
    workspace.style.removeProperty("--predictive-back-reveal")
    layer.remove()
    preview = undefined
  }
  const stopCapture = watch(
    options.current,
    (next, previous) => {
      if (next.page === previous.page || !options.animate() || motion.matches) return
      const workspace = options.workspace()
      const header = workspace?.querySelector<HTMLElement>(":scope > .workspace-navbar")
      const scroll = workspace?.querySelector<HTMLElement>(":scope > .workspace-scroll")
      // Large result views can fall back to an ordinary Back without copying a large DOM tree.
      // Synchronous navigation updates can occur before the previous Vue render is applied.
      if (!header || !scroll || scroll.dataset.historyPage !== previous.page) return
      snapshots.delete(previous.page)
      if (scroll.querySelectorAll("*").length > 2500) return
      const clone = (element: HTMLElement) => {
        const copy = element.cloneNode(true) as HTMLElement
        for (const embedded of copy.querySelectorAll("iframe, object, embed, audio, video")) embedded.remove()
        for (const identified of copy.querySelectorAll("[id]")) identified.removeAttribute("id")
        return copy
      }
      snapshots.set(previous.page, { header: clone(header), scroll: clone(scroll), scrollTop: scroll.scrollTop })
      if (snapshots.size > 4) {
        const oldest = snapshots.keys().next().value
        if (oldest !== undefined) snapshots.delete(oldest)
      }
    },
    { flush: "sync" },
  )
  const setProgress = (progress: number) => {
    if (!preview) return
    const fraction = Math.min(1, Math.max(0, progress))
    preview.progress = fraction
    preview.workspace.style.setProperty("--predictive-back-offset", `${preview.edge * fraction * 100}%`)
    preview.workspace.style.setProperty("--predictive-back-reveal", `${-preview.edge * (1 - fraction) * 22}%`)
  }
  const setPhase = (phase: NonNullable<typeof preview>["phase"]) => {
    if (!preview) return
    preview.phase = phase
    preview.workspace.dataset.predictiveBack = phase
  }
  const cancel = () => {
    if (preview?.phase !== "tracking") return
    const active = preview
    setPhase("cancelling")
    setProgress(0)
    settle = setTimeout(() => {
      if (preview === active) clear()
    }, 180)
  }
  const update = ({ phase, progress, edge }: BackEvent, direction: HistoryDirection = "back") => {
    if (phase === "start") {
      clear()
      if (!options.animate() || motion.matches || root.querySelector('[role="dialog"], [role="menu"]')) return
      const workspace = options.workspace()
      const current = options.current()
      const target = options.destination(direction)
      if (!workspace || !target || target.page === current.page) return
      const snapshot = snapshots.get(target.page)
      if (!snapshot) return
      const layer = root.createElement("div")
      layer.className = "predictive-back-preview"
      layer.inert = true
      layer.setAttribute("aria-hidden", "true")
      const scroll = snapshot.scroll.cloneNode(true) as HTMLElement
      layer.append(snapshot.header.cloneNode(true), scroll)
      preview = {
        workspace,
        layer,
        from: current.id,
        to: target.id,
        toPage: target.page,
        scrollTop: snapshot.scrollTop,
        edge,
        progress: 0,
        phase: "tracking",
      }
      setProgress(0)
      setPhase("tracking")
      workspace.prepend(layer)
      scroll.scrollTop = snapshot.scrollTop
    } else if (phase === "progress") {
      if (preview?.phase !== "tracking") return
      if (preview && (preview.from !== options.current().id || preview.to !== options.destination(direction)?.id))
        clear()
      else setProgress(progress)
    } else if (phase === "cancel") {
      cancel()
    } else if (phase === "commit") {
      if (preview?.phase === "finishing" || preview?.phase === "committing") return
      const active =
        preview?.phase === "tracking" &&
        preview.from === options.current().id &&
        preview.to === options.destination(direction)?.id
          ? preview
          : undefined
      if (!active) {
        clear()
        options.navigate(direction)
        return
      }
      const finish = () => {
        if (preview !== active) return
        if (active.from !== options.current().id || active.to !== options.destination(direction)?.id) {
          clear()
          return
        }
        // Keep the destination snapshot covering the old live page until Vue applies navigation.
        setPhase("committing")
        setProgress(1)
        options.navigate(direction)
        void nextTick().then(() => {
          if (preview !== active) return
          if (options.current().page === active.toPage) {
            const scroll = active.workspace.querySelector<HTMLElement>(":scope > .workspace-scroll")
            if (scroll?.dataset.historyPage === active.toPage) scroll.scrollTop = active.scrollTop
            clear()
          } else {
            // Navigation may have been intercepted by a confirmation or another guard.
            setPhase("tracking")
            cancel()
          }
        })
      }
      if (!options.android && active.progress < 1 && !motion.matches) {
        setPhase("finishing")
        setProgress(1)
        settle = setTimeout(finish, 200)
      } else finish()
    }
  }
  const trackpad = (direction: HistoryDirection | null, progress: number, commit = false) => {
    if (commit) {
      tracking = null
      if (direction) update({ phase: "commit", progress: 1, edge: direction === "back" ? 1 : -1 }, direction)
      return Boolean(preview)
    }
    if (!direction) {
      tracking = null
      const wasPreviewing = Boolean(preview)
      cancel()
      return wasPreviewing
    }
    if (preview?.phase === "finishing" || preview?.phase === "committing") return true
    if (preview?.phase === "cancelling") clear()
    if (progress === 0) {
      // Neutral is part of the same held gesture, not a release. Keep its layer alive at zero offset.
      setProgress(0)
      return Boolean(preview)
    }
    const edge = direction === "back" ? 1 : -1
    if (tracking !== direction) update({ phase: "start", progress: 0, edge }, direction)
    tracking = direction
    update({ phase: "progress", progress, edge }, direction)
    return Boolean(preview)
  }
  return {
    trackpad,
    update,
    clear,
    dispose: () => {
      stopCapture()
      clear()
      snapshots.clear()
    },
  }
}

export function usePredictiveBack(options: PredictiveBackOptions) {
  let dispose = () => {}
  let trackpad = (direction: HistoryDirection | null, _progress: number, commit: boolean) => {
    if (commit && direction) options.navigate(direction)
    return false
  }
  onMounted(() => {
    if (!options.enabled) return
    const presentation = createPredictiveBackPreview(options, document, matchMedia("(prefers-reduced-motion: reduce)"))
    trackpad = presentation.trackpad
    const handleBack = (event: Event) => presentation.update((event as CustomEvent<BackEvent>).detail)
    if (options.android) window.addEventListener(eventName, handleBack)
    window.addEventListener("trawl-background", presentation.clear)
    const stopSync = options.android
      ? watch(
          () => Boolean(options.destination("back")),
          (enabled) => void invoke("set_android_page_back", { enabled }).catch(() => {}),
          { immediate: true },
        )
      : undefined
    dispose = () => {
      presentation.dispose()
      stopSync?.()
      window.removeEventListener(eventName, handleBack)
      window.removeEventListener("trawl-background", presentation.clear)
    }
  })
  onScopeDispose(() => dispose())
  return (direction: HistoryDirection | null, progress: number, commit = false) => trackpad(direction, progress, commit)
}
