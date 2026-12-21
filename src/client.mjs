import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { KubeConfig } from '@kubernetes/client-node/dist/config.js'
import { readFile, stat, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { parse } from 'yaml'

const clients = new Map()
const pendingAuth = new WeakMap()
const discoveries = new WeakMap()

export function paths(config) {
  const raw =
    config || process.env.KUBECONFIG || join(homedir(), '.kube', 'config')
  if (typeof raw !== 'string' || raw.includes('\0'))
    throw Error('Invalid kubeconfig path.')
  const files = raw
    .split(delimiter)
    .map((p) => p.trim())
    .filter(Boolean)
  if (!files.length) throw Error('Choose a kubeconfig file.')
  return files.map((p) =>
    /^~[\\/]/.test(p) ? join(homedir(), p.slice(2)) : resolve(p),
  )
}

async function loadFile(path) {
  const source = await readFile(path, 'utf8')
  const config = new KubeConfig()
  if (!source.trim()) return config
  const base = dirname(path)
  try {
    // The SDK's 'token-file' fallback reads synchronously from cwd. Resolve
    // both spellings against their own config and load only the selected user.
    const input = parse(source)
    const tokens = new Map()
    for (const { name, user } of input.users ?? []) {
      if (!user) continue
      const token = user.tokenFile || user['token-file']
      if (token) tokens.set(name, resolve(base, token))
      delete user['token-file']
    }
    config.loadFromString(JSON.stringify(input))
    config.makePathsAbsolute(base)
    for (const user of config.getUsers()) {
      user.tokenFile = tokens.get(user.name)
      if (user.exec?.command && /^\.{1,2}[\\/]/.test(user.exec.command))
        user.exec.command = resolve(base, user.exec.command)
    }
    return config
  } catch {
    // YAML parser diagnostics may contain inline secrets.
    throw Error(
      'Invalid kubeconfig. Check the file format and context entries.',
    )
  }
}

// First definition wins for each named map and for current-context, including
// when a context refers to credentials or a cluster in another file.
async function merged(files) {
  const configs = await Promise.all(files.map(loadFile))
  const first = (rows) => {
    const unique = new Map()
    for (const row of rows) if (!unique.has(row.name)) unique.set(row.name, row)
    return [...unique.values()]
  }
  const kc = new KubeConfig()
  kc.loadFromOptions({
    clusters: first(configs.flatMap((c) => c.getClusters())),
    users: first(configs.flatMap((c) => c.getUsers())),
    contexts: first(configs.flatMap((c) => c.getContexts())),
    currentContext:
      configs.map((c) => c.getCurrentContext()).find(Boolean) || '',
  })
  return kc
}

export async function contexts(config) {
  const kc = await merged(paths(config))
  return {
    contexts: kc.getContexts().map(({ name, cluster, namespace }) => ({
      name,
      cluster,
      namespace: namespace || 'default',
    })),
    current: kc.getCurrentContext(),
  }
}

async function selected(files, context) {
  const kc = await merged(files)
  if (context) kc.setCurrentContext(context)
  const entry = kc.getContextObject(kc.getCurrentContext())
  if (!entry) throw Error('Choose an available Kubernetes context.')
  const cluster = kc.getCurrentCluster()
  if (!cluster) throw Error('The selected context has no matching cluster.')
  const url = new URL(cluster.server)
  // The SDK requires this flag even for plaintext local API proxies.
  if (
    url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  )
    cluster.skipTLSVerify = true
  if (!['http:', 'https:'].includes(url.protocol))
    throw Error('Invalid Kubernetes API server URL.')
  let user = kc.getCurrentUser()
  if (!user) {
    // The SDK only applies cluster CA/TLS settings when a user object exists.
    user = { name: entry.user ?? '' }
    entry.user = user.name
    kc.addUser(user)
  }
  await Promise.all([
    loadData(cluster, 'ca'),
    loadData(user, 'cert'),
    loadData(user, 'key'),
  ])
  if (user.tokenFile && !user.token)
    user.token = (await readFile(user.tokenFile, 'utf8')).trim()
  return kc
}

async function loadData(record, field) {
  const file = record[field + 'File']
  if (!file) return
  record[field + 'Data'] ||= await readFile(file, 'base64')
  delete record[field + 'File']
}

const binding = new AsyncLocalStorage()
export async function configStamp(config) {
  const files = paths(config)
  const stats = await Promise.all(
    files.map(async (file) => {
      const { dev, ino, mtimeMs, ctimeMs, size } = await stat(file)
      return [file, dev, ino, mtimeMs, ctimeMs, size]
    }),
  )
  return createHash('sha256').update(JSON.stringify(stats)).digest('hex')
}
export function withBinding(stamp, action, checkSelection) {
  return binding.run({ stamp, checkSelection }, action)
}
function changed() {
  return Object.assign(
    Error(
      'Kubeconfig changed or became unavailable. Open Kubeconfig and select Load contexts to reconnect.',
    ),
    { code: 'KEEL_CONFIG_CHANGED' },
  )
}

export async function verifyBinding(config) {
  const { stamp: expected, checkSelection } = binding.getStore() || {}
  if (checkSelection) await checkSelection()
  let signature
  try {
    signature = await configStamp(config)
  } catch (e) {
    if (expected) throw changed()
    throw e
  }
  if (expected && expected !== signature) throw changed()
  return signature
}

// Check both sides of discovery. An old panel, dialog or queued request must
// keep its own binding, even when another panel opens the same path again.
export async function openConfig(config, expected) {
  const stamp = expected
    ? await withBinding(expected, () => verifyBinding(config))
    : await configStamp(config)
  return withBinding(stamp, async () => {
    const result = await contexts(config)
    await verifyBinding(config)
    // The panel checks Helm's release records against the same storage
    // driver as the worker. Only return a recognized driver name.
    const driver = process.env.HELM_DRIVER
    const helmDriver = ['configmap', 'configmaps', 'sql', 'memory'].includes(
      driver,
    )
      ? driver
      : 'secret'
    return { ...result, binding: stamp, helmDriver }
  })
}

// Helm reopens KUBECONFIG itself. A pre-spawn stat alone cannot keep that
// child process on the same server if the original path is replaced.
function snapshot(source, file) {
  if (!source.trim()) return ''
  try {
    const data = parse(source)
    const absolute = (path) => resolve(dirname(file), path)
    for (const { cluster } of data.clusters || []) {
      if (cluster?.['certificate-authority'])
        cluster['certificate-authority'] = absolute(
          cluster['certificate-authority'],
        )
    }
    for (const { user } of data.users || []) {
      if (!user) continue
      for (const field of [
        'client-certificate',
        'client-key',
        'tokenFile',
        'token-file',
      ]) {
        if (user[field]) user[field] = absolute(user[field])
      }
      if (user.exec?.command && /[\\/]/.test(user.exec.command))
        user.exec.command = absolute(user.exec.command)
    }
    return JSON.stringify(data)
  } catch {
    throw Error(
      'Cannot prepare the selected kubeconfig for Helm. Check its format.',
    )
  }
}

export async function withPinnedConfig(config, action) {
  if (!binding.getStore()) return action(config)
  await verifyBinding(config)
  const dir = await mkdtemp(join(tmpdir(), 'keel-config-'))
  try {
    const copies = []
    for (const file of paths(config)) {
      const path = join(dir, String(copies.length) + '.json')
      const copy = snapshot(await readFile(file, 'utf8'), file)
      await writeFile(path, copy, { mode: 0o600, flag: 'wx' })
      copies.push(path)
    }
    await verifyBinding(config)
    return await action(copies.join(delimiter))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export async function kube(a) {
  const files = paths(a.config)
  const key = JSON.stringify([files, a.context || ''])
  const signature = await verifyBinding(a.config)
  const existing = clients.get(key)
  if (existing?.signature === signature && existing.expires > Date.now())
    return existing.promise
  // Each cached SDK instance is bound to exactly one context. This shares
  // exec credentials during refreshes without changing another request's target.
  const promise = selected(files, a.context).then(async (kc) => {
    if (binding.getStore()) await verifyBinding(a.config)
    return kc
  })
  clients.set(key, { signature, promise, expires: Date.now() + 60000 })
  if (clients.size > 24) clients.delete(clients.keys().next().value)
  try {
    return await promise
  } catch (e) {
    if (clients.get(key)?.promise === promise) clients.delete(key)
    throw e
  }
}

async function applyAuth(kc) {
  const opts = { headers: {} }
  try {
    await kc.applyToHTTPSOptions(opts)
    return opts
  } catch (e) {
    if (kc.getCurrentUser()?.exec)
      throw Error(
        e.code === 'ENOENT'
          ? 'The kubeconfig credential helper is unavailable on this host.'
          : 'The kubeconfig credential helper failed. Check your sign-in.',
      )
    throw e
  }
}

function authenticate(kc) {
  if (!pendingAuth.has(kc)) {
    const pending = applyAuth(kc).finally(() => pendingAuth.delete(kc))
    pendingAuth.set(kc, pending)
  }
  return pendingAuth.get(kc)
}

async function request(
  kc,
  path,
  { method = 'GET', body, headers, signal, text, stream } = {},
) {
  signal?.throwIfAborted()
  if (!/^\/(?!\/)/.test(path))
    throw Error('Expected an absolute Kubernetes API path.')
  const url = new URL(kc.getCurrentCluster().server + path)
  const options = await authenticate(kc)
  signal?.throwIfAborted()
  const payload =
    body == null
      ? undefined
      : typeof body === 'string'
        ? body
        : JSON.stringify(body)
  const send = url.protocol === 'https:' ? https : http
  const deadline = AbortSignal.timeout(45000)
  const response = await new Promise((resolve, reject) => {
    const req = send(
      url,
      {
        ...options,
        method,
        signal: stream
          ? signal
          : signal
            ? AbortSignal.any([signal, deadline])
            : deadline,
        headers: {
          Accept: text || stream ? '*/*' : 'application/json',
          ...(payload !== undefined && { 'Content-Type': 'application/json' }),
          ...headers,
          ...options.headers,
        },
      },
      resolve,
    )
    if (stream) {
      const timer = setTimeout(
        () => req.destroy(Error('Timed out opening a Kubernetes stream.')),
        45000,
      )
      timer.unref()
      req.once('response', () => clearTimeout(timer))
      req.once('close', () => clearTimeout(timer))
    }
    req.once('error', reject)
    req.end(payload)
  })
  const statusCode = response.statusCode
  const ok = statusCode >= 200 && statusCode < 300
  if (ok && stream) return response
  response.setEncoding('utf8')
  let raw = ''
  for await (const chunk of response) raw += chunk
  if (!ok) {
    let reason = response.statusMessage
    try {
      const status = JSON.parse(raw)
      reason = status.message || status.reason || reason
    } catch {
      if (raw.trim() && !raw.trim().startsWith('<'))
        reason = raw.trim().slice(0, 1000)
    }
    throw Object.assign(
      Error('Kubernetes HTTP ' + statusCode + ' · ' + reason),
      { statusCode },
    )
  }
  if (text) return raw
  if (!raw.trim()) return null
  try {
    return JSON.parse(raw)
  } catch {
    throw Error(
      'The Kubernetes API returned a non-JSON response. Check the cluster URL and authentication.',
    )
  }
}

export async function api(a, path, options) {
  return request(await kube(a), path, options)
}

function segment(value) {
  if (
    typeof value !== 'string' ||
    !value ||
    value === '.' ||
    value === '..' ||
    /[\s/%\\?#\0]/.test(value)
  )
    throw Error('Invalid Kubernetes API path segment.')
  return encodeURIComponent(value)
}

function root(version) {
  const parts = version.split('/')
  if (parts.length > 2) throw Error('Invalid Kubernetes API version.')
  return (
    (parts.length === 1 ? '/api/' : '/apis/') + parts.map(segment).join('/')
  )
}

export function pathFor(
  { apiVersion, resource, namespaced },
  namespace = '',
  name = '',
) {
  if (name && namespaced && !namespace)
    throw Error('Select a namespace for this object.')
  const scope =
    namespaced && namespace ? '/namespaces/' + segment(namespace) : ''
  return (
    root(apiVersion) +
    scope +
    '/' +
    segment(resource.split('.')[0]) +
    (name ? '/' + segment(name) : '')
  )
}

function rows(version, resources) {
  const group = version.includes('/') ? '.' + version.split('/')[0] : ''
  const result = []
  for (const item of resources ?? []) {
    const name = item.resource ?? item.name
    const kind = item.responseKind?.kind ?? item.kind
    if (!name || !kind || name.includes('/') || !item.verbs?.includes('list'))
      continue
    result.push({
      resource: name + group,
      kind,
      apiVersion: version,
      namespaced: item.namespaced ?? item.scope === 'Namespaced',
    })
  }
  return result
}

async function versionResources(kc, version) {
  const data = await request(kc, root(version))
  return rows(version, data.resources)
}

async function discover(kc) {
  // Newer clusters advertise every group and resource in two requests.
  // Older servers return APIGroupList and require one request per group.
  const options = {
    headers: {
      Accept:
        'application/json;g=apidiscovery.k8s.io;v=v2;as=APIGroupDiscoveryList,application/json',
    },
  }
  const roots = await Promise.all(
    ['/api', '/apis'].map(async (path) => {
      try {
        return await request(kc, path, options)
      } catch (e) {
        if (e.statusCode !== 404) throw e
        return path === '/api' ? { versions: ['v1'] } : { groups: [] }
      }
    }),
  )
  const items = []
  const versions = []
  for (const data of roots) {
    if (data.items) {
      for (const group of data.items) {
        const prefix = group.metadata.name ? group.metadata.name + '/' : ''
        for (const version of group.versions ?? [])
          items.push(...rows(prefix + version.version, version.resources))
      }
    } else if (data.groups) {
      for (const group of data.groups)
        versions.push(
          group.preferredVersion?.groupVersion ||
            group.versions[0].groupVersion,
        )
    } else {
      versions.push(data.versions?.[0] || 'v1')
    }
  }
  const byVersion = []
  let next = 0
  async function worker() {
    while (next < versions.length) {
      const index = next++
      try {
        byVersion[index] = await versionResources(kc, versions[index])
      } catch (e) {
        // An unavailable extension server should not hide healthy groups.
        if (
          !versions[index].includes('/') ||
          ![403, 404, 503].includes(e.statusCode)
        )
          throw e
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(6, versions.length) }, worker),
  )
  const found = new Map()
  for (const item of [...items, ...byVersion.flat()])
    if (!found.has(item.resource)) found.set(item.resource, item)
  return [...found.values()]
}

export async function resources(a) {
  const kc = await kube(a)
  const cached = discoveries.get(kc)
  if (cached?.expires > Date.now()) return cached.promise
  const promise = discover(kc)
  discoveries.set(kc, { promise, expires: Date.now() + 30000 })
  try {
    return await promise
  } catch (e) {
    discoveries.delete(kc)
    throw e
  }
}

export async function resource(a) {
  const key = a.kind?.toLowerCase()
  if (!key) throw Error('Choose a Kubernetes resource type.')
  const matches = (item) =>
    item.resource === key ||
    item.resource.split('.')[0] === key ||
    item.kind.toLowerCase() === key
  const items = await resources(a)
  let result = items.find(
    (item) =>
      (!a.apiVersion || item.apiVersion === a.apiVersion) && matches(item),
  )
  if (!result && a.apiVersion)
    result = (await versionResources(await kube(a), a.apiVersion)).find(matches)
  if (!result)
    throw Error('Resource type ' + a.kind + ' is unavailable in this cluster.')
  return result
}

export async function checkBinding(config) {
  if (binding.getStore()) await verifyBinding(config)
}
