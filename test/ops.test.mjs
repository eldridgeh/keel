import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { tmpdir } from 'node:os'
import { ops, cleanup } from '../src/ops.mjs'

const target = {
  context: 'east',
  namespace: 'shop',
  kind: 'Pod',
  name: 'web-abc',
  container: 'app',
}
test(
  'operations preserve the selected target and stop only the requested listener',
  { skip: process.platform === 'win32' },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-ops-'))
    const path = process.env.PATH
    t.after(() => {
      cleanup()
      process.env.PATH = path
      rmSync(dir, { recursive: true, force: true })
    })
    process.env.PATH = dir + delimiter + path
    const config = join(dir, 'kube config')
    const record = join(dir, 'helm-input')
    writeFileSync(
      join(dir, 'helm'),
      `#!/usr/bin/env node
 const fs=require('node:fs')
 fs.writeFileSync(${JSON.stringify(record)},JSON.stringify([process.argv.slice(2),fs.readFileSync(0,'utf8'),process.env.KUBECONFIG]))
 `,
      { mode: 0o755 },
    )
    writeFileSync(
      join(dir, 'kubectl'),
      `#!/usr/bin/env node
 const args=process.argv.slice(2)
 if(args.includes("port-forward")){
  if(!args.includes("--address=127.0.0.1")||!args.includes("pod/web-abc")||!args.includes(":8080")) process.exit(1)
  console.log("Forwarding from 127.0.0.1:42007 -> 8080")
  setInterval(()=>{}, 5000)
 } else console.log(JSON.stringify(args))
 `,
      { mode: 0o755 },
    )
    const argv = ['printf', '$(echo SHOULD_STAY_LITERAL)', 'a b']
    const result = await ops({ ...target, op: 'ops.exec', argv })
    assert.deepEqual(JSON.parse(result), [
      '--context',
      'east',
      '--namespace',
      'shop',
      'exec',
      'web-abc',
      '-c',
      'app',
      '--',
      ...argv,
    ])
    const values = 'replicaCount: 3\n'
    await ops({
      ...target,
      config,
      op: 'ops.upgrade',
      release: 'sample',
      chart: 'example/app',
      values,
    })
    assert.deepEqual(JSON.parse(readFileSync(record, 'utf8')), [
      [
        'upgrade',
        'sample',
        'example/app',
        '--kube-context',
        'east',
        '-n',
        'shop',
        '-f',
        '-',
      ],
      values,
      config,
    ])
    await assert.rejects(
      ops({ ...target, op: 'ops.forward', remote: 'invalid' }),
      /number/,
    )
    assert.equal(
      await ops({ ...target, op: 'ops.forward', remote: 8080 }),
      '42007',
    )
    const [forward] = await ops({ op: 'ops.forwards' })
    assert.equal(forward.local, '42007')
    await ops({ op: 'ops.stop', key: forward.key })
    for (let i = 0; i < 50 && (await ops({ op: 'ops.forwards' })).length; i++)
      await new Promise((resolve) => setTimeout(resolve, 20))
    assert.deepEqual(await ops({ op: 'ops.forwards' }), [])
  },
)

test(
  'interactive shells use local terminal workspaces and quote context names',
  { skip: process.platform === 'win32' },
  async () => {
    const calls = []
    const orca = {
      host: {
        call: async (name, a) => {
          if (name === 'workspace.list')
            return {
              workspaces: [
                { id: 'local', name: 'work', hostId: 'local' },
                { id: 'remote', name: 'other', hostId: 'ssh:other' },
              ],
            }
          calls.push({ name, a })
          return { terminalId: 'one' }
        },
      },
    }
    const req = {
      ...target,
      config: '/tmp/kube config',
      op: 'ops.shell',
      workspace: 'local',
      shell: 'sh',
      context: 'my cluster',
    }
    await ops(req, orca)
    assert.equal(calls[0].name, 'terminal.create')
    assert.match(calls[0].a.command, /'--context' 'my cluster'/)
    await assert.rejects(ops({ ...req, workspace: 'remote' }, orca), /local/)
    await assert.rejects(ops({ ...req, context: "' ; hello" }, orca), /quoted/)
    assert.equal(calls.length, 1)
  },
)
