import { useViewVisible } from './visibility.js'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import '@xterm/xterm/css/xterm.css'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import Wave from './Wave.jsx'
import {
  Permit,
  checking,
  useHelmDriver,
  usePermission,
} from './Permissions.jsx'
import { execChecks, forwardChecks, helmChecks } from './opsPermissions.js'
import {
  ArrowLeft,
  ArrowRight,
  Terminal,
  RefreshCw,
  Plus,
  Square,
  Trash2,
  Play,
  RotateCcw,
} from 'lucide-react'

const style = `
.keelops{position:relative;display:flex;flex-direction:column;gap:14px;max-height:min(60dvh,540px);min-height:0;overflow:auto;scrollbar-gutter:stable}
.keelops.helm,.keelops.exec{height:min(56dvh,435px)}
.keelops>*{flex-shrink:0}
.keelops .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.keelops .opfield{display:flex;min-width:0;flex:1 1 140px;flex-direction:column;gap:6px;color:var(--mut);font-size:12px}
.keelops :is(input,select,textarea:not(.xterm-helper-textarea)){width:100%;padding:9px 10px;color:var(--fg);border-radius:7px;background:var(--bg);border:1px solid var(--line);min-width:0;font-size:13px}
.keelops :is(pre,textarea:not(.xterm-helper-textarea)){font:12px/1.6 ui-monospace,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.keelops pre{margin:0}
.keelops .opsection{display:grid;gap:13px;min-width:0;animation:opshow .17s ease-out}
.keelops .opitem{background:var(--bg);border:1px solid var(--line);padding:12px;border-radius:8px;overflow-wrap:anywhere;text-align:left}
.keelops .grow{flex:1;min-width:0;overflow-wrap:anywhere}
.keelops button{transition:background .15s,opacity .15s}
.keelops button:disabled{opacity:.55;cursor:default}
.keelops .active{background:var(--sel);color:var(--blue)}
.keelops button svg{width:15px;height:15px}
.keelops .danger{color:var(--red)}
.keelops .termframe{position:relative;height:clamp(160px,27dvh,245px);min-width:0;border-radius:8px;overflow:hidden;background:#0d1219}
.keelops .terminal-root{position:absolute;inset:8px}
.keelops .termstatus{pointer-events:none;position:absolute;inset:auto 8px 8px;display:block;padding:6px 8px;background:#1d2733;color:#becde0;border-radius:5px;font-size:12px}
.keelops .opsbusy{position:absolute;top:0;right:0;padding:5px;background:var(--panel);border-radius:5px;pointer-events:none;color:var(--blue)}
@keyframes opshow{from{opacity:.6;transform:translateY(3px)}to{opacity:1;transform:none}}
@media(prefers-reduced-motion:reduce){.keelops .opsection{animation:none}}
`
const Field = ({ title, children }) => (
  <label className="opfield">
    {title}
    {children}
  </label>
)
function splitCommand(value) {
  // Simple argv editor, supporting quoted spaces. No local shell expansion.
  const parts = []
  let quote = '',
    start = false,
    part = '',
    slash = false
  for (const c of value.trim()) {
    if (slash) {
      part += c
      slash = false
      continue
    }
    if (c === '\\' && quote !== "'") {
      start = true
      slash = true
      continue
    }
    if (quote) {
      if (c === quote) quote = ''
      else part += c
      continue
    }
    if (c === "'" || c === '"') {
      quote = c
      start = true
      continue
    }
    if (/\s/.test(c)) {
      if (start) parts.push(part)
      part = ''
      start = false
    } else {
      part += c
      start = true
    }
  }
  if (slash || quote)
    throw Error('Finish the quoted argument or escape before running.')
  if (start) parts.push(part)
  return parts
}
function Shell({ pod, request, notify, onActive, checks }) {
  const [shell, select] = useState('sh')
  const [state, change] = useState('idle')
  const host = useRef(null)
  const running = useRef(null)
  const active = ['opening', 'live'].includes(state)
  useLayoutEffect(() => () => running.current?.dispose(), [])
  const start = async () => {
    if (running.current) return
    const terminal = new XTerm({
      fontFamily: 'ui-monospace, Menlo, Consolas, monospace',
      fontSize: 13,
      cursorBlink: !matchMedia('(prefers-reduced-motion:reduce)').matches,
      scrollback: 3000,
      theme: {
        background: '#0d1219',
        foreground: '#e3ebf4',
        cursor: '#89c0ff',
        selectionBackground: '#345475',
      },
    })
    const fit = new FitAddon()
    terminal.loadAddon(fit)
    host.current.replaceChildren()
    terminal.open(host.current)
    const observer = new ResizeObserver(() => fit.fit())
    observer.observe(host.current)
    let key = '',
      timer,
      input = '',
      sending = false,
      disposed = false
    const disconnect = () => {
      if (key) request('closeShell', { key }).catch(() => {})
    }
    function dispose() {
      if (disposed) return
      disposed = true
      running.current = null
      clearTimeout(timer)
      observer.disconnect()
      terminal.dispose()
      disconnect()
    }
    function finish(error = '') {
      if (disposed) return
      dispose()
      change('ended')
      onActive(false)
      if (error) notify(error, true)
    }
    running.current = { dispose, finish }
    change('opening')
    onActive(true)
    const size = () => ({ cols: terminal.cols, rows: terminal.rows })
    async function exchange() {
      if (disposed || !key || sending) return
      clearTimeout(timer)
      sending = true
      try {
        const chunk = input.slice(0, 4096)
        input = input.slice(chunk.length)
        const result = await request('exchange', {
          key,
          input: chunk,
          ...size(),
        })
        if (disposed) return
        if (result.text) terminal.write(result.text)
        if (result.closed) {
          key = ''
          // Keep the final screen available to copy until reconnect or close.
          terminal.options.disableStdin = true
          change('ended')
          onActive(false)
          if (result.error) notify(result.error, true)
          return
        }
        timer = setTimeout(
          exchange,
          input ? 0 : result.text || chunk ? 30 : 135,
        )
      } catch (e) {
        finish(e.message)
      } finally {
        sending = false
      }
    }
    try {
      fit.fit()
      const session = await request('shell', { ...pod, shell, ...size() })
      key = session.key
      if (disposed) return disconnect()
      terminal.onData((data) => {
        input += data
        exchange()
      })
      terminal.onResize(exchange)
      terminal.focus()
      change('live')
      exchange()
    } catch (e) {
      finish(e.message)
    }
  }
  return (
    <div className="opsection">
      <div className="row">
        <Field title="Shell">
          <select
            disabled={active}
            value={shell}
            onChange={(e) => select(e.target.value)}
          >
            {['sh', 'bash', 'ash', 'zsh'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </Field>
        <Permit checks={active ? null : checks}>
          <button
            style={{ alignSelf: 'end' }}
            className={active ? '' : 'primary'}
            disabled={!pod.container}
            onClick={() => {
              if (active) running.current?.finish()
              else {
                running.current?.dispose()
                start()
              }
            }}
          >
            {active ? <Square /> : <Terminal />}
            {state === 'opening'
              ? 'Cancel'
              : active
                ? 'Disconnect'
                : state === 'ended'
                  ? 'Reconnect'
                  : 'Connect'}
          </button>
        </Permit>
      </div>
      <div className="termframe">
        <div className="terminal-root" ref={host} />
        {state !== 'live' && (
          <span role="status" className="termstatus">
            {state === 'idle'
              ? 'Connect to open a shell in this container.'
              : state === 'opening'
                ? 'Opening shell…'
                : 'Disconnected'}
          </span>
        )}
      </div>
    </div>
  )
}

function Exec({ obj, run, busy, request, notify }) {
  const spec = obj?.spec || {}
  const containers = [
    ...(spec.containers || []),
    ...(spec.initContainers || []),
    ...(spec.ephemeralContainers || []),
  ]
  const [container, pick] = useState(containers[0]?.name || '')
  const [cmd, edit] = useState('id')
  const [output, show] = useState('Output appears here.')
  const [active, onActive] = useState(false)
  const [mode, toggle] = useState('run')
  const checks = execChecks(obj)
  const blocked = usePermission(checks)
  const pod = {
    name: obj.metadata.name,
    namespace: obj.metadata.namespace,
    container,
  }
  return (
    <>
      <div className="row">
        <button
          disabled={busy || active}
          className={mode === 'run' ? 'active' : ''}
          onClick={() => toggle('run')}
        >
          Run command
        </button>
        <Permit checks={checks}>
          <button
            disabled={busy}
            className={mode === 'terminal' ? 'active' : ''}
            onClick={() => toggle('terminal')}
          >
            <Terminal />
            Interactive shell
          </button>
        </Permit>
      </div>
      <Field title="Container">
        <select
          disabled={busy || active}
          value={container}
          onChange={(e) => pick(e.target.value)}
        >
          {containers.map((c) => (
            <option key={c.name}>{c.name}</option>
          ))}
        </select>
      </Field>
      {mode === 'run' ? (
        <form
          className="opsection"
          onSubmit={(e) => {
            e.preventDefault()
            if (blocked || busy || !cmd.trim() || !container) return
            run(async () =>
              show(
                (await request('exec', { ...pod, argv: splitCommand(cmd) })) ||
                  'Success · No output',
              ),
            )
          }}
        >
          <Field title="Command and arguments">
            <input
              value={cmd}
              placeholder="ls -la /app"
              onChange={(e) => edit(e.target.value)}
            />
          </Field>
          <Permit checks={checks}>
            <button
              className="primary"
              style={{ justifySelf: 'start' }}
              disabled={busy || !cmd.trim() || !container}
            >
              <Play />
              Run in container
            </button>
          </Permit>
          <pre
            className="opitem"
            style={{ height: 'min(22dvh,185px)', overflow: 'auto' }}
          >
            {output}
          </pre>
        </form>
      ) : (
        <Shell {...{ request, notify, pod, onActive, checks }} />
      )}
    </>
  )
}
function Forward({ obj, scope, run, busy, request, notify }) {
  const checks = forwardChecks(obj)
  const blocked = usePermission(checks)
  const ports = (
    obj?.spec?.ports ||
    obj?.spec?.containers?.flatMap((c) => c.ports || []) ||
    obj?.spec?.template?.spec?.containers?.flatMap((c) => c.ports || []) ||
    []
  ).filter((p) => !p.protocol || p.protocol === 'TCP')
  const [remote, setRemote] = useState(
    String(ports[0]?.containerPort || ports[0]?.port || ''),
  )
  const [local, setLocal] = useState('')
  const [rows, set] = useState([])
  const visible = useViewVisible()
  useEffect(() => {
    if (!visible) return
    let valid = true,
      timer
    const errors = new Map()
    async function poll() {
      try {
        const items = await request('forwards')
        if (valid) {
          set(items)
          for (const item of items) {
            if (item.error && errors.get(item.key) !== item.error)
              notify('Port ' + item.local + ' · ' + item.error, true)
            errors.set(item.key, item.error)
          }
        }
      } catch (e) {
        if (valid) notify(e.message, true)
        return
      }
      if (valid) timer = setTimeout(poll, 3000)
    }
    poll()
    return () => {
      valid = false
      clearTimeout(timer)
    }
  }, [visible])
  return (
    <>
      {obj && (
        <form
          className="opsection"
          onSubmit={(e) => {
            e.preventDefault()
            if (blocked || busy || !remote) return
            run(async () => {
              const port = await request('forward', {
                name: obj.metadata.name,
                kind: obj.kind || scope.kind,
                namespace: obj.metadata.namespace,
                local,
                remote,
              })
              set(await request('forwards'))
              notify('Listening on 127.0.0.1:' + port)
            })
          }}
        >
          <div className="row">
            <Field title="Local port">
              <input
                type="number"
                min={1}
                max={65535}
                placeholder="Automatic"
                value={local}
                onChange={(e) => setLocal(e.target.value)}
              />
            </Field>
            <Field title="Remote TCP port">
              <input
                type="number"
                min={1}
                max={65535}
                required
                value={remote}
                list="op-ports"
                onChange={(e) => setRemote(e.target.value)}
              />
              <datalist id="op-ports">
                {ports.map((p, i) => (
                  <option key={i} value={p.containerPort || p.port}>
                    {p.name}
                  </option>
                ))}
              </datalist>
            </Field>
          </div>
          <Permit checks={checks}>
            <button
              className="primary"
              disabled={busy || !remote}
              style={{ justifySelf: 'start' }}
            >
              <ArrowRight />
              Forward port
            </button>
          </Permit>
        </form>
      )}
      <small>Active on this Orca host</small>
      {!rows.length && <div className="muted">No active forwards</div>}
      {rows.map((r) => (
        <div className="row opitem" key={r.key}>
          <div className="grow">
            <pre className={r.error ? 'danger' : ''} title={r.error}>
              127.0.0.1:{r.local} → {r.target}:{r.remote}
            </pre>
            <small>
              {r.context} / {r.namespace}
            </small>
          </div>
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                await request('stop', { key: r.key })
                set((rows) => rows.filter((x) => x.key !== r.key))
              })
            }
          >
            <Square />
            Stop
          </button>
        </div>
      ))}
    </>
  )
}
function Helm({ run, busy, request, scope, refresh, scroll }) {
  const driver = useHelmDriver()
  const [page, go] = useState('releases')
  const [rows, setRows] = useState([])
  const [draft, set] = useState({})
  const [confirm, check] = useState(null)
  const [loaded, ready] = useState(false)
  const listChecks = helmChecks(driver, 'releases', scope.namespace)
  const listBlocked = usePermission(listChecks)
  const releaseChecks = (op, data) =>
    helmChecks(driver, op, data.releaseNs, data.release, data.revision)
  const draftChecks = confirm
    ? releaseChecks(confirm.op, confirm.data)
    : ['install', 'upgrade'].includes(page)
      ? releaseChecks(page, draft)
      : null
  const draftBlocked = usePermission(draftChecks)
  const scrollByPage = useRef(new Map())
  const currentPage = confirm ? 'confirm' : page
  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    el.scrollTop = scrollByPage.current.get(currentPage) || 0
    const save = () => scrollByPage.current.set(currentPage, el.scrollTop)
    el.addEventListener('scroll', save)
    return () => el.removeEventListener('scroll', save)
  }, [currentPage, scroll])
  const load = async (p) => {
    const rows = await request(p)
    setRows(rows || [])
    ready(true)
    go(p)
  }
  useEffect(() => {
    if (!loaded && page === 'releases' && !listBlocked)
      run(() => load('releases'))
  }, [scope.context, scope.namespace, page, loaded, listBlocked])
  const reload = (p) => run(() => load(p))
  const repos = ['repos', 'repoAdd'].includes(page)
  const parent = repos ? 'repos' : 'releases'
  const listing = page === parent
  const change = (op, data, message) =>
    run(async () => {
      await request(op, data)
      check(null)
      if (repos || !listBlocked) await load(parent)
      else {
        setRows([])
        ready(false)
        go(parent)
      }
      if (!repos) refresh?.()
    }, message)
  const field = (k, title, ph = '', required = true) => (
    <Field title={title}>
      <input
        required={required}
        placeholder={ph}
        value={draft[k] || ''}
        onChange={(e) => set({ ...draft, [k]: e.target.value })}
      />
    </Field>
  )
  const create = () => {
    set({ releaseNs: scope.namespace || 'default' })
    go(repos ? 'repoAdd' : 'install')
  }
  const open = (r, p) =>
    run(async () => {
      const d = {
        release: r.name,
        releaseNs: r.namespace,
        revision: r.revision,
      }
      if (p === 'history') d.history = await request('history', d)
      if (p === 'values') d.values = await request('values', d)
      set(d)
      go(p)
    })
  if (confirm)
    return (
      <div className="opsection" role="group" aria-label={confirm.title}>
        <b>{confirm.title}</b>
        <div className="row">
          <button disabled={busy} onClick={() => check(null)}>
            Cancel
          </button>
          <Permit checks={draftChecks}>
            <button
              disabled={busy}
              className="danger"
              onClick={() => change(confirm.op, confirm.data, confirm.message)}
            >
              {confirm.verb}
            </button>
          </Permit>
        </div>
      </div>
    )
  return (
    <>
      <div className="row">
        {listing ? (
          <>
            <Permit checks={listChecks}>
              <button
                className={repos ? '' : 'active'}
                disabled={busy}
                onClick={() => reload('releases')}
              >
                Releases
              </button>
            </Permit>
            <button
              className={repos ? 'active' : ''}
              disabled={busy}
              onClick={() => reload('repos')}
            >
              Repositories
            </button>
            <span className="grow" />
            <Permit checks={repos ? null : listChecks}>
              <button
                className="bare"
                disabled={busy}
                aria-label="Refresh list"
                onClick={() => reload(parent)}
              >
                <RefreshCw />
              </button>
            </Permit>
            <Permit
              checks={
                repos || !scope.namespace
                  ? null
                  : helmChecks(driver, 'install', scope.namespace)
              }
            >
              <button className="primary" disabled={busy} onClick={create}>
                <Plus />
                {repos ? 'Add repo' : 'Install'}
              </button>
            </Permit>
          </>
        ) : (
          <>
            <button className="bare" disabled={busy} onClick={() => go(parent)}>
              <ArrowLeft />
              {repos ? 'Repositories' : 'Releases'}
            </button>
            <b>
              {draft.release || (repos ? 'Add repository' : 'Install chart')}
            </b>
          </>
        )}
      </div>
      {listing ? (
        <div className="opsection" key={page}>
          {repos && (
            <button
              style={{ justifySelf: 'start' }}
              disabled={busy}
              onClick={() =>
                change('repoUpdate', {}, 'Repository indexes refreshed.')
              }
            >
              Update indexes
            </button>
          )}
          {!rows.length && !repos && (listBlocked === checking || busy) ? (
            <Wave
              compact
              label={
                listBlocked === checking
                  ? 'Checking Helm permissions'
                  : 'Loading Helm releases'
              }
            />
          ) : (
            !rows.length && (
              <small>
                {(!repos && listBlocked) ||
                  (loaded
                    ? 'No ' + (repos ? 'repositories' : 'releases') + ' found.'
                    : busy
                      ? 'Loading Helm… First use downloads and verifies Helm from get.helm.sh.'
                      : 'Use refresh to retry.')}
              </small>
            )
          )}
          {rows.map((r) => (
            <div className="opitem" key={(r.namespace || '') + '/' + r.name}>
              <div className="row">
                <b className="grow">{r.name}</b>
                <small>{r.status || ''}</small>
                {repos ? (
                  <button
                    className="bare danger"
                    disabled={busy}
                    aria-label={'Remove ' + r.name}
                    onClick={() =>
                      check({
                        title: 'Remove repository ' + r.name + '?',
                        op: 'repoRemove',
                        data: { repo: r.name },
                        verb: 'Remove',
                        message: 'Repository removed.',
                      })
                    }
                  >
                    <Trash2 />
                  </button>
                ) : null}
              </div>
              <small>
                {repos
                  ? r.url
                  : [r.namespace, r.chart, 'Revision ' + r.revision].join(
                      ' · ',
                    )}
              </small>
              {!repos && (
                <div className="row" style={{ marginTop: 10 }}>
                  {['history', 'values', 'upgrade'].map((p) => (
                    <Permit
                      key={p}
                      lazy={rows.length > 20}
                      checks={helmChecks(
                        driver,
                        p,
                        r.namespace,
                        r.name,
                        r.revision,
                      )}
                    >
                      <button disabled={busy} onClick={() => open(r, p)}>
                        {p[0].toUpperCase() + p.slice(1)}
                      </button>
                    </Permit>
                  ))}
                  <Permit
                    lazy={rows.length > 20}
                    checks={helmChecks(
                      driver,
                      'uninstall',
                      r.namespace,
                      r.name,
                      r.revision,
                    )}
                  >
                    <button
                      className="danger bare"
                      disabled={busy}
                      onClick={() =>
                        check({
                          title:
                            'Uninstall ' + r.name + ' in ' + r.namespace + '?',
                          op: 'uninstall',
                          data: {
                            release: r.name,
                            releaseNs: r.namespace,
                            revision: r.revision,
                          },
                          verb: 'Uninstall',
                          message: 'Release uninstalled.',
                        })
                      }
                    >
                      Uninstall
                    </button>
                  </Permit>
                </div>
              )}
            </div>
          ))}
        </div>
      ) : page === 'history' ? (
        <div className="opsection">
          {[...draft.history].reverse().map((r, i) => (
            <div key={r.revision} className="row opitem">
              <div className="grow">
                <b>
                  {r.revision} · {r.chart}
                </b>
                <br />
                <small>
                  {r.status} · {r.description}
                </small>
              </div>
              {i > 0 && (
                <Permit
                  lazy={draft.history.length > 20}
                  checks={helmChecks(
                    driver,
                    'rollback',
                    draft.releaseNs,
                    draft.release,
                    r.revision,
                  )}
                >
                  <button
                    disabled={busy}
                    onClick={() =>
                      check({
                        title:
                          'Restore ' +
                          draft.release +
                          ' revision ' +
                          r.revision +
                          '?',
                        op: 'rollback',
                        data: {
                          release: draft.release,
                          releaseNs: draft.releaseNs,
                          revision: r.revision,
                        },
                        verb: 'Roll back',
                        message: 'Rollback requested.',
                      })
                    }
                  >
                    <RotateCcw />
                    Roll back
                  </button>
                </Permit>
              )}
            </div>
          ))}
        </div>
      ) : page === 'values' ? (
        <div className="opsection">
          <pre className="opitem">{draft.values || 'No overrides'}</pre>
        </div>
      ) : (
        <form
          className="opsection"
          onSubmit={(e) => {
            e.preventDefault()
            if (draftBlocked || busy) return
            change(
              page,
              draft,
              repos ? 'Repository added.' : 'Release updated.',
            )
          }}
        >
          {repos ? (
            <>
              {field('repo', 'Name', 'bitnami')}
              {field(
                'url',
                'Chart repository URL',
                'https://charts.example.org',
              )}
            </>
          ) : (
            <>
              {page === 'install' && (
                <div className="row">
                  {field('release', 'Release name')}
                  {field('releaseNs', 'Existing namespace')}
                </div>
              )}
              <div className="row">
                {field('chart', 'Chart reference', 'repo/chart or oci://…')}
                {field('version', 'Version', 'Latest', false)}
              </div>
              <Field title="Values (YAML)">
                <textarea
                  rows={6}
                  value={draft.values || ''}
                  onChange={(e) => set({ ...draft, values: e.target.value })}
                  placeholder={
                    page === 'upgrade'
                      ? 'Blank reuses existing values. Supplied YAML replaces overrides.'
                      : 'Blank uses chart defaults.'
                  }
                />
              </Field>
            </>
          )}
          <Permit checks={draftChecks}>
            <button
              className="primary"
              style={{ justifySelf: 'start' }}
              disabled={busy}
            >
              {repos
                ? 'Add repository'
                : page === 'install'
                  ? 'Install'
                  : 'Upgrade'}
            </button>
          </Permit>
        </form>
      )}
    </>
  )
}
export default function Ops({ mode, call, notify, obj, scope, refresh }) {
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const scroll = useRef(null)
  const run = async (fn, msg) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    try {
      await fn()
      if (msg) notify(msg)
    } catch (err) {
      notify(err.message || String(err), true)
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const request = (op, params = {}) => call({ op: 'ops.' + op, ...params })
  const View = { helm: Helm, forward: Forward, exec: Exec }[mode]
  return (
    <div ref={scroll} className={'keelops ' + mode} aria-busy={busy}>
      <style>{style}</style>
      <View
        key={mode}
        {...{ scope, notify, refresh, obj, run, busy, request, scroll }}
      />
      {busy && (
        <span className="opsbusy" role="status">
          Working…
        </span>
      )}
    </div>
  )
}
