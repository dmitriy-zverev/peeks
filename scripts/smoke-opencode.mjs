import { spawn, spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pinPath = join(root, 'engine-version.json')
const binariesDir = join(root, 'src-tauri', 'binaries')
const UNIVERSAL_TARGET = 'universal-apple-darwin'
const STUB_REPLY = 'Привет из мока'
const STUB_TITLE = 'Smoke session'
const MANAGED_SYSTEM_PROMPT =
  'You are Peeks (Пикс in Russian), a friendly and careful personal assistant. Help the user get things done in plain language. Prefer read-only inspection first, keep changes focused and minimal, explain consequential actions before taking them, and ask for confirmation when something is ambiguous or risky.'
const MANAGED_PERMISSIONS = [
  { action: '*', resource: '*', effect: 'ask' },
  { action: 'edit', resource: '*', effect: 'ask' },
  { action: 'shell', resource: '*', effect: 'ask' },
  { action: 'external_directory', resource: '*', effect: 'ask' },
  { action: 'execute', resource: '*', effect: 'ask' },
  { action: 'subagent', resource: '*', effect: 'ask' },
  { action: 'read', resource: '*', effect: 'allow' },
  { action: 'glob', resource: '*', effect: 'allow' },
  { action: 'grep', resource: '*', effect: 'allow' },
  { action: 'skill', resource: '*', effect: 'allow' },
  { action: 'question', resource: '*', effect: 'allow' },
  { action: 'webfetch', resource: '*', effect: 'allow' },
  { action: 'websearch', resource: '*', effect: 'allow' },
]
const MAX_OUTPUT = 2 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 60_000

function fail(message) {
  console.error(`[smoke] ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  let binary = null
  let target = null
  let timeoutMs = DEFAULT_TIMEOUT_MS
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--binary') {
      binary = argv[i + 1]
      i += 1
      if (!binary) fail('--binary requires a path')
    } else if (arg.startsWith('--binary=')) {
      binary = arg.slice('--binary='.length)
    } else if (arg === '--target') {
      target = argv[i + 1]
      i += 1
      if (!target) fail('--target requires a Rust target triple')
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length)
    } else if (arg === '--timeout') {
      const value = Number(argv[i + 1])
      i += 1
      if (!Number.isFinite(value) || value <= 0) fail('--timeout requires milliseconds')
      timeoutMs = value
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/smoke-opencode.mjs [--binary <path>] [--target <rust-target-triple>] [--timeout <ms>]',
      )
      process.exit(0)
    } else {
      fail(`unknown argument: ${arg}`)
    }
  }
  return { binary, target, timeoutMs }
}

function detectHostTarget() {
  const map = {
    'darwin-arm64': 'aarch64-apple-darwin',
    'darwin-x64': 'x86_64-apple-darwin',
    'win32-x64': 'x86_64-pc-windows-msvc',
    'linux-x64': 'x86_64-unknown-linux-gnu',
  }
  const target = map[`${process.platform}-${process.arch}`]
  if (!target) {
    fail(`cannot determine host target triple (${process.platform}/${process.arch}); pass --target or --binary`)
  }
  return target
}

function binaryNameFor(target) {
  return `opencode-${target}${target.includes('windows') ? '.exe' : ''}`
}

function resolveBinary(binaryArg, targetArg) {
  const explicit = binaryArg || process.env.SMOKE_ENGINE_BINARY
  if (explicit) return resolve(explicit)

  const explicitTarget = targetArg || process.env.TAURI_ENV_TARGET_TRIPLE
  const candidates = []
  if (explicitTarget) {
    candidates.push(join(binariesDir, binaryNameFor(explicitTarget.trim())))
  } else {
    candidates.push(join(binariesDir, binaryNameFor(detectHostTarget())))
    if (process.platform === 'darwin') {
      candidates.push(join(binariesDir, binaryNameFor(UNIVERSAL_TARGET)))
    }
  }

  const found = candidates.find((candidate) => existsSync(candidate))
  if (!found) {
    fail(
      `engine binary not found. Tried: ${candidates.join(', ')}. ` +
        'Run "pnpm stage:engine" first or pass --binary <path>.',
    )
  }
  return found
}

function checkExecutable(binaryPath) {
  if (!existsSync(binaryPath)) {
    fail(`engine binary not found: ${binaryPath}`)
  }
  if (!statSync(binaryPath).isFile()) {
    fail(`engine binary is not a file: ${binaryPath}`)
  }
  if (process.platform !== 'win32') {
    try {
      accessSync(binaryPath, constants.X_OK)
    } catch {
      fail(`engine binary is not executable: ${binaryPath}`)
    }
  }
}

function loadPinnedVersion() {
  let pin
  try {
    pin = JSON.parse(readFileSync(pinPath, 'utf8'))
  } catch (error) {
    fail(`failed to read ${pinPath}: ${error.message}`)
  }
  if (!pin || typeof pin.version !== 'string' || !pin.version.trim()) {
    fail('engine-version.json is missing a pinned "version"')
  }
  return pin.version.trim().replace(/^v/i, '')
}

function truncate(value, limit = 4000) {
  if (value.length <= limit) return value
  return `...${value.slice(value.length - limit)}`
}

function formatDiagnostics(result) {
  const parts = []
  if (result.timedOut) parts.push('command timed out')
  if (result.signal) parts.push(`signal ${result.signal}`)
  if (result.code !== null && result.code !== 0) parts.push(`exit code ${result.code}`)
  if (result.stderr.trim()) parts.push(`stderr:\n${truncate(result.stderr.trim())}`)
  if (result.stdout.trim()) parts.push(`stdout:\n${truncate(result.stdout.trim())}`)
  return parts.join('\n')
}

function terminateProcessTree(child, signal) {
  if (!child || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      process.kill(-child.pid, signal)
    }
  } catch {
    try {
      child.kill(signal)
    } catch {
      // Process already exited.
    }
  }
}

function runCommand(binary, args, { env, cwd, timeoutMs }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(binary, args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let killTimer = null

    const append = (current, chunk) =>
      current.length >= MAX_OUTPUT ? current : current + chunk.toString('utf8')

    const timer = setTimeout(() => {
      timedOut = true
      terminateProcessTree(child, 'SIGTERM')
      killTimer = setTimeout(() => terminateProcessTree(child, 'SIGKILL'), 2000)
      killTimer.unref()
    }, timeoutMs)

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      resolvePromise(result)
    }

    child.stdout.on('data', (chunk) => {
      stdout = append(stdout, chunk)
    })
    child.stderr.on('data', (chunk) => {
      stderr = append(stderr, chunk)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      if (killTimer) clearTimeout(killTimer)
      if (settled) return
      settled = true
      rejectPromise(error)
    })
    child.on('close', (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut })
    })
    child.stdin.end()
  })
}

function readTextContent(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part
        if (part && typeof part.text === 'string') return part.text
        return ''
      })
      .join('\n')
  }
  return ''
}

function looksLikeTitleRequest(body) {
  if (Array.isArray(body?.tools) && body.tools.length > 0) return false
  const messages = Array.isArray(body?.messages) ? body.messages : []
  return messages.some((message) => {
    const text = readTextContent(message?.content)
    return message?.role === 'system' && /\b(?:title|name conversations)\b/i.test(text)
  })
}

function startStubServer() {
  const requests = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'echo', object: 'model', created: 0, owned_by: 'mock' }],
        }),
      )
      return
    }
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      requests.push({ method: req.method, path: url.pathname, headers: req.headers, body: null })
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `unexpected ${req.method} ${url.pathname}` } }))
      return
    }

    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      let body = null
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        body = null
      }
      requests.push({ method: req.method, path: url.pathname, headers: req.headers, body })

      const titleRequest = looksLikeTitleRequest(body)
      const content = titleRequest ? STUB_TITLE : STUB_REPLY
      const half = titleRequest ? content.slice(0, 5) : content.slice(0, 7)
      const rest = content.slice(half.length)
      const id = `chatcmpl-smoke-${requests.length}`
      const created = Math.floor(Date.now() / 1000)
      const chunk = (choices, extra = {}) =>
        `data: ${JSON.stringify({
          id,
          object: 'chat.completion.chunk',
          created,
          model: 'echo',
          choices,
          ...extra,
        })}\n\n`

      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      })
      res.write(
        chunk([{ index: 0, delta: { role: 'assistant', content: half }, finish_reason: null }]),
      )
      if (rest) {
        res.write(chunk([{ index: 0, delta: { content: rest }, finish_reason: null }]))
      }
      res.write(
        chunk([{ index: 0, delta: {}, finish_reason: 'stop' }], {
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
      )
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })

  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        rejectPromise(new Error('stub server did not report a TCP port'))
        return
      }
      resolvePromise({
        server,
        requests,
        baseURL: `http://127.0.0.1:${address.port}/v1`,
      })
    })
  })
}

function buildProfileConfig(baseURL) {
  return {
    $schema: 'https://opencode.ai/config.json',
    update: 'disable',
    default_agent: 'build',
    model: 'mock/echo',
    providers: {
      mock: {
        name: 'Mock',
        env: ['MOCK_API_KEY'],
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL },
        models: { echo: { name: 'Echo' } },
      },
    },
    agents: {
      build: {
        system: MANAGED_SYSTEM_PROMPT,
      },
    },
    permissions: MANAGED_PERMISSIONS,
  }
}

function createIsolatedEnv(tempRoot, profileDir) {
  const homeDir = join(tempRoot, 'home')
  mkdirSync(homeDir, { recursive: true })
  const env = { ...process.env }
  for (const key of [
    'OPENCODE_CONFIG',
    'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_SERVER_PASSWORD',
    'OPENCODE_PASSWORD',
    'OPENCODE_CONFIG_DIR',
    'OPENCODE_DISABLE_PROJECT_CONFIG',
    'OPENCODE_CONFIG_PROJECT_DISABLE',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_CACHE_HOME',
    'XDG_STATE_HOME',
  ]) {
    delete env[key]
  }
  const xdgConfig = join(homeDir, '.config')
  const xdgData = join(homeDir, '.local', 'share')
  const xdgCache = join(homeDir, '.cache')
  const xdgState = join(homeDir, '.local', 'state')
  for (const dir of [xdgConfig, xdgData, xdgCache, xdgState]) mkdirSync(dir, { recursive: true })
  return {
    ...env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    XDG_STATE_HOME: xdgState,
    OPENCODE_CONFIG_DIR: profileDir,
    OPENCODE_CONFIG_PROJECT_DISABLE: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    MOCK_API_KEY: 'test',
    NO_COLOR: '1',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  }
}

function walkObjects(value, visit) {
  if (Array.isArray(value)) {
    for (const item of value) walkObjects(item, visit)
    return
  }
  if (!value || typeof value !== 'object') return
  visit(value)
  for (const item of Object.values(value)) walkObjects(item, visit)
}

function expectSuccess(result, label) {
  if (result.timedOut) {
    throw new Error(`${label} timed out\n${formatDiagnostics(result)}`)
  }
  if (result.code !== 0) {
    throw new Error(`${label} exited with code ${result.code}\n${formatDiagnostics(result)}`)
  }
}

function checkVersion(result, expectedVersion) {
  expectSuccess(result, '--version')
  const output = result.stdout.trim()
  const match = /v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/.exec(output)
  if (!match) {
    throw new Error(`could not find a version in output: ${JSON.stringify(output)}`)
  }
  if (match[1] !== expectedVersion) {
    throw new Error(`version mismatch: expected ${expectedVersion}, got ${match[1]} (${JSON.stringify(output)})`)
  }
  return output
}

function checkDebugConfig(result, baseURL) {
  expectSuccess(result, 'debug config')
  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`debug config output is not JSON: ${error.message}\n${formatDiagnostics(result)}`)
  }

  let hasPrompt = false
  let hasProvider = false
  let hasModel = false
  let hasPermissions = false
  let hasUpdateDisabled = false

  walkObjects(parsed, (node) => {
    if (node.agents?.build?.system === MANAGED_SYSTEM_PROMPT) hasPrompt = true
    if (node.update === 'disable') hasUpdateDisabled = true
    if (node.providers?.mock) {
      const provider = node.providers.mock
      if (
        provider.package === '@opencode/ai/providers/openai-compatible' &&
        provider.settings?.baseURL === baseURL &&
        provider.models?.echo
      ) {
        hasProvider = true
      }
    }
    if (node.model === 'mock/echo' || (node.model?.providerID === 'mock' && node.model?.model === 'echo')) {
      hasModel = true
    }
    if (Array.isArray(node.permissions)) {
      const rules = node.permissions
      const hasRule = (action, resource, effect) =>
        rules.some((rule) => rule.action === action && rule.resource === resource && rule.effect === effect)
      if (
        hasRule('*', '*', 'ask') &&
        hasRule('edit', '*', 'ask') &&
        hasRule('shell', '*', 'ask') &&
        hasRule('external_directory', '*', 'ask') &&
        hasRule('execute', '*', 'ask') &&
        hasRule('subagent', '*', 'ask') &&
        hasRule('read', '*', 'allow') &&
        hasRule('glob', '*', 'allow') &&
        hasRule('grep', '*', 'allow') &&
        hasRule('skill', '*', 'allow') &&
        hasRule('question', '*', 'allow') &&
        hasRule('webfetch', '*', 'allow') &&
        hasRule('websearch', '*', 'allow')
      ) {
        hasPermissions = true
      }
    }
  })

  const missing = []
  if (!hasPrompt) missing.push('managed agents.build.system prompt')
  if (!hasProvider) missing.push('mock provider (package/baseURL/model)')
  if (!hasModel) missing.push('default model mock/echo')
  if (!hasPermissions) missing.push('V2 permission rules')
  if (!hasUpdateDisabled) missing.push('update: disable')
  if (missing.length > 0) {
    throw new Error(`debug config is missing: ${missing.join(', ')}`)
  }
  return 'managed system prompt, mock provider/model, permissions and update policy present'
}

function checkAuthList(result) {
  expectSuccess(result, 'auth list')
  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch (error) {
    throw new Error(`auth list output is not JSON: ${error.message}\n${formatDiagnostics(result)}`)
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`auth list output is not a JSON array: ${JSON.stringify(parsed).slice(0, 200)}`)
  }
  const mock = parsed.find((entry) => {
    if (!entry || typeof entry !== 'object') return false
    return [entry.id, entry.providerID, entry.provider, entry.name].includes('mock')
  })
  if (mock) {
    const connections = Array.isArray(mock.connections) ? mock.connections : []
    if (!connections.some((connection) => connection && connection.type === 'env')) {
      throw new Error(`mock provider entry has no env connection: ${JSON.stringify(mock).slice(0, 300)}`)
    }
    return `JSON array with mock env connection (${parsed.length} providers)`
  }
  if (parsed.length === 0) {
    throw new Error('auth list returned an empty JSON array')
  }
  return `JSON array (${parsed.length} providers; mock not listed)`
}

function checkModels(result) {
  expectSuccess(result, 'models')
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const match = lines.find((line) => line === 'mock/echo' || line.startsWith('mock/echo '))
  if (!match) {
    throw new Error(`mock/echo not listed in models output: ${JSON.stringify(truncate(result.stdout, 1000))}`)
  }
  return `mock/echo listed (${lines.length} models)`
}

function checkRun(result, requests) {
  expectSuccess(result, 'run')
  const lines = result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) {
    throw new Error(`run produced no JSON events\n${formatDiagnostics(result)}`)
  }
  const events = []
  for (const [index, line] of lines.entries()) {
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      throw new Error(
        `run line ${index + 1} is not valid NDJSON (${error.message}): ${JSON.stringify(truncate(line, 500))}`,
      )
    }
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') {
      throw new Error(`run line ${index + 1} is not a structured event: ${JSON.stringify(truncate(line, 500))}`)
    }
    events.push(event)
  }

  const types = new Set(events.map((event) => event.type))
  for (const required of ['step_start', 'text', 'step_finish']) {
    if (!types.has(required)) {
      throw new Error(`run events missing "${required}" (got: ${[...types].join(', ')})`)
    }
  }
  if (types.has('error')) {
    const errorEvent = events.find((event) => event.type === 'error')
    throw new Error(`run emitted an error event: ${JSON.stringify(errorEvent).slice(0, 500)}`)
  }
  const text = events
    .filter((event) => event.type === 'text')
    .map((event) => event.part?.text ?? event.text ?? '')
    .join('')
  if (!text.includes(STUB_REPLY)) {
    throw new Error(`run text did not include the stub reply ${JSON.stringify(STUB_REPLY)}: ${JSON.stringify(text)}`)
  }

  const completions = requests.filter(
    (request) => request.method === 'POST' && /\/chat\/completions$/.test(request.path),
  )
  if (completions.length === 0) {
    throw new Error('stub server received no chat completions request')
  }
  const assistantRequest = completions.find((request) => {
    const messages = Array.isArray(request.body?.messages) ? request.body.messages : []
    return messages.some(
      (message) =>
        message?.role === 'system' && readTextContent(message.content).includes(MANAGED_SYSTEM_PROMPT),
    )
  })
  if (!assistantRequest) {
    const roles = completions.flatMap((request) =>
      (Array.isArray(request.body?.messages) ? request.body.messages : []).map(
        (message) => `${message?.role}:${readTextContent(message?.content).slice(0, 40)}`,
      ),
    )
    throw new Error(
      `no stub request carried the managed system prompt in a system message (messages: ${roles.join(' | ')})`,
    )
  }
  return `${events.length} NDJSON events (${[...types].join(', ')}), stub received system prompt (${completions.length} completion requests)`
}

async function main() {
  const { binary: binaryArg, target: targetArg, timeoutMs } = parseArgs(process.argv.slice(2))
  const binaryPath = resolveBinary(binaryArg, targetArg)
  checkExecutable(binaryPath)
  const expectedVersion = loadPinnedVersion()

  console.log(`[smoke] binary: ${binaryPath}`)
  console.log(`[smoke] pinned version: ${expectedVersion}`)

  const tempRoot = mkdtempSync(join(tmpdir(), 'peeks-smoke-'))
  const profileDir = join(tempRoot, 'config')
  const workspaceDir = join(tempRoot, 'work')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  let stub = null
  let passed = 0
  const checks = 5

  try {
    stub = await startStubServer()
    writeFileSync(
      join(profileDir, 'opencode.json'),
      `${JSON.stringify(buildProfileConfig(stub.baseURL), null, 2)}\n`,
    )
    const env = createIsolatedEnv(tempRoot, profileDir)
    const baseOptions = { env, cwd: workspaceDir, timeoutMs }

    const version = await runCommand(binaryPath, ['--version'], { ...baseOptions, timeoutMs: 15_000 })
    console.log(`PASS  version: ${checkVersion(version, expectedVersion)}`)
    passed += 1

    const config = await runCommand(binaryPath, ['debug', 'config', '--standalone'], baseOptions)
    console.log(`PASS  config: ${checkDebugConfig(config, stub.baseURL)}`)
    passed += 1

    const auth = await runCommand(
      binaryPath,
      ['auth', 'list', '--format', 'json', '--standalone'],
      baseOptions,
    )
    console.log(`PASS  auth: ${checkAuthList(auth)}`)
    passed += 1

    const models = await runCommand(binaryPath, ['models', '--standalone'], baseOptions)
    console.log(`PASS  models: ${checkModels(models)}`)
    passed += 1

    const run = await runCommand(
      binaryPath,
      ['run', '--standalone', '--format', 'json', 'Say hello'],
      baseOptions,
    )
    console.log(`PASS  run: ${checkRun(run, stub.requests)}`)
    passed += 1

    console.log(`SMOKE PASS: ${passed}/${checks} checks passed`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`FAIL  check ${passed + 1}/${checks}: ${message}`)
    console.error(`SMOKE FAIL: ${passed}/${checks} checks passed`)
    process.exitCode = 1
  } finally {
    if (stub) {
      stub.server.closeAllConnections?.()
      await new Promise((resolvePromise) => stub.server.close(() => resolvePromise()))
    }
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
