import { dirname, isAbsolute, resolve as resolvePath } from 'node:path'

const defaultInstruction = 'Warm, confident, conversational American English product narrator. Speak briskly at about 165 words per minute with varied sentence melody, subtle energy, and crisp technical terms. Never sound like an announcer.'
const pinnedModel = 'mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-6bit'

function requiredText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`)
  }
  return value.trim()
}

function integer(value, label) {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`${label} must be a non-negative integer.`)
  return parsed
}

function boundedNumber(value, label, minimum, maximum) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label} must be between ${minimum} and ${maximum}.`)
  }
  return parsed
}

function boundedInteger(value, label, minimum, maximum) {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}.`)
  }
  return parsed
}

function tempo(value) {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0.9 || parsed > 1.15) {
    throw new Error('Demo TTS tempo must be between 0.9 and 1.15.')
  }
  return parsed
}

export function resolveDemoTtsConfig(env = process.env) {
  const provider = env.MATCHSEAL_DEMO_TTS ?? 'mlx-qwen3'
  if (provider !== 'mlx-qwen3') throw new Error(`Unsupported demo TTS provider: ${provider}.`)
  const model = requiredText(env.MATCHSEAL_DEMO_TTS_MODEL ?? pinnedModel, 'Demo TTS model')
  if (model !== pinnedModel) throw new Error(`Demo TTS model must use the pinned repository ${pinnedModel}.`)

  return {
    provider,
    packageSpec: 'mlx-audio==0.4.5',
    pythonVersion: '3.13.11',
    uvProject: 'ops/tts',
    model,
    modelRevision: requiredText(env.MATCHSEAL_DEMO_TTS_REVISION ?? '1c6c0ff58c43afa8df571facde2efa077efd85e2', 'Demo TTS model revision'),
    voice: requiredText(env.MATCHSEAL_DEMO_TTS_VOICE ?? 'Ryan', 'Demo TTS voice'),
    language: requiredText(env.MATCHSEAL_DEMO_TTS_LANGUAGE ?? 'English', 'Demo TTS language'),
    instruction: requiredText(env.MATCHSEAL_DEMO_TTS_INSTRUCTION ?? defaultInstruction, 'Demo TTS instruction'),
    temperature: boundedNumber(env.MATCHSEAL_DEMO_TTS_TEMPERATURE ?? '0.6', 'Demo TTS temperature', 0.1, 1),
    topP: boundedNumber(env.MATCHSEAL_DEMO_TTS_TOP_P ?? '0.9', 'Demo TTS top-p', 0.1, 1),
    repetitionPenalty: boundedNumber(env.MATCHSEAL_DEMO_TTS_REPETITION_PENALTY ?? '1.2', 'Demo TTS repetition penalty', 1, 2),
    maxTokens: boundedInteger(env.MATCHSEAL_DEMO_TTS_MAX_TOKENS ?? '220', 'Demo TTS max tokens', 80, 512),
    seed: integer(env.MATCHSEAL_DEMO_TTS_SEED ?? '4831', 'Demo TTS seed'),
    tempo: tempo(env.MATCHSEAL_DEMO_TEMPO ?? '1')
  }
}

export function buildMlxSynthesisRequest(cues, outputDirectory, config) {
  if (!Array.isArray(cues) || cues.length === 0) throw new Error('Demo TTS cues must be a non-empty array.')
  if (!isAbsolute(outputDirectory)) throw new Error('Demo TTS output directory must be absolute.')
  if (config.seed > Number.MAX_SAFE_INTEGER - (cues.length - 1)) {
    throw new Error('Demo TTS seed is too large for deterministic cue derivation.')
  }

  const ids = new Set()
  const requestCues = cues.map((cue, index) => {
    const id = requiredText(cue?.id, `Demo TTS cue ${index + 1} id`)
    const speech = requiredText(cue?.speech, `Demo TTS cue ${index + 1} speech`)
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`Invalid demo TTS cue id: ${id}.`)
    if (ids.has(id)) throw new Error(`Duplicate demo TTS cue id: ${id}.`)
    ids.add(id)
    const prefix = String(index + 1).padStart(2, '0')
    return { id, speech, seed: config.seed + index, outputFile: `${prefix}-${id}.raw.wav` }
  })

  return {
    schemaVersion: 1,
    provider: config.provider,
    packageSpec: config.packageSpec,
    pythonVersion: config.pythonVersion,
    uvProject: config.uvProject,
    model: config.model,
    modelRevision: config.modelRevision,
    voice: config.voice,
    language: config.language,
    instruction: config.instruction,
    temperature: config.temperature,
    topP: config.topP,
    repetitionPenalty: config.repetitionPenalty,
    maxTokens: config.maxTokens,
    seed: config.seed,
    outputDirectory,
    cues: requestCues
  }
}

export function buildCanonicalMlxSpec(request) {
  const { outputDirectory, ...canonical } = request
  return canonical
}

export function buildMlxSynthesisCommand(scriptPath, requestPath, config) {
  return {
    command: 'uv',
    args: [
      'run',
      '--project',
      resolvePath(dirname(scriptPath), '..', config.uvProject),
      '--locked',
      '--python',
      config.pythonVersion,
      'python',
      scriptPath,
      '--request',
      requestPath
    ]
  }
}

function parseSummaryObject(stdout) {
  const lines = requiredText(stdout, 'MLX synthesis output').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    try {
      const value = JSON.parse(lines[index])
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value
    } catch {
      // MLX may emit progress lines before the final machine-readable summary.
    }
  }
  throw new Error('MLX synthesis output did not contain a JSON summary.')
}

export function parseMlxSynthesisSummary(stdout, request) {
  const summary = parseSummaryObject(stdout)
  const expectedMetadata = {
    schemaVersion: request.schemaVersion,
    provider: request.provider,
    packageSpec: request.packageSpec,
    pythonVersion: request.pythonVersion,
    uvProject: request.uvProject,
    modelRevision: request.modelRevision,
    cueCount: request.cues.length,
    outputDirectory: request.outputDirectory
  }
  for (const [field, expected] of Object.entries(expectedMetadata)) {
    if (summary[field] !== expected) throw new Error(`MLX synthesis summary ${field} does not match its request.`)
  }
  if (!Array.isArray(summary.generated) || summary.generated.length !== request.cues.length) {
    throw new Error('MLX synthesis summary must contain one generated result per cue.')
  }

  const generated = request.cues.map((cue, index) => {
    const result = summary.generated[index]
    if (typeof result !== 'object' || result === null || Array.isArray(result)) {
      throw new Error(`MLX synthesis result ${index + 1} must be an object.`)
    }
    if (result.id !== cue.id || result.outputFile !== cue.outputFile) {
      throw new Error(`MLX synthesis result ${index + 1} does not match cue ${cue.id}.`)
    }
    if (!Number.isSafeInteger(result.tokenCount) || result.tokenCount <= 0 || result.tokenCount >= request.maxTokens) {
      throw new Error(`MLX synthesis result ${cue.id} has an invalid token count.`)
    }
    if (!Number.isFinite(result.durationSeconds) || result.durationSeconds <= 0) {
      throw new Error(`MLX synthesis result ${cue.id} has an invalid duration.`)
    }
    return {
      id: cue.id,
      outputFile: cue.outputFile,
      tokenCount: result.tokenCount,
      durationSeconds: result.durationSeconds
    }
  })

  return { ...expectedMetadata, generated }
}

export function formatDemoCommandError(command, error) {
  const detail = error instanceof Error ? error.message : String(error)
  return `${command} failed: ${detail}`
}
