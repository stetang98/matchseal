const threeMinutesSeconds = 180

function roundedMilliseconds(value) {
  return Math.round(value * 1_000) / 1_000
}

export function validateDemoCues(value) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('Demo cues must be a non-empty array.')
  }

  const ids = new Set()
  for (const [index, cue] of value.entries()) {
    if (cue === null || typeof cue !== 'object') {
      throw new Error(`Demo cue ${index + 1} must be an object.`)
    }
    for (const field of ['id', 'scene', 'speech', 'caption']) {
      if (typeof cue[field] !== 'string' || cue[field].trim().length === 0) {
        throw new Error(`Demo cue ${index + 1} requires a non-empty ${field}.`)
      }
    }
    if (!/^[a-z0-9-]+$/.test(cue.id)) {
      throw new Error(`Demo cue id "${cue.id}" must use lowercase letters, digits, and hyphens.`)
    }
    if (ids.has(cue.id)) throw new Error(`Duplicate cue id: ${cue.id}.`)
    ids.add(cue.id)
  }
  return value
}

export function buildCueTimeline(cueValue, durations, options = {}) {
  const cues = validateDemoCues(cueValue)
  if (!Array.isArray(durations) || durations.length !== cues.length) {
    throw new Error('A measured audio duration is required for every demo cue.')
  }

  const introSeconds = options.introSeconds ?? 0.75
  const gapSeconds = options.gapSeconds ?? 0.45
  const outroSeconds = options.outroSeconds ?? 0.75
  for (const [label, value] of Object.entries({ introSeconds, gapSeconds, outroSeconds })) {
    if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a non-negative number.`)
  }

  let cursor = introSeconds
  const timedCues = cues.map((cue, index) => {
    const duration = durations[index]
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error(`Audio duration for cue ${cue.id} must be greater than zero.`)
    }
    const startSeconds = roundedMilliseconds(cursor)
    const endSeconds = roundedMilliseconds(startSeconds + duration)
    cursor = endSeconds + (index === cues.length - 1 ? 0 : gapSeconds)
    return { ...cue, startSeconds, endSeconds }
  })
  const durationSeconds = roundedMilliseconds(cursor + outroSeconds)
  if (durationSeconds > threeMinutesSeconds) {
    throw new Error(`Demo duration ${durationSeconds}s exceeds the three-minute limit.`)
  }
  return { cues: timedCues, durationSeconds }
}

export function formatSrtTimestamp(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('SRT time must be non-negative.')
  const totalMilliseconds = Math.round(seconds * 1_000)
  const milliseconds = totalMilliseconds % 1_000
  const totalSeconds = Math.floor(totalMilliseconds / 1_000)
  const secs = totalSeconds % 60
  const totalMinutes = Math.floor(totalSeconds / 60)
  const minutes = totalMinutes % 60
  const hours = Math.floor(totalMinutes / 60)
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(milliseconds).padStart(3, '0')}`
}

export function renderSrt(timeline) {
  return timeline.cues.map((cue, index) => [
    String(index + 1),
    `${formatSrtTimestamp(cue.startSeconds)} --> ${formatSrtTimestamp(cue.endSeconds)}`,
    cue.caption,
    ''
  ].join('\n')).join('\n')
}
