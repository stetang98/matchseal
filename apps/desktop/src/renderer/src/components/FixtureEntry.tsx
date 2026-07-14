import { LogIn, Plus, ShieldCheck } from 'lucide-react'
import { useState } from 'react'

import type { RoleProfile, WorkspaceSnapshot } from '../../../shared/contracts.js'
import type { MatchSealBridge } from '../state/types.js'
import logo from '../assets/matchseal-logo-v1.png'

type Mode = 'create' | 'join'
type JoinRole = 'referee' | 'homeCaptain' | 'awayCaptain'

const emptyProfile = (role: JoinRole): RoleProfile => ({
  role,
  signingPublicKey: '',
  walletAddress: ''
})

export function FixtureEntry({
  bridge,
  busy,
  onWorkspace
}: {
  readonly bridge: MatchSealBridge
  readonly busy: boolean
  readonly onWorkspace: (operation: () => Promise<WorkspaceSnapshot>) => Promise<void>
}) {
  const [mode, setMode] = useState<Mode>('create')
  const [fixtureId, setFixtureId] = useState('matchseal-final-2026')
  const [homeTeamName, setHomeTeamName] = useState('Harbor United')
  const [awayTeamName, setAwayTeamName] = useState('Civic Athletic')
  const [fee, setFee] = useState('1000000')
  const [profiles, setProfiles] = useState({
    referee: emptyProfile('referee'),
    homeCaptain: emptyProfile('homeCaptain'),
    awayCaptain: emptyProfile('awayCaptain')
  })
  const [joinRole, setJoinRole] = useState<JoinRole>('referee')
  const [invite, setInvite] = useState('')

  const updateProfile = (role: JoinRole, field: 'signingPublicKey' | 'walletAddress', value: string) => {
    setProfiles((current) => ({ ...current, [role]: { ...current[role], [field]: value } }))
  }

  const create = () => onWorkspace(async () => {
    const existing = await bridge.getProfile({ role: 'organizer' })
    if (existing === null) await bridge.createProfile({ role: 'organizer' })
    return bridge.createFixture({
      fixtureId,
      homeTeamName,
      awayTeamName,
      refereeFeeUnits: fee,
      refereeProfile: { ...profiles.referee, role: 'referee' },
      homeCaptainProfile: { ...profiles.homeCaptain, role: 'homeCaptain' },
      awayCaptainProfile: { ...profiles.awayCaptain, role: 'awayCaptain' }
    })
  })

  const join = () => onWorkspace(async () => {
    const existing = await bridge.getProfile({ role: joinRole })
    if (existing === null) await bridge.createProfile({ role: joinRole })
    return bridge.joinFixture({ fixtureId, invite, role: joinRole })
  })

  return (
    <main className="entry-shell">
      <header className="entry-header">
        <div className="entry-brand">
          <img src={logo} alt="" />
          <div><h1>MatchSeal</h1><span>Official match console</span></div>
        </div>
        <ShieldCheck aria-hidden="true" size={24} />
      </header>
      <section className="entry-workspace" aria-labelledby="fixture-entry-heading">
        <div className="section-heading">
          <p className="eyebrow">Fixture access</p>
          <h2 id="fixture-entry-heading">Open a match room</h2>
        </div>
        <div className="segmented-control" aria-label="Fixture access mode">
          <button type="button" aria-pressed={mode === 'create'} onClick={() => setMode('create')}>Create</button>
          <button type="button" aria-pressed={mode === 'join'} onClick={() => setMode('join')}>Join</button>
        </div>
        <div className="entry-grid">
          <label>Fixture ID<input value={fixtureId} onChange={(event) => setFixtureId(event.target.value)} /></label>
          {mode === 'create' ? (
            <>
              <label>Home team<input value={homeTeamName} onChange={(event) => setHomeTeamName(event.target.value)} /></label>
              <label>Away team<input value={awayTeamName} onChange={(event) => setAwayTeamName(event.target.value)} /></label>
              <label>Referee fee units<input inputMode="numeric" value={fee} onChange={(event) => setFee(event.target.value)} /></label>
              {(['referee', 'homeCaptain', 'awayCaptain'] as const).map((role) => (
                <fieldset key={role} className="profile-fields">
                  <legend>{role}</legend>
                  <label>Signing public key<input value={profiles[role].signingPublicKey} onChange={(event) => updateProfile(role, 'signingPublicKey', event.target.value)} /></label>
                  <label>Wallet address<input value={profiles[role].walletAddress} onChange={(event) => updateProfile(role, 'walletAddress', event.target.value)} /></label>
                </fieldset>
              ))}
              <button className="primary-button" type="button" onClick={() => void create()} disabled={busy}>
                <Plus aria-hidden="true" size={18} /> Create fixture
              </button>
            </>
          ) : (
            <>
              <label>Local role<select value={joinRole} onChange={(event) => setJoinRole(event.target.value as JoinRole)}>
                <option value="referee">Referee</option>
                <option value="homeCaptain">Home captain</option>
                <option value="awayCaptain">Away captain</option>
              </select></label>
              <label className="wide-field">Invite<textarea value={invite} onChange={(event) => setInvite(event.target.value)} rows={5} /></label>
              <button className="primary-button" type="button" onClick={() => void join()} disabled={busy}>
                <LogIn aria-hidden="true" size={18} /> Join fixture
              </button>
            </>
          )}
        </div>
      </section>
    </main>
  )
}
