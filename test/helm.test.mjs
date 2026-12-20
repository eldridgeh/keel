import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { helm, cleanupHelm } from '../src/helm.mjs'

async function isolate(t) {
  const dir = await mkdtemp(join(tmpdir(), 'keel-helm-'))
  const before = process.env
  const home = { HOME: before.HOME, USERPROFILE: before.USERPROFILE }
  const fetch = globalThis.fetch
  t.after(async () => {
    cleanupHelm()
    process.env = before
    for (const [key, value] of Object.entries(home)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    globalThis.fetch = fetch
    await rm(dir, { force: true, recursive: true })
  })
  // os.homedir() consults the native environment, not a JS replacement.
  process.env.HOME = process.env.USERPROFILE = dir
  assert.equal(homedir(), dir)
  process.env = {
    HOME: dir,
    USERPROFILE: dir,
    PATH: before.PATH,
    SystemRoot: before.SystemRoot,
    HELM_CONFIG_HOME: join(dir, 'config'),
    HELM_CACHE_HOME: join(dir, 'cache'),
    HELM_DATA_HOME: join(dir, 'data'),
    KUBECONFIG: join(dir, 'config.yaml'),
  }
  globalThis.fetch = () => {
    throw Error('Unexpected network request')
  }
  return dir
}
const target = { context: 'demo east', namespace: 'shop', release: 'web' }
const listRepos = () => helm({ op: 'ops.repos' })
const supported =
  ['darwin', 'win32', 'linux'].includes(process.platform) &&
  ['x64', 'arm64'].includes(process.arch)

test(
  'concurrent panels share the download, reject bad bytes, and can retry',
  { skip: !supported },
  async (t) => {
    await isolate(t)
    let calls = 0
    globalThis.fetch = async (url, opts) => {
      assert.match(
        url,
        /^https:\/\/get\.helm\.sh\/helm-v3\.22\.2-(linux|darwin|windows)-(amd64|arm64)\.(tar\.gz|zip)$/,
      )
      assert.equal(opts.redirect, 'error')
      calls++
      return new Response('damaged archive')
    }
    await Promise.all([
      assert.rejects(listRepos(), /SHA-256/),
      assert.rejects(listRepos(), /SHA-256/),
    ])
    assert.equal(calls, 1)
    await assert.rejects(listRepos(), /SHA-256/)
    assert.equal(calls, 2)
  },
)

test(
  'deactivation cancels an in-flight installation',
  { skip: !supported },
  async (t) => {
    await isolate(t)
    globalThis.fetch = async (_, { signal }) => {
      cleanupHelm()
      signal.throwIfAborted()
    }
    await assert.rejects(listRepos(), { name: 'AbortError' })
  },
)

test(
  'explicit offline Helm receives values on stdin and literal scoped argv',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = await isolate(t)
    const binary = join(dir, 'host helm')
    const record = join(dir, 'record')
    await writeFile(
      binary,
      `#!/usr/bin/env node
  const fs=require('node:fs')
  fs.writeFileSync(${JSON.stringify(record)},JSON.stringify([process.argv.slice(2),fs.readFileSync(0,'utf8'),process.env.KUBECONFIG]))
  console.log('[]')
  `,
      { mode: 0o700 },
    )
    process.env.KEEL_HELM_PATH = binary
    const values = 'replicas: 4\n'
    const chart = 'repo/chart'
    await helm({
      ...target,
      op: 'ops.upgrade',
      chart,
      values,
      config: '~/a path/config',
    })
    const captured = async () => JSON.parse(await readFile(record, 'utf8'))
    assert.deepEqual(await captured(), [
      [
        'upgrade',
        'web',
        chart,
        '--kube-context',
        'demo east',
        '-n',
        'shop',
        '-f',
        '-',
      ],
      values,
      join(dir, 'a path', 'config'),
    ])
    await helm({ ...target, op: 'ops.releases', namespace: '' })
    assert.deepEqual((await captured())[0], [
      'list',
      '--kube-context',
      'demo east',
      '-A',
      '-o',
      'json',
    ])
    await assert.rejects(
      helm({ ...target, op: 'ops.install', chart: '--debug' }),
      /chart/,
    )
    process.env.KEEL_HELM_PATH = 'relative/path'
    await assert.rejects(listRepos(), /absolute/)
  },
)

// Optional integration test. The input must be the official pinned archive
// for this OS and architecture. No network or Kubernetes access is required.
const fixture = process.env.KEEL_TEST_HELM_ARCHIVE
test(
  'verified first install, offline reuse, and detection of a damaged cache',
  { skip: !fixture },
  async (t) => {
    const dir = await isolate(t)
    let calls = 0,
      file
    globalThis.fetch = async (url) => {
      calls++
      const [, version, platform] = url.match(
        /helm-(v[0-9.]+)-([a-z]+-[a-z0-9]+)\./,
      )
      file = join(
        dir,
        '.cache',
        'keel',
        'helm',
        version,
        platform,
        process.platform === 'win32' ? 'helm.exe' : 'helm',
      )
      return new Response(await readFile(fixture))
    }
    assert.deepEqual(await listRepos(), [])
    assert.deepEqual(await listRepos(), [])
    assert.equal(calls, 1)
    if (process.platform !== 'win32')
      assert.equal((await stat(file)).mode & 0o077, 0)
    await rm(file)
    await writeFile(file, 'damaged')
    assert.deepEqual(await listRepos(), [])
    assert.equal(calls, 2)
  },
)
