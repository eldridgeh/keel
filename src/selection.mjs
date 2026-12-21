import {
  mkdir,
  writeFile,
  rename,
  rm,
  readFile,
  readdir,
} from 'node:fs/promises'
import { randomUUID, createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, delimiter } from 'node:path'
import { paths, verifyBinding, withBinding } from './client.mjs'

const dir = () => join(homedir(), '.config', 'keel')
const profile = () =>
  process.env.ORCA_USER_DATA_PATH
    ? createHash('sha256').update(process.env.ORCA_USER_DATA_PATH).digest('hex')
    : 'local'
const filename = () => 'panel-' + profile() + '.json'

async function persist(name, content) {
  const folder = dir()
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const temp = join(folder, randomUUID())
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await rename(temp, join(folder, name))
  } finally {
    await rm(temp, { force: true })
  }
}

export async function prepare(entry) {
  if (/[\r\n]/.test(process.execPath + entry))
    throw Error('Invalid Orca runtime location')
  await persist('runtime', process.execPath + '\n' + entry + '\n')
}

// Persist a snapshot of the UI coordinates, never an opaque object supplied by
// the panel. Commands, form text, logs, Secret contents and credentials stay out.
const focusFields = new Set([
  'kind',
  'name',
  'uid',
  'namespace',
  'view',
  'tab',
  'pod',
  'podUid',
  'container',
  'previous',
  'level',
  'tail',
  'source',
  'endpoint',
  'minutes',
  'traceId',
  'service',
  'incidentTime',
  'incidentType',
  'observedAt',
  'query',
  'filter',
  'revision',
  'range',
  'scheduler',
  'component',
  'metricsStore',
  'operationId',
  'release',
])
export function coordinates(value) {
  return Object.fromEntries(
    Object.entries(value || {}).filter(
      ([k, v]) =>
        focusFields.has(k) &&
        (typeof v === 'boolean' ||
          Number.isFinite(v) ||
          (typeof v === 'string' && v.length <= 1024)),
    ),
  )
}
// Distinguish A → B → A even when the agent made no calls during B.
let previousTarget, revision
export async function remember(a) {
  const {
    context = '',
    namespace = '',
    ns = '',
    kind = '',
    name = '',
    uid = '',
    view = '',
    viewNamespace = '',
  } = a
  // Resolve defaults, path lists and relative paths on the worker, once.
  // The child process must never interpret them against its own cwd or env.
  const config = paths(a.config).join(delimiter)
  const stamp = a.binding
  if (context) {
    if (!stamp)
      throw Error(
        'Open Kubeconfig and load contexts before sharing a selection.',
      )
    await withBinding(stamp, () => verifyBinding(config))
  }
  const target = JSON.stringify([profile(), config, stamp, context, !!a.stale])
  if (previousTarget !== target) revision = randomUUID()
  previousTarget = target
  const state = {
    revision,
    config,
    stamp,
    profile: profile(),
    context,
    namespace,
    ns,
    kind,
    name,
    uid,
    view,
    viewNamespace,
    focus: coordinates(a.focus),
    loading: !!a.loading,
    stale: !!a.stale,
  }
  await persist(filename(), JSON.stringify(state))
}

export async function selection() {
  try {
    let file = filename()
    // An agent launched without the Orca profile variable can still use a
    // single local profile. Never guess between two different profiles.
    if (!process.env.ORCA_USER_DATA_PATH) {
      const candidates = (await readdir(dir())).filter((name) =>
        /^panel-(?:local|[0-9a-f]{64})\.json$/.test(name),
      )
      if (candidates.length > 1)
        throw Error(
          'Multiple Keel profiles exist. Launch this agent with the matching ORCA_USER_DATA_PATH.',
        )
      if (candidates.length) file = candidates[0]
    }
    return JSON.parse(await readFile(join(dir(), file), 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return {}
    throw e
  }
}

export function publicSelection(s) {
  const {
    context,
    kind,
    name,
    uid,
    view,
    viewNamespace,
    focus,
    loading,
    stale,
  } = s
  return {
    context,
    namespace: name ? s.ns : s.namespace,
    kind,
    name,
    uid,
    view,
    viewNamespace,
    focus,
    loading,
    stale,
  }
}
