import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocketServer } from 'ws'
import { ops, cleanup } from '../src/ops.mjs'

async function fake(t) {
  const dir = await mkdtemp(join(tmpdir(), 'keel-ops-'))
  const config = join(dir, 'kube config')
  const requests = []
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    requests.push(url)
    res.setHeader('content-type', 'application/json')
    if (url.pathname.startsWith('/apis/apps/v1/namespaces/shop/')) {
      res.end(
        JSON.stringify({
          spec: {
            selector: {
              matchLabels: { app: 'web' },
              matchExpressions: [
                { key: 'tier', operator: 'In', values: ['api', 'cache'] },
              ],
            },
          },
        }),
      )
    } else if (url.pathname.endsWith('/services/web')) {
      res.end(
        JSON.stringify({
          spec: {
            selector: { app: 'web' },
            ports: [{ port: 80, protocol: 'TCP', targetPort: 'http' }],
          },
        }),
      )
    } else if (url.pathname.endsWith('/pods')) {
      res.end(
        JSON.stringify({
          items: [
            { metadata: { name: 'not-ready' }, status: { conditions: [] } },
            {
              metadata: { name: 'web-abc' },
              status: { conditions: [{ type: 'Ready', status: 'True' }] },
              spec: {
                containers: [
                  {
                    name: 'app',
                    ports: [
                      { name: 'http', containerPort: 8080, protocol: 'TCP' },
                    ],
                  },
                ],
              },
            },
          ],
        }),
      )
    } else {
      res.statusCode = 404
      res.end('{}')
    }
  })
  const ws = new WebSocketServer({ server })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    cleanup()
    for (const socket of ws.clients) socket.terminate()
    ws.close()
    server.close()
    await rm(dir, { recursive: true, force: true })
  })
  await writeFile(
    config,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      clusters: [
        {
          name: 'cluster',
          cluster: { server: 'http://127.0.0.1:' + server.address().port },
        },
      ],
      users: [{ name: 'developer', user: { token: 'fixture-token' } }],
      contexts: [
        { name: 'east', context: { cluster: 'cluster', user: 'developer' } },
      ],
      'current-context': 'other',
    }),
  )
  const target = {
    config,
    context: 'east',
    namespace: 'shop',
    kind: 'Pod',
    name: 'web-abc',
    container: 'app',
  }
  return {
    ws,
    requests,
    call: (op, args = {}) => ops({ ...target, ...args, op: 'ops.' + op }),
  }
}

function frame(channel, data) {
  return Buffer.concat([Buffer.from([channel]), Buffer.from(data)])
}

test(
  'SDK exec preserves argv, streams stdout and stderr, and reports exit failures',
  { timeout: 6000 },
  async (t) => {
    const { ws, call } = await fake(t)
    const argv = ['printf', '$(literal)', 'a b']
    let request
    ws.on('connection', (socket, req) => {
      request = req
      socket.send(frame(1, 'hello '))
      socket.send(frame(2, 'world'))
      const status = req.url.includes('false-command')
        ? { status: 'Failure', message: 'exit code 7' }
        : { status: 'Success' }
      socket.send(frame(3, JSON.stringify(status)))
    })
    assert.equal(await call('exec', { argv }), 'hello world')
    const url = new URL(request.url, 'http://localhost')
    assert.equal(url.pathname, '/api/v1/namespaces/shop/pods/web-abc/exec')
    assert.deepEqual(url.searchParams.getAll('command'), argv)
    assert.equal(url.searchParams.get('container'), 'app')
    assert.equal(url.searchParams.get('tty'), 'false')
    assert.equal(request.headers.authorization, 'Bearer fixture-token')
    await assert.rejects(
      call('exec', { argv: ['false-command'] }),
      /exit code 7\nhello world/,
    )
    await assert.rejects(call('exec', { argv: [] }), /command/)
  },
)

test(
  'interactive shell exchanges UTF-8 terminal data, resize and clean disconnect',
  { timeout: 6000 },
  async (t) => {
    const { call, ws } = await fake(t)
    const sizes = []
    ws.on('connection', (socket) => {
      const prompt = Buffer.from('λ ')
      socket.send(frame(1, prompt.subarray(0, 1)))
      socket.send(frame(1, prompt.subarray(1)))
      socket.on('message', (data) => {
        if (data[0] === 4) sizes.push(JSON.parse(data.subarray(1).toString()))
        if (data[0] === 0) socket.send(frame(1, data.subarray(1)))
      })
    })
    const { key } = await call('shell', { shell: 'sh', cols: 84, rows: 26 })
    let text = (
      await call('exchange', { key, input: 'id\r', cols: 90, rows: 30 })
    ).text
    for (let i = 0; i < 100 && !text.endsWith('id\r'); i++) {
      await delay(10)
      text += (await call('exchange', { key })).text
    }
    assert.equal(text, 'λ id\r')
    assert.deepEqual(sizes, [
      { width: 84, height: 26 },
      { width: 90, height: 30 },
    ])
    const closed = once([...ws.clients][0], 'close')
    await call('closeShell', { key })
    await closed
    await assert.rejects(call('exchange', { key }), /disconnected/)
  },
)

test(
  'loopback service forward resolves a named TCP port and stops only the chosen listener',
  { timeout: 6000 },
  async (t) => {
    const { ws, call, requests } = await fake(t)
    let destination
    ws.on('connection', (socket, req) => {
      destination = req.url
      socket.send(frame(0, [0x90, 0x1f]))
      socket.on('message', (chunk) => socket.send(chunk))
    })
    await assert.rejects(call('forward', { remote: 'invalid' }), /number/)
    const local = await call('forward', {
      name: 'web',
      kind: 'Service',
      remote: 80,
    })
    assert.equal(requests[1].searchParams.get('labelSelector'), 'app=web')
    const other = await call('forward', { remote: 9090 })
    const socket = connect(local, '127.0.0.1')
    t.after(() => socket.destroy())
    socket.write('echo')
    const [reply] = await once(socket, 'data')
    assert.equal(reply.toString(), 'echo')
    assert.equal(
      destination,
      '/api/v1/namespaces/shop/pods/web-abc/portforward?ports=8080',
    )
    const [entry] = await call('forwards')
    assert.equal(entry.local, local)
    const closed = once(socket, 'close')
    await call('stop', { key: entry.key })
    await closed
    assert.deepEqual(
      (await call('forwards')).map((r) => r.local),
      [other],
    )
    cleanup()
    assert.deepEqual(await call('forwards'), [])
  },
)

test(
  'workload forwards resolve selectors through apps/v1 and skip unready pods',
  { timeout: 6000 },
  async (t) => {
    const { call, requests } = await fake(t)
    for (const kind of [
      'Deployment',
      'ReplicaSet',
      'DaemonSet',
      'StatefulSet',
    ]) {
      await call('forward', { name: 'web', kind, remote: 8080 })
      const [workload, pods] = requests.splice(0)
      assert.equal(
        workload.pathname,
        '/apis/apps/v1/namespaces/shop/' + kind.toLowerCase() + 's/web',
      )
      assert.equal(pods.pathname, '/api/v1/namespaces/shop/pods')
      assert.equal(
        pods.searchParams.get('labelSelector'),
        'app=web,tier in (api,cache)',
      )
    }
  },
)

test(
  'forward strips each channel header once and reports remote errors',
  { timeout: 6000 },
  async (t) => {
    const { ws, call } = await fake(t)
    ws.on('connection', (socket) => {
      socket.send(frame(0, [0x90, 0x1f, 65]))
      socket.send(frame(0, 'BC'))
      socket.on('message', () =>
        socket.send(frame(1, [0x90, 0x1f, ...Buffer.from('port closed')])),
      )
    })
    const port = await call('forward', { remote: 8080 })
    const socket = connect(port, '127.0.0.1')
    t.after(() => socket.destroy())
    let data = ''
    socket.on('data', (chunk) => {
      data += chunk
      if (data === 'ABC') socket.write('next')
    })
    await once(socket, 'close')
    assert.equal(data, 'ABC')
    assert.equal((await call('forwards'))[0].error, 'port closed')
  },
)
