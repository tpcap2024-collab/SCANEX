// Short tones as WAV data URIs: played through <audio>, which Android unlocks on the first tap.
// [frequency Hz, start s, length s, square wave]
type Tone = readonly [number, number, number, boolean]
function makeToneUri(tones: readonly Tone[]) {
  const rate = 22050
  const total = Math.max(...tones.map(([, start, len]) => start + len))
  const length = Math.round(rate * total)
  const bytes = new Uint8Array(44 + length).fill(128, 44)
  const view = new DataView(bytes.buffer)
  const text = (offset: number, value: string) => { for (let i = 0; i < value.length; i++) bytes[offset + i] = value.charCodeAt(i) }
  text(0, 'RIFF'); view.setUint32(4, 36 + length, true); text(8, 'WAVEfmt ')
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
  view.setUint32(24, rate, true); view.setUint32(28, rate, true); view.setUint16(32, 1, true); view.setUint16(34, 8, true)
  text(36, 'data'); view.setUint32(40, length, true)
  for (const [freq, start, len, square] of tones) {
    const from = Math.round(start * rate), count = Math.round(len * rate)
    for (let i = 0; i < count && from + i < length; i++) {
      const fade = Math.min(1, i / 200, (count - i) / 400)
      const wave = Math.sin(2 * Math.PI * freq * i / rate)
      bytes[44 + from + i] = 128 + Math.round((square ? 70 * Math.sign(wave) : 110 * wave) * fade)
    }
  }
  let binary = ''
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return `data:audio/wav;base64,${btoa(binary)}`
}

// ติ๊ด = saved · ติ๊ด ติ๊ด = check the screen (duplicate) · ปู๊ด = refused
const tones = {
  ok: [[1500, 0, 0.14, false]],
  dup: [[1500, 0, 0.11, false], [1500, 0.22, 0.11, false]],
  err: [[300, 0, 0.55, true]],
} as const satisfies Record<string, readonly Tone[]>
export type Sound = keyof typeof tones

let sounds: Record<Sound, HTMLAudioElement> | null = null

// Call inside a tap (e.g. the button that opens the camera) so Android allows sound later.
export function unlockSounds() {
  if (!sounds) sounds = { ok: new Audio(makeToneUri(tones.ok)), dup: new Audio(makeToneUri(tones.dup)), err: new Audio(makeToneUri(tones.err)) }
  for (const audio of Object.values(sounds)) {
    audio.volume = 0
    void audio.play().then(() => { audio.pause(); audio.currentTime = 0; audio.volume = 1 }).catch(() => { audio.volume = 1 })
  }
}

export function playSound(kind: Sound) {
  try { navigator.vibrate?.(kind === 'ok' ? 120 : kind === 'dup' ? [80, 80, 80] : 400) } catch { /* optional */ }
  const audio = sounds?.[kind]
  if (audio) { audio.currentTime = 0; void audio.play().catch(() => undefined) }
}
