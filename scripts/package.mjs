// The tag's parent is the exact source revision. Build the install tree from
// committed blobs so local files, dependencies and old catalog images stay out.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()

export function packageRelease(cli) {
  const source = git('rev-parse', 'HEAD')
  const manifest = JSON.parse(git('show', source + ':orca-plugin.json'))
  const files = [
    'orca-plugin.json',
    'LICENSE',
    'THIRD_PARTY.md',
    'runtime',
    'panel.html',
    'workspace.html',
    manifest.icon,
    manifest.cover.path,
    ...manifest.screenshots.map((image) => image.path),
  ]
  const dir = mkdtempSync(join(tmpdir(), 'keel-release-'))
  const stage = (...args) => git('-C', dir, ...args)
  try {
    git('worktree', 'add', '--quiet', '--detach', '--no-checkout', dir, source)
    try {
      stage(
        '--literal-pathspecs',
        'restore',
        '--source=HEAD',
        '--staged',
        '--worktree',
        '--',
        ...files,
      )
      stage('commit', '--quiet', '-m', 'Package Keel v' + manifest.version)
      const commit = stage('rev-parse', 'HEAD')
      assert.equal(stage('rev-parse', 'HEAD^'), source)
      const entries = stage('ls-tree', '-rl', 'HEAD').split('\n')
      const bytes = entries.reduce(
        (total, row) => total + Number(row.split(/\s+/)[3]),
        0,
      )
      console.log(
        `Keel v${manifest.version}: ${entries.length} files, ${bytes} bytes`,
      )
      assert(
        bytes < 5_000_000,
        'Keel package must be smaller than 5,000,000 bytes',
      )
      const result = execFileSync(
        cli,
        ['plugin', 'release-entry', '.', '--json'],
        {
          cwd: dir,
          encoding: 'utf8',
        },
      )
      const { entry } = JSON.parse(result).result
      assert.equal(entry.commit, commit)
      assert.equal(entry.version, manifest.version)
      return entry
    } finally {
      git('worktree', 'remove', '--force', dir)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
