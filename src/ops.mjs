import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { PassThrough, Writable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'
import { Exec } from '@kubernetes/client-node/dist/exec.js'
import { WebSocketHandler } from '@kubernetes/client-node/dist/web-socket-handler.js'
import WebSocket from 'ws'
import { api, kube, pathFor } from './client.mjs'
import { helm } from './helm.mjs'

// A forward survives closing the dialog. Interactive streams are leased by
// their panel and expire if Orca discards the frame without running cleanup.
const forwards = new Map()
const sessions = new Map()
const sockets = new Set()
let generation = 0

function id(value, label) {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(value))
    throw Error('Invalid ' + label)
  return value
}
function number(value, max = 65535) {
  if (!/^\d+$/.test(String(value)) || +value < 1 || +value > max)
    throw Error('Enter a number between 1 and ' + max)
  return +value
}

function handler(kc) {
  const started = generation
  // The SDK's v5 stream close handler defaults to process.stdout/stderr.
  // v4 keeps the terminal streams private and supports structured exit status.
  return new WebSocketHandler(kc, (url, protocols, options) => {
    if (generation !== started) throw Error('Keel stopped.')
    const ws = new WebSocket(
      url,
      protocols.filter((p) => p !== 'v5.channel.k8s.io'),
      { ...options, handshakeTimeout: 15000 },
    )
    sockets.add(ws)
    ws.once('close', () => sockets.delete(ws))
    return ws
  })
}

function resize(output, a) {
  const columns = number(a.cols ?? 80, 4096)
  const rows = number(a.rows ?? 24, 4096)
  if (output.columns !== columns || output.rows !== rows) {
    Object.assign(output, { columns, rows })
    output.emit('resize')
  }
}
function stop(key) {
  const session = sessions.get(key)
  if (!session) return
  clearTimeout(session.timer)
  sessions.delete(key)
  session.finish('Disconnected')
  session.ws?.terminate()
}
// MCP streams can outlive the call that opened them. Only watch live streams.
function monitorSelection(a, close) {
  if (!a.checkSelection) return
  const timer = setInterval(() => a.checkSelection().catch(close), 1000)
  timer.unref()
  return timer
}
function lease(session) {
  clearTimeout(session.timer)
  session.timer = setTimeout(() => stop(session.key), 60000)
  session.timer.unref()
}
async function execute(a) {
  const tty = a.op === 'ops.shell'
  const argv = tty ? [a.shell] : a.argv
  if (
    !Array.isArray(argv) ||
    !argv[0] ||
    !argv.every((x) => typeof x === 'string' && !x.includes('\0'))
  )
    throw Error('Enter a command.')
  const container = id(a.container, 'container')
  const started = generation
  const kc = await kube(a)
  if (started !== generation) throw Error('Keel stopped.')
  const decoder = new StringDecoder('utf8')
  const session = {
    key: randomUUID(),
    input: tty ? new PassThrough() : null,
    text: '',
    closed: false,
    error: '',
  }
  const output = new Writable({
    write(chunk, encoding, done) {
      session.text += decoder.write(chunk)
      if (session.text.length > 512 * 1024) {
        session.text =
          '[Earlier output omitted]\r\n' + session.text.slice(-256 * 1024)
      }
      done()
    },
  })
  if (tty) resize(output, a)
  session.output = output
  let complete
  const finished = new Promise((resolve) => {
    complete = resolve
  })
  session.finish = (error = '') => {
    if (session.closed) return
    session.text += decoder.end()
    session.closed = true
    session.error = error
    session.input?.destroy()
    complete()
  }
  sessions.set(session.key, session)
  const monitor = monitorSelection(a, () => {
    session.finish('Keel selection changed.')
    stop(session.key)
  })
  try {
    const client = new Exec(kc, handler(kc))
    const ws = await client.exec(
      a.namespace,
      a.name,
      container,
      argv,
      output,
      tty ? null : output,
      session.input,
      tty,
      (status) =>
        session.finish(
          status.status === 'Success'
            ? ''
            : status.message || status.reason || 'Command failed.',
        ),
    )
    session.ws = ws
    ws.once('error', (e) => session.finish(e.message))
    ws.once('close', () =>
      session.finish('The Kubernetes stream closed without an exit status.'),
    )
    if (!sessions.has(session.key)) {
      ws.terminate()
      throw Error('Keel stopped.')
    }
    if (ws.readyState === WebSocket.CLOSED)
      session.finish('The Kubernetes stream disconnected.')
    if (tty) {
      lease(session)
      return { key: session.key }
    }
    session.timer = setTimeout(
      () => session.finish('Command timed out after 90 seconds.'),
      90000,
    )
    await finished
    if (session.error)
      throw Error(
        [session.error, session.text.trim()].filter(Boolean).join('\n'),
      )
    return session.text
  } catch (e) {
    stop(session.key)
    throw e
  } finally {
    clearInterval(monitor)
    if (!tty) stop(session.key)
  }
}

function exchange(a) {
  const session = sessions.get(a.key)
  if (!session?.input) throw Error('Shell disconnected. Reconnect to continue.')
  lease(session)
  if (!session.closed && session.ws.readyState === WebSocket.OPEN) {
    if (a.cols && a.rows) resize(session.output, a)
    if (a.input) session.input.write(a.input)
  }
  const { text, closed, error } = session
  session.text = ''
  if (closed) stop(a.key)
  return { text, closed, error }
}

function selector({ matchLabels = {}, matchExpressions = [] }) {
  const parts = Object.entries(matchLabels).map(([k, v]) => k + '=' + v)
  for (const { key, operator, values } of matchExpressions) {
    switch (operator) {
      case 'Exists':
        parts.push(key)
        break
      case 'DoesNotExist':
        parts.push('!' + key)
        break
      case 'In':
      case 'NotIn':
        parts.push(
          key + ' ' + operator.toLowerCase() + ' (' + values.join(',') + ')',
        )
        break
      default:
        throw Error('Unsupported pod selector.')
    }
  }
  if (!parts.length)
    throw Error('This resource has no pod selector. Forward directly to a pod.')
  return parts.join(',')
}

// Service ports may be translated twice, from the service to a named
// targetPort, then from that name to the selected pod's TCP containerPort.
async function destination(a, type, remote) {
  const { namespace, name } = a
  if (type === 'pod') return { pod: name, port: remote }
  // Use the same authenticated transport as resource browsing. Importing the
  // generated API classes here also bundles every unrelated Kubernetes verb.
  const path = (apiVersion, resource, target) =>
    pathFor({ apiVersion, resource, namespaced: true }, namespace, target)
  let labelSelector,
    port = remote
  if (type === 'service') {
    const service = await api(a, path('v1', 'services', name))
    const binding = service.spec?.ports?.find(
      (p) => p.port === remote && (!p.protocol || p.protocol === 'TCP'),
    )
    if (!binding)
      throw Error('This service does not expose TCP port ' + remote + '.')
    port = binding.targetPort || binding.port
    labelSelector = selector({ matchLabels: service.spec.selector })
  } else {
    const resource = {
      deployment: 'deployments',
      replicaset: 'replicasets',
      daemonset: 'daemonsets',
      statefulset: 'statefulsets',
    }[type]
    if (typeof resource !== 'string')
      throw Error('Select a pod, service or workload to forward.')
    const workload = await api(a, path('apps/v1', resource, name))
    labelSelector = selector(workload.spec.selector)
  }
  const { items } = await api(
    a,
    path('v1', 'pods') + '?' + new URLSearchParams({ labelSelector }),
  )
  const ready = items.find(
    (p) =>
      !p.metadata.deletionTimestamp &&
      p.status?.conditions?.some(
        (c) => c.type === 'Ready' && c.status === 'True',
      ),
  )
  if (!ready) throw Error('No ready pods match ' + name + '.')
  if (typeof port === 'string') {
    const binding = ready.spec.containers
      .flatMap((c) => c.ports || [])
      .find((p) => p.name === port && (!p.protocol || p.protocol === 'TCP'))
    if (!binding)
      throw Error(
        'The selected pod does not expose a TCP port named ' + port + '.',
      )
    port = binding.containerPort
  }
  return { pod: id(ready.metadata.name, 'pod'), port: number(port) }
}
async function startForward(a) {
  const type = String(a.kind).split('.')[0].toLowerCase().replace(/s$/, '')
  const remote = number(a.remote)
  const local = a.local ? number(a.local) : 0
  const started = generation
  const kc = await kube(a)
  const { pod, port } = await destination(a, type, remote)
  if (started !== generation) throw Error('Keel stopped.')
  const key = randomUUID()
  const entry = {
    key,
    context: a.context,
    namespace: a.namespace,
    target: type + '/' + a.name,
    remote,
    local: null,
    error: '',
  }
  const clients = new Set()
  const sdk = handler(kc)
  const path =
    '/api/v1/namespaces/' +
    a.namespace +
    '/pods/' +
    pod +
    '/portforward?ports=' +
    port
  const server = createServer(async (socket) => {
    clients.add(socket)
    let ws
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      clients.delete(socket)
      ws?.terminate()
    })
    const fail = (error) => {
      entry.error = String(error.message || error).slice(0, 500)
      socket.destroy()
    }
    if (a.checkSelection) {
      try {
        await a.checkSelection()
      } catch {
        close()
        return
      }
      if (socket.destroyed) return
    }
    // Keel forwards one TCP port per socket. Kubernetes prefixes the data
    // and error channels independently with the two-byte port number.
    const prefix = [2, 2]
    try {
      ws = await sdk.connect(path, null, (channel, data) => {
        if (channel !== 0 && channel !== 1) return false
        const skip = Math.min(prefix[channel], data.length)
        prefix[channel] -= skip
        if (data.length > skip) {
          if (channel === 1) {
            fail(data.subarray(skip).toString())
            return false
          }
          socket.write(data.subarray(skip))
        }
        return true
      })
      ws.on('error', fail)
      ws.once('close', () => socket.end())
      if (socket.destroyed) ws.terminate()
      else if (ws.readyState !== WebSocket.OPEN) socket.end()
      else {
        entry.error = ''
        WebSocketHandler.handleStandardInput(ws, socket, 0)
      }
    } catch (error) {
      fail(error)
    }
  })
  let monitor
  const close = () => {
    clearInterval(monitor)
    forwards.delete(key)
    server.close()
    for (const client of clients) client.destroy()
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ host: '127.0.0.1', port: local }, () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.on('error', close)
  if (started !== generation) {
    close()
    throw Error('Keel stopped.')
  }
  entry.local = server.address().port
  monitor = monitorSelection(a, close)
  forwards.set(key, { entry, close })
  return entry.local
}

export async function ops(a) {
  switch (a.op) {
    case 'ops.forwards':
      return [...forwards.values()].map(({ entry }) => ({ ...entry }))
    case 'ops.stop':
      forwards.get(a.key)?.close()
      return true
    case 'ops.exchange':
      return exchange(a)
    case 'ops.closeShell':
      stop(a.key)
      return true
    case 'ops.forward':
    case 'ops.exec':
    case 'ops.shell':
      id(a.namespace, 'namespace')
      id(a.name, 'name')
      return a.op === 'ops.forward' ? startForward(a) : execute(a)
    default:
      return helm(a)
  }
}

export function cleanup() {
  generation++
  for (const key of sessions.keys()) stop(key)
  for (const { close } of forwards.values()) close()
  for (const socket of sockets) socket.terminate()
  sockets.clear()
}
