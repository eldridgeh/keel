// Mount the Fleet surface with a synthetic transport, never a real cluster.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { fleetFixture } from './fleet.fixture.mjs'

const { outputFiles } = await build({
  stdin: {
    loader: 'jsx',
    resolveDir: process.cwd(),
    contents: `
 import React from 'react'
 import {createRoot} from 'react-dom/client'
 import Fleet from './ui/Fleet.jsx'
 import {PermissionsProvider} from './ui/Permissions.jsx'
 import {allowReview} from './test/fixtures.mjs'
 import './ui/theme.css'
 const root=createRoot(document.querySelector('#root')),modal={}
 let generation=0
 window.mount=()=>root.render(<PermissionsProvider call={allowReview}>
  <Fleet key={++generation} modal={modal} mode="overview"
  scope={{context:'demo'}} publish={value=>window.focused=value}
  call={api} refresh={()=>{}} notify={e=>console.error(e.message)} />
 </PermissionsProvider>)
 `,
  },
  bundle: true,
  write: false,
  outfile: 'fleet-test.js',
  define: { 'process.env.NODE_ENV': '"production"' },
})
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})
try {
  const page = await browser.newPage({
    viewport: { width: 340, height: 660 },
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(4000)
  const errors = [],
    drains = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.setContent(
    '<!doctype html><body data-theme="light"><div id="root" style="height:95vh"></div></body>',
  )
  const resume = {
    name: 'worker-01',
    uid: 'worker-0',
    context: 'demo',
    pending: ['last'],
    allowEmptyDir: false,
  }
  const report = {
    cordoned: true,
    unknown: [],
    skipped: [],
    remaining: [],
    blocked: [],
    accepted: [],
  }
  await page.exposeFunction('api', async (a) => {
    if (a.op === 'fleet.drain') {
      drains.push(a)
      if (!a.resume)
        return {
          ...report,
          resume,
          blocked: [
            {
              namespace: 'app',
              name: 'locked',
              reason: 'Disruption budget',
              uid: 'blocked',
            },
          ],
        }
      return {
        ...report,
        accepted: [{ namespace: 'app', name: 'last', uid: 'last' }],
      }
    }
    const d = await fleetFixture(a)
    if (a.op === 'fleet.node') d.cordoned = drains.length > 0
    if (a.op === 'fleet.scheduling') {
      d.scheduler = 'volcano'
      d.queue = { name: 'batch', state: 'Closed' }
      d.claims = [
        { name: 'cache', phase: 'Pending', issue: 'Waiting for provisioning' },
      ]
    }
    return d
  })
  for (const file of outputFiles)
    if (file.path.endsWith('.css'))
      await page.addStyleTag({ content: file.text })
    else await page.addScriptTag({ content: file.text })
  const mount = () => page.evaluate(() => window.mount())
  const button = (name) =>
    page.getByRole('button', { name, exact: typeof name === 'string' }).first()
  const click = (name) => button(name).click()
  const narrow = async () =>
    assert.ok(
      await page.evaluate(() =>
        [
          ...document.querySelectorAll(
            '.fl-scroll, .fl-editor[open], .fl-progress',
          ),
        ].every((el) => el.scrollWidth <= el.clientWidth + 1),
      ),
    )
  await mount()
  await click(/Problems/)
  // Lazy permission checks start when the row enters this narrow viewport.
  await button('Why?').scrollIntoViewIfNeeded()
  await click('Why?')
  await page.getByText(/Queue batch/).waitFor()
  await click('Volumes')
  await page.getByText('cache', { exact: true }).waitFor()
  await narrow()
  await page.waitForFunction(
    () =>
      window.focused?.scheduler === 'volcano' &&
      window.focused?.tab === 'Volumes',
  )
  assert.equal(
    (await page.evaluate(() => window.focused)).namespace,
    'delivery',
  )
  await mount()
  await page.getByText('cache', { exact: true }).waitFor()
  await click('Back to previous view')
  await click(/Nodes/)
  await click(/worker-01/)
  await click('Pods')
  await page.waitForFunction(
    () => window.focused?.uid === 'worker-0' && window.focused?.tab === 'Pods',
  )
  await click('Drain')
  await page.getByRole('combobox', { name: 'Pods per batch' }).selectOption('1')
  await click('Drain node')
  await page.getByText('Disruption budget', { exact: true }).waitFor()
  await narrow()
  assert.equal(drains.length, 1)
  assert.equal(drains[0].batchSize, 1)
  await page.keyboard.press('Escape')
  await page.evaluate(() => (document.body.dataset.theme = 'dark'))
  await click('Resume drain')
  await click('Continue drain')
  await page.getByText(/1 eviction accepted/).waitFor()
  await page.getByText('Disruption budget', { exact: true }).waitFor()
  assert.equal(drains.length, 2)
  assert.deepEqual(drains[1].resume, resume)
  await narrow()
  await click('Back to node')
  await button('Drain').waitFor()
  assert.deepEqual(errors, [])
  console.log(
    'Passed Fleet navigation, context, scheduling evidence and explicit drain continuation.',
  )
} finally {
  await browser.close()
}
