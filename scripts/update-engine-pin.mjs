import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const defaultPinPath = join(root, 'engine-version.json')
const CHECKSUMS_ASSET = 'SHA256SUMS'
const UPSTREAM_REPOS = ['anomalyco/opencode', 'sst/opencode']
const USER_AGENT = 'snapcode-engine-update'

export const ARTIFACT_SPECS = {
  'aarch64-apple-darwin': { asset: 'opencode-darwin-arm64.zip', binary: 'opencode' },
  'x86_64-apple-darwin': { asset: 'opencode-darwin-x64.zip', binary: 'opencode' },
  'x86_64-pc-windows-msvc': { asset: 'opencode-windows-x64.zip', binary: 'opencode.exe' },
  'x86_64-unknown-linux-gnu': { asset: 'opencode-linux-x64.tar.gz', binary: 'opencode' },
}

function fail(message) {
  console.error(`[engine-pin] ${message}`)
  process.exit(1)
}

export function parseVersion(input) {
  if (typeof input !== 'string') throw new Error(`invalid engine version: ${JSON.stringify(input)}`)
  const raw = input.trim().replace(/^v/i, '')
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(raw)
  if (!match) throw new Error(`invalid engine version: ${JSON.stringify(input)}`)
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  }
}

export function normalizeVersionTag(input) {
  const raw = typeof input === 'string' ? input.trim() : ''
  parseVersion(raw)
  return `v${raw.replace(/^v/i, '')}`
}

export function compareVersions(leftInput, rightInput) {
  const left = parseVersion(leftInput)
  const right = parseVersion(rightInput)
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0
  if (left.prerelease.length === 0) return 1
  if (right.prerelease.length === 0) return -1
  const length = Math.max(left.prerelease.length, right.prerelease.length)
  for (let index = 0; index < length; index += 1) {
    const a = left.prerelease[index]
    const b = right.prerelease[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumeric = /^\d+$/.test(a)
    const bNumeric = /^\d+$/.test(b)
    if (aNumeric && bNumeric) return Number(a) > Number(b) ? 1 : -1
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1
    return a > b ? 1 : -1
  }
  return 0
}

export function isNewerVersion(candidate, current) {
  return compareVersions(candidate, current) > 0
}

export function parseChecksums(text) {
  if (typeof text !== 'string') throw new Error('SHA256SUMS content must be text')
  const checksums = {}
  const lines = text.split(/\r?\n/)
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line)
    if (!match) {
      throw new Error(`unexpected SHA256SUMS line ${index + 1}: ${JSON.stringify(rawLine)}`)
    }
    const name = match[2]
      .trim()
      .replace(/^\.\//, '')
    if (!name) throw new Error(`SHA256SUMS line ${index + 1} has no filename`)
    checksums[name] = match[1].toLowerCase()
  }
  return checksums
}

export function planPinUpdate(release, checksumsText) {
  if (!release || typeof release !== 'object') throw new Error('missing upstream release metadata')
  const version = normalizeVersionTag(release.tag_name)
  const assets = Array.isArray(release.assets) ? release.assets : []
  const assetNames = new Set(assets.map((asset) => asset?.name).filter(Boolean))
  if (!assetNames.has(CHECKSUMS_ASSET)) {
    throw new Error(
      `upstream release ${version} is missing the ${CHECKSUMS_ASSET} asset (available: ${
        [...assetNames].sort().join(', ') || 'none'
      })`,
    )
  }
  const checksums = parseChecksums(checksumsText)
  const artifacts = {}
  for (const [target, spec] of Object.entries(ARTIFACT_SPECS)) {
    if (!assetNames.has(spec.asset)) {
      throw new Error(
        `upstream release ${version} is missing expected asset ${spec.asset} for ${target} (available: ${
          [...assetNames].sort().join(', ') || 'none'
        })`,
      )
    }
    const sha256 = checksums[spec.asset]
    if (!sha256) {
      throw new Error(
        `${CHECKSUMS_ASSET} for ${version} is missing an entry for ${spec.asset} (${target})`,
      )
    }
    artifacts[target] = { asset: spec.asset, sha256, binary: spec.binary }
  }
  return { version, artifacts }
}

export function buildPinUpdate(currentPin, release, checksumsText) {
  if (!currentPin || typeof currentPin.version !== 'string') {
    throw new Error('current pin is missing "version"')
  }
  const planned = planPinUpdate(release, checksumsText)
  if (!isNewerVersion(planned.version, currentPin.version)) {
    throw new Error(
      `upstream release ${planned.version} is not newer than pinned ${currentPin.version}`,
    )
  }
  return { ...currentPin, version: planned.version, artifacts: planned.artifacts }
}

function parseArgs(argv) {
  const options = {
    check: false,
    releaseTag: null,
    notesFile: null,
    repo: null,
    pinFile: defaultPinPath,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check') {
      options.check = true
    } else if (arg === '--release-tag') {
      options.releaseTag = argv[i + 1]
      i += 1
      if (!options.releaseTag) fail('--release-tag requires a git tag')
    } else if (arg.startsWith('--release-tag=')) {
      options.releaseTag = arg.slice('--release-tag='.length)
    } else if (arg === '--notes-file') {
      options.notesFile = argv[i + 1]
      i += 1
      if (!options.notesFile) fail('--notes-file requires a path')
    } else if (arg.startsWith('--notes-file=')) {
      options.notesFile = arg.slice('--notes-file='.length)
    } else if (arg === '--repo') {
      options.repo = argv[i + 1]
      i += 1
      if (!options.repo) fail('--repo requires owner/name')
    } else if (arg.startsWith('--repo=')) {
      options.repo = arg.slice('--repo='.length)
    } else if (arg === '--pin-file') {
      options.pinFile = argv[i + 1]
      i += 1
      if (!options.pinFile) fail('--pin-file requires a path')
      options.pinFile = resolve(options.pinFile)
    } else if (arg.startsWith('--pin-file=')) {
      options.pinFile = resolve(arg.slice('--pin-file='.length))
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/update-engine-pin.mjs [--check] [--release-tag <tag>] ' +
          '[--notes-file <path>] [--repo <owner/name>] [--pin-file <path>]',
      )
      process.exit(0)
    } else {
      fail(`unknown argument: ${arg}`)
    }
  }
  return options
}

function githubHeaders(token) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': USER_AGENT,
    'x-github-api-version': '2022-11-28',
  }
  if (token) headers.authorization = `Bearer ${token}`
  return headers
}

async function fetchRelease(repo, tag, token) {
  const path = tag
    ? `/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    : `/repos/${repo}/releases/latest`
  const response = await fetch(`https://api.github.com${path}`, {
    headers: githubHeaders(token),
    redirect: 'follow',
  })
  if (response.status === 404) return null
  if (!response.ok) {
    const body = await response.text().catch(() => '')
    throw new Error(
      `GitHub API ${path} failed: HTTP ${response.status} ${response.statusText}${
        body ? ` — ${body.slice(0, 300)}` : ''
      }`,
    )
  }
  return response.json()
}

async function resolveRelease(repoOption, tag, token) {
  const repos = repoOption ? [repoOption] : UPSTREAM_REPOS
  let lastError = null
  for (const repo of repos) {
    try {
      const release = await fetchRelease(repo, tag, token)
      if (release) return { repo, release }
      lastError = new Error(`release${tag ? ` ${tag}` : ''} not found in ${repo}`)
    } catch (error) {
      lastError = error
    }
  }
  throw lastError || new Error(`could not resolve upstream release from ${repos.join(', ')}`)
}

async function fetchText(url, token) {
  const headers = { 'user-agent': USER_AGENT }
  if (token && url.startsWith('https://api.github.com/')) headers.authorization = `Bearer ${token}`
  const response = await fetch(url, { headers, redirect: 'follow' })
  if (!response.ok) {
    throw new Error(`failed to download ${url}: HTTP ${response.status} ${response.statusText}`)
  }
  return response.text()
}

function writeGithubOutputs(values) {
  if (!process.env.GITHUB_OUTPUT) return
  const lines = Object.entries(values).map(([key, value]) => {
    const singleLine = String(value ?? '').replace(/\r?\n/g, ' ')
    return `${key}=${singleLine}`
  })
  appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || null
  let pin
  try {
    pin = JSON.parse(readFileSync(options.pinFile, 'utf8'))
  } catch (error) {
    fail(`failed to read ${options.pinFile}: ${error.message}`)
  }
  if (!pin || typeof pin.version !== 'string' || !pin.version.trim()) {
    fail(`${options.pinFile} is missing a pinned "version"`)
  }

  let resolved
  try {
    resolved = await resolveRelease(options.repo, options.releaseTag, token)
  } catch (error) {
    fail(`failed to fetch upstream release: ${error instanceof Error ? error.message : String(error)}`)
  }
  const { repo, release } = resolved
  const latestVersion = normalizeVersionTag(release.tag_name)
  const releaseUrl =
    release.html_url || `https://github.com/${repo}/releases/tag/${encodeURIComponent(latestVersion)}`

  if (!isNewerVersion(latestVersion, pin.version)) {
    console.log(
      `[engine-pin] up to date: pinned ${pin.version}, latest upstream ${latestVersion} (${repo})`,
    )
    writeGithubOutputs({
      update_available: 'false',
      version: pin.version,
      previous_version: pin.version,
      latest_version: latestVersion,
      tag: latestVersion,
      release_url: releaseUrl,
      repo,
    })
    return
  }

  const checksumAsset = (release.assets || []).find((asset) => asset?.name === CHECKSUMS_ASSET)
  if (!checksumAsset) {
    fail(
      `upstream release ${latestVersion} is missing the ${CHECKSUMS_ASSET} asset ` +
        `(available assets: ${(release.assets || [])
          .map((asset) => asset?.name)
          .filter(Boolean)
          .sort()
          .join(', ')})`,
    )
  }
  const checksumUrl = checksumAsset.browser_download_url || checksumAsset.url
  if (!checksumUrl) {
    fail(`upstream release ${latestVersion} has no download URL for ${CHECKSUMS_ASSET}`)
  }

  let checksumsText
  try {
    checksumsText = await fetchText(checksumUrl, token)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }

  let nextPin
  try {
    nextPin = buildPinUpdate(pin, release, checksumsText)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }

  console.log(`[engine-pin] update available: ${pin.version} -> ${nextPin.version} (${repo})`)
  for (const [target, artifact] of Object.entries(nextPin.artifacts)) {
    console.log(`[engine-pin]   ${target}: ${artifact.asset} ${artifact.sha256}`)
  }

  if (options.check) {
    console.log('[engine-pin] --check set; engine-version.json not modified')
    writeGithubOutputs({
      update_available: 'true',
      version: nextPin.version,
      previous_version: pin.version,
      latest_version: latestVersion,
      tag: nextPin.version,
      release_url: releaseUrl,
      repo,
    })
    return
  }

  let notesPath = ''
  if (options.notesFile) {
    notesPath = resolve(options.notesFile)
    const notes = typeof release.body === 'string' && release.body.trim()
      ? release.body.trim()
      : '_No release notes were provided by upstream._'
    writeFileSync(notesPath, `${notes}\n`)
  }

  writeFileSync(options.pinFile, `${JSON.stringify(nextPin, null, 2)}\n`)
  console.log(`[engine-pin] updated ${options.pinFile}`)
  writeGithubOutputs({
    update_available: 'true',
    version: nextPin.version,
    previous_version: pin.version,
    latest_version: latestVersion,
    tag: nextPin.version,
    release_url: releaseUrl,
    repo,
    release_notes_file: notesPath,
  })
}

const invokedDirectly =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (invokedDirectly) {
  main().catch((error) => fail(error instanceof Error ? error.message : String(error)))
}
