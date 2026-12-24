// @vitest-environment node
import { afterEach, beforeEach, expect, it } from 'vitest'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync, spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
let dir
const read = name => readFileSync(join(dir, name), 'utf8')
const json = name => JSON.parse(read(name))

function write(name, data) {
  mkdirSync(dirname(join(dir, name)), { recursive: true })
  writeFileSync(join(dir, name), data, { mode: 0o755 })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'msgnr-client-build-'))
  for (const file of ['scripts', 'package.json', 'package-lock.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock']) {
    cpSync(join(root, file), join(dir, file), { recursive: true })
  }
  write('package.json', JSON.stringify({ ...json('package.json'), version: '1.2.9' }))
  // Run the actual npm scripts with small stand-ins for the compilers.
  write('node_modules/.bin/vue-tsc', '#!/bin/sh\nexit 0\n')
  write('node_modules/.bin/vite', `#!/bin/sh
mkdir -p dist
node -p "require('./package.json').version" > dist/version.txt
`)
  write('node_modules/@tauri-apps/cli/tauri.js', `
    if (process.argv.includes('--help')) process.exit(0)
    const config = require(process.cwd() + '/src-tauri/tauri.conf.json')
    require('node:fs').writeFileSync('desktop-version.txt', config.version)
    require('node:child_process').execSync(config.build.beforeBuildCommand)
    if (process.env.FAIL_BUNDLE) process.exit(17)
  `)
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

function build(command, args = [], env = {}) {
  execFileSync('npm', ['run', command, '--', ...args], {
    cwd: dir, env: { ...process.env, SDKROOT: '', ...env }, stdio: 'pipe',
  })
}

function checkVersion(version) {
  expect(read('dist/version.txt').trim()).toBe(version)
  expect(json('package.json').version).toBe(version)
  expect(json('package-lock.json').version).toBe(version)
  expect(json('package-lock.json').packages[''].version).toBe(version)
  expect(json('src-tauri/tauri.conf.json').version).toBe(version)
  for (const file of ['src-tauri/Cargo.toml', 'src-tauri/Cargo.lock']) {
    expect(read(file)).toContain(`name = "msgnr-desktop"\nversion = "${version}"`)
  }
}

it('increments each web build and packages the incremented version', () => {
  build('build')
  checkVersion('1.2.10')
  build('build')
  checkVersion('1.2.11')
  expect(execFileSync('tar', ['-xOf', 'web_client.tar.gz', './version.txt'], { cwd: dir, encoding: 'utf8' }).trim()).toBe('1.2.11')
})

it('bumps once before Tauri reads its config and preserves the explicit minor bump', () => {
  build('tauri:build', ['--help'])
  expect(json('package.json').version).toBe('1.2.9')
  build('tauri:build')
  expect(read('desktop-version.txt')).toBe('1.2.10')
  checkVersion('1.2.10')
  build('tauri:build:minor')
  expect(read('desktop-version.txt')).toBe('1.3.0')
  checkVersion('1.3.0')
})

it('keeps the previous release when a desktop build fails after building the frontend', () => {
  build('build')
  const archive = readFileSync(join(dir, 'web_client.tar.gz'))
  expect(() => build('tauri:build', [], { FAIL_BUNDLE: '1' })).toThrow()
  expect(read('desktop-version.txt')).toBe('1.2.11')
  expect(json('package.json').version).toBe('1.2.10')
  expect(json('src-tauri/tauri.conf.json').version).toBe('1.2.10')
  expect(readFileSync(join(dir, 'web_client.tar.gz'))).toEqual(archive)
  build('build')
  checkVersion('1.2.11')
})

it('restores the manifests and releases the lock if the build is interrupted', () => {
  write('interrupt.cjs', `
    require('node:fs').writeFileSync('attempt.txt', require('./package.json').version)
    process.kill(process.ppid, 'SIGINT')
    setTimeout(() => process.exit(1), 1000)
  `)
  const result = spawnSync(process.execPath, ['scripts/build.cjs', 'web'], {
    cwd: dir, env: { ...process.env, npm_execpath: join(dir, 'interrupt.cjs') },
  })
  expect(result.status).not.toBe(0)
  expect(read('attempt.txt')).toBe('1.2.10')
  expect(json('package.json').version).toBe('1.2.9')
  build('build')
  checkVersion('1.2.10')
})
