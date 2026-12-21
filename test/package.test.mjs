import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Exercise the real packager and Orca validator in a disposable repository.
// The release workflow can be in the middle of changing the manifest version.
test(
  'compact tag validates, excludes development files and enforces the byte budget',
  { skip: !process.env.ORCA, timeout: 30000 },
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'keel package test '))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    const run = (cmd, ...args) =>
      execFileSync(cmd, args, {
        cwd,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 15000,
      }).trim()
    const git = (...args) => run('git', ...args)
    for (const file of [
      'runtime',
      'assets',
      'panel.html',
      'workspace.html',
      'LICENSE',
      'THIRD_PARTY.md',
      'orca-plugin.json',
      'scripts/package.mjs',
      'README.md',
    ])
      cpSync(file, join(cwd, file), { recursive: true })
    git('init', '-q')
    git('config', 'user.name', 'Keel test')
    git('config', 'user.email', 'keel@example.invalid')
    git('add', '.')
    git('commit', '-qm', 'Fixture')
    const pack = () =>
      run(
        process.execPath,
        '--input-type=module',
        '-e',
        "import { packageRelease } from './scripts/package.mjs'; console.log(packageRelease(process.env.ORCA).commit)",
      )
        .split('\n')
        .at(-1)
    const source = git('rev-parse', 'HEAD')
    const tag = pack()
    assert.equal(git('rev-parse', tag + '^'), source)
    const files = git('ls-tree', '-r', '--name-only', tag).split('\n')
    for (const file of [
      'runtime/repair-guard.mjs',
      'runtime/mcp.mjs',
      'runtime/worker.mjs',
      'panel.html',
      'workspace.html',
      'LICENSE',
      'THIRD_PARTY.md',
    ])
      assert.ok(files.includes(file), file)
    assert.ok(
      !files.some(
        (file) =>
          file.endsWith('.png') ||
          file.startsWith('scripts/') ||
          file === 'README.md',
      ),
    )
    writeFileSync(join(cwd, 'runtime/oversize.mjs'), Buffer.alloc(5_000_000))
    git('add', 'runtime')
    git('commit', '-qm', 'Oversize fixture')
    assert.throws(pack, /smaller than 5,000,000 bytes/)
    assert.equal(git('status', '--porcelain'), '')
    assert.equal(
      git('worktree', 'list', '--porcelain').split('worktree ').length,
      2,
    )
  },
)
