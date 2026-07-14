import { AlertTriangle, CheckCircle2, CircleDot, LoaderCircle, WifiOff } from 'lucide-react'

type Tone = 'healthy' | 'pending' | 'danger' | 'neutral'

const icons = {
  healthy: CheckCircle2,
  pending: LoaderCircle,
  danger: AlertTriangle,
  neutral: CircleDot
} as const

export function Status({ label, tone = 'neutral' }: { readonly label: string; readonly tone?: Tone }) {
  const Icon = label.toLowerCase().includes('offline') ? WifiOff : icons[tone]
  return (
    <span className={`status status-${tone}`} role="status">
      <Icon aria-hidden="true" size={15} />
      <span>{label}</span>
    </span>
  )
}
