/** Allow the workspace menu to open only in response to its own contextmenu event. */
export function createWorkspaceContextIntent() {
  let pending = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const clear = () => {
    pending = false
    clearTimeout(timer)
  }
  return {
    request() {
      clear()
      pending = true
      // Reka handles the pointer event after nextTick; do not retain stale intent.
      timer = setTimeout(clear, 0)
    },
    accept(open: boolean) {
      const accepted = !open || pending
      clear()
      return accepted
    },
    clear,
  }
}
