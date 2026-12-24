'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { once } = require('node:events')

const root = path.resolve(__dirname, '..')
const [target, ...args] = process.argv.slice(2)
const lock = '.build-version.lock'
const archive = 'web_client.tar.gz'
const files = ['package.json', 'package-lock.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock']

function nextVersion(current) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(current)
  if (!match) throw new Error(`Expected x.y.z in package.json, got "${current}"`)
  const [major, minor, patch] = match.slice(1).map(Number)
  return target === 'desktop-minor'
    ? `${major}.${minor + 1}.0`
    : `${major}.${minor}.${patch + 1}`
}

function updateVersion(name, source, version) {
  if (name.endsWith('.json')) {
    const data = JSON.parse(source)
    data.version = version
    if (name === 'package-lock.json') data.packages[''].version = version
    return JSON.stringify(data, null, 2) + '\n'
  }
  // Cargo.lock also contains the versions of all third-party crates.
  const pattern = /(^name = "msgnr-desktop"\r?\nversion = ")[^"]+"/m
  if (!pattern.test(source)) throw new Error(`Missing msgnr-desktop version in ${name}`)
  return source.replace(pattern, (_, prefix) => `${prefix}${version}"`)
}

// Let the child exit before restoring the manifests, including on Ctrl+C.
async function run(command, args, env = process.env) {
  const child = spawn(command, args, { stdio: 'inherit', env })
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const interrupt = signal => child.kill(signal)
  for (const signal of signals) process.on(signal, interrupt)
  try {
    const [status, signal] = await once(child, 'close')
    if (status !== 0) {
      throw Object.assign(new Error(`${command} exited with ${signal || status}`), { status })
    }
  } finally {
    for (const signal of signals) process.off(signal, interrupt)
  }
}

function compile() {
  // Tauri reads its version before running build:assets, so bump only in the outer command.
  const command = target === 'web'
    ? [process.env.npm_execpath, 'run', 'build:assets', '--']
    : ['scripts/tauri-build.cjs']
  return run(process.execPath, [...command, ...args])
}

async function main() {
  process.chdir(root)
  if (args.some(arg => ['--help', '-h', '--version', '-V'].includes(arg))) return compile()

  fs.mkdirSync(lock)
  const stagedArchive = path.join(lock, archive)
  const originals = new Map()
  try {
    for (const name of files) originals.set(name, fs.readFileSync(name, 'utf8'))
    const version = nextVersion(JSON.parse(originals.get('package.json')).version)
    console.log(`Building Msgnr client ${version}`)
    for (const [name, source] of originals) {
      fs.writeFileSync(name, updateVersion(name, source, version))
    }
    await compile()
    await run('tar', ['--exclude=.DS_Store', '-czf', stagedArchive, '-C', 'dist', '.'], {
      ...process.env, COPYFILE_DISABLE: '1',
    })
    fs.renameSync(stagedArchive, archive)
  } catch (error) {
    for (const [name, source] of originals) fs.writeFileSync(name, source)
    throw error
  } finally {
    fs.rmSync(stagedArchive, { force: true })
    fs.rmdirSync(lock)
  }
}

main().catch(error => {
  console.error(`[build] ${error.message}`)
  process.exitCode = error.status || 1
})
