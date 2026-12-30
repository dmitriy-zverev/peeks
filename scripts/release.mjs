#!/usr/bin/env node
/**
 * Local release pipeline for Peeks (macOS).
 *
 * Builds the universal signed app + updater bundle, verifies the bundled
 * OpenCode sidecar, generates latest.json / latest-beta.json and publishes the
 * GitHub release via the `gh` CLI. No GitHub Actions required.
 *
 * Usage: pnpm release [--dry-run] [--skip-build] [--skip-smoke] [--no-push]
 *                     [--notes-file <path>]
 */
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
// GUI/launch shells on macOS often omit ~/.cargo/bin from PATH.
process.env.PATH = `${join(homedir(), '.cargo', 'bin')}:${process.env.PATH || ''}`
const argv = process.argv.slice(2)
const flags = new Set(argv.filter((arg) => arg.startsWith('--')))
const notesIdx = argv.indexOf('--notes-file')
const notesFileArg = notesIdx >= 0 ? argv[notesIdx + 1] : null
const dryRun = flags.has('--dry-run')
const skipBuild = flags.has('--skip-build')
const skipSmoke = flags.has('--skip-smoke')
const skipGitChecks = flags.has('--skip-git-checks')
const noPush = flags.has('--no-push')

if (notesIdx >= 0 && !notesFileArg) fail('--notes-file requires a path')

function fail(message) {
  console.error(`[release] ${message}`)
  process.exit(1)
}

function sh(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    cwd: root,
    env: { ...process.env, ...(options.env || {}) },
    stdio: options.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: 'utf8',
  })
  if (result.error) fail(`${cmd}: ${result.error.message}`)
  if (result.status !== 0) {
    if (options.capture) {
      if (result.stderr) process.stderr.write(result.stderr)
      if (result.stdout) process.stderr.write(result.stdout)
    }
    fail(`${cmd} ${args.join(' ')} failed with exit code ${result.status}`)
  }
  return options.capture ? (result.stdout || '').trim() : ''
}

function out(cmd, args) {
  return sh(cmd, args, { capture: true })
}

function commandExists(cmd) {
  return spawnSync('which', [cmd], { encoding: 'utf8' }).status === 0
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    fail(`failed to read ${path}: ${error.message}`)
  }
}

const pkg = readJson(join(root, 'package.json'))
const version = String(pkg.version || '').trim()
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  fail(`invalid package.json version: ${JSON.stringify(version)}`)
}
const tag = `v${version}`
const prerelease = version.includes('-')
const manifestName = prerelease ? 'latest-beta.json' : 'latest.json'

const tauriConf = readJson(join(root, 'src-tauri', 'tauri.conf.json'))
if (tauriConf.version !== version) {
  fail(`src-tauri/tauri.conf.json version ${tauriConf.version} does not match package.json ${version}`)
}
const cargoToml = readFileSync(join(root, 'src-tauri', 'Cargo.toml'), 'utf8')
const cargoVersionMatch = /^version\s*=\s*"([^"]+)"/m.exec(cargoToml)
if (!cargoVersionMatch || cargoVersionMatch[1] !== version) {
  fail(`src-tauri/Cargo.toml version does not match package.json ${version}`)
}
const pin = readJson(join(root, 'engine-version.json'))
const pinnedEngineVersion = String(pin.version || '').replace(/^v/, '')

for (const command of ['pnpm', 'git', 'gh', 'lipo', 'codesign', 'security']) {
  if (!commandExists(command)) fail(`required command not found: ${command}`)
}
if (process.platform !== 'darwin') fail('local releases must be built on macOS')

if (!skipGitChecks) {
  const dirty = out('git', ['status', '--porcelain'])
  if (dirty) {
    fail('working tree is not clean; commit or stash changes before releasing')
  }
  const branch = out('git', ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (branch !== 'main') fail(`release must run from main (currently ${branch})`)
}

const bundleDir = join(
  root,
  'src-tauri',
  'target',
  'universal-apple-darwin',
  'release',
  'bundle',
)
const appPath = join(bundleDir, 'macos', 'Peeks.app')
const tarPath = join(bundleDir, 'macos', 'Peeks.app.tar.gz')
const sigPath = `${tarPath}.sig`
const dmgPath = join(bundleDir, 'dmg', `Peeks_${version}_universal.dmg`)

if (!skipBuild) {
  const legacyKey = join(homedir(), '.tauri', 'snapcode.key')
  const preferredKey = join(homedir(), '.tauri', 'peeks.key')
  const keyPath =
    process.env.TAURI_SIGNING_PRIVATE_KEY ||
    (existsSync(preferredKey) ? preferredKey : legacyKey)
  if (!existsSync(keyPath)) {
    fail(`updater signing key not found at ${keyPath} (set TAURI_SIGNING_PRIVATE_KEY or create the key)`)
  }

  console.log(`[release] staging universal OpenCode engine (v${pinnedEngineVersion})`)
  sh('node', ['scripts/fetch-opencode.mjs', '--target', 'universal-apple-darwin'], {
    env: { TAURI_ENV_TARGET_TRIPLE: 'universal-apple-darwin' },
  })
  if (!skipSmoke) {
    console.log('[release] smoke-testing the staged engine')
    sh('pnpm', ['smoke:engine'], {
      env: { TAURI_ENV_TARGET_TRIPLE: 'universal-apple-darwin' },
    })
  }

  // Make the stable local signing keychain visible to `codesign` (Tauri passes
  // APPLE_SIGNING_IDENTITY to codesign without --keychain).
  const keychain = out('bash', ['scripts/sign-local.sh', '--setup'])
  const previousKeychains = out('security', ['list-keychain', '-d', 'user'])
    .split('\n')
    .map((line) => line.trim().replace(/^"|"$/g, ''))
    .filter(Boolean)
  sh('security', [
    'list-keychain',
    '-d',
    'user',
    '-s',
    keychain,
    ...previousKeychains.filter((item) => item !== keychain),
  ])
  try {
    console.log(`[release] building Peeks ${version} (universal, signed)`)
    sh('pnpm', ['tauri', 'build', '--target', 'universal-apple-darwin'], {
      env: {
        RUSTFLAGS: `--remap-path-prefix=${homedir()}=/home/peeks`,
        TAURI_SIGNING_PRIVATE_KEY: keyPath,
        APPLE_SIGNING_IDENTITY: 'Snapcode Local Signing',
      },
    })
  } finally {
    if (previousKeychains.length > 0) {
      sh('security', ['list-keychain', '-d', 'user', '-s', ...previousKeychains])
    }
  }
}

for (const asset of [appPath, tarPath, sigPath, dmgPath]) {
  if (!existsSync(asset)) {
    fail(`expected build artifact is missing: ${asset}${skipBuild ? ' (run without --skip-build)' : ''}`)
  }
}

const builtVersion = out('/usr/libexec/PlistBuddy', [
  '-c',
  'Print :CFBundleShortVersionString',
  join(appPath, 'Contents', 'Info.plist'),
])
if (builtVersion !== version) {
  fail(`built app version ${builtVersion} does not match ${version}`)
}

const sidecarPath = join(appPath, 'Contents', 'MacOS', 'opencode')
if (!existsSync(sidecarPath)) fail(`bundled engine missing at ${sidecarPath}`)
const archs = out('lipo', ['-archs', sidecarPath]).split(/\s+/)
if (!archs.includes('arm64') || !archs.includes('x86_64')) {
  fail(`bundled engine is not universal: ${archs.join(' ')}`)
}
const engineOutput = out(sidecarPath, ['--version'])
if (!engineOutput.includes(pinnedEngineVersion)) {
  fail(`bundled engine version mismatch: expected ${pinnedEngineVersion}, got ${engineOutput}`)
}
sh('codesign', ['--verify', '--deep', '--strict', appPath])
console.log(`[release] verified app ${version}, engine ${engineOutput} (${archs.join(' ')})`)

const assetName = `Peeks_${version}_universal.app.tar.gz`
const dmgName = `Peeks_${version}_universal.dmg`
const downloadUrl = `https://github.com/dmitriy-zverev/peeks/releases/download/${tag}/${assetName}`
const signature = readFileSync(sigPath, 'utf8').trim()
const manifest = {
  version,
  notes: `Peeks ${version}`,
  pub_date: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  platforms: {
    'darwin-aarch64': { signature, url: downloadUrl },
    'darwin-x86_64': { signature, url: downloadUrl },
  },
}

const staging = mkdtempSync(join(tmpdir(), 'peeks-release-'))
copyFileSync(tarPath, join(staging, assetName))
copyFileSync(dmgPath, join(staging, dmgName))
writeFileSync(join(staging, manifestName), `${JSON.stringify(manifest, null, 2)}\n`)

let notesPath = null
if (notesFileArg) {
  notesPath = resolve(root, notesFileArg)
  if (!existsSync(notesPath)) fail(`notes file not found: ${notesPath}`)
}

const uploadAssets = [join(staging, dmgName), join(staging, assetName), join(staging, manifestName)]
const head = out('git', ['rev-parse', 'HEAD'])

if (dryRun) {
  console.log('[release] dry run — nothing published')
  console.log(JSON.stringify({ tag, prerelease, manifestName, head, uploadAssets, manifest }, null, 2))
  rmSync(staging, { recursive: true, force: true })
  process.exit(0)
}

function remoteTagSha(name) {
  const line = out('git', ['ls-remote', 'origin', `refs/tags/${name}`])
  return line ? line.split(/\s+/)[0] : null
}

try {
  if (!noPush) {
    const remoteMain = out('git', ['ls-remote', 'origin', 'refs/heads/main']).split(/\s+/)[0]
    if (remoteMain && remoteMain !== head) {
      console.log('[release] pushing main')
      sh('git', ['push', 'origin', 'HEAD:main'])
    }
  }

  const localTag = spawnSync('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], {
    cwd: root,
    encoding: 'utf8',
  })
  if (localTag.status === 0) {
    if (localTag.stdout.trim() !== head) {
      fail(`local tag ${tag} points at ${localTag.stdout.trim()}, expected HEAD ${head}`)
    }
  } else {
    sh('git', ['tag', tag])
  }
  if (!noPush) {
    const existingRemoteTag = remoteTagSha(tag)
    if (existingRemoteTag && existingRemoteTag !== head) {
      fail(`remote tag ${tag} points at ${existingRemoteTag}, expected HEAD ${head}`)
    }
    if (!existingRemoteTag) sh('git', ['push', 'origin', `refs/tags/${tag}`])
  }

  const releaseExists =
    spawnSync('gh', ['release', 'view', tag], { cwd: root, stdio: 'ignore' }).status === 0
  if (releaseExists) {
    console.log(`[release] uploading assets to existing release ${tag}`)
    sh('gh', ['release', 'upload', tag, ...uploadAssets, '--clobber'])
    if (notesPath) {
      sh('gh', ['release', 'edit', tag, '--title', `Peeks ${version}`, '--notes-file', notesPath])
    }
  } else {
    console.log(`[release] creating GitHub release ${tag}`)
    const createArgs = [
      'release',
      'create',
      tag,
      ...uploadAssets,
      '--verify-tag',
      '--title',
      `Peeks ${version}`,
    ]
    if (notesPath) createArgs.push('--notes-file', notesPath)
    else createArgs.push('--generate-notes')
    if (prerelease) createArgs.push('--prerelease')
    sh('gh', createArgs)
  }

  // Maintain the rolling beta channel: prereleases publish latest-beta.json;
  // stable releases also copy their manifest there so beta users converge.
  const betaManifestPath = join(staging, 'latest-beta.json')
  if (!prerelease) copyFileSync(join(staging, 'latest.json'), betaManifestPath)
  const betaExists =
    spawnSync('gh', ['release', 'view', 'beta'], { cwd: root, stdio: 'ignore' }).status === 0
  if (!betaExists) {
    sh('gh', [
      'release',
      'create',
      'beta',
      '--prerelease',
      '--target',
      head,
      '--title',
      'Beta channel',
      '--notes',
      'Rolling beta update manifest. The latest-beta.json asset points beta-channel clients at the current beta build or the promoted stable build.',
    ])
  }
  sh('gh', ['release', 'upload', 'beta', betaManifestPath, '--clobber'])
  console.log(`[release] published ${tag} (${prerelease ? 'beta' : 'stable'}) and updated beta manifest`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
