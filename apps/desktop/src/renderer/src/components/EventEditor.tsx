import { Bot, Check, Plus, Sparkles } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'

import { EventDraftSchema, type EventDraft, type IncidentDraft, type WorkspaceSnapshot } from '../../../shared/contracts.js'
import { correctionTargets } from './eventTargets.js'

type EventType = EventDraft['eventType']

export function parsedMinute(value: string): number | null {
  if (!/^(?:0|[1-9][0-9]{0,2})$/.test(value)) return null
  const minute = Number(value)
  return minute <= 130 ? minute : null
}

function eventDraft(
  eventType: EventType,
  minute: number,
  side: 'home' | 'away',
  primary: string,
  secondary: string,
  targetEventId: string
): unknown {
  switch (eventType) {
    case 'kickoff':
    case 'fullTime': return { eventType, payload: { minute } }
    case 'goal': return { eventType, payload: { minute, side, scorer: primary } }
    case 'yellowCard':
    case 'redCard': return { eventType, payload: { minute, side, player: primary } }
    case 'substitution': return { eventType, payload: { minute, side, playerOut: primary, playerIn: secondary } }
    case 'incident': return { eventType, payload: { minute, summary: primary, people: secondary.split(',').map((value) => value.trim()).filter(Boolean) } }
    case 'correction':
    case 'correctionRequest': return { eventType, payload: { targetEventId, reason: primary } }
  }
}

export function EventEditor({
  workspace,
  busy,
  onAppend,
  onDraftIncident
}: {
  readonly workspace: WorkspaceSnapshot
  readonly busy: boolean
  readonly onAppend: (draft: EventDraft) => Promise<boolean>
  readonly onDraftIncident: (note: string) => Promise<IncidentDraft | null>
}) {
  const [eventType, setEventType] = useState<EventType>('goal')
  const [minute, setMinute] = useState('0')
  const [side, setSide] = useState<'home' | 'away'>('home')
  const [primary, setPrimary] = useState('')
  const [secondary, setSecondary] = useState('')
  const [targetEventId, setTargetEventId] = useState('')
  const [validation, setValidation] = useState<string | null>(null)
  const [assistantNote, setAssistantNote] = useState('')
  const [assistantDraft, setAssistantDraft] = useState<IncidentDraft | null>(null)
  const [assistantMinute, setAssistantMinute] = useState('')
  const [assistantText, setAssistantText] = useState('')
  const [assistantPeople, setAssistantPeople] = useState('')
  const [assistantTarget, setAssistantTarget] = useState('')

  const minuteNeeded = !['correction', 'correctionRequest'].includes(eventType)
  const secondNeeded = eventType === 'substitution' || eventType === 'incident'
  const validCorrectionTargets = useMemo(() => correctionTargets(workspace.events), [workspace.events])
  const validCorrectionTargetIds = useMemo(() => new Set(validCorrectionTargets.map((event) => event.eventId)), [validCorrectionTargets])

  useEffect(() => {
    setTargetEventId('')
    setAssistantTarget('')
  }, [workspace.fixture.fixtureId, workspace.canonical.currentContentRevisionHash])
  const primaryLabel = useMemo(() => {
    if (eventType === 'goal') return 'Scorer'
    if (eventType === 'yellowCard' || eventType === 'redCard') return 'Player'
    if (eventType === 'substitution') return 'Player out'
    if (eventType === 'incident') return 'Incident summary'
    return 'Reason'
  }, [eventType])

  const submit = async () => {
    const normalizedMinute = minuteNeeded ? parsedMinute(minute) : 0
    if ((eventType === 'correction' || eventType === 'correctionRequest') && !validCorrectionTargetIds.has(targetEventId)) {
      setValidation('Select a current correctable match event.')
      return
    }
    const parsed = EventDraftSchema.safeParse(normalizedMinute === null
      ? null
      : eventDraft(eventType, normalizedMinute, side, primary, secondary, targetEventId))
    if (!parsed.success) {
      setValidation('Review the required fields and permitted match values.')
      return
    }
    if (eventType === 'substitution' && primary.trim() === secondary.trim()) {
      setValidation('The outgoing and incoming players must differ.')
      return
    }
    setValidation(null)
    if (await onAppend(parsed.data)) {
      setPrimary('')
      setSecondary('')
    }
  }

  const draftWithQvac = async () => {
    if (assistantNote.trim().length === 0) {
      setValidation('Enter an incident note before requesting a local draft.')
      return
    }
    const draft = await onDraftIncident(assistantNote)
    if (draft !== null) {
      setAssistantDraft(draft)
      setAssistantMinute(draft.minute?.toString() ?? '')
      setAssistantText(draft.summary)
      setAssistantPeople(draft.people.join(', '))
      setAssistantTarget('')
    }
  }

  const confirmAssistantDraft = async () => {
    if (assistantDraft === null) return
    const reviewedMinute = parsedMinute(assistantMinute)
    if (assistantDraft.eventType === 'incident' && reviewedMinute === null) {
      setValidation('Review the local draft fields before confirming the event.')
      return
    }
    if (assistantDraft.eventType === 'correction' && !validCorrectionTargetIds.has(assistantTarget)) {
      setValidation('Select a current correctable match event.')
      return
    }
    const candidate = assistantDraft.eventType === 'correction'
      ? { eventType: 'correction', payload: { targetEventId: assistantTarget, reason: assistantText } }
      : {
          eventType: 'incident',
          payload: {
            minute: reviewedMinute,
            summary: assistantText,
            people: assistantPeople.split(',').map((value) => value.trim()).filter(Boolean)
          }
        }
    const parsed = EventDraftSchema.safeParse(candidate)
    if (!parsed.success) {
      setValidation('Review the local draft fields before confirming the event.')
      return
    }
    setValidation(null)
    if (await onAppend(parsed.data)) {
      setAssistantDraft(null)
      setAssistantNote('')
    }
  }

  return (
    <div className="action-stack">
      <form className="editor-tool" onSubmit={(event) => { event.preventDefault(); void submit() }}>
        <div className="tool-heading"><Plus aria-hidden="true" size={18} /><b>Add canonical event</b></div>
        <label>Event type<select value={eventType} onChange={(event) => setEventType(event.target.value as EventType)}>
          <option value="kickoff">Kickoff</option><option value="goal">Goal</option><option value="yellowCard">Yellow card</option>
          <option value="redCard">Red card</option><option value="substitution">Substitution</option><option value="incident">Incident</option>
          <option value="correction">Correction</option><option value="fullTime">Full time</option>
        </select></label>
        {minuteNeeded && <label>Minute<input type="number" min="0" max="130" value={minute} onChange={(event) => setMinute(event.target.value)} /></label>}
        {['goal', 'yellowCard', 'redCard', 'substitution'].includes(eventType) && (
          <label>Side<select value={side} onChange={(event) => setSide(event.target.value as 'home' | 'away')}><option value="home">Home</option><option value="away">Away</option></select></label>
        )}
        {!['kickoff', 'fullTime'].includes(eventType) && <label>{primaryLabel}<input value={primary} onChange={(event) => setPrimary(event.target.value)} /></label>}
        {secondNeeded && <label>{eventType === 'substitution' ? 'Player in' : 'People (comma-separated)'}<input value={secondary} onChange={(event) => setSecondary(event.target.value)} /></label>}
        {['correction', 'correctionRequest'].includes(eventType) && (
          <label>Target event<select value={targetEventId} onChange={(event) => setTargetEventId(event.target.value)}><option value="">Select an event</option>{validCorrectionTargets.map((item) => <option key={item.eventId} value={item.eventId}>{item.eventType} - {item.eventId}</option>)}</select></label>
        )}
        {validation !== null && <p className="inline-error" role="alert">{validation}</p>}
        <button className="primary-button full-button" type="submit" disabled={busy}><Check aria-hidden="true" size={17} /> Record event</button>
      </form>

      <section className="editor-tool" aria-labelledby="qvac-editor-title">
        <div className="tool-heading"><Bot aria-hidden="true" size={18} /><b id="qvac-editor-title">Local incident assistant</b></div>
        <label>Official note<textarea rows={3} value={assistantNote} onChange={(event) => setAssistantNote(event.target.value)} /></label>
        <button className="secondary-button full-button" type="button" onClick={() => void draftWithQvac()} disabled={busy || workspace.qvac.phase !== 'ready'}>
          <Sparkles aria-hidden="true" size={17} /> Draft locally
        </button>
        {workspace.qvac.phase !== 'ready' && <p className="tool-note">Manual event entry remains available.</p>}
        {assistantDraft !== null && (
          <div className="assistant-draft">
            <span>Human review required</span>
            {assistantDraft.eventType === 'incident' ? (
              <label>Reviewed minute<input type="number" min="0" max="130" value={assistantMinute} onChange={(event) => setAssistantMinute(event.target.value)} /></label>
            ) : (
              <label>QVAC target event<select value={assistantTarget} onChange={(event) => setAssistantTarget(event.target.value)}>
                <option value="">Select an event</option>
                {validCorrectionTargets.map((item) => <option key={item.eventId} value={item.eventId}>{item.eventType} - {item.eventId}</option>)}
              </select></label>
            )}
            <label>Reviewed official text<textarea rows={3} value={assistantText} onChange={(event) => setAssistantText(event.target.value)} /></label>
            {assistantDraft.eventType === 'incident' && (
              <label>Reviewed people (comma-separated)<input value={assistantPeople} onChange={(event) => setAssistantPeople(event.target.value)} /></label>
            )}
            <small>{Math.round(assistantDraft.confidence * 100)}% model confidence · {assistantDraft.modelId}</small>
            <small>Rule cards: {assistantDraft.ruleCardIds.join(', ') || 'None cited'}</small>
            <button className="primary-button full-button" type="button" onClick={() => void confirmAssistantDraft()} disabled={busy}>Confirm as event</button>
          </div>
        )}
      </section>
    </div>
  )
}
