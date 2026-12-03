/** A pointer drag that returns to its layout position on release. */
export function useReturnDrag() {
  const feedback = useInteractionFeedback()
  const offset = shallowRef({ x: 0, y: 0 })
  const dragging = shallowRef(false)
  let pointer: { id: number; x: number; y: number } | undefined
  let suppressClick = false

  function end(event: PointerEvent) {
    if (pointer?.id !== event.pointerId) return
    pointer = undefined
    if (dragging.value) feedback("drag-release")
    dragging.value = false
    offset.value = { x: 0, y: 0 }
  }

  const events = {
    pointerdown(event: PointerEvent) {
      if (pointer || !event.isPrimary || event.button !== 0) return
      // Pointer capture redirects events but does not cancel native text selection.
      event.preventDefault()
      suppressClick = false
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY }
      if (event.currentTarget instanceof Element) event.currentTarget.setPointerCapture(event.pointerId)
    },
    pointermove(event: PointerEvent) {
      if (!pointer || pointer.id !== event.pointerId) return
      const x = event.clientX - pointer.x
      const y = event.clientY - pointer.y
      if (!dragging.value) {
        if (Math.hypot(x, y) < 6) return
        dragging.value = true
        suppressClick = true
        feedback("drag-pickup")
      }
      offset.value = { x, y }
    },
    pointerup: end,
    pointercancel: end,
    lostpointercapture: end,
  }

  function allowClick(event: MouseEvent) {
    if (!suppressClick || event.detail === 0) return
    suppressClick = false
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  const style = computed(() => ({
    translate: `${offset.value.x}px ${offset.value.y}px`,
    transition:
      dragging.value || matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "none"
        : "translate 360ms cubic-bezier(.2,.8,.25,1.15)",
  }))
  return { events, style, allowClick }
}
