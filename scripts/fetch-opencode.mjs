import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { inflateRawSync, gunzipSync } from 'node:zlib'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pinPath = join(root, 'engine-version.json')
const binariesDir = join(root, 'src-tauri', 'binaries')
const releaseBase = 'https://github.com/sst/opencode/releases/download'
const UNIVERSAL_TARGET = 'universal-apple-darwin'
const MACOS_TARGETS = ['aarch64-apple-darwin', 'x86_64-apple-darwin']

function fail(message) {
  console.error(`[stage:engine] ${message}`)
  process.exit(1)
}

function parseArgs(argv) {
  let target = null
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--target') {
      target = argv[i + 1]
      i += 1
      if (!target) fail('--target requires a Rust target triple')
    } else if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length)
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/fetch-opencode.mjs [--target <rust-target-triple>]')
      process.exit(0)
    } else {
      fail(`unknown argument: ${arg}`)
    }
  }
  return { target }
}

function detectHostTarget() {
  const rustc = process.env.RUSTC || 'rustc'
  const result = spawnSync(rustc, ['-vV'], { encoding: 'utf8' })
  if (result.status === 0) {
    const match = /^host:\s*(\S+)/m.exec(result.stdout || '')
    if (match) return match[1]
  }
  const platform = process.platform
  const arch = process.arch
  const key = `${platform}-${arch}`
  const map = {
    'darwin-arm64': 'aarch64-apple-darwin',
    'darwin-x64': 'x86_64-apple-darwin',
    'win32-x64': 'x86_64-pc-windows-msvc',
    'linux-x64': 'x86_64-unknown-linux-gnu',
  }
  if (map[key]) return map[key]
  fail(`cannot determine host target triple (${platform}/${arch}); pass --target`)
}

function resolveTarget(cliTarget) {
  const target = (cliTarget || process.env.TAURI_ENV_TARGET_TRIPLE || detectHostTarget()).trim()
  if (!target) fail('target triple is empty')
  return target
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function loadPin() {
  let pin
  try {
    pin = JSON.parse(readFileSync(pinPath, 'utf8'))
  } catch (error) {
    fail(`failed to read ${pinPath}: ${error.message}`)
  }
  if (!pin || typeof pin.version !== 'string' || !pin.version.trim()) {
    fail('engine-version.json is missing a pinned "version"')
  }
  if (!pin.artifacts || typeof pin.artifacts !== 'object') {
    fail('engine-version.json is missing "artifacts"')
  }
  return pin
}

function artifactFor(pin, target) {
  const artifact = pin.artifacts[target]
  if (!artifact) {
    fail(`no pinned artifact for target ${target} in engine-version.json`)
  }
  for (const field of ['asset', 'sha256', 'binary']) {
    if (typeof artifact[field] !== 'string' || !artifact[field].trim()) {
      fail(`artifact ${target} is missing "${field}" in engine-version.json`)
    }
  }
  return artifact
}

function cacheDir(pin) {
  return join(root, 'src-tauri', 'target', 'engine-cache', pin.version.trim())
}

async function downloadArchive(pin, artifact) {
  const dir = cacheDir(pin)
  mkdirSync(dir, { recursive: true })
  const cachePath = join(dir, artifact.asset)
  const expected = artifact.sha256.toLowerCase()

  if (existsSync(cachePath)) {
    const cached = readFileSync(cachePath)
    const actual = sha256(cached)
    if (actual === expected) {
      console.log(`[stage:engine] using cached ${artifact.asset}`)
      return cached
    }
    console.warn(
      `[stage:engine] cached ${artifact.asset} checksum mismatch (${actual}); re-downloading`,
    )
    rmSync(cachePath, { force: true })
  }

  const url = `${releaseBase}/${pin.version.trim()}/${artifact.asset}`
  console.log(`[stage:engine] downloading ${url}`)
  let response
  try {
    response = await fetch(url, { redirect: 'follow' })
  } catch (error) {
    fail(`failed to download ${artifact.asset}: ${error.message}`)
  }
  if (!response.ok) {
    fail(`failed to download ${artifact.asset}: HTTP ${response.status} ${response.statusText}`)
  }
  const buffer = Buffer.from(await response.arrayBuffer())
  const actual = sha256(buffer)
  if (actual !== expected) {
    fail(
      `SHA-256 mismatch for ${artifact.asset}: expected ${expected}, got ${actual}`,
    )
  }
  const tempPath = `${cachePath}.tmp`
  writeFileSync(tempPath, buffer)
  renameSync(tempPath, cachePath)
  return buffer
}

function readZipEntry(archive, binaryName) {
  const minEocdSize = 22
  const maxComment = 65535
  let eocd = -1
  for (
    let offset = archive.length - minEocdSize;
    offset >= Math.max(0, archive.length - minEocdSize - maxComment);
    offset -= 1
  ) {
    if (archive.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset
      break
    }
  }
  if (eocd < 0) throw new Error('invalid zip: end of central directory not found')
  const entryCount = archive.readUInt16LE(eocd + 10)
  let cursor = archive.readUInt32LE(eocd + 16)
  for (let index = 0; index < entryCount; index += 1) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('invalid zip: central directory entry not found')
    }
    const method = archive.readUInt16LE(cursor + 10)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const name = archive
      .subarray(cursor + 46, cursor + 46 + nameLength)
      .toString('utf8')
    if (name.replace(/\\/g, '/').split('/').pop() === binaryName) {
      if (archive.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new Error('invalid zip: local file header not found')
      }
      const localNameLength = archive.readUInt16LE(localOffset + 26)
      const localExtraLength = archive.readUInt16LE(localOffset + 28)
      const dataStart = localOffset + 30 + localNameLength + localExtraLength
      const data = archive.subarray(dataStart, dataStart + compressedSize)
      if (method === 0) return data
      if (method === 8) return inflateRawSync(data)
      throw new Error(`unsupported zip compression method ${method}`)
    }
    cursor += 46 + nameLength + extraLength + commentLength
  }
  throw new Error(`archive does not contain ${binaryName}`)
}

function readTarGzEntry(archive, binaryName) {
  const tar = gunzipSync(archive)
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((byte) => byte === 0)) break
    const name = header
      .subarray(0, 100)
      .toString('utf8')
      .replace(/\0.*$/, '')
    const prefix = header
      .subarray(345, 500)
      .toString('utf8')
      .replace(/\0.*$/, '')
    const fullName = prefix ? `${prefix}/${name}` : name
    const sizeText = header
      .subarray(124, 136)
      .toString('utf8')
      .replace(/\0.*$/, '')
      .trim()
    const size = parseInt(sizeText || '0', 8)
    if (Number.isNaN(size)) throw new Error(`invalid tar entry size for ${fullName}`)
    const type = String.fromCharCode(header[156] || 0x30)
    const dataStart = offset + 512
    if (
      (type === '0' || type === '\0') &&
      fullName.replace(/\\/g, '/').split('/').pop() === binaryName
    ) {
      return tar.subarray(dataStart, dataStart + size)
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  throw new Error(`archive does not contain ${binaryName}`)
}

function extractBinary(archive, artifact) {
  if (artifact.asset.endsWith('.zip')) {
    return readZipEntry(archive, artifact.binary)
  }
  if (artifact.asset.endsWith('.tar.gz') || artifact.asset.endsWith('.tgz')) {
    return readTarGzEntry(archive, artifact.binary)
  }
  throw new Error(`unsupported archive format: ${artifact.asset}`)
}

async function prepareTarget(pin, target) {
  const artifact = artifactFor(pin, target)
  const archive = await downloadArchive(pin, artifact)
  const binary = extractBinary(archive, artifact)
  if (binary.length === 0) {
    fail(`extracted ${artifact.binary} for ${target} is empty`)
  }
  const dir = join(cacheDir(pin), target)
  mkdirSync(dir, { recursive: true })
  const binaryPath = join(dir, artifact.binary)
  writeFileSync(binaryPath, binary)
  chmodSync(binaryPath, 0o755)
  return { artifact, binaryPath }
}

function stageFile(target, binaryPath, binaryName) {
  mkdirSync(binariesDir, { recursive: true })
  const suffix = binaryName.toLowerCase().endsWith('.exe') ? '.exe' : ''
  const staged = join(binariesDir, `opencode-${target}${suffix}`)
  copyFileSync(binaryPath, staged)
  chmodSync(staged, 0o755)
  return staged
}

async function main() {
  const { target: cliTarget } = parseArgs(process.argv.slice(2))
  const target = resolveTarget(cliTarget)
  const pin = loadPin()

  if (target === UNIVERSAL_TARGET) {
    if (process.platform !== 'darwin') {
      fail(`${UNIVERSAL_TARGET} can only be staged on macOS (lipo is required)`)
    }
    const binaries = []
    for (const macOS of MACOS_TARGETS) {
      const prepared = await prepareTarget(pin, macOS)
      // Tauri builds each macOS slice separately (its build script expects the
      // arch-specific sidecar) and then bundles the universal sidecar.
      stageFile(macOS, prepared.binaryPath, prepared.artifact.binary)
      binaries.push(prepared.binaryPath)
    }
    mkdirSync(binariesDir, { recursive: true })
    const staged = join(binariesDir, `opencode-${UNIVERSAL_TARGET}`)
    const lipo = spawnSync(
      'lipo',
      ['-create', binaries[0], binaries[1], '-output', staged],
      { encoding: 'utf8' },
    )
    if (lipo.status !== 0) {
      fail(`lipo failed: ${(lipo.stderr || lipo.stdout || 'unknown error').trim()}`)
    }
    chmodSync(staged, 0o755)
    console.log(`[stage:engine] staged ${staged} (${pin.version})`)
    return
  }

  const { artifact, binaryPath } = await prepareTarget(pin, target)
  const staged = stageFile(target, binaryPath, artifact.binary)
  console.log(`[stage:engine] staged ${staged} (${pin.version})`)
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
