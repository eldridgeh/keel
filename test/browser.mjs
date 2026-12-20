import { chromium } from 'playwright-core'
import { installFixture } from './fixtures.mjs'
import assert from 'node:assert/strict'

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})
try {
  const page = await browser.newPage({
    viewport: { width: 1600, height: 1000 },
    timezoneId: 'UTC',
  })
  const errors = []
  page.on('pageerror', (e) => {
    errors.push(e.message)
    console.error(e)
  })
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  page.setDefaultTimeout(4800)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const click = (name) => button(name).first().click()
  const screenshot = async (name) => {
    if (process.env.SHOTS)
      await page.screenshot({
        path: process.env.SHOTS + '/' + name + '.png',
        animations: 'disabled',
      })
  }
  const op = async (op) => {
    await page.waitForFunction(
      (op) => globalThis.calls.some((a) => a.op === op),
      op,
    )
    return page.evaluate(
      (op) => globalThis.calls.filter((a) => a.op === op).at(-1),
      op,
    )
  }
  const dialog = page.locator('dialog[open]').last()
  const waitText = (selector, text) =>
    page.locator(selector).filter({ hasText: text }).first().waitFor()
  await page.clock.install({ time: new Date('2026-12-19T14:21:00Z') })
  await page.addInitScript(installFixture)
  await page.goto(new URL('../panel.html', import.meta.url).href)
  await waitText('.ov-detail', 'OOMKilled')
  for (let i = 0; i < 26; i++) await page.clock.fastForward(15100)
  await waitText('.ov-metrics', '255')
  await screenshot('cover')
  await page.locator('.ov-services .ov-node').click()
  await waitText('.ov-endpoints', 'checkout-api')
  await screenshot('service')
  await page.keyboard.press('Escape')
  await page.locator('.ov-pod').nth(1).click()
  const selected = await page.locator('.ov-open-pod').innerText()
  await page.locator('.ov-open-pod').click()
  await waitText('h1', selected)
  await click('Back')
  await waitText('.ov-open-pod', selected)
  await page.locator('.ov-pod').first().click()
  await click('Logs')
  await waitText('.ki-log', 'Allocation failed')
  await screenshot('logs')
  await page.getByLabel('Log severity').selectOption('ERROR')
  assert.equal(await page.locator('.ki-log').count(), 1)
  await page.locator('.ki-log').first().click()
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await click('Events')
  await waitText('.ki-event', 'BackOff')
  await click('YAML')
  await click('Edit')
  const draft = page.getByLabel('Manifest draft')
  await draft.fill((await draft.inputValue()).replace('256Mi', '352Mi'))
  await click('Review diff')
  await waitText('.ki-review', '352Mi')
  await click('Back to edit')
  assert.ok((await draft.inputValue()).includes('352Mi'))
  await click('Review diff')
  await click('Apply changes')
  assert.equal((await op('apply')).namespace, 'commerce')
  await click('Dismiss')
  await click('Change theme')
  await click('Revisions')
  await waitText('.ki-source', '512Mi')
  await screenshot('revisions')
  await click('Roll back to 41')
  await click('Cancel')
  assert.equal(
    await page.evaluate(() => calls.some((a) => a.op === 'rollback')),
    false,
  )
  await click('Change theme')
  await click('Overview')
  await waitText('.ov-detail', 'OOMKilled')
  await click('Ask an agent')
  for (const label of ['Logs', 'Events', 'Revision diff'])
    await dialog.getByLabel(label, { exact: true }).check()
  await page
    .getByRole('option', { name: 'Operations' })
    .waitFor({ state: 'attached' })
  await screenshot('handoff')
  await click('Preview handoff')
  const prompt = await page.getByLabel('Review message').inputValue()
  for (const text of [
    'BackOff',
    'Allocation failed',
    '512Mi',
    'atlas-prod',
    'commerce',
  ])
    assert.ok(prompt.includes(text), text)
  assert.equal(
    await page.evaluate(() => calls.some((a) => a.op === 'send')),
    false,
  )
  await click('Send')
  assert.equal((await op('send')).botId, 'ops')
  await click('Dismiss')
  await click('Resource actions')
  await click('Scale replicas')
  await page.getByLabel('Desired replicas').fill('5')
  await click('Scale replicas')
  assert.equal(Number((await op('scale')).replicas), 5)
  await click('Dismiss')
  await click('Port forwards')
  await dialog.getByPlaceholder('Automatic').fill('31000')
  await dialog.locator('input[type=number]').last().fill('8080')
  await click('Forward port')
  await click('Stop')
  await op('ops.stop')
  await click('Close')
  await click('Dismiss')
  await click('Revisions')
  await click('Roll back to 41')
  await click('Roll back')
  assert.equal((await op('rollback')).revision, '41')
  await waitText('.status', 'Revision 43')
  await click('Dismiss')
  await page.getByLabel('Namespace', { exact: true }).selectOption('')
  await click('Helm')
  assert.equal((await op('ops.releases')).namespace, '')
  await click('Install')
  await page.getByLabel('Release name').fill('orders')
  await page.getByLabel('Existing namespace').fill('commerce')
  await page.getByLabel('Chart reference').fill('atlas/orders')
  await page.getByLabel('Values (YAML)').fill('replicaCount: 2')
  await click('Install')
  const install = await op('ops.install')
  assert.equal(install.releaseNs, 'commerce')
  assert.equal(install.chart, 'atlas/orders')
  assert.equal(install.values, 'replicaCount: 2')
  await waitText('.toast', 'Release updated')
  await click('Dismiss')
  await click('Close')
  await page.getByLabel('Namespace', { exact: true }).selectOption('commerce')
  await click('Select resource kind')
  await page.getByPlaceholder('Find a kind or API group').fill('configmap')
  await page.keyboard.press('Enter')
  await waitText('h1', 'app-settings')
  await click('Back')
  await waitText('h1', 'checkout-api')
  await page.getByLabel('Cluster context').selectOption('harbor-dev')
  await waitText('h1', 'checkout-api')
  await page.setViewportSize({ width: 385, height: 833 })
  await waitText('.ov-pods', 'Ready')
  await screenshot('mobile')
  await click('Browse resources')
  await page.getByLabel('Filter resources').fill('cart')
  await page.locator('.entry').first().click()
  await waitText('h1', 'cart-service')
  await click('Back')
  assert.equal(await page.getByLabel('Filter resources').inputValue(), 'cart')
  assert.equal(
    await page.evaluate(() => document.body.scrollWidth > innerWidth),
    false,
  )
  // An API error must leave the resource visible at its existing position.
  const before = await page.locator('h1').boundingBox()
  await page.evaluate(() => {
    const original = orca.plugin.request
    orca.plugin.request = (k, a) =>
      a.op === 'list' ? Promise.reject(Error('Test failure')) : original(k, a)
  })
  await click('Refresh')
  await waitText('.toast', 'Test failure')
  assert.deepEqual(await page.locator('h1').boundingBox(), before)
  assert.deepEqual(errors, [])
  console.log(
    'Passed workload map, metrics, navigation, logs, events, edit, agent, actions, Helm, mobile and overlay checks.',
  )
} finally {
  await browser.close()
}
