import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { installFixture } from './fixtures.mjs'
import { fleetFixture } from './fleet.fixture.mjs'
import { topologyFixture } from './topology.fixture.mjs'
import { telemetryFixture } from './telemetry.fixture.mjs'
import { objectsFixture } from './objects.fixture.mjs'
import { monitor } from '../src/monitor.mjs'

const accessFixture = async (a) => {
  if (a.op === 'access.rules')
    return {
      identity: { username: 'ops@atlas' },
      resourceRules: [
        {
          resources: ['pods', 'pods/log'],
          apiGroups: [''],
          verbs: ['get', 'list', 'watch'],
        },
        {
          resources: ['deployments'],
          apiGroups: ['apps'],
          verbs: ['get', 'patch'],
        },
      ],
    }
  if (a.op === 'access.check')
    return { allowed: true, reason: 'Granted by commerce operator' }
  return {
    bindings: [
      {
        name: 'commerce-operator',
        namespace: 'commerce',
        kind: 'RoleBinding',
        subjects: [{ kind: 'User', name: 'ops@atlas' }],
        roleRef: { kind: 'Role', name: 'operator' },
        roleKey: 'commerce/operator',
      },
    ],
    roles: {
      'commerce/operator': {
        name: 'operator',
        namespace: 'commerce',
        kind: 'Role',
        rules: [{ resources: ['deployments'], verbs: ['get', 'patch'] }],
      },
    },
    gaps: [],
  }
}
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})
try {
  const page = await browser.newPage({
    viewport: { width: 1480, height: 940 },
    timezoneId: 'UTC',
    reducedMotion: 'reduce',
  })
  const errors = [],
    calls = []
  page.setDefaultTimeout(3400)
  page.on('pageerror', (e) => {
    errors.push(e.message)
    console.error(e)
  })
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  const discover = async (a) => {
    const data = await telemetryFixture(a)
    const source = data.sources.find((s) => s.id === 'prometheus')
    Object.assign(source, {
      status: 'missing',
      endpoint: '',
      endpoints: [],
      detail: 'No matching Service discovered.',
    })
    return data
  }
  const monitorFixture = (a) =>
    monitor(a, {
      discover,
      info: async () => ({ server: 'fixture', gitVersion: 'v1.35.1' }),
      run: async () =>
        'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: prometheus-server',
    })
  const fixtures = {
    access: accessFixture,
    topology: topologyFixture,
    objects: objectsFixture,
    fleet: fleetFixture,
    monitor: monitorFixture,
    telemetry: (a) =>
      a.op === 'telemetry.discover' ? discover(a) : telemetryFixture(a),
  }
  await page.exposeFunction('viewRequest', (a) => {
    calls.push(a)
    return fixtures[a.op.split('.')[0]](a)
  })
  await page.addInitScript(installFixture)
  await page.goto(new URL('../panel.html', import.meta.url).href)
  await page.evaluate(() => {
    const base = orca.plugin.request
    orca.plugin.request = (k, a) =>
      /^(fleet|objects|access|monitor|telemetry|topology)\./.test(a.op)
        ? viewRequest(a)
        : base(k, a)
  })
  const dialog = page.locator('dialog.sheet[open]:not([inert])').last()
  const wait = (t) =>
    dialog
      .getByText(t, { exact: false })
      .filter({ visible: true })
      .first()
      .waitFor()
  const click = async (name, el = page) =>
    el
      .getByRole('button', { name, exact: typeof name === 'string' })
      .first()
      .click()
  const dismiss = () => click('Close', dialog)
  const shot = async (name) => {
    if (process.env.SHOTS)
      await page.screenshot({
        path: process.env.SHOTS + '/' + name + '.png',
        animations: 'disabled',
      })
    const overflow = await dialog.evaluate((d) =>
      [d, ...d.querySelectorAll('.sheetBody')].some(
        (e) => e.scrollWidth > e.clientWidth + 1,
      ),
    )
    assert.equal(overflow, false, 'overflow in ' + name)
  }
  try {
    await page.locator('.ov-detail').first().waitFor()
    await click('Cluster overview')
    await wait('worker-03')
    await shot('cluster')
    await click(/Problems/, dialog)
    await click('Why?', dialog)
    await wait('Constraints')
    await shot('scheduler')
    await dismiss()
    await click('Timeline')
    await wait('OOMKilled')
    await shot('timeline')
    await dismiss()
    await click('Autoscaling')
    await wait('92%')
    await shot('autoscaling')
    await dismiss()
    await click('Monitoring')
    await wait('Node Exporter')
    await shot('monitoring')
    await click('Set up monitoring', dialog)
    await wait('Node Exporter')
    await shot('setup')
    await click('Configure Prometheus', dialog)
    await click('Review changes', dialog)
    await wait('prometheus-server')
    await shot('review')
    await page.keyboard.press('Escape')
    await dialog.getByText('Review changes', { exact: true }).waitFor()
    await click('Go back', dialog)
    await wait('Node Exporter')
    assert.equal(
      calls.some((c) => c.op === 'monitor.install'),
      false,
    )
    for (const tab of ['Metrics', 'Logs', 'Traces', 'Alerts']) {
      await click(tab, dialog)
      if (tab === 'Traces')
        await dialog
          .getByLabel('Service', { exact: true })
          .selectOption('checkout-api')
      await wait(
        {
          Metrics: 'worker-01',
          Logs: 'Payment authorization',
          Traces: '4 spans',
          Alerts: 'KubePodCrashLooping',
        }[tab],
      )
      await shot('view-' + tab)
    }
    await dismiss()
    await click('Cluster tools')
    await click('Permissions', dialog)
    await wait('pods/log')
    await click('Check access', dialog)
    await click('Check access', dialog.locator('form'))
    await wait('Granted')
    await click('Bindings', dialog)
    await wait('commerce-operator')
    await shot('bindings')
    await dismiss()
    for (const [feature, item] of [
      ['Network paths', 'checkout-api'],
      ['Storage', 'checkout-cache'],
    ]) {
      await click('Cluster tools')
      await click(feature, dialog)
      await wait(item)
      await shot(feature.split(' ')[0])
      await dismiss()
    }
    await click('Select resource kind')
    await page.getByPlaceholder('Find a kind or API group').fill('configmap')
    await page.keyboard.press('Enter')
    await page.getByRole('heading', { name: 'app-settings' }).waitFor()
    await click('Edit keys')
    await click(/LOG_LEVEL/, dialog)
    await page.getByLabel('Value', { exact: true }).fill('debug')
    await click('Save key')
    await page.getByLabel('Value', { exact: true }).waitFor({ state: 'hidden' })
    assert.ok(
      calls.find(
        (c) =>
          c.op === 'objects.updateData' &&
          c.namespace === 'commerce' &&
          c.dataChanges.includes('debug'),
      ),
    )
    await dismiss()
    await click('Back')
    await page.getByRole('heading', { name: 'checkout-api' }).waitFor()
    await click('Change theme')
    await page.setViewportSize({ width: 375, height: 812 })
    for (const [label, ready] of [
      ['Cluster overview', 'worker-01'],
      ['Network paths', 'checkout-api'],
      ['Storage', 'checkout-cache'],
      ['Monitoring', 'Node Exporter'],
      ['Monitoring setup', 'Node Exporter'],
      ['Permissions', 'pods/log'],
    ]) {
      await click('Cluster tools')
      await click(label, dialog)
      await wait(ready)
      await shot('narrow-' + label.split(' ')[0])
      await page.keyboard.press('Escape')
      await dialog.getByText('Cluster tools', { exact: true }).waitFor()
      await dismiss()
    }
    assert.ok(calls.every((c) => c.context === 'atlas-prod'))
    assert.deepEqual(errors, [])
    console.log(
      'Passed cluster, scheduling, timeline, monitoring setup, access review, network, storage, key editor and narrow layout checks.',
    )
  } catch (e) {
    console.error(
      'Recent requests',
      calls.slice(-3).map((c) => c.op),
    )
    console.error((await page.locator('body').innerText()).slice(-750))
    throw e
  }
} finally {
  await browser.close()
}
