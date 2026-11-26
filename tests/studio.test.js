import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { StudioClient, summarizeError, summarizeJob, outputUrl, outputDirectoryName } from '../studio.js'

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), 'walkingwithai-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

function fakeResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, text: async () => typeof body === 'string' ? body : JSON.stringify(body) }
}

test('prepareJob maps fields and keeps asset IDs without uploads', async () => {
  const client = new StudioClient('http://127.0.0.1:7860')
  const request = await client.prepareJob({
    mode: 'r2v', prompt: 'hello', reference_images: ['asset_123'], width: 768,
    duration: 5, upscale_enabled: true, loras: [{ name: 'example.safetensors', strength: 0.5 }],
  }, new AbortController().signal)
  assert.deepEqual(request, {
    feature: 'minimax-h3', mode: 'r2v', inputs: { prompt: 'hello', reference_images: ['asset_123'] },
    parameters: { width: 768, duration: 5, upscale_enabled: true, loras: [{ name: 'example.safetensors', strength: 0.5 }] },
  })
})

test('prepareJob uploads a relative image against the Session workspace', async t => {
  const directory = await temporary(t)
  await writeFile(path.join(directory, 'frame.png'), Buffer.from([1, 2, 3]))
  let form
  const client = new StudioClient('http://127.0.0.1:7860', {
    fetchImpl: async (_url, options) => { form = options.body; return fakeResponse(200, { asset_id: 'uploaded-image' }) },
  })
  const result = await client.prepareJob({ mode: 'i2v', first_frame: 'frame.png' }, new AbortController().signal, directory)
  assert.equal(result.inputs.first_frame, 'uploaded-image')
  assert.equal(form.get('slot'), 'image')
  assert.equal(form.get('file').name, 'frame.png')
})

test('prepareJob validates avatar dependencies before submission', async () => {
  const client = new StudioClient('http://127.0.0.1:7860')
  await assert.rejects(client.prepareJob({ mode: 'avatar', avatar_image: 'portrait' }, new AbortController().signal), /requires driving_audio/)
  await assert.rejects(client.prepareJob({ mode: 't2v', width: 769 }, new AbortController().signal), /multiple of 32/)
  await assert.rejects(client.prepareJob({ mode: 't2v', model_mode: 'custom_model' }, new AbortController().signal), /requires main_model/)
})

test('createJobs uses single and batch endpoints', async () => {
  const calls = []
  const client = new StudioClient('http://127.0.0.1:7860', {
    fetchImpl: async (url, options) => { calls.push({ url: String(url), options }); return fakeResponse(202, { job_id: 'one', status: 'queued' }) },
  })
  await client.createJobs([{ mode: 't2v', prompt: 'one' }], new AbortController().signal)
  await client.createJobs([{ mode: 't2v', prompt: 'one' }, { mode: 't2v', prompt: 'two' }], new AbortController().signal)
  assert.equal(new URL(calls[0].url).pathname, '/api/v1/jobs')
  assert.equal(new URL(calls[1].url).pathname, '/api/v1/jobs/batch')
  assert.equal(JSON.parse(calls[1].options.body).jobs.length, 2)
  assert.ok(calls[0].options.headers['Idempotency-Key'])
})

test('summaries bound prompt and error detail', () => {
  const job = summarizeJob({ job_id: 'j', status: 'failed', prompt: 'p'.repeat(2000), error: { exception_message: 'e'.repeat(5000), traceback: ['large'], current_inputs: { huge: true } } })
  assert.equal(job.prompt.length < 600, true)
  assert.equal(job.error.message.length < 2200, true)
  assert.equal(job.error.traceback, undefined)
  assert.equal(summarizeError(null), null)
})

test('waitForJob polls until completion', async () => {
  let calls = 0
  const client = new StudioClient('http://127.0.0.1:7860', {
    fetchImpl: async () => fakeResponse(200, { job_id: 'j', status: ++calls === 1 ? 'running' : 'completed' }),
  })
  const result = await client.waitForJob('j', { pollSeconds: 0.001 }, new AbortController().signal)
  assert.equal(result.status, 'completed')
  assert.equal(calls, 2)
})

test('downloadOutputs preserves bytes and rejects overwrite', async t => {
  const directory = await temporary(t)
  const bytes = new Uint8Array([0, 1, 2, 255])
  const client = new StudioClient('http://127.0.0.1:7860', {
    fetchImpl: async url => {
      if (String(url).includes('/outputs')) return fakeResponse(200, { outputs: [{ name: 'result.mp4', url: '/view?filename=result.mp4', size: 4, media_type: 'video/mp4' }] })
      if (String(url).includes('/jobs/')) return fakeResponse(200, { job_id: 'job-1', status: 'completed' })
      return { ok: true, status: 200, body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close() } }) }
    },
  })
  const result = await client.downloadOutputs('job-1', directory, new AbortController().signal)
  assert.deepEqual(await readFile(result.files[0].path), Buffer.from(bytes))
  await assert.rejects(client.downloadOutputs('job-1', directory, new AbortController().signal), /Choose another download_directory/)
})

test('downloadOutputs rejects a running job', async t => {
  const directory = await temporary(t)
  const client = new StudioClient('http://127.0.0.1:7860', { fetchImpl: async () => fakeResponse(200, { job_id: 'job-1', status: 'running' }) })
  await assert.rejects(client.downloadOutputs('job-1', directory, new AbortController().signal), /running, not completed/)
})

test('downloadOutputs reports completed jobs without files honestly', async t => {
  const directory = await temporary(t)
  const client = new StudioClient('http://127.0.0.1:7860', {
    fetchImpl: async url => fakeResponse(200, String(url).includes('/outputs') ? { outputs: [] } : { job_id: 'job-1', status: 'completed' }),
  })
  const result = await client.downloadOutputs('job-1', directory, new AbortController().signal)
  assert.equal(result.status, 'completed')
  assert.deepEqual(result.files, [])
})

test('failed downloads remove temporary files', async t => {
  const directory = await temporary(t)
  const client = new StudioClient('http://127.0.0.1:7860', {
    fetchImpl: async url => {
      if (String(url).includes('/outputs')) return fakeResponse(200, { outputs: [{ name: 'broken.mp4', url: '/view?filename=broken.mp4' }] })
      if (String(url).includes('/jobs/')) return fakeResponse(200, { job_id: 'job-1', status: 'completed' })
      return { ok: true, status: 200, body: new ReadableStream({ start(controller) { controller.error(new Error('interrupted')) } }) }
    },
  })
  await assert.rejects(client.downloadOutputs('job-1', directory, new AbortController().signal), /interrupted/)
  const { readdir } = await import('node:fs/promises')
  assert.deepEqual(await readdir(path.join(directory, 'job-1')), [])
})

test('invalid parameter ranges and missing local media fail before upload', async () => {
  const client = new StudioClient('http://127.0.0.1:7860')
  await assert.rejects(client.prepareJob({ mode: 't2v', duration: 20 }, new AbortController().signal), /between 2 and 15/)
  await assert.rejects(client.prepareJob({ mode: 'i2v', first_frame: 'missing.png' }, new AbortController().signal), /Local asset file not found/)
})

test('network failures identify the configured Studio', async () => {
  const client = new StudioClient('http://127.0.0.1:7860', { fetchImpl: async () => { throw new Error('fetch failed') } })
  await assert.rejects(client.health(new AbortController().signal), /Cannot connect.*127\.0\.0\.1:7860/)
})

test('output paths reject traversal and foreign origins', () => {
  assert.throws(() => outputDirectoryName('../secret'), /job_id/)
  assert.throws(() => outputUrl('http://127.0.0.1:7860', { url: 'https://example.com/file' }), /unsafe/)
  assert.equal(String(outputUrl('http://127.0.0.1:7860', { url: '/view?a=1' })), 'http://127.0.0.1:7860/view?a=1')
})
