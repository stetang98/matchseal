const minimum = { major: 22, minor: 17, patch: 0 }
const supportedPlatforms = new Set(['darwin', 'linux', 'win32'])

function parseVersion(version) {
  const match = /^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)/.exec(version)

  if (!match?.groups) {
    return null
  }

  return {
    major: Number(match.groups.major),
    minor: Number(match.groups.minor),
    patch: Number(match.groups.patch)
  }
}

function isAtLeast(version, floor) {
  return version.major > floor.major ||
    (version.major === floor.major && version.minor > floor.minor) ||
    (version.major === floor.major && version.minor === floor.minor && version.patch >= floor.patch)
}

const version = parseVersion(process.versions.node)
const supportedPlatform = supportedPlatforms.has(process.platform)
const nodeSupported = version !== null && isAtLeast(version, minimum)
const errors = [
  ...(nodeSupported ? [] : ['NODE_VERSION_UNSUPPORTED']),
  ...(supportedPlatform ? [] : ['PLATFORM_UNSUPPORTED'])
]

process.stdout.write(`${JSON.stringify({
  ok: errors.length === 0,
  node: process.versions.node,
  minimumNode: '22.17.0',
  platform: process.platform,
  supportedPlatform,
  errors
})}\n`)

if (errors.length > 0) {
  process.exitCode = 1
}
