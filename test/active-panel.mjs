import { chromium } from 'playwright-core'
import { installFixture } from './fixtures.mjs'
import assert from 'node:assert/strict'
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})
try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 750 } })
  page.setDefaultTimeout(5000)
  await page.addInitScript(installFixture)
  await page.addInitScript(() => {
    const base = orca.plugin.request
    const waiting = new Map()
    let deployment
    window.steps = 0
    window.stats = {}
    orca.plugin.request = async (k, a) => {
      const key = a.op + ':' + a.kind
      stats[key] = (stats[key] || 0) + 1
      if (a.op === 'stopWatch') {
        waiting.get(a.session)?.({ events: [], resourceVersion: '1' })
        waiting.delete(a.session)
        return true
      }
      if (a.op === 'watch') {
        if (a.kind === 'deployments.apps' && steps < 12) {
          await new Promise((r) => setTimeout(r, 115))
          const object = structuredClone(deployment)
          object.metadata.resourceVersion = String(++steps + 500)
          object.status.observedGeneration = steps
          return {
            events: [{ type: 'MODIFIED', object }],
            resourceVersion: object.metadata.resourceVersion,
          }
        }
        return new Promise((resolve) => {
          waiting.set(a.session, resolve)
          if (a.kind === 'deployments.apps')
            window.replaceSelector = () => {
              const object = structuredClone(deployment)
              object.spec.selector = { matchLabels: { app: 'replacement' } }
              resolve({
                events: [{ type: 'MODIFIED', object }],
                resourceVersion: '800',
              })
            }
        })
      }
      if (a.op === 'contexts')
        return { ...(await base(k, a)), batchReviews: true }
      if (a.op === 'access.batch')
        return a.checks.map(() => ({ status: { allowed: true } }))
      const result = await base(k, a)
      if (a.op === 'list' && (a.withVersion || a.pageSize)) {
        if (a.kind === 'deployments.apps')
          deployment = result.find((x) => x.metadata.name === 'checkout-api')
        return { items: result, resourceVersion: '1' }
      }
      return result
    }
  })
  await page.goto(new URL('../panel.html', import.meta.url).href)
  await page.waitForFunction(() => steps === 12)
  await page.waitForTimeout(350)
  const stats = await page.evaluate(() => window.stats)
  console.log('12 Deployment status changes:', stats)
  assert.ok(
    stats['access.batch:undefined'] < 13 && stats['access.batch:undefined'] > 0,
  )
  assert.equal(stats['list:pods'], 1)
  assert.equal(stats['list:services'], 1)
  assert.equal(stats['watch:pods'], 1)
  await page.evaluate(() => window.replaceSelector())
  await page.waitForFunction(() => stats['watch:pods'] === 2)
  assert.equal(await page.evaluate(() => stats['list:pods']), 2)
} finally {
  await browser.close()
}
