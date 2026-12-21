import { build } from 'esbuild'
import { writeFile, readdir, unlink } from 'node:fs/promises'

const { outputFiles } = await build({
  entryPoints: ['ui/main.jsx'],
  bundle: true,
  outfile: 'panel.js',
  write: false,
  minify: true,
  legalComments: 'none',
  target: 'chrome120',
  charset: 'utf8',
  define: { 'process.env.NODE_ENV': '"production"' },
})
const script = outputFiles
  .find((f) => f.path.endsWith('.js'))
  .text.replace(/<\/script/gi, '<\\/script')
const style = outputFiles.find((f) => f.path.endsWith('.css')).text
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Keel for Kubernetes</title><style>${style}</style></head><body><div id="root"></div><script>${script}</script></body></html>`
// Orca selects the editor bridge by entry path, even in the sidebar.
await writeFile('panel.html', html)
await writeFile('workspace.html', html)

// Package the Node side too. Worker and stdio are independent entry points
// that share the same client, avoiding two copies of the Kubernetes SDK.
const runtime = await build({
  entryPoints: {
    worker: 'entry.mjs',
    mcp: 'mcp.mjs',
    'repair-guard': 'src/repair-guard.mjs',
  },
  bundle: true,
  splitting: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: true,
  legalComments: 'none',
  metafile: true,
  outdir: 'runtime',
  outExtension: { '.js': '.mjs' },
  chunkNames: 'shared-[hash]',
  banner: {
    js: "import {createRequire as __createRequire} from 'node:module';const require=__createRequire(import.meta.url);",
  },
})
for (const name of await readdir('runtime')) {
  if (
    /^shared-[A-Z0-9]+\.mjs$/.test(name) &&
    !runtime.metafile.outputs['runtime/' + name]
  )
    await unlink('runtime/' + name)
}
if (process.env.KEEL_METAFILE)
  await writeFile(process.env.KEEL_METAFILE, JSON.stringify(runtime.metafile))
