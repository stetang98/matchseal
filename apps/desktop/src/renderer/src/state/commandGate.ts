import type { CommandName, WorkspaceSnapshot } from '../../../shared/contracts.js'
import type { MatchSealBridge } from './types.js'

export class StaleCapabilityError extends Error {
  constructor() {
    super('The match changed. Review the latest state before continuing.')
    this.name = 'StaleCapabilityError'
  }
}
export async function runGuardedCommand(
  bridge: MatchSealBridge,
  snapshot: WorkspaceSnapshot,
  command: CommandName,
  invoke: () => Promise<unknown>
): Promise<WorkspaceSnapshot> {
  const fresh = await bridge.getSnapshot({ fixtureId: snapshot.fixture.fixtureId })
  const capability = fresh.capabilities.commands[command]
  if (fresh.capabilities.version !== snapshot.capabilities.version || capability.allowed !== true) {
    throw new StaleCapabilityError()
  }
  await invoke()
  return bridge.getSnapshot({ fixtureId: snapshot.fixture.fixtureId })
}
