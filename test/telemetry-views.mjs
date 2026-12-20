// Exercise the parent modal remount contract without packaging the plugin or
// using a Kubernetes connection. The mock child unmounts the entire view.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../', import.meta.url)),
    loader: 'jsx',
    contents: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import './ui/theme.css'
      import Telemetry from './ui/Telemetry.jsx'
      import {PermissionsProvider} from './ui/Permissions.jsx'
      import {telemetryFixture} from './test/telemetry.fixture.mjs'
      const root = createRoot(document.getElementById('host'))
      const scope = {context:'east', namespace:'commerce', name:'checkout-api'}
      const obj = {kind:'Deployment', metadata:{uid:'current'}}
      const readOnly = async ({op, verb}) => {
        if (op !== 'access.check') throw Error('Unexpected permission request ' + op)
        return {allowed: verb === 'get' || verb === 'list'}
      }
      const call = async a => {
        const result = await telemetryFixture(a)
        if (a.op === 'telemetry.discover') {
          result.sources.find(s => s.id === 'victoriaMetrics').status = 'empty'
          result.sources.find(s => s.id === 'alertmanager').proxyNames = {
            'monitoring/alertmanager:9093': 'https:alertmanager:9093',
          }
        }
        if (a.op === 'telemetry.logs') {
          result.entries = Array(14).fill(result.entries).flat()
        }
        if (a.endpoint) result.endpoint = a.endpoint
        return result
      }
      const publish = snapshot => window.investigation = snapshot
      const child = () => root.render(<button onClick={resume}>Back</button>)
      function Sheet({modal}) {
        const host = React.useRef()
        React.useLayoutEffect(()=>{
          const d = host.current
          d.showModal()
          return () => d.close()
        },[])
        return <dialog ref={host} style={{width:'98vw',height:'95vh',padding:10}}>
          <PermissionsProvider call={readOnly}>
            <Telemetry {...{scope, obj, call, modal, mode:modal.mode, publish,
              openResource:child, go:child, ask:child}} />
          </PermissionsProvider>
        </dialog>
      }
      let modal = {mode:'monitoring'}
      function resume(){ root.render(<Sheet key={modal.mode} modal={modal}/>) }
      window.timeline = () => {modal={mode:'timeline'};resume()}
      resume()
    `,
  },
  bundle: true,
  write: false,
  outdir: 'memory',
})
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})
try {
  const page = await browser.newPage({
    viewport: { width: 360, height: 680 },
    reducedMotion: 'reduce',
  })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  page.setDefaultTimeout(4000)
  await page.setContent('<!doctype html><div id="host"></div>')
  for (const file of bundle.outputFiles)
    if (file.path.endsWith('.css'))
      await page.addStyleTag({ content: file.text })
  for (const file of bundle.outputFiles)
    if (file.path.endsWith('.js'))
      await page.addScriptTag({ content: file.text })
  const button = (name) => page.getByRole('button', { name, exact: true })
  const click = (name) => button(name).click()
  const visible = page.locator('.kt-view:visible')
  const scroll = visible.locator('.kt-scroll')
  const current = () => page.evaluate(() => window.investigation)
  const checkWidth = async () =>
    assert.equal(
      await page
        .locator('.kt-panel')
        .evaluate((el) => el.scrollWidth > el.clientWidth + 1),
      false,
    )
  await page.getByText('Node Exporter', { exact: true }).waitFor()
  await click('Metrics')
  const query = page.getByLabel('PromQL query')
  await query.waitFor()
  await visible.getByLabel('Time range').selectOption('360')
  await query.fill('up{job="private-credential"}')
  await click('Run')
  await click('Service endpoint')
  await page.getByLabel('Kubernetes Service').fill('observe/renamed:9191')
  await click('Use endpoint')
  await visible.getByText(/1 series/).waitFor()
  await query.fill('up{job="unsubmitted-draft"}')
  const first = await current()
  assert.equal(first.source, 'prometheus')
  assert.equal(first.endpoint, 'observe/renamed:9191')
  assert.equal(first.minutes, 360)
  assert.doesNotMatch(
    JSON.stringify(first),
    /private-credential|unsubmitted-draft/,
  )
  await checkWidth()
  await click('Ask agent')
  await click('Back')
  assert.equal(await query.inputValue(), 'up{job="unsubmitted-draft"}')
  assert.equal(await visible.getByLabel('Time range').inputValue(), '360')
  assert.deepEqual(await current(), first)
  await click('Logs')
  const row = visible.locator('.kt-log').nth(34)
  await row.click()
  const offset = await scroll.evaluate((e) => e.scrollTop)
  assert.ok(offset > 100)
  await page.locator('.kt-layer').getByText('Ask agent').click()
  await click('Back')
  await page.getByRole('dialog', { name: 'Log entry' }).waitFor()
  assert.equal((await current()).tab, 'Logs')
  assert.equal(await scroll.evaluate((e) => e.scrollTop), offset)
  await page.keyboard.press('Escape')
  await page.locator('.kt-layer').waitFor({ state: 'hidden' })
  assert.equal(
    await row.evaluate((element) => element === document.activeElement),
    true,
  )
  await click('Traces')
  await visible
    .getByLabel('Service', { exact: true })
    .selectOption('checkout-api')
  await visible.getByText(/4 spans/).click()
  assert.match((await current()).traceId, /^[a-f0-9]{32}$/)
  await page.keyboard.press('Escape')
  // Alertmanager lives outside the workload namespace. The proxy name
  // must include its TLS prefix even on a nonstandard port.
  await click('Alerts')
  const create = button('New silence')
  await create.hover()
  const tooltip = page.getByRole('tooltip')
  assert.match(
    await tooltip.innerText(),
    /create services\/proxy.*https:alertmanager:9093.*monitoring/,
  )
  assert.ok(await create.isDisabled())
  await create.press('Enter')
  assert.equal(await page.getByLabel('Created by').count(), 0)
  await page.getByRole('button', { name: /Silences ·/ }).click()
  await page.getByText('Inventory cache migration').click()
  const expire = button('Expire silence')
  await expire.focus()
  assert.match(
    await tooltip.innerText(),
    /delete services\/proxy.*https:alertmanager:9093.*monitoring/,
  )
  assert.ok(await expire.isDisabled())
  await page.keyboard.press('Escape')
  await click('Close details')
  await page.evaluate(() => {
    document.body.dataset.theme = 'light'
    window.timeline()
  })
  await page.getByText(/app · OOMKilled/).waitFor()
  await click('Service endpoint')
  await page.getByLabel('Metrics source').selectOption('prometheus')
  await page.getByLabel('Kubernetes Service').fill('observe/renamed:9191')
  await click('Use endpoint')
  await page.getByLabel('Time range').selectOption('1440')
  await page.getByLabel('Incident type').selectOption('restart')
  await page.getByLabel('Find a signal or pod').fill('OOM')
  await page.getByText(/app · OOMKilled/).click()
  const selected = await current()
  assert.equal(selected.tab, 'Timeline')
  assert.equal(selected.endpoint, 'observe/renamed:9191')
  assert.equal(selected.source, 'prometheus')
  assert.equal(selected.incidentType, 'restart')
  assert.match(selected.pod, /^checkout-api/)
  assert.ok(Date.parse(selected.incidentTime))
  await click(selected.pod)
  await click('Back')
  await page.getByRole('dialog', { name: 'app · OOMKilled' }).waitFor()
  assert.deepEqual(await current(), selected)
  await page.keyboard.press('Escape')
  assert.equal(
    await page.getByLabel('Find a signal or pod').inputValue(),
    'OOM',
  )
  assert.equal(await page.getByLabel('Incident type').inputValue(), 'restart')
  assert.equal(await page.getByLabel('Time range').inputValue(), '1440')
  await checkWidth()
  assert.deepEqual(errors, [])
  console.log(
    'Passed telemetry scope, redaction, source choice, narrow layout and Back navigation checks.',
  )
} finally {
  await browser.close()
}
