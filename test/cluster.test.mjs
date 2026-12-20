import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import { cluster } from '../src/cluster.mjs'

const target = {
  context: 'cluster one',
  namespace: 'shop',
  kind: 'deployments.apps',
  name: 'checkout',
}

test('malformed operations fail before invoking the CLI', async () => {
  for (const [request, error] of [
    [{ op: 'delete', name: '--all' }, /resource name/],
    [{ op: 'get', kind: 'secrets,configmaps' }, /resource type/],
    [{ op: 'scale', replicas: -1 }, /replica count/],
    [{ op: 'runJob', jobName: '--help' }, /job name/],
    [{ op: 'revisions', namespace: '' }, /namespace/],
    [{ op: 'apply', yaml: ' ' }, /manifest/],
  ])
    await assert.rejects(cluster({ ...target, ...request }), error)
})

test(
  'kubectl receives one isolated context per request and manifest bytes over stdin',
  {
    skip:
      process.platform === 'win32' &&
      'Fake CLI executable uses a POSIX shebang',
  },
  async (t) => {
    const tmp = await mkdtemp(join(tmpdir(), 'keel cli '))
    const path = process.env.PATH
    const originalConfig = process.env.KUBECONFIG
    t.after(async () => {
      process.env.PATH = path
      await rm(tmp, { recursive: true, force: true })
    })
    process.env.PATH = tmp + delimiter + path
    await writeFile(
      join(tmp, 'kubectl'),
      `#!/usr/bin/env node
const args = process.argv.slice(2)
const [cmd, resource] = args
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', s => input += s)
process.stdin.on('end', () => {
  if (cmd === 'api-resources') {
    console.log('pods po v1 true Pod\\nnodes v1 false Node\\npipelineruns pr tekton.dev/v1 true PipelineRun')
  } else if (cmd === 'config') {
    console.log('[{"name":"dev","context":{"user":"private","cluster":"lab"}}]')
    process.stdout.write('dev')
  } else if (resource === 'replicasets.apps') {
    const sets = [1, 3, 2].map(n => ({metadata:{
      ownerReferences:[{kind:'Deployment',name:'checkout',uid:n===3?'old':'active'}],
      annotations:{'deployment.kubernetes.io/revision':String(n)}
    }}))
    console.log(JSON.stringify({items:sets}))
  } else if (cmd === 'diff' && !input.includes('kind:')) {
    console.error('invalid manifest')
    process.exitCode = 1
  } else {
    const info = {args,input,config:process.env.KUBECONFIG}
    console.log(JSON.stringify(cmd==='get' ? {items:[info]} : info))
    if (cmd === 'diff') process.exitCode = 1
  }
})
`,
      { mode: 0o755 },
    )
    const config = [join(tmp, 'dev'), join(tmp, 'qa')].join(delimiter)
    const request = (op, rest) => cluster({ ...target, config, op, ...rest })
    assert.deepEqual(await request('contexts'), {
      contexts: [{ name: 'dev', namespace: 'default', cluster: 'lab' }],
      current: 'dev',
    })
    assert.deepEqual(await request('resources'), [
      { kind: 'Pod', resource: 'pods', namespaced: true },
      { kind: 'Node', resource: 'nodes', namespaced: false },
      {
        kind: 'PipelineRun',
        resource: 'pipelineruns.tekton.dev',
        namespaced: true,
      },
    ])
    const [one, two] = await Promise.all([
      request('list', { selector: 'job in (deploy,verify)' }),
      request('list', {
        namespace: '',
        context: 'cluster two',
        config: join(tmp, 'qa'),
      }),
    ])
    assert.deepEqual(one[0].args, [
      'get',
      'deployments.apps',
      '--selector=job in (deploy,verify)',
      '-o',
      'json',
      '--context=cluster one',
      '--namespace=shop',
    ])
    assert.equal(one[0].config, config)
    assert.equal(two[0].config, join(tmp, 'qa'))
    assert.deepEqual(two[0].args, [
      'get',
      'deployments.apps',
      '--all-namespaces',
      '-o',
      'json',
      '--context=cluster two',
    ])
    assert.equal(process.env.KUBECONFIG, originalConfig)
    const sets = await request('revisions', { uid: 'active' })
    assert.deepEqual(
      sets.map(
        (rs) => rs.metadata.annotations['deployment.kubernetes.io/revision'],
      ),
      ['2', '1'],
    )
    const yaml = 'kind: Deployment\nmetadata:\n  name: checkout\n'
    for (const op of ['diff', 'apply']) {
      const output = JSON.parse(await request(op, { yaml }))
      assert.equal(output.input, yaml)
      assert.deepEqual(output.args, [
        op,
        '-f',
        '-',
        '--context=cluster one',
        '--namespace=shop',
      ])
    }
    await assert.rejects(
      request('diff', { yaml: 'invalid' }),
      /invalid manifest/,
    )
    const logs = JSON.parse(
      await request('logs', { container: 'worker', previous: true }),
    )
    assert.ok(
      logs.args.includes('--container=worker') &&
        logs.args.includes('--previous'),
    )
  },
)
