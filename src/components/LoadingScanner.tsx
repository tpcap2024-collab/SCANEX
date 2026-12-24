import { parsePlasticDealer, plasticDealerBounds, plasticLabelExitFrames } from '../plasticOcr'
import ScanModeSelector, { type ScanMode } from './ScanModeSelector'
import { useEffect, useRef, useState } from 'react'
import type { Worker } from 'tesseract.js'
import { startLabelExitMonitor } from '../ocr'
import './LoadingScanner.css'
import './ScanexType.css'
import './DealerGroup.css'
import { apiBase, queueKey } from '../session'
import { playSound, unlockSounds, type Sound } from '../sound'
import { bangkokDate, confirmTrip, countParts, fetchTrip, groupByDealer, thaiDate, thaiTime, tripErrors, type TripInfo, type TripItem } from '../trip'
type Reading = { dealerCode: string; partNo: string; ocrText: string; conflict?: boolean; fast?: boolean }
type TestRow = { id: string; dealerCode: string; partNo: string; scannedAt: string; synced: boolean; route?: string; stickerNo?: string; locked?: boolean }
function loadRows(): TestRow[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(queueKey) ?? '[]')
    return Array.isArray(data) ? data.filter(row => row && ['id', 'dealerCode', 'partNo', 'scannedAt'].every(key => typeof row[key] === 'string') && typeof row.synced === 'boolean' && (row.route === undefined || typeof row.route === 'string') && (row.stickerNo === undefined || typeof row.stickerNo === 'string')) : []
  } catch { return [] }
}
// Lower resolution = faster OCR. Text inside the guide still needs ~20px height.
const cameraWidth = 1920
const cameraHeight = 1080
const guideMaxWidth = 1280
export function cropLabel(video: HTMLVideoElement, guide: HTMLElement) {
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
  // Reuse column and row terms without changing interpolation or pixel values.
  const ax = new Float64Array(W), dx = new Float64Array(W), gx = new Float64Array(W)
  for (let i = 0; i < W; i++) {
    const u = (i + 0.5) / W
    ax[i] = m.a * u; dx[i] = m.d * u; gx[i] = m.g * u
  }
  for (let j = 0; j < H; j++) {
    const v = (j + 0.5) / H
    const bv = m.b * v, ev = m.e * v, hv = m.h * v
    for (let i = 0; i < W; i++) {
      const z = gx[i] + hv + 1
      let x = (ax[i] + bv + m.c) / z - 0.5
      let y = (dx[i] + ev + m.f) / z - 0.5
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
// Find the label in the guide crop and return straightened candidates (tilt and angle corrected).
// Up to two guesses: see findLabelQuads.
export function findPhotoLabels(image: HTMLCanvasElement): HTMLCanvasElement[] {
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
export function stickerRegion(source: HTMLCanvasElement, bounds: readonly [number, number, number, number], minWidth: number) {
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
export function contrastVariant(source: HTMLCanvasElement): HTMLCanvasElement | null {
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
export const ocrRetryThreshold = 75
const fastOcrThreshold = 95
async function readOcrField(worker: Worker, crop: HTMLCanvasElement, parse: (text: string) => string, active: () => boolean) {
  const { data: first } = await worker.recognize(crop)
  if (!active()) return null
  const original = parse(first.text)
  if (original && first.confidence >= ocrRetryThreshold) return { value: original, raw: first.text.trim(), conflict: false, confidence: first.confidence, fast: first.confidence >= fastOcrThreshold && first.text.trim().toUpperCase() === original }
  const adjusted = contrastVariant(crop)
  if (!adjusted) return { value: '', raw: first.text.trim(), conflict: false, confidence: 0 }
  const { data: retry } = await worker.recognize(adjusted)
  if (!active()) return null
  const alternative = parse(retry.text)
  const conflict = Boolean(original && alternative && original !== alternative)
  const value = !conflict && alternative && (retry.confidence >= ocrRetryThreshold || alternative === original) ? alternative : ''
  return { value, raw: `${first.text.trim()} | retry: ${retry.text.trim()}`, conflict, confidence: retry.confidence }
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
const syncErrors: Record<string, string> = {
  invalid_rows: 'ข้อมูลบางรายการไม่ถูกต้อง',
  busy_retry: 'ระบบไม่ว่าง ลองใหม่อีกครั้ง',
  user_inactive: 'บัญชีถูกปิดใช้งาน',
}
type Flash = '' | Sound
// Same Dealer + Part No. read again within this time is the same label still in view.
const sameLabelHoldMs = 100
// Big start button shown before the camera opens.
const startStyle = { display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4, minHeight: 150, borderRadius: 16 } as const
function CameraIcon() {
  return <svg viewBox="0 0 64 64" width="52" height="52" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 22a4 4 0 0 1 4-4h8l4-6h16l4 6h8a4 4 0 0 1 4 4v26a4 4 0 0 1-4 4H12a4 4 0 0 1-4-4z" /><circle cx="32" cy="34" r="10" />
  </svg>
}
type Stage = 'idle' | 'syncing' | 'review' | 'saving'
type SyncResult = { ok: boolean; sent: number; locked: number; expired?: boolean; message: string }
const backButtonStyle = { minHeight: 44, minWidth: 64, paddingInline: 14, borderRadius: 10, border: '1px solid #bae6fd', background: '#e0f2fe', color: '#0f172a', fontWeight: 800, flexShrink: 0 } as const
// Bound the wait without attaching a late worker to an expired camera session.
function loadScannerWorker<T>(create: () => Promise<T>, release: (worker: T) => void, timeoutMs = 25000): Promise<T> {
  return new Promise((resolve, reject) => {
    let timedOut = false
    const timer = globalThis.setTimeout(() => {
      timedOut = true
      reject(new Error('ocr-startup-timeout'))
    }, timeoutMs)
    void Promise.resolve().then(create).then(worker => {
      globalThis.clearTimeout(timer)
      if (timedOut) release(worker)
      else resolve(worker)
    }, error => {
      globalThis.clearTimeout(timer)
      reject(error)
    })
  })
}

export default function LoadingScanner({ route, token, onBack, onNext, onSessionExpired }: { route: string; token: string; onBack: () => void; onNext?: () => void; onSessionExpired: () => void }) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const guideRef = useRef<HTMLDivElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const workerRef = useRef<Worker | null>(null)
  const loopId = useRef(0)
  const resetEpoch = useRef(0)
  const [scanMode, setScanMode] = useState<ScanMode>('parts')
  const scanModeRef = useRef<ScanMode>('parts')
  const modeEpoch = useRef(0)
  function selectScanMode(next: ScanMode) {
    if (scanModeRef.current === next) return
    scanModeRef.current = next
    modeEpoch.current++
    setScanMode(next)
    setPlasticReceipt(null)
    setFlash('')
    setStatus('')
  }
  const focusBusy = useRef(false)
  const [refocusing, setRefocusing] = useState(false)
  const syncBusy = useRef(false)
  const [rows, setRows] = useState<TestRow[]>(loadRows)
  const rowsRef = useRef(rows)
  // Route is chosen on the menu (QR) and fixed for this page. Trip = Route + today's date (Bangkok).
  const routeRef = useRef(route)
  routeRef.current = route
  const [tripDate] = useState(() => bangkokDate())
  const [trip, setTrip] = useState<TripInfo | null>(null)
  const locked = trip?.status === 'CONFIRMED'
  const [scanning, setScanning] = useState(false)
  const [status, setStatus] = useState('')
  const [plasticReceipt, setPlasticReceipt] = useState<{ id: string; dealerCode: string; partNo: string } | null>(null)
  useEffect(() => {
    if (!plasticReceipt) return
    const timer = window.setTimeout(() => setPlasticReceipt(current => current?.id === plasticReceipt.id ? null : current), 1100)
    return () => window.clearTimeout(timer)
  }, [plasticReceipt])
  const [flash, setFlash] = useState<Flash>('')
  const [repeat, setRepeat] = useState<{ dealerCode: string; partNo: string; count: number } | null>(null)
  const repeatAnswer = useRef<((count: boolean) => void) | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deletePrompt,setDeletePrompt]=useState<{text:string;row?:TestRow}|null>(null)
  const deleteBusy = useRef(false)
  const [stage, setStage] = useState<Stage>('idle')
  const [review, setReview] = useState<TripItem[] | null>(null)
  const [message, setMessage] = useState('')
  const [torchAvailable, setTorchAvailable] = useState(false)
  const [torchOn, setTorchOn] = useState(false)
  const isThisTrip = (row: TestRow) => row.route === route && bangkokDate(row.scannedAt) === tripDate
  const tripRows = rows.filter(isThisTrip)
  const groups = groupByDealer(tripRows)
  const pending = rows.filter(row => !row.synced).length
  const tripPending = tripRows.filter(row => !row.synced).length
  const otherPending = pending - tripPending
  const busy = stage !== 'idle' || deleting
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
    setPlasticReceipt(null)
    setTorchAvailable(false)
    setTorchOn(false)
  }
  useEffect(() => {
    const onHidden = () => { if (document.hidden) stopCamera() }
    document.addEventListener('visibilitychange', onHidden)
    // Synced rows from earlier days are already in the sheet (see รายการอะไหล่): drop them from this phone.
    const keep = rowsRef.current.filter(row => !row.synced || bangkokDate(row.scannedAt) >= tripDate)
    if (keep.length !== rowsRef.current.length) { try { saveRows(keep) } catch { /* optional */ } }
    // Is this trip already confirmed (by this or another phone)?
    let alive = true
    void fetchTrip(token, route, tripDate).then(result => {
      if (!alive) return
      if (result.status === 401) { onSessionExpired(); return }
      if (result.trip) setTrip(result.trip)
    })
    return () => {
      alive = false
      document.removeEventListener('visibilitychange', onHidden)
      stopCamera()
      releaseWorker(workerRef.current)
      workerRef.current = null
    }
    // Runs once per page.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  function saveRows(next: TestRow[]) {
    localStorage.setItem(queueKey, JSON.stringify(next))
    rowsRef.current = next
    setRows(next)
  }
  function signal(kind: Sound) {
    setFlash(kind)
    window.setTimeout(() => setFlash(''), 700)
    playSound(kind)
  }
  async function getWorker() {
    const { createWorker, PSM } = await import('tesseract.js')
    const worker = await createWorker('eng')
    try { await worker.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE }) }
    catch (error) { releaseWorker(worker); throw error }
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
      const reading: Reading = { dealerCode: dealer.value, partNo: part.value, ocrText: `box: ${dealer.raw}\nbox: ${part.raw}`, conflict: dealer.conflict || part.conflict, fast: dealer.fast === true && part.fast === true }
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
  // Continuous scan: find label -> OCR Dealer + Part No. -> ask if already scanned in this trip -> save.
  async function runLoop(id: number) {
    const active = () => id === loopId.current
    const sleep = (ms: number) => new Promise(resolve => window.setTimeout(resolve, ms))
    let armed = true, emptyFrames = 0, lastKey = '', lastSeenAt = 0
    // A reading is saved only when two consecutive frames agree: a one-off OCR misread is not saved.
    let pendingKey = ''
    let plasticArmed = true, plasticLast = '', plasticPrevious = ''
    let plasticEmpty = 0, plasticPass = 0, plasticFrameTime = -1
    let starting = false
    let startupError = ''
    setStatus('เล็งฉลากให้อยู่ในกรอบ')
    let exitGeneration = 0
    let appliedMode = modeEpoch.current
    let appliedReset = resetEpoch.current
    const monitorVideo = videoRef.current, monitorGuide = guideRef.current
    const stopExitMonitor = monitorVideo && monitorGuide
      ? startLabelExitMonitor(monitorVideo, monitorGuide, active, () => appliedMode === modeEpoch.current && scanModeRef.current === 'parts' && !armed && !focusBusy.current && appliedReset === resetEpoch.current, () => {
          armed = true; emptyFrames = 0; pendingKey = ''; exitGeneration++
        }) : () => undefined
    try {
    while (active()) {
      await sleep(50)
      const video = videoRef.current, guide = guideRef.current
      if (!active() || !video || !guide || video.readyState < 2) continue
        if (appliedMode !== modeEpoch.current) {
          appliedMode = modeEpoch.current
          pendingKey = ''; emptyFrames = 0
          plasticPrevious = ''; plasticEmpty = 0; plasticPass = 0; plasticFrameTime = -1
          // Mode changes must not unlock the last accepted parts label.
        }
        if (focusBusy.current) continue
        if (startupError) {
          setStatus(startupError)
          stopCamera()
          return
        }
        const worker = workerRef.current
        if (!worker) {
          if (!starting) {
            starting = true
            setStatus('กำลังโหลดตัวอ่าน…')
            void loadScannerWorker(getWorker, releaseWorker).then((next: Worker) => {
              if (!active()) { releaseWorker(next); return }
              workerRef.current = next
              setStatus('เล็งฉลากให้อยู่ในกรอบ')
            }, (error: unknown) => {
              if (!active()) return
              console.warn('[SCANEX] OCR startup failed', error)
              startupError = error instanceof Error && error.message === 'ocr-startup-timeout'
                ? 'โหลดตัวอ่านเกิน 25 วินาที ตรวจเน็ตแล้วกดเริ่มสแกนใหม่'
                : 'โหลดตัวอ่านไม่สำเร็จ ตรวจเน็ตแล้วกดเริ่มสแกนใหม่'
            })
          }
          continue
        }
        if (appliedReset !== resetEpoch.current) {
          appliedReset = resetEpoch.current
          pendingKey = ''; emptyFrames = 0; exitGeneration++
          // Explicit operator request: re-arm once, then resume normal duplicate lock.
          if (scanModeRef.current === 'plastic') { plasticArmed = true; plasticPrevious = ''; plasticEmpty = 0; plasticPass = 0; plasticFrameTime = -1 }
            else { armed = true; lastSeenAt = 0 }
        }
        if (scanModeRef.current === 'plastic') {
          const mode = modeEpoch.current, reset = resetEpoch.current
          const scanRoute = routeRef.current
          const currentPlastic = () => active() && scanModeRef.current === 'plastic' && modeEpoch.current === mode && resetEpoch.current === reset && routeRef.current === scanRoute && bangkokDate() === tripDate
          if (!scanRoute || !currentPlastic() || video.currentTime === plasticFrameTime) continue
          plasticFrameTime = video.currentTime
          try {
            const labels = findPhotoLabels(cropLabel(video, guide))
            plasticEmpty = plasticLabelExitFrames(plasticEmpty, labels.length > 0)
            if (!labels.length) {
              plasticPrevious = ''; plasticPass = 0
              if (plasticEmpty >= 3) plasticArmed = true
              setStatus(plasticArmed ? 'เล็งฉลากให้อยู่ในกรอบ' : 'เลื่อนไปฉลากถัดไป')
              continue
            }
            // One OCR invocation per fresh frame. Try raw crops first, then contrast
            // variants on later frames, without blocking on multiple OCR calls.
            const choices = labels.length * plasticDealerBounds.length
            const index = plasticPass % (choices * 2)
            const slot = index % choices
            const label = labels[slot % labels.length]
            const bounds = plasticDealerBounds[Math.floor(slot / labels.length)]
            const raw = stickerRegion(label, bounds, 348)
            const image = index >= choices ? contrastVariant(raw) ?? raw : raw
            setStatus(plasticArmed ? 'กำลังอ่าน…' : 'เลื่อนไปฉลากถัดไป')
            const { data } = await worker.recognize(image)
            if (!currentPlastic()) continue
            const code = parsePlasticDealer(data.text)
            if (!code || !Number.isFinite(data.confidence) || data.confidence < ocrRetryThreshold) {
              plasticPrevious = ''; plasticPass = (index + 1) % (choices * 2)
              continue
            }
            // Keep the successful crop for confirmation, but reset after saving.
            plasticPass = index
            if (!plasticArmed && code === plasticLast) { plasticPrevious = ''; continue }
            if ((!plasticArmed || data.confidence < 90) && plasticPrevious !== code) {
              plasticPrevious = code
              setStatus('กำลังยืนยัน…')
              continue
            }
            plasticPrevious = ''
            const row: TestRow = { id: crypto.randomUUID(), dealerCode: code, partNo: 'PLASTIC-CASE', scannedAt: new Date().toISOString(), synced: false, route: scanRoute }
            try { saveRows([...rowsRef.current, row]) } catch { setStatus('บันทึกในเครื่องไม่ได้'); signal('err'); continue }
            plasticArmed = false; plasticLast = code; plasticEmpty = 0; plasticPass = 0
            setPlasticReceipt({ id: row.id, dealerCode: row.dealerCode, partNo: row.partNo })
            signal('ok'); setStatus('เลื่อนไปฉลากถัดไป')
          } catch {
            if (currentPlastic()) {
              plasticPrevious = ''; plasticEmpty = 0
              setStatus('เล็งฉลากให้อยู่ในกรอบ')
            }
          }
          continue
        }
        const capturedReset = resetEpoch.current
        const capturedGeneration = exitGeneration
        const capturedMode = modeEpoch.current
        const currentRead = () => active() && capturedReset === resetEpoch.current && capturedMode === modeEpoch.current
      let labels: HTMLCanvasElement[] = []
      let anchors: AnchorRead[] = []
      let frame: HTMLCanvasElement | null = null
      try { frame = cropLabel(video, guide); anchors = findAnchorRegions(frame); if (!anchors.length) labels = findPhotoLabels(frame) } catch { pendingKey = ''; emptyFrames = 0; continue }
      if (!labels.length && !anchors.length) {
        pendingKey = ''
        // Require three consecutive empty frames before rearming.
        if (++emptyFrames >= 3) armed = true
        setStatus(armed ? 'เล็งฉลากให้อยู่ในกรอบ' : 'เลื่อนไปฉลากถัดไป')
        continue
      }
      emptyFrames = 0
      if (!armed && Date.now() - lastSeenAt < 50) continue
      setStatus('กำลังอ่าน…')
      // Main: Dealer box anchor. Check: fixed label boxes. If both read a field, values must match.
      let byBox: { reading: Reading; anchor: AnchorRead } | null = null
      let byLabel: { reading: Reading; label: HTMLCanvasElement } | null = null
      try {
        if (anchors.length) byBox = await readAnchors(worker, anchors, currentRead)
        const box = byBox?.reading
        const boxComplete = Boolean(box && !box.conflict && box.dealerCode && box.partNo)
        // V22: only a unique anchor with two high-confidence exact first reads qualifies.
    if (currentRead() && !box?.conflict && !(anchors.length === 1 && boxComplete && box?.fast)) {
          if (anchors.length && frame) labels = findPhotoLabels(frame)
          // Box read complete: one quick cross-check with fixed boxes. Otherwise: full label-edge read.
          if (labels.length) byLabel = await readLabels(worker, boxComplete ? labels.slice(0, 1) : labels, currentRead, !boxComplete)
        }
      } catch { byBox = null; byLabel = null }
      if (!active()) return
      if (capturedGeneration !== exitGeneration || !currentRead()) continue
      const a = byBox?.reading, b = byLabel?.reading
      const disagree = (x?: string, y?: string) => Boolean(x && y && x !== y)
      const reading: Reading | null = a || b ? {
        dealerCode: a?.dealerCode || b?.dealerCode || '',
        partNo: a?.partNo || b?.partNo || '',
        ocrText: [a?.ocrText, b?.ocrText].filter(Boolean).join('\n'),
        conflict: Boolean(a?.conflict || b?.conflict || disagree(a?.dealerCode, b?.dealerCode) || disagree(a?.partNo, b?.partNo)),
      } : null
      // Both methods read the same values in this frame: confirmed now, no need to wait for a second frame.
      const confirmed = Boolean(reading && !reading.conflict && a && a.dealerCode && a.partNo && ((anchors.length === 1 && a.fast && !b) || (b && a.dealerCode === b.dealerCode && a.partNo === b.partNo)))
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
      if (key === lastKey && (!armed || Date.now() - lastSeenAt < sameLabelHoldMs)) { if (!armed) lastSeenAt = Date.now(); continue }
      const scanRoute = routeRef.current
      const already = rowsRef.current.filter(row => row.route === scanRoute && bangkokDate(row.scannedAt) === tripDate &&
        row.dealerCode === reading.dealerCode && row.partNo === reading.partNo).length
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
      setStatus(`บันทึกแล้ว ${row.dealerCode} | ${row.partNo}`)
      signal('ok')
    }
    } finally { stopExitMonitor() }
  }
  async function startCamera() {
    if (streamRef.current || !route || locked || busy) return
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) { setStatus('ต้องเปิดผ่าน HTTPS'); return }
    // Unlock sounds during this tap.
    unlockSounds()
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
  async function resetAndRefocus() {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track || focusBusy.current || repeatAnswer.current) return
    const id = loopId.current
    focusBusy.current = true; setRefocusing(true)
    resetEpoch.current++
    setFlash(''); setStatus('กำลังโฟกัสใหม่…')
    try {
      const caps = track.getCapabilities?.() as (MediaTrackCapabilities & { focusMode?: string[] }) | undefined
      const modes = caps?.focusMode ?? []
      if (modes.includes('single-shot')) {
        try { await track.applyConstraints({ ...track.getConstraints(), advanced: [{ focusMode: 'single-shot' }] } as unknown as MediaTrackConstraints) } catch { /* device may refuse */ }
        await new Promise(resolve => window.setTimeout(resolve, 250))
      }
      if (id === loopId.current && modes.includes('continuous')) {
        await track.applyConstraints({ ...track.getConstraints(), advanced: [{ focusMode: 'continuous' }] } as unknown as MediaTrackConstraints)
      }
    } catch { /* keep scanning on devices without focus control */ }
    finally {
      focusBusy.current = false; setRefocusing(false)
      if (id === loopId.current) setStatus('เล็งฉลากให้อยู่ในกรอบ')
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
  async function clearRows(confirmed=false) {
    if (deleteBusy.current || syncBusy.current || busy || locked || !tripRows.length || tripRows.some(r=>r.locked)) return
    if (tripRows.length > 1500) { setMessage('ล้างได้ครั้งละไม่เกิน 1500 ชิ้น'); return }
    if (!confirmed) { stopCamera(); setDeletePrompt({text:`ล้างรายการทั้งหมด ${tripRows.length} ชิ้นในเครื่องนี้?`}); return }
    stopCamera()
    const ids = new Set(rowsRef.current.filter(isThisTrip).map(r=>r.id))
    deleteBusy.current = true
    setDeleting(true)
    setMessage('')
    try {
      const response = await fetch(`${apiBase}/api/loading-clear`, {
        method:'POST', headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},
        body:JSON.stringify({scanIds:[...ids],route,date:tripDate}),signal:AbortSignal.timeout(90000),
      })
      const data = await response.json().catch(()=>({}))
      if(response.status===401){onSessionExpired();return}
      if(!response.ok || data.ok!==true){setMessage('ล้างไม่สำเร็จ กรุณาลองใหม่');return}
      saveRows(rowsRef.current.filter(r=>!ids.has(r.id)))
      setStatus('')
    } catch {setMessage('ยังยืนยันการล้างไม่ได้ กรุณาลองใหม่')}
    finally {deleteBusy.current=false;setDeleting(false)}
  }
  async function deleteRow(row: TestRow,confirmed=false) {
    if (deleteBusy.current || syncBusy.current || busy || locked || row.locked || !isThisTrip(row)) return
    if (!confirmed) { stopCamera(); setDeletePrompt({text:`ยืนยันลบรายการ ${row.partNo}?`,row}); return }
    stopCamera()
    deleteBusy.current = true
    setDeleting(true)
    setMessage('')
    try {
      const response = await fetch(`${apiBase}/api/loading-delete`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ scanId: row.id, route, date: tripDate }), signal: AbortSignal.timeout(90000),
      })
      const data = await response.json().catch(() => ({}))
      if (response.status === 401) { onSessionExpired(); return }
      if (!response.ok || data.ok !== true) { setMessage(response.status === 409 ? 'เที่ยวนี้ถูกล็อกแล้ว' : 'ลบไม่สำเร็จ กรุณาลองใหม่'); return }
      saveRows(rowsRef.current.filter(r => r.id !== row.id))
      setMessage('')
    } catch { setMessage('ยังยืนยันการลบไม่ได้ กรุณาลองใหม่') }
    finally { deleteBusy.current = false; setDeleting(false) }
  }
  // Send one batch (max 100) of unsent rows.
  async function syncBatch(): Promise<SyncResult> {
    const batch = rowsRef.current.filter(row => !row.synced).slice(0, 100)
    if (!batch.length) return { ok: true, sent: 0, locked: 0, message: '' }
    let response: Response
    try {
      response = await fetch(`${apiBase}/api/loading-ocr-sync`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ rows: batch.map(({ id, partNo, dealerCode, scannedAt, route, stickerNo }) => ({ id, partNo, dealerCode, scannedAt, route: route ?? '', stickerNo: stickerNo ?? '' })) }),
        signal: AbortSignal.timeout(90000),
      })
    } catch {
      return { ok: false, sent: 0, locked: 0, message: 'เชื่อมต่อไม่ได้ ตรวจอินเทอร์เน็ตแล้วลองใหม่' }
    }
    const data: { acceptedIds?: unknown; lockedIds?: unknown; error?: unknown; detail?: unknown } = await response.json().catch(() => ({}))
    if (response.status === 401) return { ok: false, sent: 0, locked: 0, expired: true, message: 'เซสชันหมดอายุ รายการยังอยู่ในเครื่อง กรุณาเข้าสู่ระบบใหม่' }
    if (!response.ok) {
      const code = typeof data.detail === 'string' && data.detail ? data.detail : typeof data.error === 'string' ? data.error : ''
      if (response.status === 409) return { ok: false, sent: 0, locked: 0, message: 'ข้อมูลไม่ตรงกัน กรุณาแจ้งหัวหน้า' }
      return { ok: false, sent: 0, locked: 0, message: syncErrors[code.split(':')[0]] ?? 'ส่งไม่สำเร็จ ลองใหม่อีกครั้ง' }
    }
    if (!Array.isArray(data.acceptedIds)) return { ok: false, sent: 0, locked: 0, message: 'ส่งไม่สำเร็จ ลองใหม่อีกครั้ง' }
    const ids = new Set(data.acceptedIds)
    const lockedIds = new Set(Array.isArray(data.lockedIds) ? data.lockedIds : [])
    saveRows(rowsRef.current.map(row => ids.has(row.id) ? { ...row, synced: true, locked: undefined } : lockedIds.has(row.id) ? { ...row, locked: true } : row))
    return { ok: true, sent: batch.filter(row => ids.has(row.id)).length, locked: lockedIds.size, message: '' }
  }
  // Send everything pending, batch by batch, until nothing more can be sent.
  async function syncAll(): Promise<SyncResult> {
    if (!apiBase) return { ok: false, sent: 0, locked: 0, message: 'ระบบยังไม่พร้อม กรุณาแจ้งหัวหน้า' }
    if (syncBusy.current) return { ok: false, sent: 0, locked: 0, message: 'กำลังส่งอยู่' }
    syncBusy.current = true
    let sent = 0, lockedCount = 0
    try {
      for (let round = 0; round < 30; round++) {
        const result = await syncBatch()
        if (!result.ok) return { ...result, sent }
        sent += result.sent
        lockedCount = result.locked
        if (!result.sent) break
      }
      return { ok: true, sent, locked: lockedCount, message: '' }
    } finally { syncBusy.current = false }
  }
  // ยืนยันขึ้นอะไหล่ครบ: send pending rows, show the sheet's count per dealer, then lock the trip.
  async function startConfirm() {
    if (busy || locked || deleteBusy.current) return
    stopCamera()
    setMessage('')
    setStage('syncing')
    const synced = await syncAll()
    if (synced.expired) { setStage('idle'); onSessionExpired(); return }
    if (!synced.ok) { setStage('idle'); setMessage(synced.message); return }
    const left = rowsRef.current.filter(row => isThisTrip(row) && !row.synced).length
    if (left) { setStage('idle'); setMessage(`ยังส่งข้อมูลไม่ครบ ${left} รายการ${synced.locked ? ' (เที่ยวถูกล็อกแล้ว)' : ''}`); return }
    const result = await fetchTrip(token, route, tripDate)
    if (result.status === 401) { setStage('idle'); onSessionExpired(); return }
    if (!result.trip) { setStage('idle'); setMessage(tripErrors[result.error] ?? 'โหลดข้อมูลเที่ยวไม่สำเร็จ'); return }
    setTrip(result.trip)
    if (result.trip.status === 'CONFIRMED') { setStage('idle'); return }
    if (!result.trip.items.length) { setStage('idle'); setMessage(tripErrors.trip_empty); return }
    setReview(result.trip.items)
    setStage('review')
  }
  async function finishConfirm() {
    if (stage !== 'review' || !review) return
    setStage('saving')
    const result = await confirmTrip(token, route, tripDate, review.length)
    if (result.status === 401) { setStage('idle'); setReview(null); onSessionExpired(); return }
    if (result.error === 'trip_changed' && result.trip) {
      // Another phone added items: show the new numbers and ask again.
      setReview(result.trip.items)
      setMessage(tripErrors.trip_changed)
      setStage('review')
      return
    }
    if (result.error || !result.trip) { setStage('idle'); setReview(null); setMessage(tripErrors[result.error] ?? 'ยืนยันไม่สำเร็จ ลองใหม่อีกครั้ง'); return }
    setTrip(result.trip)
    setReview(null)
    setStage('idle')
    setMessage('')
    signal('ok')
  }
  const flashStyle = flash === 'ok'
    ? { background: 'rgba(22,163,74,.55)', color: '#fff' }
    : flash === 'dup'
      ? { background: 'rgba(234,138,22,.55)', color: '#fff' }
      : flash === 'err'
        ? { background: 'rgba(220,38,38,.55)', color: '#fff' }
        : { background: 'rgba(0,0,0,0)', color: 'transparent' }
  const reviewGroups = review ? groupByDealer(review) : []
  // Confirmed trip: show the sheet (all phones), not only this phone's rows.
  const sheetGroups = locked && trip ? groupByDealer(trip.items) : []
  const shownCount = locked && trip ? trip.items.length : tripRows.length
  const shownDealers = locked ? sheetGroups.length : groups.length
  // Confirmed trip: only a big "ยืนยันแล้ว" in the middle of the screen.
  if (locked) {
    return (
      <main className="scanex-loading scanex-load scanex-loading-work" lang="th">
        <div className="scanex-load__top">
          <header className="scanex-load__bar">
            <button data-scanex-back="true" aria-label="กลับ" type="button" className="scanex-load__back scanex-back-icon" onClick={onBack}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
            <h1>สแกนขึ้นอะไหล่</h1>
            <span className="scanex-chip">{route} · {thaiDate(tripDate)}</span>
          </header>
        </div>
        <section role="status" aria-live="polite" style={{ flex: 1, display: 'grid', placeContent: 'center', justifyItems: 'center', gap: 14, textAlign: 'center' }}>
          <span aria-hidden="true" style={{ display: 'grid', placeItems: 'center', width: 'min(52vw, 220px)', aspectRatio: '1', borderRadius: '50%', background: 'rgba(34, 197, 94, .16)', border: '6px solid #22c55e', color: '#22c55e', fontSize: 'min(34vw, 140px)', fontWeight: 900, lineHeight: 1 }}>✓</span>
          <strong style={{ color: '#4ade80', fontSize: 'clamp(2rem, 10vw, 3rem)', lineHeight: 1.2 }}>ยืนยันแล้ว</strong>
          {trip && <span style={{ fontSize: '1.05rem', fontWeight: 700 }}>ขึ้นรถทั้งหมด {trip.items.length} ชิ้น · {new Set(trip.items.map(i => i.dealerCode)).size} ร้าน</span>}
        </section>
        {/* V26.1: go straight to the delivery menu of the same Route. */}
        <footer className="scanex-load__foot" style={{ display: 'grid', gap: 10 }}>
          {onNext && <button type="button" className="scanex-load__confirm" style={{ minHeight: 58, fontSize: '1.1rem' }} onClick={onNext}>🚚 ถัดไป: สแกนส่งอะไหล่ ›</button>}
          <button type="button" className="scanex-load__ghost" onClick={onBack}>กลับหน้าหลัก</button>
        </footer>
      </main>
    )
  }
  return (
    <main className="scanex-loading scanex-load scanex-loading-work" lang="th">
      {/* Pinned top: back, title, Route + date, camera, status and scan buttons. */}
      <div className="scanex-load__top">
        <header className="scanex-load__bar">
          <button data-scanex-back="true" aria-label="กลับ" type="button" className="scanex-load__back scanex-back-icon" disabled={deleting} onClick={() => { stopCamera(); onBack() }}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg></button>
          <h1>สแกนขึ้นอะไหล่</h1>
          <span className="scanex-chip">{route} · {thaiDate(tripDate)}</span>
        </header>
        {locked
          ? <p className="scanex-load__locked" role="status">✓ ยืนยันแล้ว{trip?.confirmedBy ? ` · ${trip.confirmedBy}` : ''}{trip?.confirmedAt ? ` · ${thaiTime(trip.confirmedAt)}` : ''}<br /><small>แก้ไขได้เมื่อหัวหน้าปลดล็อก</small></p>
          : <>
            <div className="scanex-camera-mode" hidden={!scanning}>
              <div className="scanex-loading__stage scanex-camera-mode__stage">
                <video ref={videoRef} autoPlay muted playsInline aria-label="กล้อง" />
                <div ref={guideRef} className="scanex-loading__guide" style={{ top: '50%', bottom: 'auto', aspectRatio: '2 / 1', transform: 'translateY(-50%)', boxSizing: 'border-box', borderColor: flash === 'ok' ? '#22c55e' : flash === 'dup' ? '#f59e0b' : undefined }} aria-hidden="true" />
                <div aria-hidden="true" style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', fontSize: '3.5rem', fontWeight: 800, transition: 'background .15s', pointerEvents: 'none', ...flashStyle }}>{flash === 'dup' ? 'ซ้ำ?' : flash === 'err' ? '✕' : '✓'}</div>
                {scanning && <div className="scanex-camera-mode__overlay"><ScanModeSelector value={scanMode} onChange={selectScanMode} disabled={busy || !!repeat || refocusing} /></div>}
              </div>
            </div>
            {(scanning || status) && <p className="scanex-load__status" role="status" aria-live="polite">{scanning && scanMode === 'plastic' && plasticReceipt
              ? <strong>บันทึกแล้ว {plasticReceipt.dealerCode} | {plasticReceipt.partNo} · +1 ลัง</strong>
              : status}</p>}


            {repeat && <div role="alertdialog" aria-labelledby="scanex-repeat" className="scanex-load__repeat">
              <p id="scanex-repeat">พบอะไหล่ซ้ำ<br />{repeat.dealerCode} | {repeat.partNo}<br />
                <span>สแกนไปแล้ว {repeat.count} ชิ้นในเที่ยวนี้</span></p>
              <div className="scanex-load__row">
                <button type="button" onClick={() => answerRepeat(true)}>นับเพิ่ม</button>
                <button type="button" className="scanex-load__danger" onClick={() => answerRepeat(false)}>ไม่นับ</button>
              </div>
            </div>}
            {scanning
              ? <div className="scanex-load__row" style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 3fr) minmax(0, 1fr)', gap: 4 }}>
                  <button type="button" style={{ width: '100%', minWidth: 0, minHeight: 48, padding: 0, fontSize: 'clamp(10px, 3vw, 14px)', whiteSpace: 'nowrap', background: '#b91c1c', color: '#fff' }} onClick={stopCamera}>หยุดสแกน</button>
                  <button type="button" style={{ width: '100%', minWidth: 0, minHeight: 48, padding: 0, background: '#0284c7', color: '#fff' }} disabled={refocusing || !!repeat} onClick={() => void resetAndRefocus()}>{refocusing ? 'กำลังโฟกัส…' : 'ตรวจจับ'}</button>
                  {<button disabled={!torchAvailable} type="button" style={{ width: '100%', minWidth: 0, minHeight: 48, padding: 0, background: '#facc15', color: '#111827', fontSize: 'clamp(10px, 3vw, 14px)', whiteSpace: 'nowrap' }} aria-pressed={torchOn} onClick={() => void toggleTorch()}>{torchOn ? 'ปิดไฟ' : 'เปิดไฟ'}</button>}
                </div>
              : <button type="button" disabled={busy} onClick={() => void startCamera()} style={startStyle}>
                  <CameraIcon />
                  <span style={{ fontSize: '1.2rem' }}>เริ่มสแกน</span>
                  <small style={{ margin: 0, color: '#0b3a52', fontWeight: 600 }}>เล็งฉลากให้อยู่ในกรอบ</small>
                </button>}
          </>}
      </div>
      {/* Scrolling middle: summary and this trip's items grouped by dealer. */}
      <section className="scanex-load__body" aria-label="รายการของเที่ยวนี้">
        <div className="scanex-load__sum" aria-live="polite">
          <div><b>{shownCount}</b><span>ชิ้นที่ขึ้น</span></div>
          <div><b>{shownDealers}</b><span>ร้าน</span></div>
          <div className={tripPending ? 'is-wait' : ''}><b>{tripPending}</b><span>รอส่งข้อมูล</span></div>
        </div>
        <div className="scanex-load__listhead">
          <h2>รายการตามร้าน</h2>
            {tripRows.length > 0 && <button type="button" className="scanex-load__clear" disabled={busy || tripRows.some(r=>r.locked)} onClick={()=>void clearRows()}>ล้าง</button>}
        </div>
        {locked
          ? sheetGroups.map(group => <details key={group.dealerCode} className="scanex-group scanex-dg">
            <summary>
              <span className="scanex-dg__head"><span className="scanex-dg__code">{group.dealerCode}</span></span>
              <span className="scanex-dg__qty">{group.items.length} ชิ้น</span>
            </summary>
            <ul>
              {countParts(group.items).map(part => <li key={part.partNo}>
                <span className="scanex-group__part scanex-dg__part">{part.partNo}</span>
                <span className="scanex-group__count scanex-dg__count">×{part.count}</span>
              </li>)}
            </ul>
          </details>)
          : <>
            {!tripRows.length && <p className="scanex-load__empty">ยังไม่มีรายการ</p>}
            {groups.map(group => <details key={group.dealerCode} className="scanex-group scanex-dg" open>
              <summary>
                <span className="scanex-dg__head"><span className="scanex-dg__code">{group.dealerCode}</span></span>
                <span className="scanex-dg__qty">{group.items.length} ชิ้น</span>
              </summary>
              <ul>
                {[...group.items].reverse().map(row => <li key={row.id}>
                  <span className="scanex-group__part scanex-dg__part">{row.partNo}</span>
                  <span className="scanex-group__time">{thaiTime(row.scannedAt)}</span>
                  <span className={row.synced ? 'scanex-tag is-ok' : row.locked ? 'scanex-tag is-bad' : 'scanex-tag is-wait'}>{row.synced ? 'ส่งแล้ว' : row.locked ? 'ถูกล็อก' : 'รอส่ง'}</span>
                  <button type="button" className="scanex-load__delete" disabled={busy || row.locked} aria-label={`ลบ ${row.partNo}`} onClick={() => void deleteRow(row)}>×</button>
                </li>)}
              </ul>
            </details>)}
          </>}
        {otherPending > 0 && <p className="scanex-load__note">รอส่งจาก Route/วันอื่น {otherPending} รายการ</p>}
      </section>
      {/* Pinned bottom: confirm (hidden once the trip is confirmed). */}
      {(!locked || message) && <footer className="scanex-load__foot">
        {message && <p className="scanex-load__msg" role="alert">{message}</p>}
        {!locked && <button type="button" className="scanex-load__confirm" disabled={busy || (!tripRows.length && !pending)} onClick={() => void startConfirm()}>
          {stage === 'syncing' ? 'กำลังส่งข้อมูล…' : stage === 'saving' ? 'กำลังยืนยัน…' : 'ยืนยันขึ้นอะไหล่ครบ'}</button>}
      </footer>}
      {deletePrompt && <div className="scanex-modal" role="dialog" aria-modal="true" style={{background:'#0a1424'}}><div style={{background:'#172b43',color:'#fff',padding:20,borderRadius:16,width:'min(100%,420px)'}}><h2>{deletePrompt.text}</h2><div className="scanex-load__row"><button type="button" style={backButtonStyle} onClick={()=>setDeletePrompt(null)}>ยกเลิก</button><button type="button" style={{background:'#b91c1c',color:'#fff',minHeight:44}} onClick={()=>{const prompt=deletePrompt;setDeletePrompt(null);if(prompt.row)void deleteRow(prompt.row,true);else void clearRows(true)}}>ยืนยัน</button></div></div></div>}
      {(stage === 'review' || stage === 'saving') && review && <div className="scanex-modal" role="dialog" aria-modal="true" aria-labelledby="scanex-confirm-title" style={{ background: '#0a1424' }}>
        <div style={{ display: 'grid', justifyItems: 'center', gap: 10, width: 'min(100%, 420px)', textAlign: 'center' }}>
          <strong id="scanex-confirm-title" style={{ fontSize: 'clamp(1.6rem, 8vw, 2.2rem)' }}>ยืนยันขึ้นอะไหล่ครบ?</strong>
          <span style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'center', gap: 10, lineHeight: 1.1 }}>
            <span style={{ color: '#75e6ff', fontSize: 'clamp(3.5rem, 20vw, 5rem)', fontWeight: 900 }}>{review.length}</span>
            <span style={{ fontSize: 'clamp(1.5rem, 7vw, 2rem)', fontWeight: 800 }}>ชิ้น</span>
          </span>
          <span style={{ fontSize: '1.3rem', fontWeight: 700 }}>{reviewGroups.length} ร้าน</span>
          {message && <p className="scanex-load__msg">{message}</p>}
          <div className="scanex-load__row" style={{ width: '100%', marginTop: 16 }}>
            <button type="button" className="scanex-load__ghost" style={backButtonStyle} disabled={stage === 'saving'} onClick={() => { setReview(null); setStage('idle'); setMessage('') }}>กลับไปตรวจ</button>
            <button type="button" className="scanex-load__confirm" disabled={stage === 'saving'} onClick={() => void finishConfirm()}>{stage === 'saving' ? 'กำลังยืนยัน…' : 'ยืนยัน'}</button>
          </div>
        </div>
      </div>}
    </main>
  )
}
