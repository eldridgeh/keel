// Only Helm needs a native tool. Resolve it lazily and never touch PATH or
// system install directories. All operands go directly to execFile.
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, inflateRaw } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { checkBinding, withPinnedConfig } from './client.mjs'

const version = 'v3.22.2'
// First digest from https://github.com/helm/helm/releases/tag/v3.22.2
// and get.helm.sh/*.sha256sum. Second digest is the executable inside
// that exact archive, checked again before using the offline cache.
const builds = {
  'linux-amd64': [
    'ceb5ab7ba9f8e973a79c23fe68b5932dbf4f943cb2de0679aaf54e68794a9ffd',
    '3c0d3b74fc5d5d4a86572103c234cfc38ae3860de15012d15f52900948f4ceea',
  ],
  'linux-arm64': [
    '1206981b10ab2ec836a94c9b9041712baf465d58bf89841d57366d4e04c80e7d',
    '6dee3257c23238e23f67263176d5b738b0f02b3c2065576e1b3bfe4676b4feb3',
  ],
  'darwin-amd64': [
    '207f2af3587941c4556e78ed8ef00ec6cefd0c4bb9e467aed7e468c2038b7896',
    '04d8bd888e71eca5f8d7c1dd7902aa59a7382960dcf7da881043cc5f1999409c',
  ],
  'darwin-arm64': [
    'b27f240a5dd58a5a13173b90427fcd6a231f99dc8f3a5ae0246bac3766d0f189',
    '015e2d4a13c3f7ea50c0205461321defd3947ceea90383df68f5485059720032',
  ],
  'windows-amd64': [
    '2e61fef33f1cf2ba7ec08e6d17b7863d5b1ce1a008bef8a5077237fedce1e33d',
    'e4f19fedd1711773fc8bc5871e4b4ddffd66b03105a5004b2528107312f81928',
  ],
  'windows-arm64': [
    'e27ce6fbff78c6fc010e7fa670cf1a07f699fbb2ce2fb70377b153dc023e42da',
    'c81fffc8b6814078c2f287fc9a23fdb58173fe4556a73bbc20ad746fdbc08467',
  ],
}
const maxOutputLength = 96 * 1024 * 1024
const digest = (data) => createHash('sha256').update(data).digest('hex')

// Only accept already authenticated release bytes. Read the named member in
// memory, never extract arbitrary archive file names, permissions or links.
async function unpack(data, platform) {
  if (platform.startsWith('windows-')) {
    // Helm's Windows archives have unencrypted, size-prefixed ZIP entries.
    for (
      let i = 0;
      i + 30 <= data.length && data.readUInt32LE(i) === 0x04034b50;
    ) {
      const size = data.readUInt32LE(i + 18)
      const nameEnd = i + 30 + data.readUInt16LE(i + 26)
      const start = nameEnd + data.readUInt16LE(i + 28)
      if (data.readUInt16LE(i + 6) !== 0) break
      if (
        data.toString('utf8', i + 30, nameEnd) === platform + '/helm.exe' &&
        data.readUInt16LE(i + 8) === 8
      )
        return promisify(inflateRaw)(data.subarray(start, start + size), {
          maxOutputLength,
        })
      i = start + size
    }
  } else {
    const tar = await promisify(gunzip)(data, { maxOutputLength })
    for (let i = 0; i + 512 <= tar.length && tar[i];) {
      const name = tar.toString('utf8', i, i + 100).split('\0')[0]
      const size = parseInt(tar.toString('ascii', i + 124, i + 136), 8)
      if (name === platform + '/helm' && tar[i + 156] === 48)
        return tar.subarray(i + 512, i + 512 + size)
      i += 512 + Math.ceil(size / 512) * 512
    }
  }
  throw Error('Unexpected Helm archive layout.')
}

async function valid(file, expected) {
  try {
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size > maxOutputLength) return false
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file, {
      highWaterMark: 1024 * 1024,
    }))
      hash.update(chunk)
    return hash.digest('hex') === expected
  } catch (e) {
    if (e.code === 'ENOENT') return false
    throw e
  }
}

async function install(signal) {
  const windows = process.platform === 'win32'
  const platform =
    (windows ? 'windows' : process.platform) +
    '-' +
    (process.arch === 'x64' ? 'amd64' : process.arch)
  if (!builds[platform])
    throw Error(
      'No bundled Helm target for ' +
        platform +
        '. Set KEEL_HELM_PATH to an existing executable.',
    )
  const [archiveHash, fileHash] = builds[platform]
  const dir = join(homedir(), '.cache', 'keel', 'helm', version, platform)
  const file = join(dir, windows ? 'helm.exe' : 'helm')
  if (await valid(file, fileHash)) return file
  const url =
    'https://get.helm.sh/helm-' +
    version +
    '-' +
    platform +
    (windows ? '.zip' : '.tar.gz')
  const chunks = []
  let length = 0
  try {
    const response = await fetch(url, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(40000)]),
      redirect: 'error',
    })
    if (!response.ok) throw Error('HTTP ' + response.status)
    for await (const chunk of response.body) {
      length += chunk.length
      if (length > 32 * 1024 * 1024) throw Error('Unexpected package size')
      chunks.push(chunk)
    }
  } catch (e) {
    signal.throwIfAborted()
    throw Error(
      'Unable to download Helm ' +
        version +
        ' from get.helm.sh (' +
        e.message +
        '). Retry online or set KEEL_HELM_PATH to an existing local binary.',
    )
  }
  const data = Buffer.concat(chunks, length)
  if (digest(data) !== archiveHash)
    throw Error('Helm download failed SHA-256 verification.')
  const binary = await unpack(data, platform)
  if (digest(binary) !== fileHash)
    throw Error('Helm executable failed SHA-256 verification.')
  signal.throwIfAborted()
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, randomUUID() + '.tmp')
  try {
    await writeFile(tmp, binary, { flag: 'wx', mode: 0o700, signal })
    await rename(tmp, file)
  } catch (e) {
    // A separate worker may already have installed and opened this binary.
    if (!(await valid(file, fileHash))) throw e
  } finally {
    await rm(tmp, { force: true })
  }
  return file
}

let pending
let life = new AbortController()
const commands = new Set()
async function executable(signal) {
  const path = process.env.KEEL_HELM_PATH
  if (path) {
    if (!isAbsolute(path))
      throw Error('KEEL_HELM_PATH must be an absolute path.')
    return path
  }
  // Concurrent panels share the download or cache check.
  if (!pending) {
    const task = install(signal).finally(() => {
      if (pending === task) pending = undefined
    })
    pending = task
  }
  return pending
}

export function cleanupHelm() {
  life.abort()
  life = new AbortController()
  pending = undefined
  for (const cmd of commands) cmd.kill()
  commands.clear()
}
function kubeEnv(config) {
  const raw =
    config || process.env.KUBECONFIG || join(homedir(), '.kube', 'config')
  if (typeof raw !== 'string' || raw.includes('\0'))
    throw Error('Invalid kubeconfig path.')
  const files = raw
    .split(delimiter)
    .map((p) => p.trim())
    .filter(Boolean)
  if (!files.length) throw Error('Choose a kubeconfig file.')
  const paths = files.map((path) =>
    /^~[\\/]/.test(path) ? join(homedir(), path.slice(2)) : resolve(path),
  )
  const env = { ...process.env, KUBECONFIG: paths.join(delimiter) }
  // Helm environment overrides must not redirect a selected context or
  // replace its credentials or TLS settings.
  for (const key of Object.keys(env))
    if (/^HELM_KUBE/i.test(key)) delete env[key]
  return env
}
const id = (s, label = 'Name') => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(s))
    throw Error('Invalid ' + label.toLowerCase())
  return s
}
function text(s, label) {
  if (
    typeof s !== 'string' ||
    !s.trim() ||
    /[\x00-\x1f\x7f]/.test(s) ||
    s.startsWith('-')
  )
    throw Error('Invalid ' + label)
  return s
}
function number(n, max = 65535) {
  if (!/^\d+$/.test(String(n)) || !(+n >= 1 && +n <= max))
    throw Error('Enter a number between 1 and ' + max)
  return String(+n)
}
async function invoke(a, args, stdin = '', repair) {
  const signal = life.signal
  const program = await executable(signal)
  await checkBinding(a.config)
  return withPinnedConfig(a.config, (config) => {
    const env = kubeEnv(config)
    if (repair) {
      env.ELECTRON_RUN_AS_NODE = '1'
      env.KEEL_REPAIR = JSON.stringify({ program, ...repair })
    }
    signal.throwIfAborted()
    return new Promise((resolve, reject) => {
      const cmd = execFile(
        program,
        args,
        {
          env,
          timeout: 70000,
          maxBuffer: 640 * 1024,
          windowsHide: true,
        },
        (err, out, stderr) => {
          commands.delete(cmd)
          if (!err) return resolve(out)
          const msg =
            err.code === 'ENOENT'
              ? program + ' was not found on the Orca host.'
              : err.killed
                ? program +
                  ' stopped or timed out. Check current state before repeating a change.'
                : err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
                  ? 'Response too large for this panel.'
                  : stderr.trim().slice(-1200) ||
                    program + ' exited with status ' + err.code
          reject(Error(msg))
        },
      )
      commands.add(cmd)
      cmd.stdin?.on('error', () => {}) // EPIPE if the CLI exits before reading stdin
      cmd.stdin?.end(stdin)
    })
  })
}
export async function helm(a) {
  const run = (args, input) => invoke(a, args, input)
  const json = (args) =>
    run([...args, '-o', 'json']).then((s) => JSON.parse(s || '[]'))
  switch (a.op) {
    case 'ops.repos':
      return json(['repo', 'list']).catch((e) => {
        if (/no repositories to show/i.test(e.message)) return []
        throw e
      })
    case 'ops.repoAdd': {
      const url = new URL(text(a.url, 'repository URL'))
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password
      )
        throw Error(
          'Use an HTTP(S) chart repository URL without embedded credentials.',
        )
      return run(['repo', 'add', id(a.repo, 'repository'), url.href])
    }
    case 'ops.repoRemove':
      return run(['repo', 'remove', id(a.repo, 'repository')])
    case 'ops.repoUpdate':
      return run(['repo', 'update'])
  }
  const ctx = ['--kube-context', text(a.context, 'context')]
  if (a.op === 'ops.releases')
    return json([
      'list',
      ...ctx,
      ...(a.namespace ? ['-n', id(a.namespace)] : ['-A']),
    ])
  const flags = [...ctx, '-n', id(a.releaseNs || a.namespace, 'namespace')]
  const release = id(a.release, 'release name')
  switch (a.op) {
    case 'ops.history':
      return json(['history', release, ...flags])
    case 'ops.values':
      return run(['get', 'values', release, ...flags, '-o', 'yaml'])
    case 'ops.rollback':
      return run([
        'rollback',
        release,
        number(a.revision, 2147483647),
        ...flags,
      ])
    case 'ops.uninstall':
      return run(['uninstall', release, ...flags])
    case 'ops.install':
    case 'ops.upgrade': {
      const args = [a.op.slice(4), release, text(a.chart, 'chart'), ...flags]
      if (a.version) args.push('--version', text(a.version, 'chart version'))
      if (a.values?.trim()) args.push('-f', '-')
      else if (a.op === 'ops.upgrade') args.push('--reuse-values')
      return run(args, a.values ?? '').then(() => 'Release updated')
    }
    default:
      throw Error('Unknown Helm operation.')
  }
}

// Inspect release records before changing monitoring, including failed and
// pending revisions that may not have produced a Service or any workloads.
export async function monitorReleases(a) {
  const releases = []
  const limit = 256
  for (;;) {
    const page = JSON.parse(
      await invoke(a, [
        'list',
        '--kube-context',
        text(a.context, 'context'),
        '--all-namespaces',
        '--all',
        '--max',
        String(limit),
        '--offset',
        String(releases.length),
        '-o',
        'json',
      ]),
    )
    if (!Array.isArray(page)) throw Error('Unable to list Helm releases.')
    for (const { namespace, name, status, chart, revision, updated } of page)
      releases.push({ namespace, name, status, chart, revision, updated })
    if (page.length < limit)
      return releases.filter((r) => r.status !== 'uninstalled')
  }
}

// The setup catalog supplies the archive URL and SHA-256 from its upstream
// index.yaml. No global Helm repository is added or updated. Both operations
// run against the same pinned package, with user values supplied on stdin.
export async function pinnedChart(a, chart, kubeVersion) {
  const signal = AbortSignal.any([life.signal, AbortSignal.timeout(30000)])
  const response = await fetch(chart.source, { signal })
  if (!response.ok)
    throw Error('Could not fetch ' + chart.chart + ' · HTTP ' + response.status)
  const archive = Buffer.from(await response.arrayBuffer())
  if (digest(archive) !== chart.sha256)
    throw Error(
      'The chart does not match its upstream SHA-256. Download stopped.',
    )
  const folder = await mkdtemp(join(tmpdir(), 'keel-chart-'))
  try {
    const path = join(folder, 'chart.tgz')
    await writeFile(path, archive, { flag: 'wx', mode: 0o600, signal })
    const flags = [
      '--kube-context',
      text(a.context, 'context'),
      '-n',
      id(a.namespace, 'namespace'),
    ]
    const args = [id(a.release, 'release'), path, ...flags]
    if (chart.exclusions)
      args.push(
        '--set',
        chart.exclusions.map((key) => key + '.enabled=false').join(','),
      )
    if (a.values?.trim()) args.push('-f', '-')
    signal.throwIfAborted()
    if (a.op === 'monitor.preview')
      return await invoke(
        a,
        [
          'template',
          ...args,
          '--include-crds',
          '--skip-tests',
          '--kube-version',
          text(kubeVersion, 'Kubernetes version'),
        ],
        a.values,
      )
    if (a.op === 'monitor.upgrade') {
      const expected = a.expectedRelease
      if (
        !expected ||
        !Number.isSafeInteger(expected.revision) ||
        expected.revision < 1 ||
        !expected.updated ||
        !['deployed', 'failed'].includes(expected.status) ||
        expected.values?.keelPipeline?.component !== chart.id ||
        expected.values?.keelPipeline?.namespace !== a.namespace
      )
        throw Error(
          'Missing reviewed Helm release. Review monitoring setup again.',
        )
      const guard = fileURLToPath(
        new URL('./repair-guard.mjs', import.meta.url),
      )
      await invoke(
        a,
        [
          'upgrade',
          ...args,
          '--reset-values',
          '--post-renderer',
          process.execPath,
          '--post-renderer-args=' + guard,
        ],
        a.values,
        {
          context: a.context,
          namespace: a.namespace,
          release: a.release,
          chart: chart.chart + '-' + chart.version,
          expected,
        },
      )
      return
    }
    if (a.op !== 'monitor.install') throw Error('Unknown chart operation.')
    if (a.createNamespace === true) args.push('--create-namespace')
    await invoke(a, ['install', ...args], a.values)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}
