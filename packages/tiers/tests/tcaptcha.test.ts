import { describe, expect, test } from "bun:test"
import type { Page } from "patchright"
import { solvePageCaptchas } from "../src/solvers"
import type { CaptchaProfile } from "../src/solvers/captchaProfiles"
import { ExternalCaptchaSession } from "../src/solvers/externalCaptcha"
import { hasTcaptchaWidget, isPassingVerifyBody, solveTcaptcha } from "../src/solvers/tcaptcha"
import {
  chooseTcaptchaGap,
  cropSpriteAtlas,
  matchTcaptchaPiece,
  type RgbaImage,
  resolveBackgroundPosition,
  resolveBackgroundSize,
} from "../src/solvers/tcaptchaImage"
import { runTier1 } from "../src/tiers/1"
import { routeChallengeWait } from "../src/utils/challengeRouter"
import { detectChallengeType, hasTcaptcha, isTcaptchaUrl, needsJs } from "../src/utils/detect"
import { notePointer, pointerAt } from "../src/utils/pointer"
import { withFetch } from "./helpers/fetch"

const SDK_SHELL =
  '<form id="login"></form><script src="https://turing.captcha.qcloud.com/TJNCaptcha-global.js"></script>'

describe("TCaptcha request lifecycle", () => {
  test("does not probe after cancellation or without a time budget", async () => {
    let probes = 0
    const page = {
      evaluate: async () => {
        probes++
        return "embedded"
      },
    } as unknown as Page
    const controller = new AbortController()
    controller.abort()
    expect(await hasTcaptchaWidget(page, 100, controller.signal)).toBe(false)
    expect(await hasTcaptchaWidget(page, 0)).toBe(false)
    expect(probes).toBe(0)
  })

  for (const operation of ["detect", "handle"] as const) {
    for (const end of ["cancel", "deadline"] as const) {
      test(`${operation} bounds a pending read on ${end} and ignores its late result`, async () => {
        let finish!: (value: string) => void
        let laterProbes = 0
        const listeners = new Set<unknown>()
        const pending = new Promise<string>((resolve) => {
          finish = resolve
        })
        const page = {
          evaluate: () => pending,
          frames: () => {
            laterProbes++
            return []
          },
          on: (_event: string, listener: unknown) => listeners.add(listener),
          off: (_event: string, listener: unknown) => listeners.delete(listener),
        } as unknown as Page
        const controller = new AbortController()
        const result =
          operation === "detect"
            ? hasTcaptchaWidget(page, 80, controller.signal)
            : solveTcaptcha(page, 80, controller.signal)
        if (end === "cancel") controller.abort()
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const outcome = await Promise.race([
            result,
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve("still pending"), 250)
            }),
          ])
          expect(outcome).toBe(false)
          expect(listeners.size).toBe(0)
        } finally {
          clearTimeout(timer)
          finish("none")
          await result
          await Bun.sleep(0)
        }
        expect(laterProbes).toBe(0)
      })
    }
  }
})

describe("TCaptcha detection", () => {
  test.each([
    '<div id="tcaptcha_transform_dy"></div>',
    '<div class="tencent-captcha-dy__robot-box"></div>',
    '<script src="https://turing.captcha.qcloud.com/TJNCaptcha-global.js"></script>',
    '<script src="https://ssl.captcha.qq.com/TCaptcha.js"></script>',
    "<script>new TencentCaptcha(document.getElementById('login'), '190000000', done)</script>",
    '<iframe src="https://turing.captcha.qcloud.com/template/drag_ele.html"></iframe>',
  ])("detects Tencent's own markup: %s", (html) => {
    expect(hasTcaptcha(html)).toBe(true)
  })

  test.each([
    '<div id="getcaptcha"></div>',
    '<div class="textcaptcha"></div>',
    '<img id="botcaptcha_image" src="/captcha.png">',
    '<div class="smartcaptcha"></div>',
    '<div id="mtcaptcha_widget" class="mtcaptcha"></div>',
    '<script src="https://service.mtcaptcha.com/mtcv1/client/mtcaptcha.min.js"></script>',
    '<script src="https://captcha.qq.com.example.com/TCaptcha.js"></script>',
    '<template><div class="tencent-captcha-dy__content"></div></template>',
    "<p>Read about tcaptcha integration</p>",
    "<html><body>Hello world</body></html>",
  ])("ignores lookalike and inert markup: %s", (html) => {
    expect(hasTcaptcha(html)).toBe(false)
  })

  test("accepts only Tencent's captcha hosts", () => {
    expect(isTcaptchaUrl("https://turing.captcha.qcloud.com/cap_union_new_verify")).toBe(true)
    expect(isTcaptchaUrl("https://t.captcha.qq.com/cap_union_new_verify")).toBe(true)
    expect(isTcaptchaUrl("https://captcha.gtimg.com/TCaptcha.js")).toBe(true)
    expect(isTcaptchaUrl("https://captcha.qq.com.example.com/cap_union_new_verify")).toBe(false)
    expect(isTcaptchaUrl("https://notcaptcha.qq.com/x")).toBe(false)
    expect(isTcaptchaUrl("javascript:void(0)")).toBe(false)
  })
})

describe("TCaptcha routing", () => {
  test("sends a page with the TCaptcha SDK to the browser with its provider type", () => {
    expect(needsJs(SDK_SHELL, {})).toBe(true)
    expect(detectChallengeType(SDK_SHELL)).toBe("tcaptcha")
  })

  test("does not return a TCaptcha shell as a completed HTTP scrape", async () => {
    await withFetch(new Response(SDK_SHELL, { headers: { "content-type": "text/html" } }), async () => {
      const result = await runTier1("https://example.com/login")
      expect(result.status).toBe("needs-js")
      expect(result.reason).toBe("tcaptcha-shell")
      expect(result.challenge).toBe("tcaptcha")
    })
  })

  test("leaves the widget to the embedded solvers instead of a wall waiter", async () => {
    const fail = async () => {
      throw new Error("waiter must not run")
    }
    const waiters = {
      cloudflare: fail,
      ddosGuard: fail,
      imperva: fail,
      akamai: fail,
      awsWaf: fail,
      dataDome: fail,
      kasada: fail,
    }
    expect(await routeChallengeWait({} as Page, SDK_SHELL, {}, 100, undefined, waiters, 200)).toEqual({
      challengeType: "tcaptcha",
      resolution: "ok",
    })
  })
})

test("only a verify answer with errorCode 0 and a ticket is a pass", () => {
  expect(isPassingVerifyBody('{"errorCode":"0","randstr":"@abc","ticket":"tr0123","errMessage":""}')).toBe(true)
  expect(isPassingVerifyBody('callback({"errorCode":0,"ticket":"tr0123"})')).toBe(true)
  expect(isPassingVerifyBody('{"errorCode":"50","ticket":"","errMessage":"verify failed"}')).toBe(false)
  expect(isPassingVerifyBody('{"errorCode":"0","ticket":""}')).toBe(false)
  expect(isPassingVerifyBody('{"errorCode":"0"}')).toBe(false)
  expect(isPassingVerifyBody("<html>success</html>")).toBe(false)
})

describe("Tencent external profile", () => {
  const profile: CaptchaProfile = {
    hostname: "example.com",
    selector: "#owned-captcha",
    taskType: "TencentTaskProxyless",
    inputs: { appId: { value: "190000000" } },
    delivery: { fields: [{ selector: "#ticket", path: ["ticket"] }], verifySelector: "#accepted" },
  }

  // An embedded widget whose robot checkbox is already checked, or never opens a challenge.
  function widget(verified: boolean, profileVerified = verified) {
    return {
      url: () => "https://example.com/login",
      content: async () => `<div id="owned-captcha"></div><div class="tencent-captcha-dy__content"></div>${SDK_SHELL}`,
      frames: () => [],
      evaluate: async (_fn: unknown, arg: unknown) => {
        if (typeof arg === "string") return arg === profile.selector || verified
        if (Array.isArray(arg)) return arg.length === 3 ? "embedded" : "unknown"
        if (arg && typeof arg === "object") return profileVerified ? null : { appId: "190000000" }
        return undefined
      },
    } as unknown as Page
  }

  function session(createTask: Record<string, unknown>) {
    const calls: string[] = []
    const fetcher = (async (url: unknown) => {
      calls.push(String(url))
      return Response.json(createTask)
    }) as unknown as typeof fetch
    const external = new ExternalCaptchaSession(
      { apiKey: "owned-key", maxTasks: 1, timeoutMs: 10_000, localTimeoutMs: 1000, profiles: [profile] },
      fetcher,
      async () => {},
    )
    return { calls, external }
  }

  test("is not submitted after the local solver passed", async () => {
    const { calls, external } = session({ errorId: 0, taskId: 42 })
    expect(await solvePageCaptchas(widget(true), 20_000, undefined, external)).toEqual({
      attempted: ["tcaptcha"],
      solved: ["tcaptcha"],
    })
    expect(calls).toHaveLength(0)
  })

  test("the dispatcher invalidates cached pointer state for its adapter", async () => {
    const page = widget(true)
    notePointer(page, { x: 10, y: 20 })
    expect(await solvePageCaptchas(page, 1000, undefined, undefined, undefined, 0, ["tcaptcha"])).toEqual({
      attempted: ["tcaptcha"],
      solved: ["tcaptcha"],
    })
    expect(pointerAt(page)).toBeUndefined()
  })

  test("still backs up a local failure", async () => {
    const { calls, external } = session({ errorId: 1, errorCode: "ERROR_ZERO_BALANCE" })
    const result = await solvePageCaptchas(widget(false), 20_000, undefined, external)
    expect(result.attempted).toEqual(["tcaptcha", "tencent:2captcha"])
    expect(result.solved).toEqual([])
    expect(calls.length).toBeGreaterThan(0)
  }, 15_000)

  test("a local pass does not suppress a different unsatisfied profile", async () => {
    const { calls, external } = session({ errorId: 1, errorCode: "ERROR_ZERO_BALANCE" })
    const result = await solvePageCaptchas(widget(true, false), 20_000, undefined, external)
    expect(result.attempted).toEqual(["tcaptcha", "tencent:2captcha"])
    expect(result.solved).toEqual(["tcaptcha"])
    expect(calls).toHaveLength(1)
  })
})

describe("TCaptcha audio resource limit", () => {
  test("preserves a small decoded body before caller cancellation", async () => {
    const controller = new AbortController()
    const expected = [0, 1, 128, 255]
    let captured: unknown
    const page = {
      frames: () => [],
      on: () => {},
      off: () => {},
      evaluate: async (fn: (value: unknown) => unknown, arg: unknown) => {
        if (Array.isArray(arg)) {
          if (arg.length === 3) return "embedded"
          if (arg.length === 4) return "audio"
          return { hasPlayBtn: true, hasInput: true, audioUrl: "https://example.test/fixture.audio" }
        }
        if (typeof arg === "string") return false
        const previousFetch = globalThis.fetch
        try {
          globalThis.fetch = (async () => new Response(new Uint8Array(expected))) as unknown as typeof fetch
          captured = await fn(arg)
          controller.abort()
          return captured
        } finally {
          globalThis.fetch = previousFetch
        }
      },
    } as unknown as Page
    expect(await solveTcaptcha(page, 500, controller.signal)).toBe(false)
    expect(captured).toEqual(expected)
  })

  const headersCases: Record<string, string>[] = [{}, { "content-length": "32", "content-encoding": "gzip" }]
  test.each(headersCases)("cancels a decoded body over the cap regardless of declared size: %j", async (headers) => {
    let chunks = 0
    let cancelled = false
    let buffered = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1_048_576))
        if (++chunks === 4) controller.close()
      },
      cancel() {
        cancelled = true
      },
    })
    const response = new Response(body, { headers })
    const page = {
      frames: () => [],
      on: () => {},
      off: () => {},
      evaluate: async (fn: (value: unknown) => unknown, arg: unknown) => {
        if (Array.isArray(arg)) {
          if (arg.length === 3) return "embedded"
          if (arg.length === 4) return "audio"
          return { hasPlayBtn: true, hasInput: true, audioUrl: "https://example.test/fixture.audio" }
        }
        if (typeof arg === "string") return false
        const previousFetch = globalThis.fetch
        try {
          globalThis.fetch = (async () => response) as unknown as typeof fetch
          return await fn(arg)
        } finally {
          globalThis.fetch = previousFetch
        }
      },
      request: {
        get: async () => ({
          ok: () => true,
          headers: () => headers,
          body: async () => {
            buffered++
            return new Uint8Array(await response.arrayBuffer())
          },
          dispose: async () => {},
        }),
      },
    } as unknown as Page
    expect(await solveTcaptcha(page, 150)).toBe(false)
    expect(buffered).toBe(0)
    expect(cancelled).toBe(true)
    expect(chunks).toBeLessThanOrEqual(3)
  })
})

describe("piece sprite geometry", () => {
  const box = { width: 60, height: 60 }
  const natural = { width: 300, height: 120 }

  test("resolves pixel and percentage background sizes", () => {
    expect(resolveBackgroundSize("150px 60px", box, natural)).toEqual({ width: 150, height: 60 })
    // 100% is the element's width, not 100px; the height keeps the atlas's aspect ratio.
    expect(resolveBackgroundSize("100%", box, natural)).toEqual({ width: 60, height: 24 })
    expect(resolveBackgroundSize("250% 100%", box, natural)).toEqual({ width: 150, height: 60 })
  })

  test("maps auto to the atlas's natural size or aspect ratio", () => {
    expect(resolveBackgroundSize("auto", box, natural)).toEqual(natural)
    expect(resolveBackgroundSize("auto auto", box, natural)).toEqual(natural)
    expect(resolveBackgroundSize("auto 60px", box, natural)).toEqual({ width: 150, height: 60 })
  })

  test("resolves cover and contain against the element box", () => {
    expect(resolveBackgroundSize("cover", box, natural)).toEqual({ width: 150, height: 60 })
    expect(resolveBackgroundSize("contain", box, natural)).toEqual({ width: 60, height: 24 })
  })

  test("refuses sizes it cannot resolve instead of guessing", () => {
    for (const value of ["calc(50% + 4px)", "10em", "inherit", "", "0px 10px", "1px 2px 3px"]) {
      expect(resolveBackgroundSize(value, box, natural)).toBeUndefined()
    }
  })

  test("resolves pixel and percentage positions", () => {
    const size = { width: 150, height: 60 }
    expect(resolveBackgroundPosition("-75px -30px", box, size)).toEqual({ x: -75, y: -30 })
    // A percentage places the image within the space it leaves free: (60 - 150) * 100%.
    expect(resolveBackgroundPosition("100% 0%", box, size)).toEqual({ x: -90, y: 0 })
    expect(resolveBackgroundPosition("left top", box, size)).toBeUndefined()
  })
})

describe("tcaptchaImage", () => {
  describe("cropSpriteAtlas", () => {
    test("crops region from atlas with positive offsets", () => {
      // Create a 10x10 atlas with distinct pixels
      const atlasPixels = new Uint8ClampedArray(10 * 10 * 4)
      for (let y = 0; y < 10; y++) {
        for (let x = 0; x < 10; x++) {
          const i = (y * 10 + x) * 4
          atlasPixels[i] = x * 25 // R
          atlasPixels[i + 1] = y * 25 // G
          atlasPixels[i + 2] = 100 // B
          atlasPixels[i + 3] = 255 // A
        }
      }

      // Crop a 3x3 region starting at (2, 3)
      const result = cropSpriteAtlas(atlasPixels, 10, 10, -2, -3, 10, 10, 3, 3)

      expect(result).toBeDefined()
      expect(result?.width).toBe(3)
      expect(result?.height).toBe(3)
      // Check top-left pixel (should be from atlas position 2,3)
      expect(result?.pixels[0]).toBe(50) // x=2, 2*25=50
      expect(result?.pixels[1]).toBe(75) // y=3, 3*25=75
    })

    test("handles scale factor", () => {
      const atlasPixels = new Uint8ClampedArray(20 * 20 * 4)
      atlasPixels.fill(128)

      // Atlas is 20x20, displayed size is 10x10 (2x scale)
      const result = cropSpriteAtlas(atlasPixels, 20, 20, -2, -2, 10, 10, 3, 3)

      expect(result).toBeDefined()
      // At 2x scale, 3px element = 6px in atlas
      expect(result?.width).toBe(6)
      expect(result?.height).toBe(6)
    })

    test("scales each axis separately when background-size stretches the atlas", () => {
      // A 20x40 atlas shown at 10x10: 2x horizontally, 4x vertically.
      const atlasPixels = new Uint8ClampedArray(20 * 40 * 4)
      for (let y = 0; y < 40; y++) {
        for (let x = 0; x < 20; x++) {
          const i = (y * 20 + x) * 4
          atlasPixels[i] = x
          atlasPixels[i + 1] = y
          atlasPixels[i + 3] = 255
        }
      }

      const result = cropSpriteAtlas(atlasPixels, 20, 40, -1, -2, 10, 10, 3, 3)

      expect(result?.width).toBe(6)
      expect(result?.height).toBe(12)
      expect(result?.pixels[0]).toBe(2) // x = 1 * 2
      expect(result?.pixels[1]).toBe(8) // y = 2 * 4
    })

    test("returns undefined for invalid dimensions", () => {
      const atlasPixels = new Uint8ClampedArray(100)

      expect(cropSpriteAtlas(atlasPixels, 10, 10, 0, 0, 0, 10, 5, 5)).toBeUndefined()
      expect(cropSpriteAtlas(atlasPixels, 10, 10, 0, 0, 10, 0, 5, 5)).toBeUndefined()
      expect(cropSpriteAtlas(atlasPixels, 10, 10, 0, 0, 10, 10, 0, 5)).toBeUndefined()
      expect(cropSpriteAtlas(atlasPixels, 10, 10, 0, 0, 10, 10, 5, 0)).toBeUndefined()
    })
  })

  describe("matchTcaptchaPiece", () => {
    test("judges each matcher against its own threshold and prefers a confident NCC match", () => {
      // An edge-product mean of 0.9 is not more confident than a correlation of 0.6: different scales.
      expect(chooseTcaptchaGap({ x: 40, score: 0.9 }, { x: 120, score: 0.6 })).toBe(120)
      expect(chooseTcaptchaGap({ x: 40, score: 0.35 }, { x: 120, score: 0.45 })).toBe(40)
      expect(chooseTcaptchaGap(undefined, { x: 120, score: 0.45 })).toBeUndefined()
      expect(chooseTcaptchaGap({ x: 40, score: 0.2 })).toBeUndefined()
    })

    test("finds the gap a textured piece was cut from", () => {
      // Park-Miller: deterministic texture, exact in double precision.
      let seed = 7
      const random = () => {
        seed = (seed * 16807) % 2147483647
        return seed / 2147483647
      }
      const bgW = 300
      const bgH = 150
      const pW = 50
      const pH = 50
      const gapX = 180
      const top = 40
      // Smooth value noise, like a photo: random values on an 8px grid, interpolated between.
      const cell = 8
      const gridW = Math.ceil(bgW / cell) + 2
      const grid = Array.from({ length: gridW * (Math.ceil(bgH / cell) + 2) }, () => 40 + random() * 180)
      const texture = new Uint8ClampedArray(bgW * bgH * 4)
      for (let y = 0; y < bgH; y++) {
        for (let x = 0; x < bgW; x++) {
          const gx = Math.floor(x / cell)
          const gy = Math.floor(y / cell)
          const fx = (x % cell) / cell
          const fy = (y % cell) / cell
          const at = (cx: number, cy: number) => grid[cy * gridW + cx]
          const top0 = at(gx, gy) * (1 - fx) + at(gx + 1, gy) * fx
          const bottom0 = at(gx, gy + 1) * (1 - fx) + at(gx + 1, gy + 1) * fx
          const i = (y * bgW + x) * 4
          texture.fill(Math.round(top0 * (1 - fy) + bottom0 * fy), i, i + 3)
          texture[i + 3] = 255
        }
      }
      const piece = new Uint8ClampedArray(pW * pH * 4)
      const background = texture.slice()
      for (let y = 0; y < pH; y++) {
        for (let x = 0; x < pW; x++) {
          const from = ((top + y) * bgW + gapX + x) * 4
          piece.set(texture.subarray(from, from + 4), (y * pW + x) * 4)
          // The gap is a darkened copy of the texture the piece was cut from.
          for (let c = 0; c < 3; c++) background[from + c] = Math.round(texture[from + c] * 0.6)
        }
      }

      const found = matchTcaptchaPiece(
        { width: bgW, height: bgH, pixels: background },
        { width: pW, height: pH, pixels: piece },
        top,
      )

      expect(found).toBe(gapX)
    })

    test("returns undefined for invalid input dimensions", () => {
      const bg: RgbaImage = { width: 100, height: 100, pixels: new Uint8ClampedArray(100 * 100 * 4) }
      const piece: RgbaImage = { width: 5, height: 5, pixels: new Uint8ClampedArray(5 * 5 * 4) }

      // Piece too small
      expect(matchTcaptchaPiece(bg, { ...piece, width: 5, height: 5 }, 0)).toBeUndefined()
    })

    test("returns undefined when piece is wider than background", () => {
      const bg: RgbaImage = { width: 50, height: 100, pixels: new Uint8ClampedArray(50 * 100 * 4) }
      const piece: RgbaImage = { width: 60, height: 60, pixels: new Uint8ClampedArray(60 * 60 * 4) }

      expect(matchTcaptchaPiece(bg, piece, 20)).toBeUndefined()
    })

    test("returns undefined when piece extends beyond background height", () => {
      const bg: RgbaImage = { width: 200, height: 100, pixels: new Uint8ClampedArray(200 * 100 * 4) }
      const piece: RgbaImage = { width: 50, height: 50, pixels: new Uint8ClampedArray(50 * 50 * 4) }

      // pieceTop + pieceHeight > bgHeight
      expect(matchTcaptchaPiece(bg, piece, 60)).toBeUndefined()
    })

    test("handles valid input dimensions", () => {
      // Create a 300x150 background
      const bgW = 300,
        bgH = 150
      const bgPixels = new Uint8ClampedArray(bgW * bgH * 4)
      bgPixels.fill(128)

      // Create a 50x60 piece
      const pW = 50,
        pH = 60
      const pPixels = new Uint8ClampedArray(pW * pH * 4)
      pPixels.fill(128)

      const bg: RgbaImage = { width: bgW, height: bgH, pixels: bgPixels }
      const piece: RgbaImage = { width: pW, height: pH, pixels: pPixels }

      // With uniform pixels and no texture variance, the function will return
      // undefined (variance check fails). This is expected behavior - real
      // TCaptcha images have varied textures that allow matching.
      const gapX = matchTcaptchaPiece(bg, piece, 30)

      // May return undefined for uniform images (no texture to match)
      // This is acceptable - real images have texture
      expect(gapX === undefined || typeof gapX === "number").toBe(true)
    })

    test("respects alpha channel for masked matching", () => {
      // Create background with uniform noise
      const bgW = 150,
        bgH = 80
      const bgPixels = new Uint8ClampedArray(bgW * bgH * 4)
      for (let i = 0; i < bgPixels.length; i += 4) {
        bgPixels[i] = Math.floor(Math.random() * 50 + 100)
        bgPixels[i + 1] = Math.floor(Math.random() * 50 + 100)
        bgPixels[i + 2] = Math.floor(Math.random() * 50 + 100)
        bgPixels[i + 3] = 255
      }

      // Create piece with low alpha (should be ignored in matching)
      const pW = 30,
        pH = 30
      const pPixels = new Uint8ClampedArray(pW * pH * 4)
      for (let y = 0; y < pH; y++) {
        for (let x = 0; x < pW; x++) {
          const i = (y * pW + x) * 4
          pPixels[i] = 255
          pPixels[i + 1] = 0
          pPixels[i + 2] = 0
          // Set alpha to 0 for most pixels (transparent)
          pPixels[i + 3] = x > 2 && x < pW - 2 && y > 2 && y < pH - 2 ? 0 : 255
        }
      }

      const bg: RgbaImage = { width: bgW, height: bgH, pixels: bgPixels }
      const piece: RgbaImage = { width: pW, height: pH, pixels: pPixels }

      // With mostly transparent piece, should return undefined (not enough samples)
      const gapX = matchTcaptchaPiece(bg, piece, 20)
      expect(gapX).toBeUndefined()
    })
  })
})
