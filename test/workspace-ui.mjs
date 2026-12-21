import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { installFixture } from './fixtures.mjs'
import activate, { deactivate } from '../main.mjs'

const dir = await mkdtemp(join(tmpdir(), 'keel-tabs-'))
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})
const frames = []
let handler, editor
const errors = []
async function open(width, token) {
  const p = await browser.newPage({ viewport: { width, height: 820 } })
  p.setDefaultTimeout(5500)
  p.on('pageerror', (e) => errors.push(e.message))
  await p.exposeFunction('requestView', (a) => handler(a))
  await p.addInitScript((token) => {
    window.events = {}
    Object.defineProperty(window, 'orca', {
      set(value) {
        const request = value.plugin.request
        value.plugin.request = async (key, a) => {
          if (a.op.startsWith('view.')) return window.requestView(a)
          const rows = await request(key, a)
          if (a.op === 'list' && a.kind === 'services') {
            const service = rows.find((s) => s.metadata.name === 'checkout-api')
            if (service) {
              const extra = structuredClone(service)
              extra.metadata.name = 'checkout-api-headless'
              extra.metadata.uid += '-headless'
              extra.spec.clusterIP = 'None'
              rows.push(extra)
            }
          }
          if (
            a.op === 'list' &&
            a.kind === 'pods' &&
            a.selector &&
            rows.length
          ) {
            for (const pod of rows.slice(0, 2)) {
              const extra = structuredClone(pod)
              extra.metadata.name += '-extra'
              extra.metadata.uid += '-extra'
              rows.push(extra)
            }
          }
          return rows
        }
        value.plugin.on = (event, fn) => {
          window.events[event] = fn
          return { dispose() {} }
        }
        if (token)
          value.document = {
            get: async () => ({ content: { kind: 'text', text: token } }),
          }
        Object.defineProperty(window, 'orca', { value })
      },
      configurable: true,
    })
  }, token)
  await p.addInitScript(installFixture)
  frames.push(p)
  await p.goto(
    new URL(token ? '../workspace.html' : '../panel.html', import.meta.url)
      .href,
  )
  return p
}
activate({
  panels: {
    handle(_, fn) {
      handler = fn
    },
    post(event, data) {
      for (const p of frames)
        if (!p.isClosed())
          p.evaluate(({ event, data }) => window.events[event]?.(data), {
            event,
            data,
          }).catch(() => {})
    },
  },
  host: {
    async call(op, args) {
      if (op === 'workspace.readContext') return { workspaceId: 'project' }
      if (op === 'workspace.list')
        return { workspaces: [{ id: 'project', hostId: 'local', path: dir }] }
      assert.equal(op, 'editor.open')
      assert.equal(args.path, '.keel/Keel.keelview')
      if (!editor || editor.isClosed())
        editor = await open(1220, await readFile(join(dir, args.path), 'utf8'))
      return { opened: true }
    },
  },
})
try {
  const side = await open(350)
  await side.locator('h1').filter({ hasText: 'checkout-api' }).waitFor()
  const services = side.locator('.ov-services .ov-node')
  await services.nth(1).waitFor()
  assert.equal(await services.count(), 2)
  const nav = side.getByRole('navigation', { name: 'Resource views' })
  const more = nav.getByRole('button', { name: 'More', exact: true })
  async function checkNav(width) {
    await side.setViewportSize({ width, height: 820 })
    await side.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    )
    const labels = await nav.evaluate((bar) => {
      const bounds = bar.getBoundingClientRect()
      const buttons = [...bar.querySelectorAll(':scope > button')]
      for (const button of buttons) {
        const rect = button.getBoundingClientRect()
        if (
          rect.left < bounds.left - 0.5 ||
          rect.right > bounds.right + 0.5 ||
          button.scrollWidth > button.clientWidth
        )
          throw Error(
            'Clipped resource view at ' +
              innerWidth +
              ': ' +
              button.textContent,
          )
      }
      return buttons.map((b) => b.textContent.trim())
    })
    assert(labels.includes('Overview'))
    if (width <= 280) assert(labels.includes('More'))
    if (width >= 1220) assert(!labels.includes('More'))
    if (process.env.SHOTS)
      await nav.screenshot({
        path: process.env.SHOTS + '/nav-' + width + '.png',
      })
  }
  for (const width of [220, 279, 360, 440, 600, 760, 761, 880, 1220])
    await checkNav(width)
  await checkNav(279)
  await more.click()
  const describe = nav.getByRole('button', { name: 'Describe', exact: true })
  await describe.waitFor()
  if (process.env.SHOTS)
    await side.screenshot({ path: process.env.SHOTS + '/menu.png' })
  await side.keyboard.press('Escape')
  await describe.waitFor({ state: 'hidden' })
  await more.click()
  await describe.click()
  await nav
    .locator(':scope > button[aria-current="page"]')
    .filter({ hasText: 'Describe' })
    .waitFor()
  await nav.getByRole('button', { name: 'Overview', exact: true }).click()
  await services.nth(1).waitFor()
  for (const width of [220, 320, 380, 530, 690, 800, 990, 1220]) {
    await side.setViewportSize({ width, height: 820 })
    assert(
      await side
        .locator('.bar')
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
      'overflow ' + width,
    )
    assert(
      await side
        .locator('.ov-map')
        .evaluate((el) => el.scrollWidth <= el.clientWidth),
    )
    const [first, second] = await Promise.all([
      services.first().boundingBox(),
      services.last().boundingBox(),
    ])
    assert(second.y >= first.y + first.height)
    if (process.env.SHOTS)
      await side
        .locator('.ov-card')
        .first()
        .screenshot({ path: process.env.SHOTS + '/map-' + width + '.png' })
  }
  for (const name of ['checkout-api', 'checkout-api-headless']) {
    await side.getByTitle('View service ' + name, { exact: true }).click()
    await side
      .getByRole('dialog', { name: 'Service ' + name, exact: true })
      .waitFor()
    await side.getByLabel('Close service details').click()
  }
  const pods = side.locator('.ov-pod')
  assert.equal(await pods.count(), 4)
  await pods.nth(1).click()
  const selected = await side.locator('.ov-open-pod').innerText()
  await side.getByRole('button', { name: 'Show more pods (4 of 5)' }).click()
  assert.equal(await pods.count(), 5)
  assert.equal(await side.locator('.ov-open-pod').innerText(), selected)
  await side.getByLabel('Filter resources').fill('check')
  await side.setViewportSize({ width: 350, height: 820 })
  const expand = side.getByLabel('Open Keel in workspace')
  await expand.click()
  await side.locator('.keelRest').waitFor()
  await editor.locator('.ov-detail').first().waitFor()
  assert.equal(
    await editor.getByLabel('Filter resources').inputValue(),
    'check',
  )
  await editor
    .getByRole('button', { name: 'Events', exact: true })
    .first()
    .click()
  await editor.locator('.ki-event').first().waitFor()
  await editor.getByLabel('Return to Keel sidebar').click()
  await side.locator('.ki-event').first().waitFor()
  await expand.click()
  await editor.locator('.ki-event').first().waitFor()
  await side.getByText('Resume in sidebar').click()
  await side.getByText(/Use Return to Keel/).waitFor()
  await editor.close()
  await side.getByText('Resume in sidebar').click()
  await expand.waitFor()
  assert.deepEqual(errors, [])
  console.log('Sidebar, editor reuse, return and closed-tab recovery passed')
} finally {
  deactivate()
  await browser.close()
  await rm(dir, { recursive: true, force: true })
}
