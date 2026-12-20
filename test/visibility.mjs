import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { installFixture } from './fixtures.mjs'
import { readFile } from 'node:fs/promises'

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.clock.install()
  await page.addInitScript(installFixture)
  const html = await readFile(new URL('../panel.html', import.meta.url), 'utf8')
  await page.route('http://keel.test/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: route.request().url().endsWith('panel.html')
        ? html
        : '<iframe width="960" height="600" src="/panel.html"></iframe>',
    }),
  )
  await page.goto('http://keel.test/')
  const frame = page.frames()[1]
  await frame
    .getByRole('button', { name: 'Events', exact: true })
    .first()
    .click()
  await frame.locator('.ki-event').first().waitFor()
  await page.locator('iframe').evaluate((e) => (e.style.display = 'none'))
  await page.waitForTimeout(300)
  assert.equal(await frame.evaluate(() => document.hidden), false)
  await frame.evaluate(() => (calls.length = 0))
  await page.clock.fastForward(65000)
  assert.deepEqual(await frame.evaluate(() => calls.map((c) => c.op)), [])
  await page.locator('iframe').evaluate((e) => (e.style.display = 'block'))
  await frame.waitForFunction(
    () =>
      calls.some((c) => c.op === 'events') &&
      calls.some((c) => c.op === 'access.check'),
  )
  console.log(
    'Retained hidden panel pauses Events and permission refreshes and resumes on return.',
  )
} finally {
  await browser.close()
}
