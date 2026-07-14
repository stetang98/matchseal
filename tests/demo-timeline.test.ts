import { describe, expect, test } from 'vitest'

import {
  buildCueTimeline,
  formatSrtTimestamp,
  renderSrt,
  validateDemoCues
} from '../scripts/demo-timeline.mjs'

const cues = [
  { id: 'intro', scene: 'cover', speech: 'First line.', caption: 'First line.' },
  { id: 'proof', scene: 'evidence', speech: 'Second line.', caption: 'Second line.' }
]

describe('demo timeline', () => {
  test('validates unique, complete cue definitions', () => {
    expect(validateDemoCues(cues)).toEqual(cues)
    expect(() => validateDemoCues([...cues, cues[0]])).toThrow(/duplicate cue id/i)
    expect(() => validateDemoCues([{ ...cues[0], caption: '' }])).toThrow(/caption/i)
  })

  test('derives subtitle timing from measured audio durations', () => {
    expect(buildCueTimeline(cues, [1.25, 2.5], {
      introSeconds: 0.75,
      gapSeconds: 0.5,
      outroSeconds: 1
    })).toEqual({
      cues: [
        { ...cues[0], startSeconds: 0.75, endSeconds: 2 },
        { ...cues[1], startSeconds: 2.5, endSeconds: 5 }
      ],
      durationSeconds: 6
    })
  })

  test('rejects invalid measured durations and videos over three minutes', () => {
    expect(() => buildCueTimeline(cues, [0, 2])).toThrow(/duration/i)
    expect(() => buildCueTimeline(cues, [90, 90], {
      introSeconds: 0,
      gapSeconds: 1,
      outroSeconds: 0
    })).toThrow(/three-minute/i)
  })

  test('renders deterministic SRT timestamps and cue text', () => {
    expect(formatSrtTimestamp(3661.007)).toBe('01:01:01,007')
    const timeline = buildCueTimeline(cues, [1, 1], {
      introSeconds: 0.5,
      gapSeconds: 0.25,
      outroSeconds: 0.5
    })
    expect(renderSrt(timeline)).toBe([
      '1',
      '00:00:00,500 --> 00:00:01,500',
      'First line.',
      '',
      '2',
      '00:00:01,750 --> 00:00:02,750',
      'Second line.',
      ''
    ].join('\n'))
  })
})
