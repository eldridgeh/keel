import test from 'node:test'
import assert from 'node:assert/strict'
import { discoverMonitoring, monitor, tools } from '../src/monitor.mjs'
import { monitorReleases, pinnedChart } from '../src/helm.mjs'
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
      id: 'prometheus',
      chart: 'prometheus',
      version: '1.0.0',
    }
    for (const op of [
      'monitor.preview',
      'monitor.install',
      'monitor.upgrade',
    ]) {
      const expectedRelease = {
        revision: 2,
        status: 'failed',
        updated: '2026-12-19',
        values: {
          keelPipeline: { namespace: input.namespace, component: 'prometheus' },
        },
      }
      await pinnedChart({ ...input, op, expectedRelease }, chart, 'v1.35.1')
      const { args, bytes, values } = JSON.parse(await readFile(report, 'utf8'))
      assert.equal(bytes, 'package')
      assert.equal(args.includes('--post-renderer'), op === 'monitor.upgrade')
      assert.equal(values, input.values)
      assert.deepEqual(args.slice(0, 2), [
        op === 'monitor.preview' ? 'template' : op.split('.')[1],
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

test('catalog checks workload and release metadata without downloading Helm or Secret bodies', async () => {
  const sources = [
    'prometheus',
    'nodeExporter',
    'alertmanager',
    'victoriaLogs',
  ].map((id) => ({ id, status: 'missing' }))
  const noList = async () => assert.fail('no Helm on catalog open')
  const read = async (a, path, options) => {
    assert.equal(a.namespace, '')
    assert.equal(a.context, input.context)
    assert.match(options.headers.Accept, /PartialObjectMetadataList/)
    if (path.includes('secrets')) {
      assert.match(path, /labelSelector=owner%3Dhelm/)
      return {
        items: [
          {
            metadata: {
              namespace: 'ops',
              labels: { name: 'keel-alertmanager', status: 'failed' },
            },
          },
        ],
      }
    }
    if (path.includes('daemonsets'))
      return {
        items: [
          { metadata: { namespace: 'ops', name: 'prometheus-node-exporter' } },
        ],
      }
    if (path.includes('statefulsets')) {
      if (!path.includes('continue=next'))
        return { items: [], metadata: { continue: 'next' } }
      return {
        items: [
          {
            metadata: {
              namespace: 'ops',
              name: 'custom',
              labels: { 'helm.sh/chart': 'victoria-logs-single-0.13.15' },
            },
          },
        ],
      }
    }
    return { items: [] }
  }
  const query = async () => ({ sources })
  const result = await discoverMonitoring(
    { ...input, op: 'monitor.catalog' },
    { query, read, list: noList },
  )
  assert.deepEqual(
    result.sources.map((s) => s.status),
    ['missing', 'installed', 'installed', 'installed'],
  )
  assert.match(
    result.sources[1].detail,
    /DaemonSet ops\/prometheus-node-exporter/,
  )
  assert.match(result.sources[2].detail, /Helm release ops\/keel-alertmanager/)
  assert.match(result.sources[3].detail, /StatefulSet ops\/custom/)
  const blocked = await discoverMonitoring(
    { ...input, op: 'monitor.catalog' },
    {
      query,
      read: async (a, path, options) => {
        if (path.includes('deployments')) throw Error('forbidden')
        return read(a, path, options)
      },
      list: noList,
    },
  )
  assert.equal(blocked.sources[0].status, 'error')
  assert.match(blocked.sources[0].detail, /Deployment metadata/)
  assert.equal(blocked.sources[1].status, 'installed')
})

test('preview and install cannot duplicate a failed custom release or a Deployment without a Service', async () => {
  const { deps, calls } = fixture()
  const plan = await monitor(input, deps)
  const query = deps.discover
  for (const [workload, release] of [
    ['prometheus-server', null],
    [
      '',
      {
        namespace: 'other',
        name: 'custom',
        chart: 'prometheus-31.3.1',
        status: 'failed',
      },
    ],
    [
      '',
      {
        namespace: input.namespace,
        name: input.release,
        chart: 'unrelated-1.0.0',
        status: 'deployed',
      },
    ],
  ]) {
    const read = async (_, path) => ({
      items:
        workload && path.includes('deployments')
          ? [{ metadata: { namespace: 'ops', name: workload } }]
          : [],
    })
    const list = async () => (release ? [release] : [])
    const discover = () => discoverMonitoring(input, { query, read, list })
    for (const op of ['monitor.preview', 'monitor.install'])
      await assert.rejects(
        monitor(
          { ...input, op, confirmation: plan.confirmation },
          { ...deps, discover },
        ),
        /missing|already in use/,
      )
  }
  assert.deepEqual(calls, ['monitor.preview'])
})

test(
  'setup checks all Helm pages including pending and failed releases',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'keel-releases-'))
    const executable = join(dir, 'helm')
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
const args=process.argv.slice(2)
const field=k=>args[args.indexOf(k)+1]
if(args[0]!=='list'||!args.includes('--all')||!args.includes('--all-namespaces')||field('--kube-context')!=='east')process.exit(2)
const offset=+field('--offset')
const limit=+field('--max')
const page=Array.from({length:offset===0?limit:2},(_,i)=>({name:'item-'+(offset+i),namespace:'ops',chart:'test-1.0.0',status:offset===0?'pending-install':i===0?'failed':'uninstalled',extra:'omitted'}))
console.log(JSON.stringify(page))
`,
      { mode: 0o755 },
    )
    const rows = await monitorReleases(input)
    assert.equal(rows.length, 257)
    assert.equal(rows.at(-1).name, 'item-256')
    assert.equal(rows.at(-1).status, 'failed')
    assert.equal(rows[0].status, 'pending-install')
    assert.equal(rows[0].extra, undefined)
  },
)
