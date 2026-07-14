import { Copy, KeyRound } from 'lucide-react'
import { useEffect, useState } from 'react'

import type { MatchSealBridge } from '../state/types.js'

type InviteRole = 'referee' | 'homeCaptain' | 'awayCaptain'
type RoleInvite = Awaited<ReturnType<MatchSealBridge['createRoleInvite']>>

const inviteRoles: ReadonlyArray<{ readonly role: InviteRole; readonly label: string }> = [
  { role: 'referee', label: 'Referee' },
  { role: 'homeCaptain', label: 'Home captain' },
  { role: 'awayCaptain', label: 'Away captain' }
]

function formattedExpiry(expiresAt: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'UTC',
    timeZoneName: 'short'
  }).format(new Date(expiresAt))
}

export function RoleInvites({
  fixtureId,
  bridge,
  busy,
  onSafeAction
}: {
  readonly fixtureId: string
  readonly bridge: MatchSealBridge
  readonly busy: boolean
  readonly onSafeAction: (
    invoke: () => Promise<unknown>,
    options?: { readonly refreshWorkspace?: boolean }
  ) => Promise<boolean>
}) {
  const [invites, setInvites] = useState<Partial<Record<InviteRole, RoleInvite>>>({})
  const [copyNotice, setCopyNotice] = useState<string | null>(null)
  const [currentTime, setCurrentTime] = useState(() => Date.now())

  useEffect(() => {
    setInvites({})
    setCopyNotice(null)
  }, [fixtureId])

  useEffect(() => {
    const nextExpiry = Object.values(invites)
      .map((invite) => Date.parse(invite.expiresAt))
      .filter((expiresAt) => expiresAt > currentTime)
      .sort((left, right) => left - right)[0]
    if (nextExpiry === undefined) return
    const delay = Math.min(Math.max(0, nextExpiry - Date.now() + 1), 2_147_483_647)
    const timer = setTimeout(() => setCurrentTime(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [currentTime, invites])

  const generate = async (role: InviteRole) => {
    let created: RoleInvite | null = null
    const committed = await onSafeAction(async () => {
      created = await bridge.createRoleInvite({ fixtureId, role })
    }, { refreshWorkspace: false })
    if (committed && created !== null) {
      setInvites((current) => ({ ...current, [role]: created }))
      setCurrentTime(Date.now())
      setCopyNotice(null)
    }
  }

  const copy = async (role: InviteRole, label: string) => {
    const invite = invites[role]
    if (invite === undefined) return
    if (Date.parse(invite.expiresAt) <= Date.now()) {
      setCurrentTime(Date.now())
      setCopyNotice(`${label} invite expired. Generate a new one.`)
      return
    }
    try {
      await navigator.clipboard.writeText(invite.invite)
      setCopyNotice(`${label} invite copied.`)
    } catch {
      setCopyNotice('Copy failed. Select the invite text and copy it manually.')
    }
  }

  return (
    <section className="editor-tool role-invites" aria-labelledby="role-invites-heading">
      <div className="tool-heading"><KeyRound aria-hidden="true" size={17} /><b id="role-invites-heading">Signed role invites</b></div>
      {inviteRoles.map(({ role, label }) => {
        const invite = invites[role]
        const expired = invite !== undefined && Date.parse(invite.expiresAt) <= currentTime
        return <div className="role-invite-row" key={role}>
          <div className="role-invite-heading">
            <b>{label}</b>
            <button className="secondary-button" type="button" disabled={busy} onClick={() => void generate(role)}>
              Generate {label.toLowerCase()} invite
            </button>
          </div>
          {invite !== undefined && <>
            <label>{label} signed invite<textarea rows={3} readOnly value={invite.invite} /></label>
            <div className="role-invite-meta">
              <span>Expires <time dateTime={invite.expiresAt}>{formattedExpiry(invite.expiresAt)}</time>{expired && <b className="invite-expired">Expired</b>}</span>
              <button className="icon-button" type="button" aria-label={`Copy ${label.toLowerCase()} invite`}
                title={expired ? 'Invite expired' : 'Copy invite'} disabled={expired} onClick={() => void copy(role, label)}>
                <Copy aria-hidden="true" size={17} />
              </button>
            </div>
          </>}
        </div>
      })}
      {copyNotice !== null && <p className="invite-copy-status" role="status">{copyNotice}</p>}
    </section>
  )
}
