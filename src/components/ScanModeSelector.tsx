import './ScanModeSelector.css'

export type ScanMode = 'parts' | 'plastic'

const choices = [
  { id: 'parts', label: 'อะไหล่', image: 'parts.webp' },
  { id: 'plastic', label: 'ลังพลาสติก', image: 'plastic-case.webp' },
] as const

export default function ScanModeSelector({ value, onChange, disabled = false }: {
  value: ScanMode
  onChange: (value: ScanMode) => void
  disabled?: boolean
}) {
  return <div className="scanex-mode-selector">
    <div className="scanex-mode-selector__options" role="group" aria-label="ประเภทงานสแกน">
      {choices.map(({ id, label, image }) => <button
        key={id}
        type="button"
        className="scanex-mode-selector__button"
        aria-pressed={value === id}
        disabled={disabled}
        onClick={() => onChange(id)}
      >
        <img src={`./images/${image}`} alt="" draggable={false} />
        <span>{label}</span>
      </button>)}
    </div>
    {value === 'plastic' && <small className="scanex-mode-selector__note" role="status">โหมดทดลอง ยังไม่บันทึกยอดลัง</small>}
  </div>
}
