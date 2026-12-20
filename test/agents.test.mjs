import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import test from 'node:test'
import { send, targets } from '../src/agents.mjs'

const bot = { id: 'a', name: 'Operations' }
const workspace = { id: 'w', name: 'Checkout' }
const roster = {
  bots: [
    { ...bot, specialty: 'private' },
    { id: 'b', name: 'Wait', paused: true },
    { id: 'c', name: 'Remote', server: { name: 'remote' } },
  ],
}

function fakeCLI(t, receipt) {
  t.mock.method(childProcess, 'execFile', (_cmd, args, options, cb) => {
    const result = args[0] === 'bot' ? roster : receipt
    if (result instanceof Error) return cb(result)
    cb(null, JSON.stringify({ ok: true, result }))
  })
}

test('local bots and workspaces expose only target labels and ids', async (t) => {
  fakeCLI(t)
  const orca = {
    host: {
      call: async (method) => {
        assert.equal(method, 'workspace.list')
        return {
          workspaces: [{ ...workspace, path: '/private', hostId: 'local' }],
        }
      },
    },
  }
  assert.deepEqual(await targets(orca), {
    bots: [bot],
    workspaces: [workspace],
  })
  const result = await targets({
    host: {
      call: async () => {
        throw Error()
      },
    },
  })
  assert.ok(result.workspaceError)
  assert.deepEqual(result.bots, [bot])
})

test('workspace launch stays available without the CLI and requires a receipt', async (t) => {
  t.mock.method(childProcess, 'execFile', (_cmd, _args, _opts, cb) =>
    cb(Object.assign(Error(), { code: 'ENOENT' })),
  )
  const calls = []
  const orca = {
    host: {
      call: async (method, params) => {
        calls.push([method, params])
        return method === 'workspace.list'
          ? { workspaces: [workspace] }
          : { terminalId: 'term' }
      },
    },
  }
  const result = await targets(orca)
  assert.match(result.botError, /CLI/)
  assert.deepEqual(result.workspaces, [workspace])
  const input = {
    prompt: 'Check the rollout',
    agent: 'codex',
    workspaceId: workspace.id,
  }
  await assert.rejects(
    send({ ...input, config: '/private', context: 'cluster-one' }, orca),
    /unconfirmed/,
  )
  assert.deepEqual(calls[1], ['agent.launch', input])
  await assert.rejects(
    send(input, { host: { call: async () => ({}) } }),
    /unconfirmed/,
  )
})

test('local bot gets one timed chat job and an exact, single prompt argument', async (t) => {
  fakeCLI(t, { automation: { id: 'job' } })
  const prompt = '--precheck=echo hi\n$HOME "a \\ b"\nservice=api'
  const start = Date.now()
  assert.match(await send({ prompt, botId: bot.id }), /Scheduled/)
  const calls = childProcess.execFile.mock.calls
  assert.equal(calls.length, 2)
  const [, args, options] = calls[1].arguments
  assert.equal(options.shell, false)
  const by = args[args.indexOf('--by') + 1]
  assert.ok(
    Date.parse(by) >= start + 30000 && Date.parse(by) <= Date.now() + 30000,
  )
  assert.deepEqual(args, [
    'automations',
    'create',
    '--bot=a',
    '--name',
    'Keel · Operations',
    '--once',
    '--by',
    by,
    '--runs-in',
    'new',
    '--results-to',
    'chat',
    '--prompt=' + prompt,
    '--environment=local',
    '--json',
  ])
})

test('lost CLI response never repeats a send or reveals prompt text', async (t) => {
  fakeCLI(t, Error('private diagnosis'))
  const prompt = 'private diagnosis'
  await assert.rejects(
    send({ prompt, botId: 'a' }),
    (e) => /unconfirmed/.test(e.message) && !e.message.includes(prompt),
  )
  assert.equal(childProcess.execFile.mock.calls.length, 2)
  await assert.rejects(send({ prompt, botId: 'b' }), /paused/)
  await assert.rejects(
    send({ prompt, botId: 'a', workspaceId: 'w', agent: 'codex' }),
    /one target/,
  )
  await assert.rejects(send({ prompt: ' ', botId: 'a' }), /message/)
  assert.equal(
    childProcess.execFile.mock.calls.filter(
      (c) => c.arguments[1][0] === 'automations',
    ).length,
    1,
  )
})

test('workspace launch rejects oversized drafts before calling Orca', async (t) => {
  fakeCLI(t, {
    outcome: { kind: 'terminal', handle: 'term' },
    prompt: { outcome: 'handed-to-terminal' },
  })
  const target = { workspaceId: 'w', agent: 'codex' }
  let calls = 0
  const host = {
    call: async () => {
      calls++
      return { terminalId: 't' }
    },
  }
  await assert.rejects(
    send({ ...target, prompt: 'x'.repeat(4097) }, { host }),
    /4,096/,
  )
  await send({ ...target, prompt: 'x'.repeat(4096) }, { host })
  assert.equal(calls, 0)
  assert.equal(childProcess.execFile.mock.calls.length, 1)
})

for (const outcome of [
  'handed-to-terminal',
  'not-delivered',
  'unconfirmed',
  undefined,
  'lost',
]) {
  test('workspace handoff receipt: ' + outcome, async (t) => {
    const prompt = '--flag=private $HOME\nsecond line'
    const host = { call: async () => assert.fail('no fallback launch') }
    fakeCLI(
      t,
      outcome === 'lost'
        ? Error(prompt)
        : {
            outcome: { kind: 'terminal', handle: 'term' },
            prompt: { outcome },
          },
    )
    const run = send(
      { workspaceId: 'identity:abc', agent: 'codex', prompt },
      { host },
    )
    if (outcome === 'handed-to-terminal')
      assert.match(await run, /handed the prompt/)
    else
      await assert.rejects(
        run,
        (e) =>
          !e.message.includes('private') &&
          (outcome === 'not-delivered'
            ? /could not deliver/
            : /unconfirmed/
          ).test(e.message),
      )
    assert.equal(childProcess.execFile.mock.calls.length, 1)
    const [, args, opts] = childProcess.execFile.mock.calls[0].arguments
    assert.equal(opts.shell, false)
    assert.deepEqual(args, [
      'agent',
      'launch',
      '--agent=codex',
      '--surface',
      'terminal',
      '--worktree=identity:abc',
      '--prompt=' + prompt,
      '--environment=local',
      '--json',
    ])
  })
}
