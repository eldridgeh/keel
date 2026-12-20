// Long-running port forwards belong to the worker, never to a particular panel.
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { kubeEnv } from './cluster.mjs'

const forwards = new Map()
const commands = new Set()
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
function env(a) {
  return kubeEnv(a.config)
}
function invoke(a, program, args, stdin = '') {
  return new Promise((resolve, reject) => {
    const cmd = execFile(
      program,
      args,
      {
        env: env(a),
        timeout: 75000,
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
}
function helm(a) {
  const run = (args, input) => invoke(a, 'helm', args, input)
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
function startForward(a, flags) {
  const type = String(a.kind).split('.')[0].toLowerCase().replace(/s$/, '')
  if (
    ![
      'pod',
      'deployment',
      'service',
      'statefulset',
      'replicaset',
      'daemonset',
    ].includes(type)
  )
    throw Error('Select a pod, service or workload to forward.')
  const target = type + '/' + id(a.name)
  const remote = number(a.remote)
  const local = a.local ? number(a.local) : ''
  return new Promise((resolve, reject) => {
    const child = spawn(
      'kubectl',
      [
        ...flags,
        'port-forward',
        '--address=127.0.0.1',
        target,
        local + ':' + remote,
      ],
      { env: env(a), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    const key = randomUUID()
    const entry = {
      child,
      key,
      context: a.context,
      namespace: a.namespace,
      target,
      remote,
      local: null,
    }
    forwards.set(key, entry)
    let stderr = '',
      out = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(Error('Timed out waiting for kubectl to bind the local port.'))
    }, 20000)
    const finished = (error) => {
      clearTimeout(timer)
      forwards.delete(key)
      reject(Error(error?.message || stderr.trim() || 'Port forward stopped.'))
    }
    child.once('error', finished)
    child.once('close', () => finished())
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-1000)
    })
    child.stdout.on('data', (chunk) => {
      if (entry.local) return
      out = (out + chunk).slice(-2048)
      const m = out.match(/Forwarding from 127\.0\.0\.1:(\d+) ->/)
      if (m) {
        clearTimeout(timer)
        entry.local = m[1]
        resolve(entry.local)
      }
    })
  })
}
function localSpaces(orca) {
  return orca.host
    .call('workspace.list', {})
    .then(({ workspaces }) =>
      workspaces
        .filter((w) => w.hostId === 'local')
        .map(({ id, name }) => ({ id, name })),
    )
}
async function shell(a, orca, argv) {
  if (!(await localSpaces(orca)).some((w) => w.id === a.workspace))
    throw Error('Choose a local Orca workspace for this terminal.')
  if (!['sh', 'bash', 'ash', 'zsh'].includes(a.shell))
    throw Error('Select a shell.')
  if (process.platform === 'win32')
    throw Error('Use the Run command tab on Windows.')
  // terminal.create accepts one shell command. Never interpolate command text from
  // an object or the command editor. Quotes and control characters are forbidden.
  const quote = (value) => {
    if (/['\\\x00-\x1f\x7f]/.test(value))
      throw Error(
        'This path or context cannot be quoted for an Orca terminal. Use Run command.',
      )
    return "'" + value + "'"
  }
  const cfg = env(a).KUBECONFIG
  const prefix = cfg ? ['env', 'KUBECONFIG=' + cfg] : []
  const command = [...prefix, 'kubectl', ...argv, '--', a.shell]
    .map(quote)
    .join(' ')
  return orca.host.call('terminal.create', {
    workspaceId: a.workspace,
    title: 'Keel · ' + a.name.slice(0, 48),
    command,
  })
}
export async function ops(a, orca) {
  switch (a.op) {
    case 'ops.forwards':
      return [...forwards.values()]
        .filter((s) => s.local)
        .map(({ child, ...s }) => s)
    case 'ops.stop': {
      const s = forwards.get(a.key)
      if (s) s.child.kill()
      return true
    }
    case 'ops.workspaces':
      return localSpaces(orca)
    case 'ops.forward':
    case 'ops.exec':
    case 'ops.shell': {
      const flags = [
        '--context',
        text(a.context, 'context'),
        '--namespace',
        id(a.namespace, 'namespace'),
      ]
      if (a.op === 'ops.forward') return startForward(a, flags)
      const args = [
        ...flags,
        'exec',
        ...(a.op === 'ops.shell' ? ['-it'] : []),
        id(a.name),
        '-c',
        id(a.container, 'container'),
      ]
      if (a.op === 'ops.shell') return shell(a, orca, args)
      if (
        !Array.isArray(a.argv) ||
        !a.argv[0] ||
        !a.argv.every((x) => typeof x === 'string' && !x.includes('\0'))
      )
        throw Error('Enter a command.')
      return invoke(a, 'kubectl', [...args, '--', ...a.argv])
    }
    default:
      return helm(a)
  }
}
export function cleanup() {
  for (const child of commands) child.kill()
  for (const { child } of forwards.values()) child.kill()
  commands.clear()
  forwards.clear()
}
