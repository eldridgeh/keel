import test from 'node:test'
import assert from 'node:assert/strict'
import { monitor, tools } from '../src/monitor.mjs'
import { pinnedChart } from '../src/helm.mjs'
import { createHash } from 'node:crypto'
import { mkdtemp, writeFile, rm, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const input = {
  op: 'monitor.preview',
  context: 'east',
  namespace: 'observe',
  component: 'prometheus',
  release: 'prometheus',
  values: 'server:\n  retention: 30d\n',
  createNamespace: true,
}
function fixture() {
  const calls = []
  const row = { id: 'prometheus', status: 'missing' }
  const deps = {
    info: async () => ({
      server: 'https://local.invalid',
      gitVersion: 'v1.35.1',
    }),
    discover: async (a) => {
      assert.equal(a.namespace, '')
      assert.equal(a.context, input.context)
      return {
        sources: [
          row,
          {
            id: 'nodeExporter',
            status: 'ready',
            endpoint: 'monitoring/node-exporter:9100',
          },
        ],
      }
    },
    run: async (a, chart) => {
      calls.push(a.op)
      assert.equal(chart.exclusions.length, 4)
      return 'kind: StatefulSet\nmetadata: {name: prometheus}\nspec:\n  volumeClaimTemplates:\n    - spec: {resources: {requests: {storage: 8Gi}}}\n---\nkind: Secret\nmetadata: {name: config}\ndata: {value: omitted}\n'
    },
  }
  return { deps, calls, row }
}

test('catalog distinguishes missing, existing, built-in and unknown without downloading anything', async () => {
  const { deps, calls } = fixture()
  const { components } = await monitor(
    { op: 'monitor.catalog', context: 'east' },
    deps,
  )
  const charts = components.filter((c) => c.chart)
  assert.equal(charts.length, 8)
  assert.equal(components.find((c) => c.id === 'kubelet').chart, undefined)
  assert.equal(components.find((c) => c.id === 'nodeExporter').status, 'ready')
  assert.equal(components.find((c) => c.id === 'victoriaLogs').status, 'error')
  for (const c of charts) {
    assert.ok(c.source.endsWith('/' + c.chart + '-' + c.version + '.tgz'))
    assert.match(c.sha256, /^[a-f0-9]{64}$/)
    assert.ok(c.index.endsWith('/index.yaml'))
  }
  assert.deepEqual(calls, [])
  assert.deepEqual(
    tools.filter((t) => t[4]).map((t) => t[0]),
    ['monitor.install'],
  )
})
test('only the matching review can install, and discovery is checked again', async () => {
  const { deps, calls, row } = fixture()
  const plan = await monitor(input, deps)
  assert.deepEqual(plan.resources[0].storage, ['8Gi'])
  assert.equal(plan.resources[1].name, 'config')
  assert.ok(!JSON.stringify(plan).includes('omitted'))
  const install = {
    ...input,
    op: 'monitor.install',
    confirmation: plan.confirmation,
  }
  for (const changed of [
    { confirmation: '' },
    { namespace: 'other' },
    { release: 'other' },
    { values: '' },
    { createNamespace: false },
  ]) {
    await assert.rejects(monitor({ ...install, ...changed }, deps), /Review/i)
  }
  for (row.status of ['ready', 'denied', 'error'])
    await assert.rejects(monitor(install, deps), /missing/)
  await assert.rejects(
    monitor({ ...input, component: 'kubelet' }, deps),
    /catalog/,
  )
  assert.deepEqual(calls, ['monitor.preview'])
  row.status = 'missing'
  assert.equal((await monitor(install, deps)).installed, true)
  assert.deepEqual(calls, ['monitor.preview', 'monitor.install'])
})
test('an unauthenticated package never reaches Helm', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('changed bytes'))
  await assert.rejects(
    pinnedChart(
      input,
      { source: 'https://local.invalid', sha256: 'wrong' },
      'v1.35.1',
    ),
    /SHA-256/,
  )
})
test(
  'Helm templates locally and installs with the same archive, values and scope',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-pinned-'))
    const executable = join(dir, 'helm')
    const report = join(dir, 'report')
    const prior = process.env.KEEL_HELM_PATH
    process.env.KEEL_HELM_PATH = executable
    t.after(async () => {
      if (prior == null) delete process.env.KEEL_HELM_PATH
      else process.env.KEEL_HELM_PATH = prior
      await rm(dir, { force: true, recursive: true })
    })
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs=require('node:fs')
const args=process.argv.slice(2)
fs.writeFileSync(${JSON.stringify(report)},JSON.stringify({args,bytes:fs.readFileSync(args[2],'utf8'),values:fs.readFileSync(0,'utf8')}))
`,
      { mode: 0o755 },
    )
    t.mock.method(globalThis, 'fetch', async () => new Response('package'))
    const chart = {
      source: 'https://local.invalid',
      sha256: createHash('sha256').update('package').digest('hex'),
      exclusions: ['alertmanager'],
    }
    for (const op of ['monitor.preview', 'monitor.install']) {
      await pinnedChart({ ...input, op }, chart, 'v1.35.1')
      const { args, bytes, values } = JSON.parse(await readFile(report, 'utf8'))
      assert.equal(bytes, 'package')
      assert.equal(values, input.values)
      assert.deepEqual(args.slice(0, 2), [
        op === 'monitor.preview' ? 'template' : 'install',
        'prometheus',
      ])
      assert.deepEqual(args.slice(3, 11), [
        '--kube-context',
        'east',
        '-n',
        'observe',
        '--set',
        'alertmanager.enabled=false',
        '-f',
        '-',
      ])
      assert.equal(
        args.includes('--create-namespace'),
        op === 'monitor.install',
      )
      await assert.rejects(stat(args[2]), { code: 'ENOENT' })
    }
  },
)
