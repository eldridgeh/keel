import childProcess from 'node:child_process'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

function cliPaths() {
  const command = process.platform === 'linux' ? 'orca-ide' : 'orca'
  const runtime = dirname(process.execPath)
  const paths = [
    join(runtime, '..', 'bin', command),
    // The server bundle stores Node inside runtimes/node-<build>/bin/.
    ...(runtime.includes('runtimes/node-')
      ? [join(runtime, '..', '..', '..', 'bin', command)]
      : []),
    join(runtime, '..', 'Resources', 'bin', command),
    command,
    join(homedir(), '.local', 'bin', command),
  ]
  if (process.platform !== 'win32') paths.push('/usr/local/bin/' + command)
  if (process.platform === 'darwin')
    paths.push(
      '/opt/homebrew/bin/orca',
      '/Applications/Orca.app/Contents/Resources/bin/orca',
    )
  return paths
}

async function cli(args) {
  for (const path of cliPaths()) {
    try {
      // Use this host even if the developer's shell targets a paired server.
      const stdout = await new Promise((resolve, reject) =>
        childProcess.execFile(
          path,
          [...args, '--environment=local', '--json'],
          {
            shell: false,
            windowsHide: true,
            timeout: 18000,
            maxBuffer: 4194304,
          },
          (err, out) => (err ? reject(err) : resolve(out)),
        ),
      )
      const reply = JSON.parse(stdout)
      if (!reply || reply.ok === false || reply.error) throw Error()
      return reply.result ?? reply
    } catch (error) {
      // Retrying after a lost reply could create two jobs. execFile errors
      // can contain the entire prompt, so keep those out of the panel.
      if (error.code === 'ENOENT') continue
      throw Error(
        args[0] === 'bot'
          ? 'Orca CLI could not load local bots. Check that Orca is running.'
          : 'Delivery unconfirmed. Check Orca Automations before retrying.',
      )
    }
  }
  throw Error(
    'Orca’s bot CLI is unavailable on this host. Workspace agents are still available.',
  )
}

function nonempty(value) {
  return typeof value === 'string' && !!value.trim() && !value.includes('\0')
}

async function bots() {
  const { bots } = await cli(['bot', 'list'])
  if (!Array.isArray(bots))
    throw Error('Orca CLI returned an invalid bot list.')
  return bots
    .filter((b) => !b.server && !b.paused && nonempty(b.id) && nonempty(b.name))
    .map(({ id, name }) => ({ id, name }))
}

async function workspaces(orca) {
  const { workspaces } = await orca.host.call('workspace.list', {})
  if (!Array.isArray(workspaces)) throw Error('Invalid workspace list.')
  return workspaces
    .filter((w) => nonempty(w.id) && nonempty(w.name))
    .map(({ id, name, hostId }) => ({
      id,
      name: hostId && hostId !== 'local' ? name + ' · ' + hostId : name,
    }))
}

export async function targets(orca) {
  // One integration can be unavailable while the other is ready to go.
  const [bot, workspace] = await Promise.allSettled([bots(), workspaces(orca)])
  return {
    bots: bot.value ?? [],
    workspaces: workspace.value ?? [],
    ...(bot.status === 'rejected' && { botError: bot.reason.message }),
    ...(workspace.status === 'rejected' && {
      workspaceError: 'Orca could not list workspaces.',
    }),
  }
}

export async function send({ prompt, botId, agent, workspaceId }, orca) {
  if (!nonempty(prompt)) throw Error('Enter a message to send.')
  if (nonempty(botId)) {
    if (agent || workspaceId) throw Error('Choose one target for this message.')
    const bot = (await bots()).find((b) => b.id === botId)
    if (!bot) throw Error('The local bot is unavailable or paused.')
    // An Orca plugin has no sender terminal for orchestration mail. A
    // one-time bot automation starts a fresh chat under the bot's identity.
    const result = await cli([
      'automations',
      'create',
      '--bot=' + bot.id,
      '--name',
      'Keel · ' + bot.name,
      '--once',
      '--by',
      new Date(Date.now() + 30000).toISOString(),
      '--runs-in',
      'new',
      '--results-to',
      'chat',
      '--prompt=' + prompt,
    ])
    if (!result?.automation?.id)
      throw Error(
        'Delivery unconfirmed. Check Orca Automations before retrying.',
      )
    return (
      'Scheduled a one-time run for ' +
      bot.name +
      '. Results will appear in Orca chat.'
    )
  }
  if (!nonempty(agent) || !nonempty(workspaceId))
    throw Error('Select an agent and workspace.')
  if (prompt.length > 4096)
    throw Error(
      'Workspace prompts are limited to 4,096 characters. Shorten the draft before sending.',
    )
  const result = await orca.host.call('agent.launch', {
    workspaceId,
    agent,
    prompt,
  })
  if (!result?.terminalId)
    throw Error('Launch unconfirmed. Check the workspace before retrying.')
  return 'Agent started in the selected workspace.'
}
