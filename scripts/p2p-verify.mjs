import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { computeFixtureConfigurationHash } from '../packages/domain/src/index.ts'
import { MatchRoom, createLocalP2PTestnet, createSigningIdentity } from '../packages/p2p/src/index.ts'
import p2pPackage from '../packages/p2p/package.json' with { type: 'json' }
import { withExclusiveProofPublication } from './proof-publication.mjs'

const root = await mkdtemp(join(tmpdir(), 'matchseal-p2p-verify-'))
const rooms = []
let testnet

function redact(id) {
  return `${id.slice(0, 12)}...${id.slice(-6)}`
}

function buildProof(snapshot, converged) {
  if (!converged || snapshot.report === null || snapshot.reportHash === null) {
    throw new Error('P2P_PROOF_INCOMPLETE')
  }
  return {
    version: 1,
    verifiedAt: new Date().toISOString(),
    hyperswarmVersion: p2pPackage.dependencies.hyperswarm,
    transport: 'Pears/Holepunch Hyperswarm',
    fixtureId: snapshot.fixtureId,
    peerCount: snapshot.peerAckCount,
    eventCount: snapshot.eventCount,
    quarantineCount: snapshot.quarantineCount,
    converged: true,
    reportHash: snapshot.reportHash,
    convergenceHash: snapshot.convergenceHash,
    report: snapshot.report,
    acceptedEventEvidence: snapshot.events,
    peerAcknowledgments: snapshot.peerAcknowledgments.map(({ writerKey, convergenceHash }) => ({
      writerKey,
      convergenceHash
    })),
    containsPrivateKeysOrInvites: false
  }
}

try {
  const scriptDirectory = dirname(fileURLToPath(import.meta.url))
  const proofPath = resolve(scriptDirectory, '../proof/pears-convergence.json')
  await withExclusiveProofPublication({ proofPath, task: async ({ writeJson }) => {
    const organizer = createSigningIdentity()
    const referee = createSigningIdentity()
    const home = createSigningIdentity()
    const away = createSigningIdentity()
    const fixture = {
      fixtureId: 'fixture-p2p-verify',
      homeTeamName: 'Home',
      awayTeamName: 'Away',
      organizerPublicKey: organizer.publicKey,
      refereePublicKey: referee.publicKey,
      homeCaptainPublicKey: home.publicKey,
      awayCaptainPublicKey: away.publicKey,
      refereeFeeUnits: 1n
    }
    testnet = await createLocalP2PTestnet()
    const host = await MatchRoom.create({
      bootstrap: testnet.bootstrap,
      fixture,
      role: 'organizer',
      signingIdentity: organizer,
      storage: join(root, 'host')
    })
    rooms.push(host)
    const guest = await MatchRoom.join({
      invite: await host.invite({ role: 'referee', expiresAt: Date.now() + 60_000 }),
      signingIdentity: referee,
      storage: join(root, 'guest'),
      timeoutMs: 10_000
    })
    rooms.push(guest)

    const created = host.sign({
      eventId: 'created', eventType: 'fixtureCreated',
      payload: { configurationHash: computeFixtureConfigurationHash(fixture) },
      createdAt: '2026-07-12T00:00:00.000Z', lamportTime: 0, previousEventHash: null
    })
    const kickoff = guest.sign({
      eventId: 'kickoff', eventType: 'kickoff', payload: { minute: 0 },
      createdAt: '2026-07-12T00:01:00.000Z', lamportTime: 1, previousEventHash: null
    })
    const goal = guest.sign({
      eventId: 'goal', eventType: 'goal', payload: { minute: 10, side: 'home', scorer: 'Player' },
      createdAt: '2026-07-12T00:02:00.000Z', lamportTime: 2, previousEventHash: guest.eventHash(kickoff)
    })
    const fullTime = guest.sign({
      eventId: 'full-time', eventType: 'fullTime', payload: { minute: 90 },
      createdAt: '2026-07-12T00:03:00.000Z', lamportTime: 3, previousEventHash: guest.eventHash(goal)
    })
    await host.append(created)
    await guest.append(kickoff)
    await guest.append(goal)
    await guest.append(fullTime)
    const [hostSnapshot, guestSnapshot] = await Promise.all([
      host.waitForConvergence({ eventCount: 4, peerAckCount: 2, timeoutMs: 15_000 }),
      guest.waitForConvergence({ eventCount: 4, peerAckCount: 2, timeoutMs: 15_000 })
    ])
    const converged = hostSnapshot.reportHash !== null &&
      hostSnapshot.peerId !== guestSnapshot.peerId &&
      hostSnapshot.reportHash === guestSnapshot.reportHash &&
      hostSnapshot.convergenceHash === guestSnapshot.convergenceHash &&
      hostSnapshot.peerAckCount >= 2 && guestSnapshot.peerAckCount >= 2 &&
      hostSnapshot.converged && guestSnapshot.converged

    console.log(`peer 1: ${redact(hostSnapshot.peerId)}`)
    console.log(`peer 2: ${redact(guestSnapshot.peerId)}`)
    console.log(`event count: ${hostSnapshot.eventCount}`)
    console.log(`report hash 1: ${hostSnapshot.reportHash}`)
    console.log(`report hash 2: ${guestSnapshot.reportHash}`)
    console.log(`convergence hash 1: ${hostSnapshot.convergenceHash}`)
    console.log(`convergence hash 2: ${guestSnapshot.convergenceHash}`)
    console.log(`peer ack count 1: ${hostSnapshot.peerAckCount}`)
    console.log(`peer ack count 2: ${guestSnapshot.peerAckCount}`)
    console.log(`converged: ${converged}`)
    if (!converged) throw new Error('P2P_PROOF_INCOMPLETE')
    await writeJson(buildProof(hostSnapshot, converged))
    console.log('proof written: true')
  } })
} catch (error) {
  console.error(error instanceof Error ? error.message : 'P2P_VERIFY_FAILED')
  process.exitCode = 1
} finally {
  await Promise.allSettled(rooms.map(async (room) => room.close()))
  if (testnet !== undefined) await testnet.close()
  await rm(root, { force: true, recursive: true })
}
