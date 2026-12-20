// Mount the two panels in isolation to coordinate refreshes with user actions.
// Keep the fixture and the temporary browser bundle out of the release tree.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { topologyFixture } from './topology.fixture.mjs'
import { objectsFixture } from './objects.fixture.mjs'

const { outputFiles } = await build({
  stdin: {
    loader: 'jsx',
    resolveDir: process.cwd(),
    contents: `
      import React from 'react'
      import {createRoot} from 'react-dom/client'
      import './ui/theme.css'
      import Objects from './ui/Objects.jsx'
      import Topology from './ui/Topology.jsx'
      import {PermissionsProvider} from './ui/Permissions.jsx'
      import {allowReview} from './test/fixtures.mjs'
      const app = createRoot(document.getElementById("root"))
      let serial = 0
      window.mount = (mode, obj, namespace) => {
        const Component = ['network','storage'].includes(mode) ? Topology : Objects
        const scope = {context:'demo', namespace:obj?.metadata.namespace || namespace, kind:obj?.kind, name:obj?.metadata.name}
        app.render(<PermissionsProvider call={allowReview}>
          <Component key={++serial} mode={mode} modal={{}} obj={obj} namespace={namespace}
          scope={scope} call={a=>window.api({...scope,...a})} notify={()=>{}} refresh={()=>{}}
          publish={value=>window.focused=value} />
        </PermissionsProvider>)
      }`,
  },
  bundle: true,
  write: false,
  outfile: 'test.js',
  define: { 'process.env.NODE_ENV': '"production"' },
})
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM,
  args: ['--disable-gpu'],
})
try {
  const page = await browser.newPage({
    viewport: { width: 340, height: 720 },
    reducedMotion: 'reduce',
  })
  page.setDefaultTimeout(4200)
  const errors = [],
    requests = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text())
  })
  await page.setContent(
    '<!doctype html><div id="root" style="height:95vh"></div>',
  )
  for (const file of outputFiles) {
    if (file.path.endsWith('.css'))
      await page.addStyleTag({ content: file.text })
    else await page.addScriptTag({ content: file.text })
  }
  let request = objectsFixture
  await page.exposeFunction('api', (a) => {
    requests.push(a)
    return request(a)
  })
  const mount = (mode, obj, ns = 'commerce') =>
    page.evaluate((args) => window.mount(...args), [mode, obj, ns])
  const button = (name, root = page) =>
    root.getByRole('button', { name, exact: true })
  const editor = page.locator('dialog[open]')
  const object = (kind, name, uid = name, namespace = 'commerce') => ({
    kind,
    metadata: { name, uid, namespace },
  })
  const narrow = async () => {
    assert.equal(
      await page.evaluate(() =>
        [
          document.body,
          ...document.querySelectorAll(
            'dialog[open],fieldset,.tp-scroll,.ko-content',
          ),
        ].every((el) => el.scrollWidth <= el.clientWidth + 1),
      ),
      true,
    )
  }
  await mount('jobs', object('CronJob', 'orders'))
  const suspend = button('Suspend')
  await suspend.waitFor()
  // Even if a click was already queued when the refresh started, the
  // confirmation may only submit the explicit action and version it showed.
  const response = Promise.withResolvers()
  request = (a) => {
    if (a.op === 'objects.jobs') return response.promise
    throw Error('The object has changed.')
  }
  await button('Refresh details').click()
  await page.locator('.ko-content[aria-busy=true]').waitFor()
  await page.keyboard.press('Tab')
  assert.equal(
    await page.evaluate(() => !!document.activeElement.closest('.ko-part')),
    false,
    'an inert action cannot be reached by Tab',
  )
  await page
    .locator('.ko-part button')
    .filter({ hasText: 'Suspend' })
    .dispatchEvent('click')
  await editor.waitFor()
  response.resolve({
    ...(await objectsFixture(requests[0])),
    suspended: true,
    objectVersion: '2',
  })
  await page.locator('.ko-content[aria-busy=false]').waitFor()
  await button('Suspend', editor).click()
  await editor.getByText('The object has changed.').waitFor()
  const action = requests.at(-1)
  assert.equal(action.op, 'objects.schedule')
  assert.equal(action.suspend, true)
  assert.equal(action.objectVersion, '1')
  assert.equal(action.uid, 'orders')
  assert(!requests.some((a) => a.op === 'objects.retry'))
  await page.keyboard.press('Escape')
  await button('Resume').waitFor()

  request = objectsFixture
  await mount('data', object('ConfigMap', 'settings'))
  await button(/LOG_LEVEL/).waitFor()
  const read = Promise.withResolvers()
  const fresh = await objectsFixture(requests.at(-1))
  request = (a) => {
    if (a.op === 'objects.data') return read.promise
    throw Error('A newer version exists.')
  }
  await button('Refresh details').click()
  await page.locator('.ko-content[aria-busy=true]').waitFor()
  await button(/LOG_LEVEL/).dispatchEvent('click')
  await editor.waitFor()
  read.resolve({ ...fresh, objectVersion: '17', entries: [] })
  await page.locator('.ko-content[aria-busy=false]').waitFor()
  await editor.getByLabel('Value', { exact: true }).fill('debug')
  await button('Save key', editor).click()
  await editor.getByText('A newer version exists.').waitFor()
  assert.equal(requests.at(-1).objectVersion, '1')
  assert.equal(
    await editor.getByLabel('Value', { exact: true }).inputValue(),
    'debug',
  )
  await page.keyboard.press('Escape')
  await editor.waitFor({ state: 'hidden' })

  const form = {
    type: 'array',
    items: {
      type: 'object',
      required: ['name', 'count', 'active'],
      properties: {
        name: { type: 'string' },
        count: { type: 'integer', minimum: 1 },
        active: { type: 'boolean' },
        mode: { type: 'string', enum: ['fast', 'slow'] },
        labels: { type: 'object', additionalProperties: { type: 'string' } },
      },
    },
  }
  let fail = true
  request = (a) => {
    if (a.op === 'objects.schema')
      return {
        schema: {
          properties: { spec: { type: 'object', properties: { rules: form } } },
        },
        values: { spec: { rules: [{ name: 'old', count: 1, active: false }] } },
        apiVersion: 'example.io/v1',
        columns: [],
        objectVersion: '18',
        definitionVersion: '42',
        uid: 'r1',
        kind: 'Rules',
      }
    if (fail) throw Error('Test admission failure')
    return { preview: a.preview }
  }
  await mount('schema', object('Rules', 'rules', 'r1'))
  await button(/spec object/).click()
  await button(/rules array/).click()
  await button('Remove Item 1', editor).click()
  await button('Add item', editor).click()
  await editor.getByRole('textbox', { name: 'name', exact: true }).fill('new')
  await editor.getByRole('spinbutton', { name: 'count' }).fill('12')
  await editor.getByRole('combobox', { name: 'active' }).selectOption('true')
  const add = editor.getByRole('combobox', { name: 'Add field' })
  await add.selectOption('mode')
  await editor
    .getByRole('combobox', { name: 'mode' })
    .selectOption({ label: 'slow' })
  await add.selectOption('labels')
  await editor.getByPlaceholder('New field name').fill('org/name')
  await button('Add field', editor).click()
  await editor.getByRole('textbox', { name: 'org/name' }).fill('value')
  await narrow()
  const result = [
    {
      name: 'new',
      count: 12,
      active: true,
      mode: 'slow',
      labels: { 'org/name': 'value' },
    },
  ]
  await button('Edit JSON', editor).click()
  assert.deepEqual(
    JSON.parse(await editor.getByLabel('JSON value').inputValue()),
    result,
  )
  await button('Use form', editor).click()
  await button('Validate', editor).click()
  await editor.getByText('Test admission failure').waitFor()
  fail = false
  await button('Validate', editor).click()
  await button('Back to edit', editor).click()
  assert.equal(
    await editor.getByRole('spinbutton', { name: 'count' }).inputValue(),
    '12',
  )
  await button('Validate', editor).click()
  await button('Save field', editor).click()
  await editor.waitFor({ state: 'hidden' })
  const edits = requests.filter((a) => a.op === 'objects.updateField')
  assert.deepEqual(
    edits.map((a) => a.preview),
    [true, true, true, false],
  )
  const saved = edits.at(-1)
  assert.deepEqual(saved, { ...edits.at(-2), preview: false })
  assert.equal(saved.fieldPath, '/spec/rules')
  assert.equal(saved.objectVersion, '18')
  assert.equal(saved.definitionVersion, '42')
  assert.equal(saved.uid, 'r1')
  assert.deepEqual(JSON.parse(saved.fieldJson), result)

  const disks = await topologyFixture({ op: 'topology.storage' })
  const paths = await topologyFixture({ op: 'topology.network' })
  const claim = disks.claims[0]
  request = () => disks
  await mount('storage', object('Pod', claim.pods[0].name, 'old'))
  await page.getByText(/No matching claims/).waitFor()
  assert.equal(await button('Expand').count(), 0)
  await mount('storage', object('Pod', claim.pods[0].name, claim.pods[0].uid))
  await button('Expand').waitFor()
  await page.waitForFunction(
    () => window.focused?.uid === 'commerce-checkout-cache',
  )
  await narrow()
  claim.uid = 'replacement'
  await button('Refresh').click()
  await page.getByText(/has been replaced/).waitFor()
  assert.equal(await button('Expand').count(), 0)
  assert.equal(await page.getByLabel('Choose Claims').inputValue(), '')
  await page.getByLabel('Choose Claims').selectOption('commerce/checkout-cache')
  await button('Expand').waitFor()
  await page.waitForFunction(() => window.focused?.uid === 'replacement')
  await mount('storage', undefined, '')
  await button('Expand').waitFor()
  assert.equal(requests.at(-1).namespace, '')
  disks.claims = [{ ...claim, name: 'unrelated', uid: 'unrelated' }]
  await button('Refresh').click()
  await page.getByText(/missing or unreadable/).waitFor()
  assert.equal(await button('Expand').count(), 0)
  request = () => paths
  const route = paths.services[0].paths.shift()
  paths.unresolved = [
    { ...route, namespaceRef: 'other', service: 'unavailable' },
  ]
  await mount('network', object('HTTPRoute', route.name, route.uid))
  await page.getByText('other/unavailable', { exact: true }).waitFor()
  assert.equal(await page.getByTitle(/Open Service/).count(), 0)
  await mount('network', object('Service', 'checkout-api', 'replaced'))
  await page.getByText(/different UID/).waitFor()
  assert.equal(await page.getByTitle(/Open Service/).count(), 0)
  await narrow()
  assert.deepEqual(errors, [])
  console.log(
    'Passed refresh race, schema forms and topology selection checks.',
  )
} finally {
  await browser.close()
}
