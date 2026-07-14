import { ShieldCheck, X } from 'lucide-react'
import { useEffect, useRef } from 'react'

import type { CommandName, WorkspaceSnapshot } from '../../../shared/contracts.js'

type AllowedCapability = Extract<
  WorkspaceSnapshot['capabilities']['commands'][CommandName],
  { readonly allowed: true }
>

export type CommandReview = NonNullable<AllowedCapability['review']>

export function CommandReviewDialog({
  title,
  review,
  busy,
  onCancel,
  onConfirm
}: {
  readonly title: string
  readonly review: CommandReview
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onConfirm: () => void
}) {
  const cancelRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLElement>(null)
  const busyRef = useRef(busy)
  const onCancelRef = useRef(onCancel)
  busyRef.current = busy
  onCancelRef.current = onCancel

  useEffect(() => {
    const returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    cancelRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyRef.current) {
        event.preventDefault()
        onCancelRef.current()
        return
      }
      if (event.key !== 'Tab' || dialogRef.current === null) return
      const focusable = [...dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )]
      const first = focusable[0]
      const last = focusable.at(-1)
      if (first === undefined || last === undefined) return
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      returnFocus?.focus()
    }
  }, [])

  return (
    <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
      if (event.currentTarget === event.target && !busy) onCancel()
    }}>
      <section ref={dialogRef} className="review-dialog" role="dialog" aria-modal="true" aria-labelledby="review-title">
        <header>
          <div><p className="eyebrow">Explicit review</p><h2 id="review-title">{title}</h2></div>
          <button ref={cancelRef} className="icon-button" type="button" onClick={onCancel} disabled={busy} aria-label="Close review" title="Close review">
            <X aria-hidden="true" size={19} />
          </button>
        </header>
        <div className="review-notice"><ShieldCheck aria-hidden="true" size={18} /> Verify every value before authorizing.</div>
        <dl className="review-values">
          <div><dt>Role</dt><dd>{review.role}</dd></div>
          <div><dt>Fixture</dt><dd>{review.fixtureId}</dd></div>
          <div><dt>Network</dt><dd>{review.kind === 'transaction' ? review.chainName : 'Sepolia'} ({review.chainId})</dd></div>
          <div><dt>Contract</dt><dd>{review.contractAddress}</dd></div>
          {review.kind === 'transaction' ? (
            <>
              <div><dt>Recipient</dt><dd>{review.recipientAddress}</dd></div>
              <div><dt>Asset</dt><dd>{review.assetAddress}</dd></div>
              <div><dt>Amount</dt><dd>{review.amountUnits} units</dd></div>
              <div><dt>Max network fee</dt><dd>{review.maxNetworkFeeUnits} units</dd></div>
            </>
          ) : (
            <>
              <div><dt>Report hash</dt><dd>{review.reportHash}</dd></div>
              <div><dt>Nonce</dt><dd>{review.nonce}</dd></div>
              <div><dt>Deadline</dt><dd>{review.deadline}</dd></div>
            </>
          )}
        </dl>
        <footer>
          <button className="secondary-button" type="button" onClick={onCancel} disabled={busy}>Cancel</button>
          <button className="primary-button" type="button" onClick={onConfirm} disabled={busy}>
            <ShieldCheck aria-hidden="true" size={18} /> {busy ? 'Authorizing...' : 'Confirm authorization'}
          </button>
        </footer>
      </section>
    </div>
  )
}
