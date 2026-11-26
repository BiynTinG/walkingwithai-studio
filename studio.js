import { randomUUID } from 'node:crypto'
import { open, mkdir, stat, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'canceled'])
const MIME_TYPES = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
}
const INPUT_FIELDS = ['prompt', 'first_frame', 'last_frame', 'avatar_image', 'driving_audio', 'voice_reference_audio', 'dialogue_language', 'dialogue_text']
const INPUT_ARRAY_FIELDS = ['reference_images', 'reference_videos', 'reference_audios']
const PARAMETER_FIELDS = ['width', 'height', 'duration', 'quality_mode', 'inference_steps', 'model_mode', 'main_model', 'seed', 'upscale_enabled', 'upscale_mode', 'upscale_scale', 'frame_interpolation_enabled', 'frame_interpolation_multiplier', 'ref_image_size', 'avatar_audio_mode', 'avatar_style', 'loras']

export function boundedText(value, limit = 1000) {
  if (typeof value !== 'string') return value
  return value.length <= limit ? value : `${value.slice(0, limit)}… [truncated ${value.length - limit} characters]`
}

export function summarizeError(error) {
  if (error === null || error === undefined) return null
  if (typeof error === 'string') return boundedText(error, 2000)
  return {
    node_id: error.node_id,
    node_type: error.node_type,
    exception_type: error.exception_type,
    message: boundedText(error.exception_message ?? error.message, 2000),
  }
}

export function summarizeJob(job) {
  return {
    job_id: job.job_id,
    status: job.status,
    progress: job.progress,
    position: job.position,
    mode: job.mode,
    prompt: boundedText(job.prompt, 500),
    width: job.width,
    height: job.height,
    duration: job.duration,
    model: job.model,
    steps: job.steps,
    seed: job.seed,
    current_node: job.current_node,
    error: summarizeError(job.error),
    submitted_at: job.submitted_at,
    started_at: job.started_at,
    completed_at: job.completed_at,
  }
}

export function outputUrl(baseUrl, output) {
  if (typeof output.url !== 'string' || !output.url.startsWith('/')) throw new Error('Studio returned an unsafe output URL')
  const url = new URL(output.url, baseUrl)
  const origin = new URL(baseUrl).origin
  if (url.origin !== origin) throw new Error('Studio returned an output URL on another origin')
  return url
}

export function outputDirectoryName(jobId) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(jobId)) throw new Error('job_id must contain only letters, numbers, underscores, or hyphens')
  return jobId
}

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason)
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    function abort() { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
  })
}

export class StudioClient {
  constructor(baseUrl, { timeoutMs = 120000, fetchImpl = fetch } = {}) {
    this.baseUrl = new URL(baseUrl)
    if (!['http:', 'https:'].includes(this.baseUrl.protocol)) throw new Error('baseUrl must use HTTP or HTTPS')
    this.baseUrl.pathname = this.baseUrl.pathname.replace(/\/+$/, '')
    this.timeoutMs = timeoutMs
    this.fetch = fetchImpl
  }

  async request(pathname, { method = 'GET', body, headers = {}, signal } = {}) {
    let response
    try {
      response = await this.fetch(new URL(pathname, this.baseUrl), {
        method, body, headers: { Accept: 'application/json', ...headers }, signal,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      throw new Error(`Cannot connect to WalkingwithAI Studio at ${this.baseUrl.origin}. Check that Studio is running and the plugin baseUrl is correct.`, { cause: error })
    }
    const text = await response.text()
    let data
    try { data = text === '' ? null : JSON.parse(text) } catch { throw new Error(`Studio returned non-JSON response (HTTP ${response.status}): ${boundedText(text, 500)}`) }
    if (!response.ok) {
      const detail = typeof data?.detail === 'string' ? data.detail : JSON.stringify(data?.detail ?? data)
      throw new Error(`Studio request failed (HTTP ${response.status}): ${boundedText(detail, 2000)}`)
    }
    return data
  }

  health(signal) { return this.request('/api/v1/health', { signal }) }
  capabilities(signal) { return this.request('/api/v1/capabilities', { signal }) }
  job(jobId, signal) { return this.request(`/api/v1/jobs/${encodeURIComponent(jobId)}`, { signal }) }
  outputs(jobId, signal) { return this.request(`/api/v1/jobs/${encodeURIComponent(jobId)}/outputs`, { signal }) }
  cancel(jobId, signal) { return this.request(`/api/v1/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST', signal }) }

  listJobs({ status, limit = 20, cursor }, signal) {
    const query = new URLSearchParams({ limit: String(limit) })
    if (status) query.set('status', status)
    if (cursor) query.set('cursor', cursor)
    return this.request(`/api/v1/jobs?${query}`, { signal })
  }

  async uploadAsset({ filePath, assetType = 'image', slot = 'asset' }, signal) {
    const info = await stat(filePath)
    if (!info.isFile()) throw new Error(`Asset is not a regular file: ${filePath}`)
    if (info.size === 0) throw new Error(`Asset is empty: ${filePath}`)
    const form = new FormData()
    form.set('slot', slot)
    const stream = Readable.toWeb((await open(filePath)).createReadStream())
    form.set('file', new File([stream], path.basename(filePath), { type: MIME_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream' }))
    const query = new URLSearchParams({ asset_type: assetType })
    const result = await this.request(`/api/v1/assets?${query}`, { method: 'POST', body: form, signal })
    return { ...result, source_path: filePath }
  }

  async resolveAsset(value, assetType, signal, cwd) {
    if (typeof value !== 'string' || value.trim() === '') throw new Error(`${assetType} asset must be a non-empty asset ID or local path`)
    const looksLikePath = value.includes('/') || value.includes('\\') || path.isAbsolute(value)
    if (!looksLikePath) {
      try {
        if (!(await stat(path.resolve(cwd, value))).isFile()) return value
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EINVAL'].includes(error.code)) {
          if (Object.hasOwn(MIME_TYPES, path.extname(value).toLowerCase())) throw new Error(`Local asset file not found: ${path.resolve(cwd, value)}. Check the path, or supply a Studio asset ID.`)
          return value
        }
        throw error
      }
    } else if (/^(asset|upload|uploads):\/\//i.test(value)) return value
    let filePath
    try { filePath = path.resolve(cwd, value) } catch {
      if (!looksLikePath) return value
      throw new Error(`Invalid ${assetType} asset path: ${value}`)
    }
    const uploaded = await this.uploadAsset({ filePath, assetType, slot: assetType }, signal)
    const id = uploaded.asset_id ?? uploaded.id ?? uploaded.path ?? uploaded.filename ?? uploaded.name ?? uploaded.url
    if (typeof id !== 'string' || id === '') throw new Error(`Studio upload did not return an asset ID: ${JSON.stringify(uploaded)}`)
    return id
  }

  async prepareJob(spec, signal, cwd = process.cwd()) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('Each job must be an object')
    if (!['t2v', 'i2v', 'r2v', 'avatar'].includes(spec.mode)) throw new Error('job.mode must be t2v, i2v, r2v, or avatar')
    const ranges = { width: [256, 2160], height: [256, 2160], duration: [2, 15], inference_steps: [1, 50], frame_interpolation_multiplier: [2, 100] }
    for (const [key, [minimum, maximum]] of Object.entries(ranges)) {
      if (spec[key] !== undefined && (typeof spec[key] !== 'number' || spec[key] < minimum || spec[key] > maximum)) throw new Error(`${key} must be between ${minimum} and ${maximum}`)
    }
    if (spec.prompt !== undefined && (typeof spec.prompt !== 'string' || spec.prompt.length > 7000)) throw new Error('prompt must be a string of at most 7000 characters')
    if (spec.dialogue_text !== undefined && (typeof spec.dialogue_text !== 'string' || spec.dialogue_text.length > 200)) throw new Error('dialogue_text must be at most 200 characters')
    for (const [key, maximum] of [['reference_images', 9], ['reference_videos', 3], ['reference_audios', 3], ['loras', 10]]) {
      if (spec[key] !== undefined && (!Array.isArray(spec[key]) || spec[key].length > maximum)) throw new Error(`${key} must be an array of at most ${maximum} items`)
    }
    for (const lora of spec.loras ?? []) {
      if (typeof lora?.name !== 'string' || !lora.name || (lora.strength !== undefined && (typeof lora.strength !== 'number' || lora.strength < 0 || lora.strength > 2))) throw new Error('Each LoRA needs a name and a strength between 0 and 2')
    }
    const inputs = {}
    const parameters = {}
    for (const key of [...INPUT_FIELDS, ...INPUT_ARRAY_FIELDS, ...PARAMETER_FIELDS, 'feature']) {
      if (Object.hasOwn(spec, key) && spec[key] !== undefined) {
        if (INPUT_ARRAY_FIELDS.includes(key)) inputs[key] = spec[key]
        else if (PARAMETER_FIELDS.includes(key)) parameters[key] = spec[key]
        else if (key !== 'feature') inputs[key] = spec[key]
      }
    }
    for (const key of ['first_frame', 'last_frame', 'avatar_image']) {
      if (inputs[key] !== undefined) inputs[key] = await this.resolveAsset(inputs[key], 'image', signal, cwd)
    }
    for (const key of ['driving_audio', 'voice_reference_audio']) {
      if (inputs[key] !== undefined) inputs[key] = await this.resolveAsset(inputs[key], 'audio', signal, cwd)
    }
    for (const key of INPUT_ARRAY_FIELDS) {
      if (inputs[key] === undefined) continue
      if (!Array.isArray(inputs[key])) throw new Error(`${key} must be an array`)
      inputs[key] = await Promise.all(inputs[key].map(value => this.resolveAsset(value, key === 'reference_images' ? 'image' : key === 'reference_videos' ? 'video' : 'audio', signal, cwd)))
    }
    if (spec.mode === 'avatar' && !inputs.avatar_image) throw new Error('avatar mode requires avatar_image')
    const audioMode = parameters.avatar_audio_mode ?? 'audio_reuse'
    if (spec.mode === 'avatar' && audioMode === 'audio_reuse' && !inputs.driving_audio) throw new Error('avatar audio_reuse mode requires driving_audio')
    if (spec.mode === 'avatar' && audioMode === 'voice_reference' && (!inputs.voice_reference_audio || !inputs.dialogue_text)) throw new Error('avatar voice_reference mode requires voice_reference_audio and dialogue_text')
    if (parameters.model_mode === 'custom_model' && !parameters.main_model) throw new Error('custom_model requires main_model')
    if (parameters.width !== undefined && parameters.width % 32 !== 0) throw new Error('width must be a multiple of 32')
    if (parameters.height !== undefined && parameters.height % 32 !== 0) throw new Error('height must be a multiple of 32')
    return { feature: spec.feature ?? 'minimax-h3', mode: spec.mode, inputs, parameters }
  }

  async createJobs(specs, signal, cwd = process.cwd()) {
    const jobs = []
    for (const spec of specs) jobs.push(await this.prepareJob(spec, signal, cwd))
    return this.request(jobs.length === 1 ? '/api/v1/jobs' : '/api/v1/jobs/batch', {
      method: 'POST', body: JSON.stringify(jobs.length === 1 ? jobs[0] : { jobs }),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, signal,
    })
  }

  async waitForJob(jobId, { timeoutSeconds = 1800, pollSeconds = 5 } = {}, signal) {
    const deadline = Date.now() + timeoutSeconds * 1000
    while (Date.now() <= deadline) {
      const job = await this.job(jobId, signal)
      if (TERMINAL_STATUSES.has(job.status)) return job
      await sleep(Math.min(pollSeconds * 1000, Math.max(1, deadline - Date.now())), signal)
    }
    throw new Error(`Job ${jobId} is still running after ${timeoutSeconds}s; check it later with video_jobs status.`)
  }

  async downloadOutputs(jobId, directory, signal) {
    const job = await this.job(jobId, signal)
    if (job.status !== 'completed') throw new Error(`Job ${jobId} is ${job.status}, not completed. Check its status before downloading.`)
    const payload = await this.outputs(jobId, signal)
    const targetDirectory = path.resolve(directory, outputDirectoryName(jobId))
    await mkdir(targetDirectory, { recursive: true })
    const files = []
    for (const output of payload.outputs ?? []) {
      if (typeof output.name !== 'string' || ['', '.', '..'].includes(output.name) || /[\\/]/.test(output.name)) throw new Error('Studio returned an unsafe output filename')
      const target = path.join(targetDirectory, output.name)
      const temporary = path.join(targetDirectory, `.${output.name}.${randomUUID()}.part`)
      try {
        const response = await this.fetch(outputUrl(this.baseUrl, output), { signal })
        if (!response.ok || !response.body) throw new Error(`Output download failed (HTTP ${response.status}): ${output.name}`)
        const handle = await open(temporary, 'wx')
        try { await pipeline(Readable.fromWeb(response.body), handle.createWriteStream()) }
        finally { await handle.close() }
        const reservation = await open(target, 'wx')
        await reservation.close()
        await rename(temporary, target)
        files.push({ path: target, name: output.name, size: output.size, media_type: output.media_type, width: output.width, height: output.height, duration: output.duration })
      } catch (error) {
        await rm(temporary, { force: true })
        if (error.code === 'EEXIST') throw new Error(`Output already exists: ${target}. Choose another download_directory to keep both files.`, { cause: error })
        throw error
      }
    }
    return { job_id: jobId, status: job.status, files }
  }
}
