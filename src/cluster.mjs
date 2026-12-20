// All operations are explicit argv calls. No shell, context switching, or writes
// to the user's config. kubectl handles credential plugins, transport and RBAC.
import { execFile, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'

export function kubeEnv(config) {
  const env = { ...process.env }
  if (config) {
    if (typeof config !== 'string' || config.includes('\0'))
      throw Error('Invalid kubeconfig path.')
    env.KUBECONFIG = config
      .split(delimiter)
      .map((entry) => {
        const path = entry.trim()
        if (!path) throw Error('Choose a kubeconfig file.')
        return /^~[\\/]/.test(path)
          ? join(homedir(), path.slice(2))
          : resolve(path)
      })
      .join(delimiter)
  }
  return env
}

function segment(value, label) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.startsWith('-') ||
    value === '.' ||
    value === '..' ||
    /[\s,/%\\\0]/.test(value)
  ) {
    throw Error('Invalid ' + label + '.')
  }
  return value
}

function integer(value, min, label) {
  if (
    typeof value !== 'number' &&
    (typeof value !== 'string' || !/^-?\d+$/.test(value))
  )
    throw Error('Invalid ' + label + '.')
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < min) throw Error('Invalid ' + label + '.')
  return n
}

function scopeFlags(a) {
  const flags = []
  if (a.context) flags.push('--context=' + a.context)
  if (a.namespace)
    flags.push('--namespace=' + segment(a.namespace, 'namespace'))
  return flags
}

export async function kubectl(
  a,
  args,
  { input, timeout = 45000, allowedCodes = [] } = {},
) {
  const env = kubeEnv(a.config)
  const flags = scopeFlags(a)
  return new Promise((accept, reject) => {
    const child = execFile(
      'kubectl',
      [...args, ...flags],
      {
        env,
        timeout,
        killSignal: 'SIGKILL',
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error || (allowedCodes.includes(error.code) && stdout.trim()))
          return accept(stdout)
        if (error.code === 'ENOENT')
          return reject(
            Error(
              'Install kubectl and make it available on the Orca host PATH.',
            ),
          )
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
          return reject(
            Error(
              'The response exceeds 32 MiB. Choose a namespace or narrow the selector.',
            ),
          )
        if (error.killed)
          return reject(
            Error(
              'kubectl timed out. Check the cluster and refresh before retrying.',
            ),
          )
        // Node's error.message includes the command line. Return the CLI diagnosis only.
        reject(
          Error(
            stderr.trim().slice(0, 4096) ||
              'kubectl failed (' + (error.code ?? error.signal) + ').',
          ),
        )
      },
    )
    // The process may exit before consuming stdin, e.g. when an auth helper fails.
    child.stdin?.on('error', (error) => {
      if (error.code !== 'EPIPE') reject(error)
    })
    child.stdin?.end(input)
  })
}

async function contexts(config) {
  const output = await kubectl({ config }, [
    'config',
    'view',
    '-o',
    'jsonpath={.contexts}{"\\n"}{.current-context}',
  ])
  const split = output.indexOf('\n')
  const entries = JSON.parse(output.slice(0, split)) ?? []
  return {
    contexts: entries.map(({ name, context }) => ({
      name,
      namespace: context.namespace || 'default',
      cluster: context.cluster,
    })),
    current: output.slice(split + 1),
  }
}

async function resources(a) {
  // Older kubectl releases lack JSON output for api-resources. Only the optional
  // SHORTNAMES column varies, so read from the two ends of each row.
  const output = await kubectl(a, [
    'api-resources',
    '--verbs=list',
    '--no-headers',
  ])
  return output
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((row) => {
      const columns = row.trim().split(/\s+/)
      const [apiVersion, scope, kind] = columns.slice(-3)
      const group = apiVersion.includes('/')
        ? '.' + apiVersion.split('/')[0]
        : ''
      return {
        kind,
        resource: columns[0] + group,
        namespaced: scope === 'true',
      }
    })
}

async function json(a, args) {
  return JSON.parse(await kubectl(a, args))
}

async function list(a, resource, ...filters) {
  const scope = a.namespace ? [] : ['--all-namespaces']
  const result = await json(a, [
    'get',
    resource,
    ...scope,
    ...filters,
    '-o',
    'json',
  ])
  if (!Array.isArray(result.items))
    throw Error('kubectl did not return a resource list.')
  return result.items
}

function manifest(a) {
  if (typeof a.yaml !== 'string' || !a.yaml.trim())
    throw Error('Enter a YAML manifest.')
  return a.yaml
}

// The panel bridge is request/reply. Keep one streaming reader across snapshots
// so a refresh never launches a second follow process for the same log.
const streams = new Map()
const maxLogBytes = 512 * 1024

function stopStream(key, stream) {
  clearTimeout(stream.idle)
  if (!stream.finished) stream.proc.kill()
  if (streams.get(key) === stream) streams.delete(key)
}

export function closeStreams() {
  for (const [key, stream] of streams) stopStream(key, stream)
}

async function streamLogs(a, args, tail) {
  const flags = [...args, '--follow', ...scopeFlags(a)]
  const env = kubeEnv(a.config)
  const key = JSON.stringify([a.session, env.KUBECONFIG, flags])
  let stream = streams.get(key)
  if (!stream) {
    const proc = spawn('kubectl', flags, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    stream = { proc, text: '', error: '', finished: false }
    // Avoid flashing an empty view while kubectl connects to a busy container.
    stream.ready = new Promise((resolve) => {
      const timer = setTimeout(resolve, 350)
      const ready = () => {
        clearTimeout(timer)
        proc.stdout.off('data', ready)
        proc.off('close', ready)
        resolve()
      }
      proc.stdout.once('data', ready)
      proc.once('close', ready)
    })
    streams.set(key, stream)
    proc.stdout.setEncoding('utf8')
    proc.stderr.setEncoding('utf8')
    proc.stdout.on('data', (chunk) => {
      stream.text = (stream.text + chunk).slice(-maxLogBytes)
    })
    let stderr = ''
    proc.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4096)
    })
    proc.on('error', (error) => {
      stream.error =
        error.code === 'ENOENT'
          ? 'Install kubectl on the Orca host.'
          : error.message
    })
    proc.on('close', (code) => {
      stream.finished = true
      if (code && !stream.error)
        stream.error =
          stderr.trim() || 'kubectl logs exited with status ' + code
    })
  }
  clearTimeout(stream.idle)
  // Also handles panels closed without sending a final cleanup request.
  stream.idle = setTimeout(() => stopStream(key, stream), 20000)
  stream.idle.unref()
  await stream.ready
  if (stream.finished) stopStream(key, stream)
  if (stream.error) throw Error(stream.error)
  const lines = stream.text.split('\n')
  if (!lines.at(-1)) lines.pop()
  return (tail > 0 ? lines.slice(-tail) : lines).join('\n')
}

export async function cluster(a) {
  const resource = () => segment(a.kind, 'resource type')
  const name = () => segment(a.name, 'resource name')
  const ref = () => resource() + '/' + name()
  const selector = a.selector ? ['--selector=' + a.selector] : []

  switch (a.op) {
    case 'contexts':
      return contexts(a.config)
    case 'namespaces':
      return (await list({ ...a, namespace: '' }, 'namespaces')).map(
        (item) => item.metadata.name,
      )
    case 'resources':
      return resources(a)
    case 'list':
      return list(a, resource(), ...selector)
    case 'get':
      return json(a, ['get', ref(), '-o', 'json'])
    case 'yaml':
      return kubectl(a, ['get', ref(), '-o', 'yaml'])
    case 'describe':
      return kubectl(a, ['describe', ref()])
    case 'events': {
      const field = a.uid
        ? 'uid=' + segment(a.uid, 'UID')
        : a.name
          ? 'name=' + name()
          : ''
      const events = await list(
        a,
        'events',
        ...(field ? ['--field-selector=involvedObject.' + field] : []),
      )
      const time = (e) =>
        e.series?.lastObservedTime ||
        e.lastTimestamp ||
        e.eventTime ||
        e.metadata.creationTimestamp
      return events.sort((x, y) => Date.parse(time(y)) - Date.parse(time(x)))
    }
    case 'followLogs':
    case 'logs': {
      const tail = integer(a.tail ?? 200, -1, 'log line count')
      const args = [
        'logs',
        name(),
        '--tail=' + tail,
        '--pod-running-timeout=5s',
      ]
      if (a.container) args.push('--container=' + a.container)
      if (a.timestamps !== false) args.push('--timestamps')
      if (a.previous) args.push('--previous')
      if (a.sinceSeconds)
        args.push('--since=' + integer(a.sinceSeconds, 1, 'duration') + 's')
      if (a.op === 'followLogs' && !a.previous) return streamLogs(a, args, tail)
      return kubectl(a, [...args, '--limit-bytes=' + maxLogBytes])
    }
    case 'metrics':
      return list(a, 'pods.metrics.k8s.io', ...selector)
    case 'nodeMetrics':
      return list({ ...a, namespace: '' }, 'nodes.metrics.k8s.io')
    case 'revisions': {
      const deployment = name()
      if (!a.namespace) throw Error('Select the namespace of the deployment.')
      const owner =
        a.uid ||
        (await json(a, ['get', 'deployments.apps/' + deployment, '-o', 'json']))
          .metadata.uid
      const sets = await list(a, 'replicasets.apps', ...selector)
      const rev = (rs) =>
        Number(
          rs.metadata.annotations?.['deployment.kubernetes.io/revision'] ?? 0,
        )
      return sets
        .filter((rs) =>
          rs.metadata.ownerReferences?.some(
            (o) =>
              o.kind === 'Deployment' &&
              o.name === deployment &&
              o.uid === owner,
          ),
        )
        .sort((x, y) => rev(y) - rev(x))
    }
    case 'diff':
      return kubectl(a, ['diff', '-f', '-'], {
        input: manifest(a),
        allowedCodes: [1],
      })
    case 'apply':
      return kubectl(a, ['apply', '-f', '-'], { input: manifest(a) })
    case 'delete':
      return kubectl(a, ['delete', ref(), '--wait=false'])
    case 'scale':
      return kubectl(a, [
        'scale',
        ref(),
        '--replicas=' + integer(a.replicas, 0, 'replica count'),
      ])
    case 'restart':
      return kubectl(a, ['rollout', 'restart', ref()])
    case 'rollback':
      return kubectl(a, [
        'rollout',
        'undo',
        ref(),
        '--to-revision=' + integer(a.revision, 0, 'revision'),
      ])
    case 'runJob':
      return kubectl(a, [
        'create',
        'job',
        segment(a.jobName, 'job name'),
        '--from=cronjob/' + name(),
      ])
    default:
      throw Error('Unknown Kubernetes operation.')
  }
}
