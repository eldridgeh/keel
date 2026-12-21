// Run in a clean, full checkout of main with all tags.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { packageRelease } from './package.mjs'

const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: 'inherit' })
const output = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim()
const git = (...args) => output('git', ...args)
const read = path => JSON.parse(readFileSync(path, 'utf8'))
const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')
const cli = process.env.ORCA || 'orca-ide'
const file = 'orca-catalog.json'
const catalog = read(file)
const plugin = catalog.plugins[0]
const last = plugin.releases[0]
const manifest = read('orca-plugin.json')
function parts(version) {
  assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
  return version.split('.').map(Number)
}

assert.equal(plugin.id, 'eldridgeh.' + manifest.id)
assert.equal(git('status', '--porcelain'), '')
const previous = parts(last.version)
assert.match(last.commit, /^[a-f0-9]{40}$/)
// Older tags include the source. Compact tags are children of the build
// commit, so compare against that parent to avoid releasing on every push.
const baseline = git('ls-tree', '--name-only', last.commit, 'build.mjs')
  ? last.commit
  : git('rev-parse', last.commit + '^')
git('merge-base', '--is-ancestor', baseline, 'HEAD')
assert.equal(JSON.parse(git('show', last.commit + ':orca-plugin.json')).version, last.version)
run(cli, 'plugin', 'validate', file)
const tags = []
const previousTag = 'v' + last.version
if (git('tag', '--list', previousTag)) {
  assert.equal(git('rev-parse', 'refs/tags/' + previousTag + '^{commit}'), last.commit)
} else {
  // Bootstrap the existing release without repackaging it.
  tags.push(last.commit + ':refs/tags/' + previousTag)
}

const inputs = ['orca-plugin.json', 'package.json', 'package-lock.json', '*.mjs',
  'ui', 'src', 'runtime', 'panel.html', 'workspace.html', 'assets', ':(exclude)test', ':(exclude)scripts']
if (git('diff', '--name-only', baseline, 'HEAD', '--', ...inputs)) {
  const current = parts(manifest.version)
  const differing = current.findIndex((n, i) => n !== previous[i])
  if (differing === -1) {
    current[2]++
  } else {
    assert(current[differing] > previous[differing], 'Manifest version decreased')
  }
  const version = current.join('.')
  assert.equal(git('tag', '--list', 'v' + version), '', 'Version tag already exists')
  manifest.version = version
  write('orca-plugin.json', manifest)
  const pkg = read('package.json')
  const lock = read('package-lock.json')
  pkg.version = lock.version = lock.packages[''].version = version
  write('package.json', pkg)
  write('package-lock.json', lock)
  const mcp = readFileSync('mcp.mjs', 'utf8')
  const server = /name: 'keel-kubernetes', version: '[^']+'/g
  assert.equal(mcp.match(server)?.length, 1, 'Expected one MCP server version')
  writeFileSync('mcp.mjs', mcp.replace(server, "name: 'keel-kubernetes', version: '" + version + "'"))
  run('npm', 'ci', '--no-audit', '--no-fund')
  run('npm', 'run', 'build')
  run('npm', 'test')
  git('add', '--', 'orca-plugin.json', 'package.json', 'package-lock.json', 'mcp.mjs', 'runtime', 'panel.html', 'workspace.html')
  if (git('diff', '--cached', '--name-only')) git('commit', '-m', 'Build Keel v' + version)
  assert.equal(git('status', '--porcelain'), '')
  const release = packageRelease(cli)
  assert.equal(release.version, version)
  plugin.description = manifest.description
  plugin.releases = [release, ...plugin.releases.slice(0, 31)]
  write(file, catalog)
  run(cli, 'plugin', 'validate', file)
  git('add', '--', file)
  git('commit', '-m', 'Publish Keel v' + version + ' in the Orca catalog')
  tags.push(release.commit + ':refs/tags/v' + version)
}
if (tags.length) run('git', 'push', '--atomic', 'origin', 'HEAD:refs/heads/main', ...tags)
else console.log('Keel is current at ' + last.version)
