// Exercise full setup in the bundled panel. All cluster and install calls are
// intercepted, including status polling after the sheet has been dismissed.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { installFixture } from './fixtures.mjs'
import { telemetryFixture } from './telemetry.fixture.mjs'
import { monitor } from '../src/monitor.mjs'

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})

try {
  const page = await browser.newPage({
    viewport: { width: 1280, height: 910 },
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(5500)
  const errors = [],
    calls = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text())
  })
  const namespace = 'observe'
  const otlp = 'http://keel-otel.observe.svc:4318'
  const checks = [
    { name: 'Collector', status: 'ready', detail: '3 of 3 nodes ready' },
    { name: 'Metrics', status: 'data', detail: 'Recent series received' },
    { name: 'Logs', status: 'pending', detail: 'Waiting for log records' },
    { name: 'Traces', status: 'error', detail: 'Trace endpoint unreachable' },
  ]
  let job,
    previews = 0,
    installs = 0,
    pollError = true
  await page.exposeFunction('monitorRequest', async (a) => {
    calls.push(a)
    if (a.op === 'monitor.catalog')
      return monitor(a, { discover: telemetryFixture })
    if (a.op === 'pipeline.preview') {
      if (!previews++) return { failure: 'Webhook Secret unavailable' }
      return {
        context: a.context,
        namespace,
        metricsStore: a.metricsStore,
        confirmation: 'review-' + previews,
        components: [
          {
            id: 'nodeExporter',
            name: 'Node Exporter',
            action: 'reuse',
            endpoint: 'ops/node-exporter:9100',
          },
          {
            id: 'prometheus',
            name: 'Prometheus',
            action: installs ? 'repair' : 'install',
            release: 'keel-prometheus',
            version: '31.3.1',
            endpoint: 'observe/keel-prometheus-server:80',
          },
          {
            id: 'alertmanager',
            name: 'Alertmanager',
            action: 'install',
            release: 'keel-alertmanager',
            version: '2.6.0',
            endpoint: 'observe/keel-alertmanager:9093',
          },
        ],
        resources: [
          {
            kind: 'PersistentVolumeClaim',
            namespace,
            name: 'metrics-volume',
            storage: ['8Gi'],
          },
          { kind: 'DaemonSet', namespace, name: 'keel-otel' },
          { kind: 'ClusterRole', name: 'keel-vmagent' },
        ],
        otlp,
        rules: ['KubeletUnavailable', 'PodRestarts'],
        notifications: 'Webhook from Secret observe/on-call, key url.',
        warnings: [
          'The scraper reads nodes/proxy. The agent reads /var/log/pods on Linux nodes.',
        ],
      }
    }
    if (a.op === 'pipeline.install') {
      assert.equal(a.confirmation, 'review-' + previews)
      job = {
        operationId: 'job-' + ++installs,
        done: false,
        namespace,
        step: 'Install Prometheus',
        metricsStore: a.metricsStore,
        webhookSecret: a.webhookSecret,
        createNamespace: a.createNamespace,
        disableWebhook: !!a.disableWebhook,
        installed: false,
        completed: ['Create namespace observe'],
        warnings: [],
        checks: [],
        otlp,
      }
      return job
    }
    if (a.op === 'pipeline.status') {
      if (!a.operationId) return job || null
      assert.equal(a.operationId, job.operationId)
      if (pollError) {
        pollError = false
        return { failure: 'Temporary connection loss' }
      }
      Object.assign(
        job,
        installs === 1
          ? { done: true, warnings: ['Prometheus release failed'] }
          : { done: true, installed: true, checks },
      )
      return job
    }
    if (a.op === 'pipeline.verify')
      return {
        checks: [
          { name: 'Logs', status: 'data', detail: 'Recent logs received' },
        ],
        warnings: [],
        otlp,
      }
    throw Error('Unexpected request ' + a.op)
  })
  await page.addInitScript(installFixture)
  await page.goto(new URL('../panel.html', import.meta.url).href)
  await page.evaluate(() => {
    const base = orca.plugin.request
    orca.plugin.request = (k, a) =>
      /^(monitor|pipeline)\./.test(a.op) ? monitorRequest(a) : base(k, a)
  })
  const dialog = page.locator('dialog.sheet[open]:not([inert])').last()
  const button = (name) =>
    dialog.getByRole('button', { name, exact: typeof name === 'string' })
  const click = (name) => button(name).click()
  const text = (s) => dialog.getByText(s, { exact: false }).first().waitFor()
  const open = async () => {
    await page.getByRole('button', { name: 'Cluster tools' }).click()
    await click('Monitoring setup')
    await click('Full monitoring setup')
  }
  const check = async (name) => {
    const overflow = await dialog.evaluate((d) =>
      [
        d,
        ...d.querySelectorAll('.sheetBody,.km,.km-scroll,.km-page,.km footer'),
      ].some((el) => el.scrollWidth > el.clientWidth + 1),
    )
    assert.equal(overflow, false, name + ' overflow')
    if (process.env.SHOTS)
      await page.screenshot({
        path: process.env.SHOTS + '/' + name + '.png',
        animations: 'disabled',
      })
  }
  await page.locator('.ov-detail').first().waitFor()
  await open()
  const secret = dialog.getByLabel(/Webhook Secret name/)
  await dialog.getByLabel('Namespace', { exact: true }).fill(namespace)
  await dialog.getByLabel('Metrics store').selectOption('prometheus')
  await secret.fill('on-call')
  await check('pipeline-configure')
  const bounds = await button('Review changes').boundingBox()
  await click('Review changes')
  await page
    .getByRole('alert')
    .getByText('Webhook Secret unavailable')
    .waitFor()
  assert.deepEqual(await button('Review changes').boundingBox(), bounds)
  assert.equal(await secret.inputValue(), 'on-call')
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await click('Review changes')
  await text('observe/on-call')
  await check('pipeline-review')
  await click(/Resources \(/)
  await text('8Gi')
  await page.keyboard.press('Escape')
  await button('Install monitoring').waitFor()
  await page.keyboard.press('Escape')
  assert.equal(await secret.inputValue(), 'on-call')
  await page.keyboard.press('Escape')
  await button('Full monitoring setup').waitFor()
  assert.equal(
    await button('Full monitoring setup').evaluate(
      (el) => document.activeElement === el,
    ),
    true,
  )
  assert.equal(installs, 0)
  await click('Full monitoring setup')
  assert.equal(await secret.inputValue(), 'on-call')
  await click('Close')
  await page.getByRole('button', { name: 'Change theme' }).click()
  await page.setViewportSize({ width: 330, height: 725 })
  await open()
  await dialog.getByLabel('Namespace', { exact: true }).fill(namespace)
  await dialog.getByLabel('Metrics store').selectOption('prometheus')
  await secret.fill('on-call')
  await check('pipeline-narrow')
  await click('Review changes')
  await check('pipeline-review-narrow')
  await click('Install monitoring')
  await text('Install Prometheus')
  await click('Close')
  await open()
  await text('Install Prometheus')
  await button('Check progress').waitFor()
  await page.getByRole('button', { name: 'Dismiss' }).click()
  await click('Check progress')
  await text('Setup incomplete')
  assert.equal(installs, 1)
  await check('pipeline-incomplete')
  await click('Review again')
  await text('Repair')
  await click('Install monitoring')
  await text('Recent series received')
  await text('Waiting for log records')
  await text('Trace endpoint unreachable')
  await check('pipeline-results')
  await click('Check ingestion')
  await text('Recent logs received')
  await click('Edit')
  await click('View last run')
  await text('Recent series received')
  const focus = await page.evaluate(() =>
    globalThis.calls
      .filter(
        (a) => a.op === 'save' && a.focus?.view === 'Full monitoring setup',
      )
      .map((a) => a.focus),
  )
  assert.ok(
    focus.some(
      (f) =>
        f.tab === 'review' &&
        f.namespace === namespace &&
        f.metricsStore === 'prometheus',
    ),
  )
  assert.ok(!JSON.stringify(focus).includes('on-call'))
  assert.equal(installs, 2)
  assert.ok(calls.every((a) => a.context === 'atlas-prod'))
  assert.ok(
    calls
      .filter((a) => a.op.startsWith('pipeline.'))
      .every((a) => a.namespace === namespace),
  )
  for (const a of calls.filter((a) => a.op === 'pipeline.install')) {
    assert.equal(a.metricsStore, 'prometheus')
    assert.equal(a.webhookSecret, 'on-call')
    assert.equal(a.createNamespace, true)
  }
  assert.deepEqual(errors, [])
  console.log(
    'Passed review, error recovery, background setup, ingestion checks and narrow monitoring setup.',
  )
} finally {
  await browser.close()
}
