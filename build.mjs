import { build } from 'esbuild'
import { writeFile } from 'node:fs/promises'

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
await writeFile('panel.html', html)
