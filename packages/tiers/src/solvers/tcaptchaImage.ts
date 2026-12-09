export interface RgbaImage {
  width: number
  height: number
  pixels: ArrayLike<number>
}

export const MAX_TCAPTCHA_PIXELS = 262_144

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
  let bestCannyScore = 0.3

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

  if (samples.length < 20) return bestCannyX

  const mean = samples.reduce((sum, p) => sum + p.value, 0) / samples.length
  const variance = samples.reduce((sum, p) => sum + (p.value - mean) ** 2, 0)
  if (variance < samples.length * 4) return bestCannyX

  let bestNccX: number | undefined
  let bestNccY = pieceTop
  let bestNccScore = bestCannyScore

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

  // Return the higher-confidence result
  if (bestNccScore > bestCannyScore) return bestNccX
  return bestCannyX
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

  const scale = atlasWidth / sizeW
  const cx = Math.max(0, Math.min(Math.round(-posX * scale), atlasWidth - 1))
  const cy = Math.max(0, Math.min(Math.round(-posY * scale), atlasHeight - 1))
  const cw = Math.max(1, Math.min(Math.round(elW * scale), atlasWidth - cx))
  const ch = Math.max(1, Math.min(Math.round(elH * scale), atlasHeight - cy))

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
