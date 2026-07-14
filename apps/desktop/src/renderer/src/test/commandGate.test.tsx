// @vitest-environment jsdom

import { describe, expect, it, vi } from 'vitest'

import { runGuardedCommand, StaleCapabilityError } from '../state/commandGate.js'
import { fixtureBridge, fixtureSnapshot } from './fixtureBridge.js'

describe('commandGate', () => {
  it('rejects a command when the fresh canonical capability is disabled', async () => {
    const snapshot = fixtureSnapshot()
    const { bridge } = fixtureBridge(snapshot)
    const invoke = vi.fn(async () => undefined)

    await expect(runGuardedCommand(bridge, snapshot, 'settleFixture', invoke)).rejects.toBeInstanceOf(StaleCapabilityError)
    expect(invoke).not.toHaveBeenCalled()
  })
})
