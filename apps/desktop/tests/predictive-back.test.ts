import { expect, test } from "bun:test"
import { nextTick, shallowRef, watch } from "vue"
import { createPredictiveBackPreview } from "../app/composables/usePredictiveBack"
import { createHistoryGesture } from "../app/utils/native-history-gesture"
import type { Page } from "../app/utils/page-history"

class FakeElement {
  dataset: Record<string, string> = {}
  styles = new Map<string, string>()
  style = {
    setProperty: (name: string, value: string) => this.styles.set(name, value),
    removeProperty: (name: string) => this.styles.delete(name),
  }
  className = ""
  scrollTop = 0
  inert = false
  children: FakeElement[] = []
  parent?: FakeElement
  querySelector(selector: string) {
    return this.children.find((child) => `:scope > .${child.className}` === selector)
  }
  querySelectorAll() {
    return []
  }
  setAttribute() {}
  removeAttribute() {}
  cloneNode() {
    return Object.assign(new FakeElement(), { className: this.className, dataset: { ...this.dataset } })
  }
  append(...children: FakeElement[]) {
    for (const child of children) child.parent = this
    this.children.push(...children)
  }
  prepend(child: FakeElement) {
    child.parent = this
    this.children.unshift(child)
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this)
    this.parent = undefined
  }
}

function fixture(android = false) {
  const pages = ["overview", "sessions", "connections"] as const satisfies readonly Page[]
  const current = shallowRef({ id: 0, page: pages[0] as Page })
  const workspace = new FakeElement()
  const header = Object.assign(new FakeElement(), { className: "workspace-navbar" })
  const scroll = Object.assign(new FakeElement(), { className: "workspace-scroll", dataset: { historyPage: pages[0] } })
  workspace.append(header, scroll)
  const root = { querySelector: () => null, createElement: () => new FakeElement() } as unknown as Document
  const visit = (id: number) => {
    const page = pages[id]
    if (page) current.value = { id, page }
  }
  const destination = (direction: "back" | "forward") => {
    const id = current.value.id + (direction === "back" ? -1 : 1)
    return pages[id] ? { id, page: pages[id] } : undefined
  }
  const presentation = createPredictiveBackPreview(
    {
      android,
      enabled: true,
      animate: () => true,
      workspace: () => workspace as unknown as HTMLElement,
      current: () => current.value,
      destination,
      navigate: (direction) => visit(current.value.id + (direction === "back" ? -1 : 1)),
    },
    root,
    { matches: false },
  )
  const stopPaint = watch(
    current,
    () => {
      scroll.dataset.historyPage = current.value.page
      scroll.scrollTop = 0
    },
    { flush: "post" },
  )
  const paintPage = async (id: number) => {
    visit(id)
    await nextTick()
  }
  return {
    current,
    workspace,
    scroll,
    presentation,
    paintPage,
    dispose: () => {
      stopPaint()
      presentation.dispose()
    },
    layer: () => workspace.children.find((child) => child.className === "predictive-back-preview"),
  }
}

test("returning to neutral during a held swipe preserves the same preview without a cancellation transition", async () => {
  const f = fixture()
  try {
    await f.paintPage(1)
    expect(f.presentation.trackpad("back", 0.7)).toBe(true)
    const layer = f.layer()
    expect(f.presentation.trackpad("back", 0)).toBe(true)
    expect(f.workspace.dataset.predictiveBack).toBe("tracking")
    expect(f.layer()).toBe(layer)
    expect(f.workspace.styles.get("--predictive-back-offset")).toBe("0%")
    f.presentation.trackpad("back", 0.6)
    expect(f.layer()).toBe(layer)
  } finally {
    f.dispose()
  }
})

test("the completed preview covers the old page until the destination render is applied", async () => {
  const f = fixture()
  let stateAtRender: string | undefined
  const stop = watch(
    f.current,
    () => {
      stateAtRender = f.workspace.dataset.predictiveBack
    },
    { flush: "post" },
  )
  try {
    f.scroll.scrollTop = 128
    await f.paintPage(1)
    expect(f.presentation.trackpad("back", 1)).toBe(true)
    const layer = f.layer()
    f.presentation.trackpad("back", 0, true)
    expect(f.layer()).toBe(layer)
    expect(f.workspace.dataset.predictiveBack).toBe("committing")
    f.presentation.trackpad(null, 0)
    expect(f.layer()).toBe(layer)
    await nextTick()
    expect(f.current.value.page).toBe("overview")
    expect(stateAtRender).toBe("committing")
    expect(f.layer()).toBeUndefined()
    expect(f.scroll.scrollTop).toBe(128)
  } finally {
    stop()
    f.dispose()
  }
})

test("one held gesture can reverse through neutral and commit the other direction without restoring the old page", async () => {
  const f = fixture()
  const gesture = createHistoryGesture({
    enabled: () => true,
    canNavigate: () => true,
    feedback: (direction, progress) => f.presentation.trackpad(direction, progress),
    navigate: (direction) => f.presentation.trackpad(direction, 0, true),
  })
  const wheel = (deltaX: number) => ({
    deltaX,
    deltaY: 0,
    deltaMode: 0,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    defaultPrevented: false,
  })
  try {
    await f.paintPage(1)
    await f.paintPage(2)
    await f.paintPage(1)
    gesture.phase("begin")
    gesture.wheel(wheel(-130), () => false)
    const back = f.layer()
    expect(back?.children[1]?.dataset.historyPage).toBe("overview")
    gesture.wheel(wheel(118), () => false)
    expect(f.layer()).toBe(back)
    expect(f.workspace.dataset.predictiveBack).toBe("tracking")
    gesture.wheel(wheel(130), () => false)
    const forward = f.layer()
    expect(forward?.children[1]?.dataset.historyPage).toBe("connections")
    gesture.phase("end")
    expect(f.layer()).toBe(forward)
    expect(f.workspace.dataset.predictiveBack).toBe("committing")
    await nextTick()
    expect(f.current.value.page).toBe("connections")
    expect(f.layer()).toBeUndefined()
  } finally {
    f.dispose()
  }
})

test("Android's native commit uses the same retained snapshot and navigates once", async () => {
  const f = fixture(true)
  try {
    await f.paintPage(1)
    f.presentation.update({ phase: "start", progress: 0, edge: 1 })
    f.presentation.update({ phase: "progress", progress: 0.6, edge: 1 })
    const layer = f.layer()
    expect(layer).toBeDefined()
    f.presentation.update({ phase: "commit", progress: 1, edge: 1 })
    expect(f.layer()).toBe(layer)
    expect(f.workspace.dataset.predictiveBack).toBe("committing")
    await nextTick()
    expect(f.current.value.page).toBe("overview")
    expect(f.layer()).toBeUndefined()
  } finally {
    f.dispose()
  }
})

test("confirming a partial swipe plays the remaining animation before revealing the live destination", async () => {
  const f = fixture()
  try {
    await f.paintPage(1)
    f.presentation.trackpad("back", 0.6)
    const layer = f.layer()
    f.presentation.trackpad("back", 0, true)
    f.presentation.trackpad(null, 0)
    expect(f.workspace.dataset.predictiveBack).toBe("finishing")
    expect(f.current.value.page).toBe("sessions")
    expect(f.layer()).toBe(layer)
    await new Promise((resolve) => setTimeout(resolve, 230))
    await nextTick()
    expect(f.current.value.page).toBe("overview")
    expect(f.layer()).toBeUndefined()
  } finally {
    f.dispose()
  }
})
