// Optional integration check. Real kubectl, no cluster or external network needed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { importConfig } from '../src/import.mjs'
import { readFile, stat, readdir } from 'node:fs/promises'
import { closeStreams, cluster } from '../src/cluster.mjs'

const available = !spawnSync('kubectl', ['version', '--client'], {
  timeout: 5000,
}).error

function discovery(groupVersion, names) {
  return {
    kind: 'APIResourceList',
    apiVersion: 'v1',
    groupVersion,
    resources: Object.entries(names).map(([name, kind]) => ({
      name,
      kind,
      namespaced: name !== 'namespaces',
      verbs: ['get', 'list'],
      singularName: name.slice(0, -1),
    })),
  }
}

test(
  'real kubectl discovers custom resources, scopes objects and keeps an open log follow',
  {
    skip: !available && 'kubectl not on PATH',
    timeout: 15000,
  },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'keel-kubectl-'))
    const prevHome = process.env.HOME
    process.env.HOME = home
    const groups = ['apps/v1', 'tekton.dev/v1'].map((groupVersion) => {
      const [name, version] = groupVersion.split('/')
      return {
        name,
        versions: [{ groupVersion, version }],
        preferredVersion: { groupVersion, version },
      }
    })
    const pod = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'api', namespace: 'shop', uid: 'pod-1' },
      spec: { containers: [{ name: 'app', image: 'test' }] },
      status: { phase: 'Running' },
    }
    const data = {
      '/api': { kind: 'APIVersions', versions: ['v1'] },
      '/apis': { kind: 'APIGroupList', groups },
      '/api/v1': discovery('v1', { pods: 'Pod', namespaces: 'Namespace' }),
      '/apis/apps/v1': discovery('apps/v1', { deployments: 'Deployment' }),
      '/apis/tekton.dev/v1': discovery('tekton.dev/v1', {
        pipelineruns: 'PipelineRun',
      }),
      '/api/v1/namespaces/shop/pods': {
        kind: 'PodList',
        apiVersion: 'v1',
        items: [pod],
      },
      '/api/v1/namespaces/shop/pods/api': pod,
    }
    let follow,
      opened = 0
    const server = createServer((req, res) => {
      const { pathname, searchParams } = new URL(req.url, 'http://localhost')
      if (
        pathname === '/api/v1/namespaces/shop/pods/api/log' &&
        searchParams.get('follow') === 'true'
      ) {
        res.setHeader('Content-Type', 'text/plain')
        follow = res
        opened++
        res.write('first\n')
        return
      }
      if (!data[pathname]) res.statusCode = 404
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(data[pathname] || {}))
    })
    t.after(async () => {
      closeStreams()
      server.close()
      server.closeAllConnections()
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      await rm(home, { force: true, recursive: true })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const config = join(home, 'kube config')
    await writeFile(
      config,
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        'current-context': 'demo',
        clusters: [
          {
            name: 'demo',
            cluster: { server: 'http://127.0.0.1:' + server.address().port },
          },
        ],
        contexts: [
          {
            name: 'demo',
            context: { cluster: 'demo', namespace: 'shop', user: 'demo' },
          },
        ],
      }),
    )
    const imported = await importConfig(await readFile(config, 'utf8'))
    assert.equal(imported.current, 'demo')
    assert.notEqual(imported.config, config)
    if (process.platform !== 'win32')
      assert.equal((await stat(imported.config)).mode & 0o077, 0)
    await assert.rejects(
      importConfig('apiVersion: v1\nkind: Config\n'),
      /Cannot load/,
    )
    assert.equal((await readdir(join(home, '.kube', 'keel'))).length, 1)
    const run = (op) =>
      cluster({
        config,
        context: 'demo',
        namespace: 'shop',
        op,
        kind: 'pods',
        name: 'api',
        container: 'app',
        session: 'test',
      })
    assert.equal((await run('contexts')).contexts[0].namespace, 'shop')
    assert.ok(
      (await run('resources')).some(
        (r) => r.resource === 'pipelineruns.tekton.dev' && r.namespaced,
      ),
    )
    assert.equal((await run('list'))[0].metadata.uid, 'pod-1')
    assert.equal((await run('get')).metadata.name, 'api')
    async function waitFor(text) {
      for (let i = 0; i < 100; i++) {
        if ((await run('followLogs')) === text) return
        await sleep(40)
      }
      assert.fail('No log snapshot ' + text)
    }
    await waitFor('first')
    follow.write('second\n')
    await waitFor('first\nsecond')
    assert.equal(opened, 1)
  },
)
