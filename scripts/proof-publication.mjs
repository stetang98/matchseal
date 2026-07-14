import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import lockfile from 'proper-lockfile'

function temporaryPath(destination) {
  return path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${process.pid}-${randomBytes(8).toString('hex')}.tmp`
  )
}

async function writeJsonAtomic(destination, value, temporaryPaths) {
  const candidate = temporaryPath(destination)
  temporaryPaths.add(candidate)
  const handle = await open(candidate, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o644)
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(candidate, destination)
  temporaryPaths.delete(candidate)
  const directory = await open(path.dirname(destination), constants.O_RDONLY)
  try { await directory.sync() } finally { await directory.close() }
}

export async function withExclusiveProofPublication({ proofPath, task }) {
  const lockTarget = `${proofPath}.generation`
  const temporaryPaths = new Set()
  const release = await lockfile.lock(lockTarget, {
    realpath: false,
    stale: 30_000,
    update: 10_000,
    retries: {
      retries: 300,
      factor: 1.1,
      minTimeout: 10,
      maxTimeout: 100,
      randomize: true
    }
  })
  let published = false
  try {
    await rm(proofPath, { force: true })
    const result = await task({
      writeJson: async (value) => {
        if (published) throw new Error('PROOF_ALREADY_PUBLISHED')
        await writeJsonAtomic(proofPath, value, temporaryPaths)
        published = true
      }
    })
    if (!published) throw new Error('PROOF_NOT_PUBLISHED')
    return result
  } catch (error) {
    await rm(proofPath, { force: true }).catch(() => undefined)
    throw error
  } finally {
    await Promise.all([...temporaryPaths].map((candidate) => rm(candidate, { force: true })))
    await release()
  }
}
