import { invoke } from "@tauri-apps/api/core"

const navigationGain = 0.05
const interactionGain = 0.052
const sounds = {
  press: { notes: [320], gain: 0.09 },
  navigate: { notes: [540], gain: 0.025 },
  active: { notes: [740], gain: 0.018 },
  success: { notes: [440, 660], gain: 0.09 },
  error: { notes: [320, 220], gain: 0.09 },
  open: { notes: [240, 360], gain: interactionGain },
  close: { notes: [360, 240], gain: interactionGain },
  "sidebar-open": { notes: [240, 300, 360], gain: interactionGain },
  "sidebar-close": { notes: [360, 300, 240], gain: interactionGain },
  back: { notes: [494, 392], gain: navigationGain },
  forward: { notes: [392, 494], gain: navigationGain },
}
type Sound = keyof typeof sounds | "drag-pickup" | "drag-release"
type Haptic = "press" | "navigate" | "success" | "error" | "gesture" | "edge" | "reorder"
type Feedback = Sound | Haptic

let audio: AudioContext | undefined
let dragNoise: AudioBuffer | undefined

async function readyAudio() {
  audio ??= new AudioContext()
  if (audio.state !== "running") await audio.resume()
  return audio
}

function playDragMotion(audio: AudioContext, start: number, pickup: boolean) {
  const duration = pickup ? 0.11 : 0.078
  if (!dragNoise) {
    dragNoise = audio.createBuffer(1, Math.ceil(audio.sampleRate * 0.11), audio.sampleRate)
    const samples = dragNoise.getChannelData(0)
    for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1
  }

  const source = audio.createBufferSource()
  const filter = audio.createBiquadFilter()
  const volume = audio.createGain()
  const end = start + duration
  source.buffer = dragNoise
  filter.type = "bandpass"
  filter.Q.value = 0.75
  filter.frequency.setValueAtTime(pickup ? 420 : 950, start)
  filter.frequency.exponentialRampToValueAtTime(pickup ? 1450 : 250, end)
  volume.gain.setValueAtTime(0, start)
  volume.gain.linearRampToValueAtTime(pickup ? 0.17 : 0.19, start + (pickup ? 0.044 : 0.013))
  volume.gain.exponentialRampToValueAtTime(0.001, end - 0.004)
  volume.gain.linearRampToValueAtTime(0, end)
  source.connect(filter).connect(volume).connect(audio.destination)
  source.onended = () => {
    source.disconnect()
    filter.disconnect()
    volume.disconnect()
  }
  source.start(start, 0, duration)
}

async function playSound(feedback: Sound) {
  const audio = await readyAudio()
  const now = audio.currentTime
  if (feedback === "drag-pickup" || feedback === "drag-release") {
    playDragMotion(audio, now, feedback === "drag-pickup")
    return
  }
  const { notes, gain } = sounds[feedback]
  for (const [index, frequency] of notes.entries()) {
    const start = now + index * 0.04
    const end = start + 0.055
    const oscillator = audio.createOscillator()
    const volume = audio.createGain()
    oscillator.frequency.setValueAtTime(frequency, start)
    volume.gain.setValueAtTime(0.001, start)
    volume.gain.exponentialRampToValueAtTime(gain, start + 0.006)
    volume.gain.exponentialRampToValueAtTime(0.001, end)
    oscillator.connect(volume).connect(audio.destination)
    oscillator.onended = () => {
      oscillator.disconnect()
      volume.disconnect()
    }
    oscillator.start(start)
    oscillator.stop(end)
  }
}

export function useQuitHoldSound(active: Readonly<Ref<boolean>>, durationMs: number) {
  const desktop = useDesktopStore()
  const visibility = useDocumentVisibility()
  watch(
    () => active.value && desktop.native && desktop.config.desktop.interactionSounds && visibility.value === "visible",
    (playing, _, onCleanup) => {
      if (!playing) return
      const started = performance.now()
      let cancelled = false
      let fadeOut: (() => void) | undefined
      onCleanup(() => {
        cancelled = true
        fadeOut?.()
      })
      void readyAudio()
        .then((context) => {
          const elapsed = performance.now() - started
          if (cancelled || elapsed >= durationMs - 80) return
          const now = context.currentTime
          const end = now + (durationMs - elapsed) / 1000
          const peak = end - 0.06
          const oscillator = context.createOscillator()
          const volume = context.createGain()
          // A separate gain lets cancellation fade the sound without interrupting the pitch and level ramps.
          const cutoff = context.createGain()
          oscillator.frequency.setValueAtTime(160 + (180 * elapsed) / durationMs, now)
          oscillator.frequency.linearRampToValueAtTime(340, peak)
          volume.gain.setValueAtTime(0.001, now)
          volume.gain.exponentialRampToValueAtTime(0.07, peak)
          volume.gain.exponentialRampToValueAtTime(0.001, end)
          oscillator.connect(volume).connect(cutoff).connect(context.destination)
          oscillator.onended = () => {
            fadeOut = undefined
            oscillator.disconnect()
            volume.disconnect()
            cutoff.disconnect()
          }
          fadeOut = () => {
            const stopAt = Math.min(end, context.currentTime + 0.025)
            if (stopAt <= context.currentTime) return
            cutoff.gain.linearRampToValueAtTime(0, stopAt)
            oscillator.stop(stopAt)
          }
          oscillator.start(now)
          oscillator.stop(end)
        })
        .catch(() => {})
    },
  )
}

export function useInteractionAudioActivation() {
  const desktop = useDesktopStore()
  function activate(event: Event) {
    if (event.isTrusted && desktop.native && desktop.config.desktop.interactionSounds && audio?.state !== "running")
      void readyAudio().catch(() => {})
  }
  useEventListener(
    document,
    "pointerdown",
    (event) => {
      if (event.pointerType === "mouse") activate(event)
    },
    { capture: true },
  )
  useEventListener(document, "pointerup", activate, { capture: true })
  useEventListener(document, "keydown", activate, { capture: true })
}

export function useInteractionFeedback() {
  const desktop = useDesktopStore()
  return (feedback: Feedback, audible = true, tactile = true) => {
    if (!desktop.native || globalThis.document?.visibilityState !== "visible") return
    const { interactionSounds, hapticFeedback } = desktop.config.desktop
    const sound = feedback === "gesture" ? "navigate" : feedback
    if (audible && interactionSounds && sound !== "edge" && sound !== "reorder") void playSound(sound).catch(() => {})
    if (
      tactile &&
      hapticFeedback &&
      feedback !== "active" &&
      feedback !== "open" &&
      feedback !== "close" &&
      feedback !== "sidebar-open" &&
      feedback !== "sidebar-close" &&
      feedback !== "drag-pickup" &&
      feedback !== "drag-release" &&
      feedback !== "back" &&
      feedback !== "forward" &&
      (desktop.mobile || /Mac/.test(navigator.platform))
    )
      void invoke("interaction_haptic", { feedback }).catch(() => {})
  }
}
