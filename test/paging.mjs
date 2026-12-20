import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { installFixture } from './fixtures.mjs'
import { telemetryFixture } from './telemetry.fixture.mjs'
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})
try {
  const page = await browser.newPage({ viewport: { width: 1240, height: 850 } })
  const errors = []
  page.setDefaultTimeout(4500)
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.exposeFunction('telemetry', telemetryFixture)
  await page.addInitScript(installFixture)
  await page.addInitScript(() => {
    const base = orca.plugin.request
    window.pages = []
    const fake = (n) => ({
      kind: 'Deployment',
      apiVersion: 'apps/v1',
      metadata: { name: 'batch-' + n, namespace: 'commerce', uid: 'uid-' + n },
      spec: { replicas: 1 },
      status: { readyReplicas: 1 },
    })
    let paused = true,
      waiting = new Map()
    orca.plugin.request = async (k, a) => {
      if (a.op.startsWith('telemetry.')) return telemetry(a)
      if (a.op === 'watch')
        return new Promise((resolve) => {
          waiting.set(a.session, resolve)
          window.change = () =>
            resolve({
              resourceVersion: '12',
              events: [
                {
                  type: 'MODIFIED',
                  object: { ...fake(143), status: { readyReplicas: 0 } },
                },
                { type: 'DELETED', object: fake(144) },
              ],
            })
        })
      if (a.op === 'stopWatch') {
        waiting.get(a.session)?.({ events: [], resourceVersion: '12' })
        waiting.delete(a.session)
        return true
      }
      if (a.op === 'logs' && a.container === 'sidecar' && a.previous) {
        calls.push(a)
        return 'previous sidecar output'
      }
      const rows = await base(k, a)
      if (a.op === 'list' && a.kind === 'pods')
        for (const p of rows) p.spec.containers.push({ name: 'sidecar' })
      if (a.op === 'list' && a.kind === 'deployments.apps' && a.pageSize) {
        pages.push([a.pageSize, a.continueToken])
        if (paused) {
          paused = false
          await new Promise((resolve) => (window.resumeList = resolve))
        }
        const start = Number(a.continueToken || 0)
        const items = Array.from({ length: 100 }, (_, i) => fake(i + start))
        if (start === 0) items[0] = rows[0]
        return {
          items,
          resourceVersion: '10',
          continueToken: start === 200 ? '' : String(start + 100),
        }
      }
      return rows
    }
  })
  await page.goto(new URL('../panel.html', import.meta.url).href)
  const top = page.locator('dialog[open]').last()
  const click = (name, scope = page) =>
    scope.getByRole('button', { name, exact: true }).first().click()
  const latest = (op) =>
    page.evaluate((op) => calls.filter((a) => a.op === op).at(-1), op)
  await page.locator('.kw-water').first().waitFor()
  const animation = () =>
    page
      .locator('.kw-water svg')
      .first()
      .evaluate((el) => getComputedStyle(el).animationName)
  assert.equal(await animation(), 'kw-flow')
  if (process.env.SHOTS)
    await page.screenshot({ path: process.env.SHOTS + '/wave.png' })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await animation(), 'none')
  await page.evaluate(() => resumeList())
  await page.locator('.ov-detail').first().waitFor()
  assert.equal(await page.locator('.entry').count(), 100)
  assert.equal(await page.evaluate(() => pages.length), 1)
  await page.evaluate(() => change())
  await page.locator('[title=batch-143]').waitFor({ state: 'attached' })
  await page.locator('.list').evaluate((el) => (el.scrollTop = el.scrollHeight))
  await page.waitForFunction(
    () => document.querySelectorAll('.entry').length === 199,
  )
  assert.equal(await page.locator('[title=batch-144]').count(), 0)
  assert.ok(
    (await page.locator('[title=batch-143]').innerText()).includes('0/1'),
  )
  await page.getByLabel('Filter resources').fill('batch-278')
  await page.locator('[title=batch-278]').waitFor()
  assert.deepEqual(await page.evaluate(() => pages), [
    [100, undefined],
    [100, '100'],
    [100, '200'],
  ])
  await click('Clear search')
  await page.locator('.ov-pod').nth(1).click()
  await page.waitForFunction(
    () =>
      calls.filter((a) => a.op === 'save').at(-1)?.focus?.pod ===
      document.querySelector('.ov-open-pod')?.textContent.trim(),
  )
  const selected = (await latest('save')).focus
  assert.ok(selected.podUid)
  await click('Ask about this pod')
  await top.getByLabel('Logs', { exact: true }).check()
  await click('Preview handoff')
  const review = page.getByLabel('Review message')
  assert.ok((await review.inputValue()).includes(selected.podUid))
  assert.equal((await latest('logs')).name, selected.pod)
  await page.getByLabel('Send to').selectOption('wcheckout')
  await review.fill('a'.repeat(4097))
  assert.ok(
    await top.getByRole('button', { name: 'Send', exact: true }).isDisabled(),
  )
  await review.fill('a'.repeat(4096))
  assert.ok(
    await top.getByRole('button', { name: 'Send', exact: true }).isEnabled(),
  )
  assert.equal(await latest('send'), undefined)
  await click('Close', top)
  await click('Logs', page.locator('nav'))
  await page.getByLabel('Pod', { exact: true }).selectOption(selected.pod)
  await page.getByLabel('Container', { exact: true }).selectOption('sidecar')
  await page.getByRole('checkbox', { name: /previous/i }).check()
  await page.waitForFunction(
    () => calls.filter((a) => a.op === 'save').at(-1)?.focus?.previous === true,
  )
  const focus = (await latest('save')).focus
  assert.equal(focus.container, 'sidecar')
  assert.equal(focus.podUid, selected.podUid)
  await click('Ask an agent')
  await top.getByLabel('Logs', { exact: true }).check()
  await click('Preview handoff')
  await review.waitFor()
  assert.equal((await latest('logs')).container, 'sidecar')
  assert.equal((await latest('logs')).previous, true)
  await click('Close', top)
  await click('Overview', page.locator('nav'))
  await click('Back')
  assert.equal(
    await page.getByLabel('Container', { exact: true }).inputValue(),
    'sidecar',
  )
  await click('Timeline')
  const search = page.getByPlaceholder('Find a signal or pod')
  await search.fill('BackOff')
  await top.locator('.kt-bead').first().click()
  await top
    .getByRole('button', { name: /checkout-api-/ })
    .first()
    .click()
  await page
    .getByRole('heading', { name: /checkout-api-/ })
    .first()
    .waitFor()
  await click('Back')
  assert.equal(await search.inputValue(), 'BackOff')
  assert.deepEqual(errors, [])
  console.log(
    'Passed wave, cursor, live update, search, exact handoff, workspace limit, Logs and Timeline Back checks.',
  )
} finally {
  await browser.close()
}
