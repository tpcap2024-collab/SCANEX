import { useEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react'

// V27.4: lightweight tile map (no extra npm package). Satellite / street tiles from Esri,
// geofence circle + check-in points drawn on top. Drag to pan, +/− to zoom, tap to move the centre (pick mode).
export type MapPoint = { lat: number; lng: number; method: string }
type Props = {
  lat: number | null; lng: number | null; radius: number; points: MapPoint[]
  fallback: { lat: number; lng: number }
  onPick: (lat: number, lng: number) => void
}
const TILE = 256, HEIGHT = 320, MIN_Z = 3, MAX_Z = 19
const LAYERS = {
  sat: { label: 'ดาวเทียม', url: (z: number, x: number, y: number) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}` },
  road: { label: 'แผนที่', url: (z: number, x: number, y: number) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/${z}/${y}/${x}` },
}
const LABELS = (z: number, x: number, y: number) => `https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/${z}/${y}/${x}`

const world = (z: number) => TILE * 2 ** z
function toPx(lat: number, lng: number, z: number) {
  const s = Math.sin(Math.max(-85, Math.min(85, lat)) * Math.PI / 180)
  return { x: (lng + 180) / 360 * world(z), y: (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * world(z) }
}
function toLatLng(x: number, y: number, z: number) {
  const n = Math.PI - 2 * Math.PI * y / world(z)
  return { lat: 180 / Math.PI * Math.atan(Math.sinh(n)), lng: x / world(z) * 360 - 180 }
}
const mpp = (lat: number, z: number) => 156543.03392 * Math.cos(lat * Math.PI / 180) / 2 ** z
function fitZoom(lat: number, radius: number, width: number) {
  for (let z = MAX_Z; z >= MIN_Z; z--) if (radius / mpp(lat, z) <= Math.min(width, HEIGHT) * 0.36) return z
  return MIN_Z
}

export default function GeofenceMap({ lat, lng, radius, points, fallback, onPick }: Props) {
  const box = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(320)
  const [layer, setLayer] = useState<'sat' | 'road'>('sat')
  const [labels, setLabels] = useState(true)
  const [pick, setPick] = useState(lat === null)
  const has = lat !== null && lng !== null
  const home = has ? { lat: lat!, lng: lng! } : fallback
  const [view, setView] = useState(() => ({ ...home, z: has ? fitZoom(home.lat, radius, 320) : 16 }))
  const drag = useRef<{ id: number; x: number; y: number; cx: number; cy: number; moved: boolean } | null>(null)

  useEffect(() => {
    const el = box.current; if (!el) return
    const ro = new ResizeObserver(e => setWidth(Math.max(200, Math.round(e[0].contentRect.width))))
    ro.observe(el); return () => ro.disconnect()
  }, [])
  // No centre yet: follow the fallback (QR suggestion / last check-in) once it loads.
  useEffect(() => { if (!has) setView(v => ({ ...v, lat: fallback.lat, lng: fallback.lng })) }, [fallback.lat, fallback.lng]) // eslint-disable-line react-hooks/exhaustive-deps
  // Re-centre when the geofence centre or radius changes (typed, GPS, suggestion, tap).
  useEffect(() => { if (has) setView({ lat: lat!, lng: lng!, z: fitZoom(lat!, radius, width) }) }, [lat, lng, radius]) // eslint-disable-line react-hooks/exhaustive-deps

  const z = view.z, c = toPx(view.lat, view.lng, z)
  const left = c.x - width / 2, top = c.y - HEIGHT / 2
  const n = 2 ** z
  const tiles: { key: string; x: number; y: number; tx: number; ty: number }[] = []
  for (let ty = Math.floor(top / TILE); ty <= Math.floor((top + HEIGHT) / TILE); ty++) {
    if (ty < 0 || ty >= n) continue
    for (let tx = Math.floor(left / TILE); tx <= Math.floor((left + width) / TILE); tx++) {
      tiles.push({ key: `${z}/${tx}/${ty}`, x: tx * TILE - left, y: ty * TILE - top, tx: ((tx % n) + n) % n, ty })
    }
  }
  const at = (la: number, ln: number) => { const p = toPx(la, ln, z); return { x: p.x - left, y: p.y - top } }
  const centre = has ? at(lat!, lng!) : null
  const rpx = has ? radius / mpp(lat!, z) : 0
  const zoom = (d: number) => setView(v => ({ ...v, z: Math.max(MIN_Z, Math.min(MAX_Z, v.z + d)) }))

  function down(e: RPointerEvent<HTMLDivElement>) {
    if ((e.target as HTMLElement).closest('button')) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, cx: c.x, cy: c.y, moved: false }
  }
  function move(e: RPointerEvent<HTMLDivElement>) {
    const d = drag.current; if (!d || d.id !== e.pointerId) return
    const dx = e.clientX - d.x, dy = e.clientY - d.y
    if (!d.moved && Math.hypot(dx, dy) < 6) return
    d.moved = true
    const p = toLatLng(d.cx - dx, d.cy - dy, z)
    setView(v => ({ ...v, lat: p.lat, lng: p.lng }))
  }
  function up(e: RPointerEvent<HTMLDivElement>) {
    const d = drag.current; drag.current = null
    if (!d || d.moved || !pick) return
    const r = e.currentTarget.getBoundingClientRect()
    const p = toLatLng(left + e.clientX - r.left, top + e.clientY - r.top, z)
    onPick(Math.round(p.lat * 1e6) / 1e6, Math.round(p.lng * 1e6) / 1e6)
  }

  return <div className="sx-map">
    <div className="sx-map__tools">
      <div className="sx-map__seg" role="group" aria-label="ชนิดแผนที่">
        {(['sat', 'road'] as const).map(k => <button key={k} type="button" aria-pressed={layer === k} className={layer === k ? 'is-on' : ''} onClick={() => setLayer(k)}>{LAYERS[k].label}</button>)}
      </div>
      {layer === 'sat' && <button type="button" className={`sx-map__chip${labels ? ' is-on' : ''}`} aria-pressed={labels} onClick={() => setLabels(v => !v)}>ชื่อสถานที่</button>}
      <button type="button" className={`sx-map__chip${pick ? ' is-pick' : ''}`} aria-pressed={pick} onClick={() => setPick(v => !v)}>{pick ? 'แตะเพื่อวางจุด' : 'ย้ายจุด'}</button>
    </div>
    <div ref={box} className={`sx-map__view${pick ? ' is-pick' : ''}`} style={{ height: HEIGHT }}
      onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => { drag.current = null }}>
      {tiles.map(t => <img key={`${layer}${t.key}`} src={LAYERS[layer].url(z, t.tx, t.ty)} alt="" draggable={false} style={{ left: t.x, top: t.y }} />)}
      {layer === 'sat' && labels && tiles.map(t => <img key={`l${t.key}`} src={LABELS(z, t.tx, t.ty)} alt="" draggable={false} style={{ left: t.x, top: t.y }} />)}
      <svg width={width} height={HEIGHT} aria-hidden="true">
        {centre && <>
          <circle cx={centre.x} cy={centre.y} r={Math.max(3, rpx)} className="sx-map__ring" />
          {points.map((p, i) => {
            const q = at(p.lat, p.lng)
            const inside = Math.hypot(q.x - centre.x, q.y - centre.y) * mpp(lat!, z) <= radius
            return p.method === 'QR'
              ? <rect key={i} x={q.x - 5} y={q.y - 5} width="10" height="10" className={inside ? 'is-in' : 'is-out'} />
              : <circle key={i} cx={q.x} cy={q.y} r="5.5" className={inside ? 'is-in' : 'is-out'} />
          })}
          <path d={`M${centre.x} ${centre.y}l-9 -22a10 10 0 1 1 18 0z`} className="sx-map__pin" />
          <circle cx={centre.x} cy={centre.y - 25} r="3.5" fill="#fff" />
        </>}
        {!centre && points.map((p, i) => { const q = at(p.lat, p.lng); return <circle key={i} cx={q.x} cy={q.y} r="5.5" className="is-out" /> })}
      </svg>
      <div className="sx-map__zoom">
        <button type="button" aria-label="ซูมเข้า" disabled={z >= MAX_Z} onClick={() => zoom(1)}>+</button>
        <button type="button" aria-label="ซูมออก" disabled={z <= MIN_Z} onClick={() => zoom(-1)}>−</button>
        <button type="button" aria-label="กลับไปที่จุดศูนย์กลาง" onClick={() => setView({ ...home, z: has ? fitZoom(home.lat, radius, width) : 16 })}>◎</button>
      </div>
      {pick && <span className="sx-map__hint">แตะตำแหน่งร้านบนแผนที่</span>}
      <small className="sx-map__credit">Tiles © Esri{layer === 'sat' ? ', Maxar, Earthstar Geographics' : ''}</small>
    </div>
  </div>
}
