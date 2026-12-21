export interface RgbaImage {
  width: number
  height: number
  pixels: ArrayLike<number>
}

export interface Size {
  width: number
  height: number
}

export const MAX_TCAPTCHA_PIXELS = 262_144

// The two matchers score on different scales: the edge score is a mean of edge products in
// [0, 1], NCC is a correlation in [-1, 1]. Each is judged against its own threshold.
export const TCAPTCHA_EDGE_THRESHOLD = 0.3
export const TCAPTCHA_NCC_THRESHOLD = 0.5

type Candidate = { x: number; score: number }

// A confident NCC match wins; the edge match is the fallback when NCC finds nothing it trusts.
export function chooseTcaptchaGap(edge?: Candidate, ncc?: Candidate): number | undefined {
  if (ncc && ncc.score >= TCAPTCHA_NCC_THRESHOLD) return ncc.x
  if (edge && edge.score >= TCAPTCHA_EDGE_THRESHOLD) return edge.x
  return undefined
}

// Match the puzzle piece against the background using dual-path matching:
// 1. Canny edge detection + template matching
// 2. Alpha-masked normalized cross-correlation (NCC)
// Returns the x coordinate of the gap in the background image, or undefined if no match found.
export function matchTcaptchaPiece(background: RgbaImage, piece: RgbaImage, pieceTop: number): number | undefined {
  const { width: bgW, height: bgH, pixels: bgPixels } = background
  const { width: pW, height: pH, pixels: pPixels } = piece

  if (
    bgW * bgH > MAX_TCAPTCHA_PIXELS ||
    pW * pH > 100_000 ||
    pW < 10 ||
    pH < 10 ||
    pW >= bgW ||
    pieceTop < 0 ||
    pieceTop + pH > bgH
  )
    return undefined
  if (bgPixels.length !== bgW * bgH * 4 || pPixels.length !== pW * pH * 4) return undefined

  const brightness = (pixels: ArrayLike<number>, i: number) =>
    0.299 * pixels[i] + 0.587 * pixels[i + 1] + 0.114 * pixels[i + 2]

  // Path 1: Edge-based matching via simplified Canny
  const bgGray = new Float32Array(bgW * bgH)
  const pGray = new Float32Array(pW * pH)

  for (let i = 0; i < bgW * bgH; i++) bgGray[i] = brightness(bgPixels, i * 4)
  for (let i = 0; i < pW * pH; i++) pGray[i] = brightness(pPixels, i * 4)

  const bgEdge = computeEdges(bgGray, bgW, bgH)
  const pEdge = computeEdges(pGray, pW, pH)

  let bestCannyX: number | undefined
  let bestCannyScore = TCAPTCHA_EDGE_THRESHOLD
  const edgeMatch = () => (bestCannyX === undefined ? undefined : { x: bestCannyX, score: bestCannyScore })

  for (let x = Math.floor(pW / 2); x <= bgW - pW; x++) {
    let sum = 0
    let count = 0
    for (let py = 2; py < pH - 2; py++) {
      for (let px = 2; px < pW - 2; px++) {
        if (pPixels[(py * pW + px) * 4 + 3] < 200) continue
        const bgIdx = (pieceTop + py) * bgW + x + px
        const pIdx = py * pW + px
        sum += bgEdge[bgIdx] * pEdge[pIdx]
        count++
      }
    }
    if (count < 50) continue
    const score = sum / count
    if (score > bestCannyScore) {
      bestCannyScore = score
      bestCannyX = x
    }
  }

  // Path 2: Alpha-masked NCC (search ±6 pixels vertically)
  const samples: { x: number; y: number; value: number }[] = []
  for (let y = 2; y < pH - 2; y += 2) {
    for (let x = 2; x < pW - 2; x += 2) {
      if (pPixels[(y * pW + x) * 4 + 3] < 200) continue
      samples.push({ x, y, value: brightness(pPixels, (y * pW + x) * 4) })
    }
  }

  if (samples.length < 20) return chooseTcaptchaGap(edgeMatch())

  const mean = samples.reduce((sum, p) => sum + p.value, 0) / samples.length
  const variance = samples.reduce((sum, p) => sum + (p.value - mean) ** 2, 0)
  if (variance < samples.length * 4) return chooseTcaptchaGap(edgeMatch())

  let bestNccX: number | undefined
  let bestNccY = pieceTop
  let bestNccScore = Number.NEGATIVE_INFINITY

  for (let yy = Math.max(0, pieceTop - 6); yy <= Math.min(bgH - pH, pieceTop + 6); yy++) {
    for (let x = Math.floor(pW / 2); x <= bgW - pW; x += 2) {
      let sum = 0
      let squared = 0
      let covariance = 0

      for (const p of samples) {
        const bgIdx = (yy + p.y) * bgW + x + p.x
        const value = brightness(bgPixels, bgIdx * 4)
        sum += value
        squared += value * value
        covariance += (p.value - mean) * value
      }

      const bgVariance = squared - (sum * sum) / samples.length
      const score = bgVariance > 0 ? covariance / Math.sqrt(variance * bgVariance) : 0

      if (score > bestNccScore) {
        bestNccScore = score
        bestNccX = x
        bestNccY = yy
      }
    }
  }

  // Fine-tune NCC result with 1px steps
  if (bestNccX !== undefined) {
    for (let x = Math.max(Math.floor(pW / 2), bestNccX - 2); x <= Math.min(bgW - pW, bestNccX + 2); x++) {
      let sum = 0
      let squared = 0
      let covariance = 0

      for (const p of samples) {
        const bgIdx = (bestNccY + p.y) * bgW + x + p.x
        const value = brightness(bgPixels, bgIdx * 4)
        sum += value
        squared += value * value
        covariance += (p.value - mean) * value
      }

      const bgVariance = squared - (sum * sum) / samples.length
      const score = bgVariance > 0 ? covariance / Math.sqrt(variance * bgVariance) : 0

      if (score > bestNccScore) {
        bestNccScore = score
        bestNccX = x
      }
    }
  }

  return chooseTcaptchaGap(edgeMatch(), bestNccX === undefined ? undefined : { x: bestNccX, score: bestNccScore })
}

function computeEdges(gray: Float32Array, width: number, height: number): Float32Array {
  const edges = new Float32Array(width * height)

  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const idx = y * width + x
      // Sobel gradient approximation
      const gx =
        -gray[idx - width - 1] +
        gray[idx - width + 1] -
        2 * gray[idx - 1] +
        2 * gray[idx + 1] -
        gray[idx + width - 1] +
        gray[idx + width + 1]
      const gy =
        -gray[idx - width - 1] -
        2 * gray[idx - width] -
        gray[idx - width + 1] +
        gray[idx + width - 1] +
        2 * gray[idx + width] +
        gray[idx + width + 1]
      const magnitude = Math.sqrt(gx * gx + gy * gy)
      // Normalize to 0-1 with threshold
      edges[idx] = magnitude > 30 ? Math.min(1, magnitude / 255) : 0
    }
  }

  return edges
}

// Crop a region from a sprite atlas based on CSS background-position and background-size.
// Returns the cropped RGBA pixels and dimensions.
export function cropSpriteAtlas(
  atlasPixels: ArrayLike<number>,
  atlasWidth: number,
  atlasHeight: number,
  posX: number,
  posY: number,
  sizeW: number,
  sizeH: number,
  elW: number,
  elH: number,
): { width: number; height: number; pixels: Uint8ClampedArray } | undefined {
  if (sizeW <= 0 || sizeH <= 0 || elW <= 0 || elH <= 0) return undefined

  // background-size can stretch the atlas unevenly, so each axis has its own scale.
  const scaleX = atlasWidth / sizeW
  const scaleY = atlasHeight / sizeH
  const cx = Math.max(0, Math.min(Math.round(-posX * scaleX), atlasWidth - 1))
  const cy = Math.max(0, Math.min(Math.round(-posY * scaleY), atlasHeight - 1))
  const cw = Math.max(1, Math.min(Math.round(elW * scaleX), atlasWidth - cx))
  const ch = Math.max(1, Math.min(Math.round(elH * scaleY), atlasHeight - cy))

  const pixels = new Uint8ClampedArray(cw * ch * 4)
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      const srcIdx = ((cy + y) * atlasWidth + (cx + x)) * 4
      const dstIdx = (y * cw + x) * 4
      pixels[dstIdx] = atlasPixels[srcIdx]
      pixels[dstIdx + 1] = atlasPixels[srcIdx + 1]
      pixels[dstIdx + 2] = atlasPixels[srcIdx + 2]
      pixels[dstIdx + 3] = atlasPixels[srcIdx + 3]
    }
  }

  return { width: cw, height: ch, pixels }
}

// A computed length in px, or a percentage of `reference`. undefined for anything else.
function cssLength(token: string, reference: number): number | undefined {
  const match = /^(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px|%)$/.exec(token)
  if (!match) return undefined
  const value = Number(match[1])
  const px = match[2] === "%" ? (value * reference) / 100 : value
  return Number.isFinite(px) ? px : undefined
}

// Resolve a computed CSS background-size (first layer) to pixels for an element of size `box`
// showing an image of size `natural`. Returns undefined for values it cannot resolve, such as
// calc() or unknown keywords, rather than guessing a scale.
export function resolveBackgroundSize(value: string, box: Size, natural: Size): Size | undefined {
  if (!(natural.width > 0 && natural.height > 0 && box.width > 0 && box.height > 0)) return undefined
  const parts = (value.split(",")[0] ?? "").trim().toLowerCase().split(/\s+/)
  if (parts.length === 1 && (parts[0] === "cover" || parts[0] === "contain")) {
    const fit = parts[0] === "cover" ? Math.max : Math.min
    const scale = fit(box.width / natural.width, box.height / natural.height)
    return { width: natural.width * scale, height: natural.height * scale }
  }
  if (parts.length > 2) return undefined
  const [widthToken = "", heightToken = "auto"] = parts
  const width = widthToken === "auto" ? null : cssLength(widthToken, box.width)
  const height = heightToken === "auto" ? null : cssLength(heightToken, box.height)
  if (width === undefined || height === undefined) return undefined
  if ((width !== null && width <= 0) || (height !== null && height <= 0)) return undefined
  // auto keeps the image's natural size, or its aspect ratio when the other axis is set.
  if (width === null) {
    return height === null
      ? { width: natural.width, height: natural.height }
      : { width: (height * natural.width) / natural.height, height }
  }
  if (height === null) return { width, height: (width * natural.height) / natural.width }
  return { width, height }
}

// Resolve a computed CSS background-position (first layer) to pixel offsets. Percentages
// position the image within the space it leaves free: offset = (box - size) * percent.
export function resolveBackgroundPosition(value: string, box: Size, size: Size): { x: number; y: number } | undefined {
  const parts = (value.split(",")[0] ?? "").trim().toLowerCase().split(/\s+/)
  if (parts.length > 2 || !parts[0]) return undefined
  const x = cssLength(parts[0], box.width - size.width)
  const y = cssLength(parts[1] ?? "50%", box.height - size.height)
  return x === undefined || y === undefined ? undefined : { x, y }
}
