import { useEffect, useRef, useState } from 'react'
import type { Worker } from 'tesseract.js'
import './LoadingScanner.css'

type Reading = { dealerCode: string; partNo: string; ocrText: string; conflict?: boolean }
type TestRow = { id: string; dealerCode: string; partNo: string; scannedAt: string; synced: boolean; route?: string; stickerNo?: string }
const routeKey = 'scanex.loading.route.v1'
// Route names such as C31, CN2 or C01(1). Older queued rows may have no route.
const routePattern = /^[A-Z0-9][A-Z0-9()_-]{0,19}$/
function cleanRoute(value: string) {
  return value.normalize('NFKC').toUpperCase().replace(/\s+/g, '')
}
function loadRoute() {
  try { const saved = cleanRoute(localStorage.getItem(routeKey) ?? ''); return routePattern.test(saved) ? saved : '' } catch { return '' }
}
const queueKey = 'scanex.loading.ocr-test.v1'
const apiBase = ((import.meta as ImportMeta & { env?: { VITE_SCANEX_API_URL?: string } }).env?.VITE_SCANEX_API_URL ?? '').trim().replace(/\/+$/, '')
function loadRows(): TestRow[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(queueKey) ?? '[]')
    return Array.isArray(data) ? data.filter(row => row && ['id', 'dealerCode', 'partNo', 'scannedAt'].every(key => typeof row[key] === 'string') && typeof row.synced === 'boolean' && (row.route === undefined || typeof row.route === 'string') && (row.stickerNo === undefined || typeof row.stickerNo === 'string')) : []
  } catch { return [] }
}


// Lower resolution = faster OCR. Text inside the guide still needs ~20px height.
const cameraWidth = 1280
const cameraHeight = 720
const guideMaxWidth = 960

function cropLabel(video: HTMLVideoElement, guide: HTMLElement) {
  const v = video.getBoundingClientRect()
  const g = guide.getBoundingClientRect()
  // CSS uses object-fit: cover; invert its centered crop into camera pixels.
  const scale = Math.max(v.width / video.videoWidth, v.height / video.videoHeight)
  const x = (g.left - v.left + (video.videoWidth * scale - v.width) / 2) / scale
  const y = (g.top - v.top + (video.videoHeight * scale - v.height) / 2) / scale
  const w = Math.min(g.width / scale, video.videoWidth - x)
  const h = Math.min(g.height / scale, video.videoHeight - y)
  if (![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || w < 60 || h < 30) {
    throw new Error('จัดฉลากให้อยู่ในกรอบแล้วลองอีกครั้ง')
  }
  const canvas = document.createElement('canvas')
  const resize = Math.min(1, guideMaxWidth / w)
  canvas.width = Math.round(w * resize)
  canvas.height = Math.round(h * resize)
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('อุปกรณ์นี้ไม่สามารถอ่านภาพจากกล้องได้')
  ctx.drawImage(video, x, y, w, h, 0, 0, canvas.width, canvas.height)
  return canvas
}

type Point = readonly [number, number]
type Quad = readonly [Point, Point, Point, Point] // TL, TR, BR, BL

// Printed label is about 2.95 : 1. Used to restore proportions after perspective correction.
const labelAspect = 2.95
// Labels tilted more than this are refused (user straightens the phone) instead of risking a misread.
const maxTiltDeg = 35

function polygonArea(q: Quad) {
  let a = 0
  for (let i = 0; i < 4; i++) { const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % 4]; a += x1 * y2 - x2 * y1 }
  return Math.abs(a) / 2
}
const dist = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1])

// Find the 4 corners of a bright label, even when tilted (about ±40°) or shot at an angle.
function findLabelQuads(data: Uint8ClampedArray, w: number, h: number): Quad[] {
  const queue = new Int32Array(w * h)
  const histogram = new Uint32Array(256)
  for (let p = 0; p < data.length; p += 4) histogram[Math.min(data[p], data[p + 1], data[p + 2])]++
  let seen = 0, p90 = 255
  for (let v = 0; v < 256; v++) { seen += histogram[v]; if (seen >= w * h * 0.9) { p90 = v; break } }
  let largest: { quad: Quad; area: number; score: number } | null = null
  let shaped: { quad: Quad; area: number; score: number } | null = null
  const thresholds = [...new Set([165, 135, 195, p90 - 15, p90 - 30, p90 - 50].map(t => Math.round(t)).filter(t => t >= 60 && t <= 230))]
  for (const threshold of thresholds) {
    const mask = new Uint8Array(w * h)
    for (let i = 0; i < mask.length; i++) {
      const p = i * 4
      const r = data[p], g = data[p + 1], b = data[p + 2]
      if (Math.min(r, g, b) >= threshold && b >= r - 24) mask[i] = 1
    }
    const candidates: { quad: Quad; area: number; score: number }[] = []
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue
      let head = 0, tail = 0
      // Extremes along the diagonals give the corners for tilts up to about ±45°.
      let tl = i, tr = i, br = i, bl = i, sMin = Infinity, sMax = -Infinity, dMin = Infinity, dMax = -Infinity
      mask[i] = 0
      queue[tail++] = i
      const visit = (n: number) => { if (mask[n]) { mask[n] = 0; queue[tail++] = n } }
      while (head < tail) {
        const p = queue[head++], x = p % w, y = (p - x) / w
        const s = x + y, d = x - y
        if (s < sMin) { sMin = s; tl = p }
        if (s > sMax) { sMax = s; br = p }
        if (d > dMax) { dMax = d; tr = p }
        if (d < dMin) { dMin = d; bl = p }
        if (x > 0) visit(p - 1)
        if (x + 1 < w) visit(p + 1)
        if (y > 0) visit(p - w)
        if (y + 1 < h) visit(p + w)
      }
      if (tail < 300) continue
      const pt = (p: number): Point => [p % w, Math.floor(p / w)]
      const raw: Quad = [pt(tl), pt(tr), pt(br), pt(bl)]
      // Grow each corner half a pixel outward so the quad covers the full label edge.
      const cx = (raw[0][0] + raw[1][0] + raw[2][0] + raw[3][0]) / 4, cy = (raw[0][1] + raw[1][1] + raw[2][1] + raw[3][1]) / 4
      const quad = raw.map(([x, y]) => {
        const l = Math.hypot(x - cx, y - cy) || 1
        return [x + 0.5 + (x - cx) / l, y + 0.5 + (y - cy) / l] as Point
      }) as unknown as Quad
      const top = dist(quad[0], quad[1]), bottom = dist(quad[3], quad[2])
      const left = dist(quad[0], quad[3]), right = dist(quad[1], quad[2])
      const width = (top + bottom) / 2, height = (left + right) / 2
      const area = polygonArea(quad)
      if (width < Math.max(32, w * 0.18) || height < 10) continue
      if (width / height < 1.8 || width / height > 5.2) continue
      // Opposite edges must be roughly similar (strong angle is OK, garbage shapes are not).
      if (Math.min(top, bottom) / Math.max(top, bottom) < 0.5 || Math.min(left, right) / Math.max(left, right) < 0.45) continue
      if (tail < area * 0.45 || tail > area * 1.15) continue
      // Beyond ~35° the corner estimate gets unreliable and OCR can return a wrong but valid-looking code.
      const tilt = (a: Point, b: Point) => Math.abs(Math.atan2(b[1] - a[1], b[0] - a[0])) * 180 / Math.PI
      if (tilt(quad[0], quad[1]) > maxTiltDeg || tilt(quad[3], quad[2]) > maxTiltDeg) continue
      // Prefer the label's own ~2.95 : 1 shape: a bright box face around the label is larger but squarer.
      const score = -Math.abs(Math.log(width / height / labelAspect)) + 0.3 * Math.min(1, tail / area)
      candidates.push({ quad, area, score })
    }
    candidates.sort((a, b) => b.area - a.area)
    // Two similar labels in view: ambiguous, skip this frame rather than guess which one.
    if (candidates[1] && candidates[1].area >= candidates[0].area * 0.55) return []
    if (candidates[0] && (!largest || candidates[0].area > largest.area)) largest = candidates[0]
    if (candidates[0] && (!shaped || candidates[0].score > shaped.score)) shaped = candidates[0]
  }
  // Two guesses over all brightness levels: the largest shape (a shaded edge can drop out at high levels)
  // and the most label-shaped one (a bright box face around the label is larger but squarer).
  if (!largest || !shaped) return []
  return largest === shaped ? [largest.quad] : [largest.quad, shaped.quad]
}

// Homography mapping the unit square (0..1) to the quad.
function squareToQuad(q: Quad) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q
  const dx1 = x1 - x2, dx2 = x3 - x2, dx3 = x0 - x1 + x2 - x3
  const dy1 = y1 - y2, dy2 = y3 - y2, dy3 = y0 - y1 + y2 - y3
  const den = dx1 * dy2 - dx2 * dy1
  const g = den ? (dx3 * dy2 - dx2 * dy3) / den : 0
  const hh = den ? (dx1 * dy3 - dx3 * dy1) / den : 0
  return {
    a: x1 - x0 + g * x1, b: x3 - x0 + hh * x3, c: x0,
    d: y1 - y0 + g * y1, e: y3 - y0 + hh * y3, f: y0,
    g, h: hh,
  }
}

// Straighten the quad from src into an upright W x H image (bilinear sampling).
function warpQuad(src: Uint8ClampedArray, sw: number, sh: number, quad: Quad, W: number, H: number) {
  const m = squareToQuad(quad)
  const out = new Uint8ClampedArray(W * H * 4)
  for (let j = 0; j < H; j++) {
    const v = (j + 0.5) / H
    for (let i = 0; i < W; i++) {
      const u = (i + 0.5) / W
      const z = m.g * u + m.h * v + 1
      let x = (m.a * u + m.b * v + m.c) / z - 0.5
      let y = (m.d * u + m.e * v + m.f) / z - 0.5
      x = Math.max(0, Math.min(sw - 1.001, x)); y = Math.max(0, Math.min(sh - 1.001, y))
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0
      const p00 = (y0 * sw + x0) * 4, p10 = p00 + 4, p01 = p00 + sw * 4, p11 = p01 + 4
      const o = (j * W + i) * 4
      for (let c = 0; c < 3; c++) {
        out[o + c] = (src[p00 + c] * (1 - fx) + src[p10 + c] * fx) * (1 - fy) + (src[p01 + c] * (1 - fx) + src[p11 + c] * fx) * fy
      }
      out[o + 3] = 255
    }
  }
  return out
}

// Output size: keep the label's own resolution (no upscale beyond 960 px), restore 2.95 : 1.
function warpSize(quad: Quad, scale: number) {
  const width = Math.max(dist(quad[0], quad[1]), dist(quad[3], quad[2])) / scale
  const W = Math.round(Math.max(420, Math.min(960, width)))
  return [W, Math.round(W / labelAspect)] as const
}


// ---- Dealer-box anchor: find the printed box around the Dealer Code directly in the guide frame. ----
// Part No. is printed on the same row, to the left of this box, so both fields are located from it
// without needing the label's outer edge (which blends into grey boxes or nearby labels).
function mapUV(m: ReturnType<typeof squareToQuad>, u: number, v: number): Point {
  const z = m.g * u + m.h * v + 1
  return [(m.a * u + m.b * v + m.c) / z, (m.d * u + m.e * v + m.f) / z]
}
// Sub-region of the box's own coordinate system (u, v in box widths/heights; u < 0 is left of the box).
function boxRegion(box: Quad, u0: number, v0: number, u1: number, v1: number): Quad {
  const m = squareToQuad(box)
  return [mapUV(m, u0, v0), mapUV(m, u1, v0), mapUV(m, u1, v1), mapUV(m, u0, v1)]
}
function regionSize(q: Quad, minWidth: number) {
  const width = (dist(q[0], q[1]) + dist(q[3], q[2])) / 2, height = (dist(q[0], q[3]) + dist(q[1], q[2])) / 2
  const scale = Math.max(1, minWidth / Math.max(1, width))
  return [Math.max(8, Math.round(width * scale)), Math.max(8, Math.round(height * scale))] as const
}
const dealerUV = [0.04, 0.12, 0.96, 0.88] as const
const partUV = [-2.15, 0.02, -0.05, 0.9] as const

function findDealerAnchors(data: Uint8ClampedArray, w: number, h: number): Quad[] {
  const gray = new Uint8Array(w * h)
  const histogram = new Uint32Array(256)
  for (let i = 0; i < gray.length; i++) {
    const p = i * 4
    gray[i] = Math.min(data[p], data[p + 1], data[p + 2])
    histogram[gray[i]]++
  }
  const pct = (f: number) => { let seen = 0; for (let v = 0; v < 256; v++) { seen += histogram[v]; if (seen >= gray.length * f) return v } return 255 }
  const paper = pct(0.97)
  const at = (x: number, y: number) => {
    const xi = Math.round(x), yi = Math.round(y)
    return xi < 0 || yi < 0 || xi >= w || yi >= h ? -1 : gray[yi * w + xi]
  }
  const queue = new Int32Array(w * h)
  const found: { quad: Quad; score: number; cx: number; cy: number; bw: number }[] = []
  // Local mean (box filter) so a faint or blurred box line still separates the box from the paper.
  const integral = new Float64Array((w + 1) * (h + 1))
  for (let y = 0; y < h; y++) {
    let row = 0
    for (let x = 0; x < w; x++) { row += gray[y * w + x]; integral[(y + 1) * (w + 1) + x + 1] = integral[y * (w + 1) + x + 1] + row }
  }
  const radius = Math.max(4, Math.round(w / 90))
  const localMean = new Float32Array(w * h)
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius), y1 = Math.min(h, y + radius + 1)
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius), x1 = Math.min(w, x + radius + 1)
      const sum = integral[y1 * (w + 1) + x1] - integral[y0 * (w + 1) + x1] - integral[y1 * (w + 1) + x0] + integral[y0 * (w + 1) + x0]
      localMean[y * w + x] = sum / ((x1 - x0) * (y1 - y0))
    }
  }
  // Global brightness levels first, then "not darker than the surroundings" (adaptive) levels.
  const passes: { threshold: number; adaptive: number }[] = [
    ...[paper - 12, paper - 25, paper - 40, paper - 55, paper - 70, paper - 90].filter(t => t >= 45).map(threshold => ({ threshold, adaptive: 0 })),
    ...[4, 8, 14, 22].map(adaptive => ({ threshold: Math.max(45, paper - 110), adaptive })),
  ]
  for (const { threshold, adaptive } of passes) {
    const mask = new Uint8Array(w * h)
    for (let i = 0; i < mask.length; i++) {
      if (gray[i] >= threshold && (!adaptive || gray[i] >= localMean[i] - adaptive)) mask[i] = 1
    }
    if (adaptive) {
      // Thicken dark lines by 1 px so small gaps in a faint box border do not join the box to the paper.
      const thin = mask.slice()
      for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
        const i = y * w + x
        if (thin[i] && !(thin[i - 1] && thin[i + 1] && thin[i - w] && thin[i + w] && thin[i - w - 1] && thin[i - w + 1] && thin[i + w - 1] && thin[i + w + 1])) mask[i] = 0
      }
    }
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue
      let head = 0, tail = 0
      let tl = i, tr = i, br = i, bl = i, sMin = Infinity, sMax = -Infinity, dMin = Infinity, dMax = -Infinity
      mask[i] = 0
      queue[tail++] = i
      while (head < tail) {
        const p = queue[head++], x = p % w, y = (p - x) / w
        const s = x + y, d = x - y
        if (s < sMin) { sMin = s; tl = p }
        if (s > sMax) { sMax = s; br = p }
        if (d > dMax) { dMax = d; tr = p }
        if (d < dMin) { dMin = d; bl = p }
        if (x > 0 && mask[p - 1]) { mask[p - 1] = 0; queue[tail++] = p - 1 }
        if (x + 1 < w && mask[p + 1]) { mask[p + 1] = 0; queue[tail++] = p + 1 }
        if (y > 0 && mask[p - w]) { mask[p - w] = 0; queue[tail++] = p - w }
        if (y + 1 < h && mask[p + w]) { mask[p + w] = 0; queue[tail++] = p + w }
      }
      if (tail < 60) continue
      const pt = (p: number): Point => [p % w, Math.floor(p / w)]
      const quad: Quad = [pt(tl), pt(tr), pt(br), pt(bl)]
      const top = dist(quad[0], quad[1]), bottom = dist(quad[3], quad[2])
      const left = dist(quad[0], quad[3]), right = dist(quad[1], quad[2])
      const bw = (top + bottom) / 2, bh = (left + right) / 2
      if (bw < w * 0.07 || bw > w * 0.36 || bh < 7) continue
      const aspect = bw / bh
      if (aspect < 2.8 || aspect > 5.6) continue
      if (Math.min(top, bottom) / Math.max(top, bottom) < 0.6 || Math.min(left, right) / Math.max(left, right) < 0.55) continue
      const fill = tail / Math.max(1, polygonArea(quad))
      if (fill < 0.5 || fill > 1.15) continue
      const tilt = (a: Point, b: Point) => Math.abs(Math.atan2(b[1] - a[1], b[0] - a[0])) * 180 / Math.PI
      if (tilt(quad[0], quad[1]) > maxTiltDeg || tilt(quad[3], quad[2]) > maxTiltDeg) continue
      // A printed box has a thin dark line with label paper beyond it: sample just past the line.
      const m = squareToQuad(quad)
      const reach = Math.max(4, bh * 0.35) / bh
      let brightSides = 0
      for (const [u0, v0, du, dv] of [[0, -reach, 1, 0], [0, 1 + reach, 1, 0], [-reach * bh / bw, 0, 0, 1]] as const) {
        const values: number[] = []
        for (let k = 1; k < 10; k++) {
          const t = k / 10
          const [x, y] = mapUV(m, u0 + du * t, v0 + dv * t)
          const g = at(x, y)
          if (g >= 0) values.push(g)
        }
        values.sort((a, b) => a - b)
        if (values.length >= 6 && values[Math.floor(values.length / 2)] >= threshold - 10) brightSides++
      }
      if (brightSides < 2) continue
      // The Part No. strip to the left must be inside the frame.
      const strip = boxRegion(quad, partUV[0], partUV[1], partUV[2], partUV[3])
      if (strip.some(([x, y]) => x < -2 || y < -2 || x > w + 1 || y > h + 1)) continue
      const score = Math.min(1, fill) - Math.abs(Math.log(aspect / 3.8)) + brightSides * 0.1
      const cx = (quad[0][0] + quad[2][0]) / 2, cy = (quad[0][1] + quad[2][1]) / 2
      const same = found.find(f => Math.abs(f.cx - cx) < bw * 0.3 && Math.abs(f.cy - cy) < bh * 0.5)
      if (same) { if (score > same.score) Object.assign(same, { quad, score, cx, cy, bw }) }
      else found.push({ quad, score, cx, cy, bw })
    }
  }
  found.sort((a, b) => b.score - a.score)
  return found.slice(0, 2).map(f => f.quad)
}

type AnchorRead = { dealer: HTMLCanvasElement; part: HTMLCanvasElement; box: Quad; strip: Quad }
function regionCanvas(src: Uint8ClampedArray, sw: number, sh: number, quad: Quad, minWidth: number) {
  const [W, H] = regionSize(quad, minWidth)
  const padding = 20
  const canvas = document.createElement('canvas')
  canvas.width = W + 2 * padding
  canvas.height = H + 2 * padding
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.putImageData(new ImageData(warpQuad(src, sw, sh, quad, W, H), W, H), padding, padding)
  return canvas
}
// Locate Dealer box(es) in the guide frame and cut out the Dealer and Part No. regions (straightened).
function findAnchorRegions(frame: HTMLCanvasElement): AnchorRead[] {
  const scale = Math.min(1, 640 / frame.width)
  const small = document.createElement('canvas')
  small.width = Math.max(1, Math.round(frame.width * scale))
  small.height = Math.max(1, Math.round(frame.height * scale))
  const ctx = small.getContext('2d')
  const source = frame.getContext('2d')
  if (!ctx || !source) return []
  ctx.drawImage(frame, 0, 0, small.width, small.height)
  const boxes = findDealerAnchors(ctx.getImageData(0, 0, small.width, small.height).data, small.width, small.height)
  if (!boxes.length) return []
  const pixels = source.getImageData(0, 0, frame.width, frame.height).data
  const out: AnchorRead[] = []
  for (const smallBox of boxes) {
    const box = smallBox.map(([x, y]) => [x / scale, y / scale] as Point) as unknown as Quad
    const dealerQuad = boxRegion(box, dealerUV[0], dealerUV[1], dealerUV[2], dealerUV[3])
    const strip = boxRegion(box, partUV[0], partUV[1], partUV[2], partUV[3])
    const dealer = regionCanvas(pixels, frame.width, frame.height, dealerQuad, 348)
    const part = regionCanvas(pixels, frame.width, frame.height, strip, 460)
    if (dealer && part) out.push({ dealer, part, box, strip })
  }
  return out
}
// Guide frame preview with the Dealer box and the Part No. strip outlined (check panel).
function anchorPreview(frame: HTMLCanvasElement, anchor: AnchorRead) {
  const canvas = document.createElement('canvas')
  canvas.width = 360
  canvas.height = Math.round(360 * frame.height / frame.width)
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  ctx.drawImage(frame, 0, 0, canvas.width, canvas.height)
  const k = canvas.width / frame.width
  ctx.lineWidth = 2
  for (const [quad, color] of [[anchor.box, '#e11d48'], [anchor.strip, '#2563eb']] as const) {
    ctx.strokeStyle = color
    ctx.beginPath()
    quad.forEach(([x, y], i) => (i ? ctx.lineTo(x * k, y * k) : ctx.moveTo(x * k, y * k)))
    ctx.closePath()
    ctx.stroke()
  }
  return canvas.toDataURL('image/jpeg', 0.7)
}

// Find the label in the guide crop and return straightened candidates (tilt and angle corrected).
// Up to two guesses: see findLabelQuads.
function findPhotoLabels(image: HTMLCanvasElement): HTMLCanvasElement[] {
  const scale = Math.min(1, 420 / Math.max(image.width, image.height))
  const small = document.createElement('canvas')
  small.width = Math.max(1, Math.round(image.width * scale))
  small.height = Math.max(1, Math.round(image.height * scale))
  const ctx = small.getContext('2d')
  const source = image.getContext('2d')
  if (!ctx || !source) return []
  ctx.drawImage(image, 0, 0, small.width, small.height)
  const quads = findLabelQuads(ctx.getImageData(0, 0, small.width, small.height).data, small.width, small.height)
  if (!quads.length) return []
  const pixelsIn = source.getImageData(0, 0, image.width, image.height).data
  const labels: HTMLCanvasElement[] = []
  for (const quad of quads) {
    const fullQuad = quad.map(([x, y]) => [x / scale, y / scale] as Point) as unknown as Quad
    const [W, H] = warpSize(quad, scale)
    const label = document.createElement('canvas')
    label.width = W
    label.height = H
    const target = label.getContext('2d')
    if (!target) continue
    target.putImageData(new ImageData(warpQuad(pixelsIn, image.width, image.height, fullQuad, W, H), W, H), 0, 0)
    labels.push(label)
  }
  return labels
}

type Rect = { x0: number; y0: number; x1: number; y1: number } // fractions of the label

// Find the printed box around the Dealer Code inside the straightened label.
// Its white interior is fully enclosed by dark lines, so it can be located exactly even when
// the label crop includes cardboard. Part No. sits on the same row, to the left of the box.
function findDealerBox(data: Uint8ClampedArray, w: number, h: number): Rect | null {
  const gray = new Uint8Array(w * h)
  const histogram = new Uint32Array(256)
  for (let i = 0; i < gray.length; i++) {
    const p = i * 4
    gray[i] = Math.min(data[p], data[p + 1], data[p + 2])
    histogram[gray[i]]++
  }
  const pct = (f: number) => { let seen = 0; for (let v = 0; v < 256; v++) { seen += histogram[v]; if (seen >= gray.length * f) return v } return 255 }
  const paper = pct(0.95)
  const queue = new Int32Array(w * h)
  let best: { r: Rect; score: number } | null = null
  for (const threshold of [paper - 10, paper - 25, paper - 40, paper - 55, paper - 70, paper - 85]) {
    if (threshold < 50) continue
    const mask = new Uint8Array(w * h)
    for (let i = 0; i < mask.length; i++) if (gray[i] >= threshold) mask[i] = 1
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue
      let head = 0, tail = 0, left = w, right = 0, top = h, bottom = 0
      mask[i] = 0
      queue[tail++] = i
      while (head < tail) {
        const p = queue[head++], x = p % w, y = (p - x) / w
        if (x < left) left = x
        if (x > right) right = x
        if (y < top) top = y
        if (y > bottom) bottom = y
        if (x > 0 && mask[p - 1]) { mask[p - 1] = 0; queue[tail++] = p - 1 }
        if (x + 1 < w && mask[p + 1]) { mask[p + 1] = 0; queue[tail++] = p + 1 }
        if (y > 0 && mask[p - w]) { mask[p - w] = 0; queue[tail++] = p - w }
        if (y + 1 < h && mask[p + w]) { mask[p + w] = 0; queue[tail++] = p + w }
      }
      const bw = right - left + 1, bh = bottom - top + 1
      const aspect = bw / bh, fill = tail / (bw * bh)
      const cx = (left + right) / 2 / w, cy = (top + bottom) / 2 / h
      if (bw < w * 0.12 || bw > w * 0.42 || bh < h * 0.08 || bh > h * 0.4) continue
      if (aspect < 2.3 || aspect > 4.8 || fill < 0.55) continue
      // Dealer box is right of centre but left of the small code boxes (e.g. C112) at the far right.
      if (cx < 0.4 || cx > 0.78 || cy < 0.15 || cy > 0.75) continue
      // Text inside the box reduces fill a little; prefer box-like shapes near the expected 3.4 : 1.
      const score = fill - Math.abs(aspect - 3.4) * 0.08
      if (!best || score > best.score) best = { r: { x0: left / w, y0: top / h, x1: (right + 1) / w, y1: (bottom + 1) / h }, score }
    }
  }
  return best ? best.r : null
}

// OCR regions derived from the dealer box.
function anchoredBoxes(box: Rect) {
  const bh = box.y1 - box.y0, bw = box.x1 - box.x0
  // Stay inside the box by a margin so its border lines are not read as "1" or "|".
  const dealer = [box.x0 + bw * 0.03, box.y0 + bh * 0.08, box.x1 - bw * 0.03, box.y1 - bh * 0.08] as const
  const part = [Math.max(0, box.x0 - bw * 2.1), Math.max(0, box.y0 + bh * 0.02), Math.max(0.05, box.x0 - bw * 0.06), Math.min(1, box.y1 - bh * 0.1)] as const
  return { dealer, part }
}

// Dealer box located on this label (null if the printed box is not visible).
function anchorBoxesFor(label: HTMLCanvasElement) {
  const scale = Math.min(1, 420 / label.width)
  const small = document.createElement('canvas')
  small.width = Math.max(1, Math.round(label.width * scale))
  small.height = Math.max(1, Math.round(label.height * scale))
  const ctx = small.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(label, 0, 0, small.width, small.height)
  const box = findDealerBox(ctx.getImageData(0, 0, small.width, small.height).data, small.width, small.height)
  return box ? anchoredBoxes(box) : null
}

// Coordinates relative to the complete, upright sticker, cropped to its edges.
function stickerRegion(source: HTMLCanvasElement, bounds: readonly [number, number, number, number], minWidth: number) {
  const [left, top, right, bottom] = bounds
  const x = Math.round(source.width * left)
  const y = Math.round(source.height * top)
  const w = Math.max(1, Math.round(source.width * right) - x)
  const h = Math.max(1, Math.round(source.height * bottom) - y)
  const scale = Math.max(1, minWidth / w)
  const padding = 20
  const canvas = document.createElement('canvas')
  canvas.width = Math.round(w * scale) + 2 * padding
  canvas.height = Math.round(h * scale) + 2 * padding
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('image-canvas-unavailable')
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.drawImage(source, x, y, w, h, padding, padding, canvas.width - 2 * padding, canvas.height - 2 * padding)
  return canvas
}

function dealerCodes(text: string) {
  const normalized = text.normalize('NFKC').toUpperCase()
  // Allow OCR to insert spaces between digits or before the final letter.
  const matches = normalized.match(/\b[0-9](?:[ \t]*[0-9]){4}[ \t]*[A-Z]\b/g) ?? []
  return [...new Set(matches.map((code) => code.replace(/[ \t]/g, '')))]
}

// Keep the original crop untouched; only create a contrast variant on retry.
function contrastVariant(source: HTMLCanvasElement): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas')
  canvas.width = source.width
  canvas.height = source.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.drawImage(source, 0, 0)
  const padding = 20
  const width = canvas.width - 2 * padding, height = canvas.height - 2 * padding
  if (width < 1 || height < 1) return null
  const image = ctx.getImageData(padding, padding, width, height)
  const data = image.data
  const histogram = new Uint32Array(256)
  for (let i = 0; i < data.length; i += 4) {
    const gray = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >> 8
    data[i] = gray
    histogram[gray]++
  }
  const percentile = (fraction: number) => {
    const target = Math.ceil(width * height * fraction)
    let total = 0
    for (let i = 0; i < histogram.length; i++) {
      total += histogram[i]
      if (total >= target) return i
    }
    return 255
  }
  const low = percentile(0.03), high = percentile(0.97)
  // Avoid amplifying a nearly blank or blown-out crop into false text.
  if (high - low < 18) return null
  const gain = Math.min(4, 255 / (high - low))
  for (let i = 0; i < data.length; i += 4) {
    const gray = Math.max(0, Math.min(255, Math.round(255 - (high - data[i]) * gain)))
    data[i] = data[i + 1] = data[i + 2] = gray
  }
  ctx.putImageData(image, padding, padding)
  return canvas
}

function parseDealer(text: string) {
  const codes = dealerCodes(text)
  return codes.length === 1 ? codes[0] : ''
}

function parsePart(text: string) {
  const part = text.normalize('NFKC').toUpperCase().replace(/[ \t]/g, '').replace(/[\u2010-\u2015]/g, '-').trim()
  return /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(part) ? part : ''
}

// Anchored Part crop can include the label border: find the code anywhere in the line.
// Only codes starting with 5 digits count, so stray text can't block a correct fixed-box read.
function parsePartLoose(text: string) {
  const line = text.normalize('NFKC').toUpperCase().replace(/[\u2010-\u2015]/g, '-')
  const pattern = /(?<![A-Z0-9])[0-9]{5}-[A-Z0-9]{5}(?![A-Z0-9])/g
  // Match with word gaps kept (two separate codes) and with gaps removed (OCR split inside a code).
  const found = [...new Set([...(line.match(pattern) ?? []), ...(line.replace(/[ \t]/g, '').match(pattern) ?? [])])]
  return found.length === 1 ? found[0] : ''
}

// Confidence is a retry signal, not proof that a code is correct.
const ocrRetryThreshold = 75
async function readOcrField(worker: Worker, crop: HTMLCanvasElement, parse: (text: string) => string, active: () => boolean) {
  const { data: first } = await worker.recognize(crop)
  if (!active()) return null
  const original = parse(first.text)
  if (original && first.confidence >= ocrRetryThreshold) return { value: original, raw: first.text.trim(), conflict: false }
  const adjusted = contrastVariant(crop)
  if (!adjusted) return { value: '', raw: first.text.trim(), conflict: false }
  const { data: retry } = await worker.recognize(adjusted)
  if (!active()) return null
  const alternative = parse(retry.text)
  const conflict = Boolean(original && alternative && original !== alternative)
  const value = !conflict && alternative && (retry.confidence >= ocrRetryThreshold || alternative === original) ? alternative : ''
  return { value, raw: `${first.text.trim()} | retry: ${retry.text.trim()}`, conflict }
}

// Dealer Code box sits at slightly different positions between label templates.
// Read the original box first; only if it fails, read a box shifted to the right.
const dealerBox = [0.55, 0.39, 0.78, 0.565] as const
const dealerBoxShifted = [0.56, 0.37, 0.86, 0.58] as const
async function readDealerField(worker: Worker, label: HTMLCanvasElement, active: () => boolean) {
  const first = await readOcrField(worker, stickerRegion(label, dealerBox, 348), parseDealer, active)
  if (!first || first.value || first.conflict || !active()) return first
  const shifted = await readOcrField(worker, stickerRegion(label, dealerBoxShifted, 450), parseDealer, active)
  if (!shifted) return null
  const raw = `${first.raw} | shifted: ${shifted.raw}`
  return shifted.value || shifted.conflict ? { ...shifted, raw } : { ...first, raw }
}

const partBox = [0.025, 0.35, 0.43, 0.54] as const
// Small preview of the straightened label with the OCR boxes drawn on it (for the check panel).
function labelPreview(label: HTMLCanvasElement) {
  const canvas = document.createElement('canvas')
  canvas.width = 360
  canvas.height = Math.round(360 * label.height / label.width)
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  ctx.drawImage(label, 0, 0, canvas.width, canvas.height)
  const box = (b: readonly [number, number, number, number], color: string) => {
    ctx.strokeStyle = color
    ctx.lineWidth = 2
    ctx.strokeRect(b[0] * canvas.width, b[1] * canvas.height, (b[2] - b[0]) * canvas.width, (b[3] - b[1]) * canvas.height)
  }
  box(partBox, '#2563eb')
  box(dealerBox, '#16a34a')
  box(dealerBoxShifted, '#f59e0b')
  const anchored = anchorBoxesFor(label)
  if (anchored) { box(anchored.dealer, '#e11d48'); box(anchored.part, '#e11d48') }
  return canvas.toDataURL('image/jpeg', 0.7)
}
function framePreview(frame: HTMLCanvasElement) {
  const canvas = document.createElement('canvas')
  canvas.width = 240
  canvas.height = Math.round(240 * frame.height / frame.width)
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  ctx.drawImage(frame, 0, 0, canvas.width, canvas.height)
  return canvas.toDataURL('image/jpeg', 0.6)
}
type Check = { ocr: number; fast: boolean; frames: number; found: number; reads: number; saved: number; ms: number; dealer: string; part: string; rawDealer: string; rawPart: string; label: string; frame: string; seeing: boolean }
const emptyCheck: Check = { ocr: 0, fast: false, frames: 0, found: 0, reads: 0, saved: 0, ms: 0, dealer: '', part: '', rawDealer: '', rawPart: '', label: '', frame: '', seeing: false }

function releaseWorker(worker: Worker | null) {
  if (worker) void worker.terminate().catch(() => undefined)
}

function cameraError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError') return 'ยังไม่ได้อนุญาตกล้อง ให้เปิดสิทธิ์ Camera ของเว็บไซต์แล้วลองอีกครั้ง'
    if (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') return 'ไม่พบกล้องหลังที่ใช้งานได้'
    if (error.name === 'NotReadableError') return 'เปิดกล้องไม่ได้ ลองปิดแอปอื่นที่กำลังใช้กล้อง'
  }
  return 'เปิดกล้องไม่สำเร็จ กรุณาลองอีกครั้ง'
}

// Short beep as a WAV data URI: plays through <audio>, which Android unlocks on the first tap.
function makeBeepUri() {
  const rate = 22050, length = Math.round(rate * 0.14)
  const bytes = new Uint8Array(44 + length)
  const view = new DataView(bytes.buffer)
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i) }
  text(0, 'RIFF'); view.setUint32(4, 36 + length, true); text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true)
  text(36, 'data'); view.setUint32(40, length, true)
  for (let i = 0; i < length; i++) {
    const fade = Math.min(1, i / 200, (length - i) / 400)
    bytes[44 + i] = 128 + Math.round(110 * fade * Math.sin(2 * Math.PI * 1500 * i / rate))
  }
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return `data:audio/wav;base64,${btoa(binary)}`
}

const syncErrors: Record<string, string> = {
  origin_not_allowed: 'API ไม่อนุญาต URL ของแอปนี้ (ตรวจ SCANEX_ORIGIN)',
  invalid_rows: 'ข้อมูลบางรายการไม่ถูกต้อง',
  not_configured: 'Apps Script ยังตั้งค่าไม่ครบ',
  unauthorized: 'SCANEX_GAS_SECRET ใน Render กับ Apps Script ไม่ตรงกัน',
  busy_retry: 'ระบบไม่ว่าง ลองใหม่อีกครั้ง',
}

type Flash = '' | 'ok' | 'dup'
// Same Dealer + Part No. read again within this time is the same label still in view.
const sameLabelHoldMs = 4000

export default function LoadingScanner({ onBack }: { onBack: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const guideRef = useRef<HTMLDivElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const workerRef = useRef<Worker | null>(null)
  const beepRef = useRef<HTMLAudioElement | null>(null)
  const loopId = useRef(0)
  const syncBusy = useRef(false)
  const [rows, setRows] = useState<TestRow[]>(loadRows)
  const rowsRef = useRef(rows)
  const [route, setRoute] = useState(loadRoute)
  const routeRef = useRef(route)
  const routeOk = routePattern.test(route)
  const [scanning, setScanning] = useState(false)
  const [status, setStatus] = useState('')
  const [flash, setFlash] = useState<Flash>('')
  const [last, setLast] = useState<TestRow | null>(null)
  const [repeat, setRepeat] = useState<{ dealerCode: string; partNo: string; count: number } | null>(null)
  const repeatAnswer = useRef<((count: boolean) => void) | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [syncing, setSyncing] = useState(false)
  const [syncStatus, setSyncStatus] = useState('')
  const [check, setCheck] = useState<Check>(emptyCheck)
  const [showCheck, setShowCheck] = useState(true)
  const [torchAvailable, setTorchAvailable] = useState(false)
  const [torchOn, setTorchOn] = useState(false)
  const pending = rows.filter(row => !row.synced).length
  const syncedCount = rows.length - pending

  function answerRepeat(count: boolean) {
    const resolve = repeatAnswer.current
    repeatAnswer.current = null
    setRepeat(null)
    resolve?.(count)
  }

  function stopCamera() {
    loopId.current += 1
    answerRepeat(false)
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
    setScanning(false)
    setTorchAvailable(false)
    setTorchOn(false)
  }

  useEffect(() => {
    const onHidden = () => { if (document.hidden) stopCamera() }
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      document.removeEventListener('visibilitychange', onHidden)
      stopCamera()
      releaseWorker(workerRef.current)
      workerRef.current = null
    }
  }, [])

  function saveRows(next: TestRow[]) {
    localStorage.setItem(queueKey, JSON.stringify(next))
    rowsRef.current = next
    setRows(next)
  }

  function changeRoute(value: string) {
    const next = cleanRoute(value).slice(0, 20)
    setRoute(next)
    routeRef.current = next
    try { if (routePattern.test(next)) localStorage.setItem(routeKey, next) } catch { /* optional */ }
  }

  function signal(kind: Flash) {
    setFlash(kind)
    window.setTimeout(() => setFlash(''), 700)
    try { navigator.vibrate?.(kind === 'ok' ? 120 : [60, 60, 60]) } catch { /* optional */ }
    if (kind !== 'ok') return
    const audio = beepRef.current
    if (audio) { audio.currentTime = 0; void audio.play().catch(() => undefined) }
  }

  async function getWorker() {
    if (workerRef.current) return workerRef.current
    const { createWorker, PSM } = await import('tesseract.js')
    const worker = await createWorker('eng')
    await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE })
    workerRef.current = worker
    return worker
  }

  // Read one straightened label two ways: fixed boxes, and boxes anchored on the printed Dealer box.
  // Each field must agree when both ways read it; a disagreement is a conflict (not saved).
  async function readLabel(worker: Worker, label: HTMLCanvasElement, active: () => boolean, withAnchor = true): Promise<Reading | null> {
    const dealer = await readDealerField(worker, label, active)
    if (!dealer || !active()) return null
    const part = await readOcrField(worker, stickerRegion(label, partBox, 460), parsePart, active)
    if (!part || !active()) return null
    let dealerA = '', partA = '', rawA = '', conflictA = false
    const boxes = withAnchor ? anchorBoxesFor(label) : null
    if (boxes) {
      const ad = await readOcrField(worker, stickerRegion(label, boxes.dealer, 348), parseDealer, active)
      if (!ad || !active()) return null
      const ap = await readOcrField(worker, stickerRegion(label, boxes.part, 460), parsePartLoose, active)
      if (!ap || !active()) return null
      dealerA = ad.value; partA = ap.value; conflictA = ad.conflict || ap.conflict
      rawA = ` · box: ${ad.raw} / ${ap.raw}`
    }
    const disagree = (x: string, y: string) => Boolean(x && y && x !== y)
    return {
      dealerCode: dealer.value || dealerA,
      partNo: part.value || partA,
      ocrText: `${dealer.raw}${rawA}\n${part.raw}`,
      conflict: dealer.conflict || part.conflict || conflictA || disagree(dealer.value, dealerA) || disagree(part.value, partA),
    }
  }

  // Read Dealer (inside its printed box) and Part No. (same row, left of the box).
  async function readAnchors(worker: Worker, anchors: AnchorRead[], active: () => boolean) {
    let fallback: { reading: Reading; anchor: AnchorRead } | null = null
    for (const anchor of anchors) {
      const dealer = await readOcrField(worker, anchor.dealer, parseDealer, active)
      if (!dealer || !active()) return null
      const part = await readOcrField(worker, anchor.part, parsePartLoose, active)
      if (!part || !active()) return null
      const reading: Reading = { dealerCode: dealer.value, partNo: part.value, ocrText: `box: ${dealer.raw}\nbox: ${part.raw}`, conflict: dealer.conflict || part.conflict }
      if (!reading.conflict && reading.dealerCode && reading.partNo) return { reading, anchor }
      if (!fallback || reading.dealerCode || reading.partNo) fallback = { reading, anchor }
    }
    return fallback
  }

  // Try each label candidate; stop at the first complete reading without conflict.
  async function readLabels(worker: Worker, labels: HTMLCanvasElement[], active: () => boolean, withAnchor = true) {
    let fallback: { reading: Reading; label: HTMLCanvasElement } | null = null
    for (const label of labels) {
      const reading = await readLabel(worker, label, active, withAnchor)
      if (!reading || !active()) return null
      if (!reading.conflict && reading.dealerCode && reading.partNo) return { reading, label }
      if (!fallback || reading.conflict || reading.dealerCode || reading.partNo) fallback = { reading, label }
    }
    return fallback
  }

  // Continuous scan: find label -> OCR Dealer + Part No. -> ask if already scanned in this route -> save.
  async function runLoop(id: number) {
    const active = () => id === loopId.current
    const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms))
    let armed = true, emptyFrames = 0, lastKey = '', lastSeenAt = 0
    // A reading is saved only when two consecutive frames agree: a one-off OCR misread is not saved.
    let pendingKey = ''
    const stat = { frames: 0, found: 0, reads: 0, saved: 0 }
    setCheck(emptyCheck)
    setStatus('กำลังโหลดตัวอ่าน…')
    let worker: Worker
    try { worker = await getWorker() } catch {
      if (active()) { setStatus('โหลดตัวอ่านไม่สำเร็จ ตรวจอินเทอร์เน็ตแล้วเปิดกล้องใหม่'); stopCamera() }
      return
    }
    while (active()) {
      await sleep(180)
      const video = videoRef.current, guide = guideRef.current
      if (!active() || !video || !guide || video.readyState < 2) continue
      let labels: HTMLCanvasElement[] = []
      let anchors: AnchorRead[] = []
      let frame: HTMLCanvasElement | null = null
      try { frame = cropLabel(video, guide); anchors = findAnchorRegions(frame); if (!anchors.length) labels = findPhotoLabels(frame) } catch { labels = []; anchors = [] }
      stat.frames++
      if (!labels.length && !anchors.length) {
        // Every ~2 s show what the camera sees inside the guide, to check focus / glare.
        if (frame && stat.frames % 10 === 1) { const preview = framePreview(frame); setCheck(c => ({ ...c, ...stat, frame: preview, seeing: false })) }
        else setCheck(c => ({ ...c, ...stat, seeing: false }))
        pendingKey = ''
        // Label must be out of view ~1 s before the next label is accepted.
        if (++emptyFrames >= 6) armed = true
        setStatus(armed ? 'เล็งฉลากให้อยู่ในกรอบ' : 'เลื่อนไปฉลากถัดไป')
        continue
      }
      emptyFrames = 0
      stat.found++
      if (!armed && Date.now() - lastSeenAt < 1500) { setCheck(c => ({ ...c, ...stat, seeing: true })); continue }
      setStatus('กำลังอ่าน…')
      const started = performance.now()
      // Main: Dealer box anchor. Check: fixed label boxes. If both read a field, values must match.
      let ocrCalls = 0
      const counted = { recognize: (image: HTMLCanvasElement) => { ocrCalls++; return worker.recognize(image) } } as unknown as Worker
      let byBox: { reading: Reading; anchor: AnchorRead } | null = null
      let byLabel: { reading: Reading; label: HTMLCanvasElement } | null = null
      try {
        if (anchors.length) byBox = await readAnchors(counted, anchors, active)
        const box = byBox?.reading
        const boxComplete = Boolean(box && !box.conflict && box.dealerCode && box.partNo)
        if (active() && !box?.conflict) {
          if (anchors.length && frame) labels = findPhotoLabels(frame)
          // Box read complete: one quick cross-check with fixed boxes. Otherwise: full label-edge read.
          if (labels.length) byLabel = await readLabels(counted, boxComplete ? labels.slice(0, 1) : labels, active, !boxComplete)
        }
      } catch { byBox = null; byLabel = null }
      if (!active()) return
      const a = byBox?.reading, b = byLabel?.reading
      const disagree = (x?: string, y?: string) => Boolean(x && y && x !== y)
      const reading: Reading | null = a || b ? {
        dealerCode: a?.dealerCode || b?.dealerCode || '',
        partNo: a?.partNo || b?.partNo || '',
        ocrText: [a?.ocrText, b?.ocrText].filter(Boolean).join('\n'),
        conflict: Boolean(a?.conflict || b?.conflict || disagree(a?.dealerCode, b?.dealerCode) || disagree(a?.partNo, b?.partNo)),
      } : null
      // Both methods read the same values in this frame: confirmed now, no need to wait for a second frame.
      const confirmed = Boolean(reading && !reading.conflict && a && b && a.dealerCode && a.partNo && a.dealerCode === b.dealerCode && a.partNo === b.partNo)
      const preview = byBox && frame ? anchorPreview(frame, byBox.anchor) : labelPreview(byLabel?.label ?? labels[0] ?? frame!)
      stat.reads++
      const lines = (reading?.ocrText ?? '').split('\n')
      const rawDealer = [lines[0], lines[2]].filter(Boolean).join(' · '), rawPart = [lines[1], lines[3]].filter(Boolean).join(' · ')
      setCheck(c => ({ ...c, ...stat, seeing: true, ocr: ocrCalls, fast: confirmed, ms: Math.round(performance.now() - started), label: preview,
        dealer: reading?.dealerCode ?? '', part: reading?.partNo ?? '', rawDealer, rawPart }))
      if (!reading || reading.conflict || !reading.dealerCode || !reading.partNo) { pendingKey = ''; continue }
      if (confirmed) pendingKey = ''
      const key = `${reading.dealerCode}|${reading.partNo}`
      if (!confirmed && (key !== lastKey || armed)) {
        if (pendingKey !== key) {
          pendingKey = key
          setStatus('กำลังยืนยัน…')
          continue
        }
        pendingKey = ''
      }
      // Same label still in view: never count or ask again.
      if (key === lastKey && (!armed || Date.now() - lastSeenAt < sameLabelHoldMs)) { lastSeenAt = Date.now(); continue }
      const scanRoute = routeRef.current
      const already = rowsRef.current.filter(row => row.route === scanRoute && row.dealerCode === reading.dealerCode && row.partNo === reading.partNo).length
      armed = false
      lastKey = key
      if (already > 0) {
        signal('dup')
        setStatus('พบอะไหล่ซ้ำ')
        const count = await new Promise<boolean>(resolve => {
          repeatAnswer.current = resolve
          setRepeat({ dealerCode: reading.dealerCode, partNo: reading.partNo, count: already })
        })
        if (!active()) return
        lastSeenAt = Date.now()
        if (!count) { setStatus('ไม่นับ เลื่อนไปฉลากถัดไป'); continue }
      }
      const row: TestRow = { id: crypto.randomUUID(), dealerCode: reading.dealerCode, partNo: reading.partNo,
        scannedAt: new Date().toISOString(), synced: false, route: scanRoute }
      try { saveRows([...rowsRef.current, row]) } catch { setStatus('บันทึกในเครื่องไม่ได้'); continue }
      lastSeenAt = Date.now()
      stat.saved++
      setCheck(c => ({ ...c, ...stat }))
      setLast(row)
      setStatus('บันทึกแล้ว')
      signal('ok')
    }
  }

  async function openCamera() {
    if (streamRef.current || !routeOk) return
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { setStatus('ต้องเปิดผ่าน HTTPS'); return }
    // Unlock sound during this tap.
    if (!beepRef.current) beepRef.current = new Audio(makeBeepUri())
    const audio = beepRef.current
    audio.volume = 0
    void audio.play().then(() => { audio.pause(); audio.currentTime = 0; audio.volume = 1 }).catch(() => { audio.volume = 1 })
    const id = ++loopId.current
    setStatus('กำลังเปิดกล้อง…')
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' }, width: { ideal: cameraWidth }, height: { ideal: cameraHeight } },
      })
      const video = videoRef.current
      if (id !== loopId.current || !video) { stream.getTracks().forEach(track => track.stop()); return }
      streamRef.current = stream
      const track = stream.getVideoTracks()[0]
      const caps = (track?.getCapabilities?.() ?? {}) as MediaTrackCapabilities & { focusMode?: string[]; torch?: boolean }
      // Keep refocusing as the phone moves between labels (not every phone supports this).
      if (caps.focusMode?.includes('continuous')) {
        void track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] } as unknown as MediaTrackConstraints).catch(() => undefined)
      }
      setTorchAvailable(Boolean(caps.torch))
      video.srcObject = stream
      setScanning(true)
      await video.play()
      void runLoop(id)
    } catch (error) {
      if (id !== loopId.current) return
      stopCamera()
      setStatus(cameraError(error))
    }
  }

  async function toggleTorch() {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    const next = !torchOn
    try {
      await track.applyConstraints({ advanced: [{ torch: next }] } as unknown as MediaTrackConstraints)
      setTorchOn(next)
    } catch { setTorchAvailable(false) }
  }

  function toggle(id: string) {
    setSelected(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])
  }

  function deleteSelected() {
    if (syncBusy.current || !selected.length) return
    const chosen = new Set(selected)
    const unsent = rowsRef.current.filter(row => chosen.has(row.id) && !row.synced).length
    const warn = unsent ? `\nมี ${unsent} รายการที่ยังไม่ได้ส่ง จะไม่ถูกส่งไปชีต` : ''
    if (!window.confirm(`ลบ ${chosen.size} รายการที่เลือก?${warn}`)) return
    saveRows(rowsRef.current.filter(row => !chosen.has(row.id)))
    setSelected([])
  }

  function clearSynced() {
    if (syncBusy.current || !syncedCount) return
    if (!window.confirm(`ล้าง ${syncedCount} รายการที่ส่งแล้วออกจากเครื่องนี้? (ข้อมูลในชีตยังอยู่)`)) return
    const keep = rowsRef.current.filter(row => !row.synced)
    saveRows(keep)
    setSelected(current => current.filter(id => keep.some(row => row.id === id)))
  }

  async function syncRows() {
    if (!apiBase || syncBusy.current) return
    const batch = rowsRef.current.filter(row => !row.synced).slice(0, 100)
    if (!batch.length) return
    syncBusy.current = true
    setSyncing(true)
    setSyncStatus('กำลังส่ง… (ครั้งแรกอาจใช้เวลาเกือบ 1 นาที)')
    try {
      let response: Response
      try {
        response = await fetch(`${apiBase}/api/loading-ocr-sync`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ rows: batch.map(({ id, partNo, dealerCode, scannedAt, route, stickerNo }) => ({ id, partNo, dealerCode, scannedAt, route: route ?? '', stickerNo: stickerNo ?? '' })) }),
          signal: AbortSignal.timeout(90000),
        })
      } catch {
        throw new Error('เชื่อมต่อ API ไม่ได้ (ตรวจ VITE_SCANEX_API_URL และ SCANEX_ORIGIN)')
      }
      const data: { acceptedIds?: unknown; error?: unknown; detail?: unknown } = await response.json().catch(() => ({}))
      if (!response.ok) {
        const code = typeof data.detail === 'string' && data.detail ? data.detail : typeof data.error === 'string' ? data.error : ''
        const base = code.split(':')[0]
        if (response.status === 409) throw new Error('รายการซ้ำกับในชีตแต่ข้อมูลไม่ตรงกัน')
        throw new Error(`${syncErrors[base] ?? 'ส่งไม่สำเร็จ'} [${response.status}${code ? ' ' + code : ''}]`)
      }
      if (!Array.isArray(data.acceptedIds)) throw new Error('API ไม่ยืนยันรายการ')
      const ids = new Set(data.acceptedIds)
      const next = rowsRef.current.map(row => ids.has(row.id) ? { ...row, synced: true } : row)
      saveRows(next)
      setSyncStatus(`ส่งแล้ว ${batch.filter(row => ids.has(row.id)).length} รายการ`)
    } catch (error) {
      setSyncStatus(error instanceof Error ? error.message : 'ส่งไม่สำเร็จ')
    } finally {
      syncBusy.current = false
      setSyncing(false)
    }
  }

  const flashStyle = flash === 'ok'
    ? { background: 'rgba(22,163,74,.55)', color: '#fff' }
    : flash === 'dup'
      ? { background: 'rgba(234,138,22,.55)', color: '#fff' }
      : { background: 'rgba(0,0,0,0)', color: 'transparent' }

  return (
    <main className="scanex-loading" lang="th">
      <button type="button" className="scanex-loading__back" onClick={() => { stopCamera(); onBack() }}>กลับหน้าหลัก</button>
      <h1>Loading Scan</h1>
      <label style={{ display: 'block', margin: '12px 0' }}>
        <span style={{ display: 'block', fontWeight: 700, marginBottom: 6 }}>Route</span>
        <input value={route} placeholder="เช่น C31" maxLength={20} autoCapitalize="characters" autoComplete="off"
          onChange={(event: { currentTarget: HTMLInputElement }) => changeRoute(event.currentTarget.value)}
          style={{ width: '100%', boxSizing: 'border-box', minHeight: 48, padding: '8px 12px', borderRadius: 10, border: `2px solid ${routeOk ? '#45c8ec' : '#e0a33a'}`, fontSize: '1.2rem', fontWeight: 700 }} />
      </label>
      <div className="scanex-loading__stage" hidden={!scanning}>
        <video ref={videoRef} autoPlay muted playsInline aria-label="กล้อง" />
        <div ref={guideRef} className="scanex-loading__guide" style={{ top: '50%', bottom: 'auto', aspectRatio: '2 / 1', transform: 'translateY(-50%)', boxSizing: 'border-box', borderColor: flash === 'ok' ? '#22c55e' : flash === 'dup' ? '#f59e0b' : undefined }} aria-hidden="true" />
        <div aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '3.5rem', fontWeight: 800, transition: 'background .15s', pointerEvents: 'none', ...flashStyle }}>{flash === 'dup' ? 'ซ้ำ?' : '✓'}</div>
      </div>
      <p className="scanex-loading__status" role="status" aria-live="polite">{status}</p>
      {scanning
        ? <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" style={{ flex: 2 }} onClick={stopCamera}>หยุดสแกน</button>
            {torchAvailable && <button type="button" style={{ flex: 1 }} aria-pressed={torchOn} onClick={() => void toggleTorch()}>{torchOn ? 'ปิดไฟ' : 'เปิดไฟ'}</button>}
          </div>
        : <button type="button" disabled={!routeOk} onClick={() => void openCamera()}>{routeOk ? 'เริ่มสแกน' : 'ใส่ Route ก่อน'}</button>}
      {scanning && <section aria-label="ข้อมูลตรวจสอบ" style={{ margin: '10px 0', padding: 10, borderRadius: 10, background: '#0b1d33', fontSize: '.85rem' }}>
        <button type="button" style={{ width: 'auto', minHeight: 32, padding: '2px 10px', fontSize: '.8rem' }} onClick={() => setShowCheck(v => !v)}>
          {showCheck ? 'ซ่อนข้อมูลตรวจสอบ' : 'แสดงข้อมูลตรวจสอบ'}</button>
        {showCheck && <>
          <p style={{ margin: '8px 0' }}>
            เฟรม {check.frames} · เจอฉลาก {check.found} ({check.frames ? Math.round(check.found * 100 / check.frames) : 0}%) · อ่าน {check.reads} ครั้ง · บันทึก {check.saved}
            {check.ms > 0 && <> · อ่านล่าสุด {(check.ms / 1000).toFixed(1)} วิ (OCR {check.ocr} ครั้ง{check.fast ? ', ยืนยันในเฟรมเดียว' : ''})</>}
          </p>
          {!check.seeing && check.frame && <>
            <p style={{ margin: '0 0 4px', color: '#fbbf24' }}>ตอนนี้หาฉลากไม่เจอ ภาพในกรอบ:</p>
            <img src={check.frame} alt="ภาพในกรอบเล็ง" style={{ display: 'block', width: '100%', maxWidth: 240, borderRadius: 6, marginBottom: 8 }} />
          </>}
          {check.label && <>
            <p style={{ margin: '0 0 4px' }}>อ่านครั้งล่าสุด (แดง = กรอบ Dealer, น้ำเงิน = แถว Part No.):</p>
            <img src={check.label} alt="ฉลากที่ระบบดัดตรงแล้ว พร้อมกรอบที่ใช้อ่าน" style={{ display: 'block', width: '100%', maxWidth: 360, borderRadius: 6 }} />
            <p style={{ margin: '6px 0 2px' }}><span style={{ color: '#4ade80' }}>■ Dealer</span> {check.dealer || '✗'} <span style={{ color: '#94a3b8' }}>อ่านได้: “{check.rawDealer}”</span></p>
            <p style={{ margin: 0 }}><span style={{ color: '#60a5fa' }}>■ Part</span> {check.part || '✗'} <span style={{ color: '#94a3b8' }}>อ่านได้: “{check.rawPart}”</span></p>
          </>}
        </>}
      </section>}
      {repeat && <div role="alertdialog" aria-labelledby="scanex-repeat" style={{ margin: '12px 0', padding: 14, borderRadius: 14, background: '#4a3312', border: '2px solid #e0a33a' }}>
        <p id="scanex-repeat" style={{ margin: '0 0 10px', fontWeight: 700 }}>
          พบอะไหล่ซ้ำ<br />{repeat.dealerCode} | {repeat.partNo}<br />
          <span style={{ fontWeight: 400 }}>สแกนไปแล้ว {repeat.count} ชิ้นใน Route นี้</span>
        </p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" style={{ flex: 1 }} onClick={() => answerRepeat(true)}>นับเพิ่ม</button>
          <button type="button" style={{ flex: 1, background: '#5a1f2b', color: '#ffd9df', borderColor: '#a8475a' }} onClick={() => answerRepeat(false)}>ไม่นับ</button>
        </div>
      </div>}
      {last && <p style={{ fontWeight: 700, fontSize: '1.1rem', margin: '12px 0' }}>ล่าสุด: {last.route} | {last.dealerCode} | {last.partNo}</p>}

      <section aria-label="รายการที่สแกน" style={{ marginTop: 16 }}>
        <h2>รายการ ({rows.length}) · รอส่ง {pending}</h2>
        {!apiBase && <p>ยังไม่ได้ตั้งค่า VITE_SCANEX_API_URL</p>}
        <button type="button" disabled={!apiBase || !pending || syncing} onClick={() => void syncRows()}>{syncing ? 'กำลังส่ง…' : `Sync (${pending})`}</button>
        {syncStatus && <p role="status">{syncStatus}</p>}
        <div style={{ display: 'flex', gap: 8, margin: '10px 0', flexWrap: 'wrap' }}>
          <button type="button" style={{ flex: 1, minWidth: 130 }} disabled={!rows.length || syncing}
            onClick={() => setSelected(selected.length === rows.length ? [] : rows.map(row => row.id))}>
            {selected.length === rows.length && rows.length ? 'ยกเลิกเลือก' : 'เลือกทั้งหมด'}</button>
          <button type="button" style={{ flex: 1, minWidth: 130, background: '#5a1f2b', color: '#ffd9df', borderColor: '#a8475a' }}
            disabled={!selected.length || syncing} onClick={deleteSelected}>ลบที่เลือก ({selected.length})</button>
          <button type="button" style={{ flex: 1, minWidth: 130, background: '#3b2f12', color: '#ffe8b0', borderColor: '#a8873a' }}
            disabled={!syncedCount || syncing} onClick={clearSynced}>ล้างที่ส่งแล้ว ({syncedCount})</button>
        </div>
        <ol style={{ listStyle: 'none', padding: 0, margin: 0 }}>
          {[...rows].reverse().map(row => <li key={row.id}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '8px 4px', borderBottom: '1px solid #24405e', overflowWrap: 'anywhere' }}>
              <input type="checkbox" checked={selected.includes(row.id)} onChange={() => toggle(row.id)} style={{ width: 22, height: 22, flex: 'none' }} />
              <span style={{ flex: 1 }}>{row.route || '-'} | {row.dealerCode} | {row.partNo}</span>
              <span style={{ fontSize: '.8rem', color: row.synced ? '#6ee7a8' : '#f3c46b' }}>{row.synced ? 'ส่งแล้ว' : 'รอส่ง'}</span>
            </label>
          </li>)}
        </ol>
      </section>
    </main>
  )
}
