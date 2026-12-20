import { useViewVisible } from './visibility.js'
import Wave from './Wave.jsx'
import {
  Permit,
  anyOf,
  checking,
  need,
  usePermission,
  usePermissions,
} from './Permissions.jsx'
import React, { useEffect, useMemo, useRef, useState } from 'react'
import { diffLines } from 'diff'
import { stringify } from 'yaml'
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Clipboard,
  Download,
  FilePenLine,
  History,
  LoaderCircle,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  X,
} from 'lucide-react'
import './Inspector.css'

const errorText = (e) => e?.message || String(e)
const pretty = (value) =>
  typeof value === 'string' ? value : JSON.stringify(value, null, 2)

const logCheck = ({ metadata: m }) =>
  need('get', 'pods', m.namespace, m.name, 'log')

export function inspectorChecks(tab, scope, obj, pods = []) {
  if (!obj) return null
  const { namespace, name, kind } = scope
  switch (tab) {
    case 'Logs': {
      if (obj.kind === 'Pod') return logCheck(obj)
      if (!pods.length) return null
      // Most users can read every pod in their namespace. Try that once
      // for large workloads, then consider grants limited to specific pods.
      return anyOf(
        ...(pods.length > 6 ? [need('get', 'pods', namespace, '', 'log')] : []),
        ...pods.map(logCheck),
      )
    }
    case 'YAML':
    case 'Describe':
      return need('get', kind, namespace, name)
    case 'Events':
      return need('list', 'events', namespace)
    case 'Revisions':
      return need('list', 'replicasets.apps', namespace)
    default:
      return null
  }
}

async function copy(text, notify) {
  try {
    await navigator.clipboard.writeText(text)
    notify('Copied to clipboard')
  } catch {
    const el = document.createElement('textarea')
    el.value = text
    el.className = 'ki-clip'
    const focus = document.activeElement
    ;(document.querySelector('dialog[open]') || document.body).append(el)
    el.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } finally {
      el.remove()
      focus?.focus()
    }
    notify(
      ok
        ? 'Copied to clipboard'
        : 'Clipboard unavailable. Select text to copy.',
      !ok,
    )
  }
}

async function save(data, name, notify) {
  try {
    const response = await orca.files.saveAs({
      suggestedName: name,
      mimeType: 'text/plain',
      data,
    })
    if (response.status === 'saved') notify('Saved ' + name)
  } catch (e) {
    notify(errorText(e), true)
  }
}

function Action({
  icon: Icon,
  label,
  onClick,
  active = false,
  disabled = false,
  show = false,
  reason,
}) {
  return (
    <Permit reason={reason}>
      <button
        type="button"
        title={label}
        aria-label={label}
        onClick={onClick}
        disabled={disabled}
        className={'ki-action' + (active ? ' ki-active' : '')}
      >
        <Icon size={15} />
        {show && <span>{label}</span>}
      </button>
    </Permit>
  )
}

// One pending request per view. Changing selection invalidates an older reply.
function useRead(fetch, key, notify, interval = 0, blocked = '') {
  const visible = useViewVisible()
  const paused = !!interval && !visible
  const fn = useRef(fetch)
  fn.current = fetch
  const warn = useRef(notify)
  warn.current = notify
  const [nonce, setNonce] = useState(0)
  const [state, setState] = useState({})
  const [pending, setPending] = useState(false)
  useEffect(() => {
    if (blocked || paused) {
      setPending(false)
      return
    }
    let stopped = false,
      timer,
      lastError
    async function run() {
      if (stopped) return
      setPending(true)
      try {
        const data = await fn.current(() => stopped)
        if (!stopped) {
          setState({ key, data })
          lastError = undefined
        }
      } catch (e) {
        if (!stopped) {
          const error = errorText(e)
          setState((old) => ({
            key,
            data: old.key === key ? old.data : undefined,
            error,
          }))
          if (lastError !== error) warn.current(error, true)
          lastError = error
        }
      } finally {
        if (!stopped) {
          setPending(false)
          if (interval) timer = setTimeout(run, interval)
        }
      }
    }
    run()
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [key, nonce, interval, blocked, paused])
  return {
    ...(state.key === key ? state : {}),
    pending,
    blocked,
    reload: () => setNonce((n) => n + 1),
  }
}

function Refresh({ read }) {
  return (
    <Action
      icon={read.pending ? LoaderCircle : RefreshCw}
      label="Refresh view"
      disabled={read.pending}
      reason={read.blocked}
      onClick={read.reload}
    />
  )
}

function Surface({ read, children, scroll, onScroll }) {
  const message =
    read.data == null ? (read.error ? 'Unavailable' : 'Loading…') : null
  return (
    <div
      className="ki-surface"
      ref={scroll}
      onScroll={onScroll}
      aria-busy={read.pending}
    >
      {read.blocked && read.blocked !== checking ? (
        <div className="ki-empty" role="status">
          {read.blocked}
        </div>
      ) : message && !read.error ? (
        <Wave label="Loading details" />
      ) : message ? (
        <div className="ki-empty" role="status">
          {message}
          {read.error && <button onClick={read.reload}>Try again</button>}
        </div>
      ) : (
        children
      )}
    </div>
  )
}

function Sheet({ title, close, children, wide = false, locked = false }) {
  const d = useRef(null)
  useEffect(() => {
    const dialog = d.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog
      ref={d}
      aria-label={title}
      className={'ki-sheet' + (wide ? ' ki-wide' : '')}
      onCancel={(e) => {
        e.preventDefault()
        if (!locked) close()
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="ki-bar">
        <strong className="grow">{title}</strong>
        <Action
          icon={X}
          label="Close dialog"
          disabled={locked}
          onClick={close}
        />
      </div>
      {children}
    </dialog>
  )
}

function standardTools(read, text, name, notify, ask) {
  return (
    <>
      <Refresh read={read} />
      <Action
        icon={Clipboard}
        label="Copy text"
        disabled={!text}
        onClick={() => copy(text, notify)}
      />
      <Action
        icon={Download}
        label="Save file"
        disabled={!text}
        onClick={() => save(text, name, notify)}
      />
      <Action
        icon={Sparkles}
        label="Ask agent about this view"
        disabled={!text}
        onClick={() => ask(name + '\n' + text)}
      />
    </>
  )
}

function parseLog(raw, pod) {
  const m = raw.match(/^(\d{4}-\d\d-\d\dT\S+) (.*)$/)
  const text = m?.[2] ?? raw,
    stamp = m?.[1] ?? ''
  let json = null
  if (text.trimStart().startsWith('{')) {
    try {
      json = JSON.parse(text)
    } catch {
      /* Plain line starting with a brace. */
    }
  }
  const tag = String(json?.level ?? json?.severity ?? json?.lvl ?? text)
    .match(
      /\b(trace|debug|info|warn(?:ing)?|err(?:or)?|fatal|panic|critical)\b/i,
    )?.[1]
    ?.toUpperCase()
  const level = tag?.startsWith('WARN')
    ? 'WARN'
    : /^(ERR|FATAL|PANIC|CRITICAL)/.test(tag)
      ? 'ERROR'
      : (tag ?? '')
  const summary = json?.message ?? json?.msg
  const message = typeof summary === 'string' ? summary : text
  const prefix = message.match(/^\s*\[?(trace|debug|info|warn|error)\]?:?\s+/i)
  return {
    pod,
    stamp,
    raw,
    level,
    json,
    text:
      prefix?.[1].toUpperCase() === level
        ? message.slice(prefix[0].length)
        : message,
  }
}

function Logs({
  pods = [],
  obj,
  call,
  initialPod,
  notify,
  ask,
  publish,
  visit,
}) {
  const items = obj.kind === 'Pod' ? [obj] : pods
  const podLabel = (m) =>
    obj.kind === 'Node' && m.namespace ? m.namespace + '/' + m.name : m.name
  const many = items.length > 6
  const broad = usePermission(
    many ? need('get', 'pods', obj.metadata.namespace, '', 'log') : null,
  )
  const named = usePermissions(
    !many || (broad && broad !== checking) ? items.map(logCheck) : [],
  )
  const reasons = named.length ? named : items.map(() => broad)
  const accessible = items.filter((_, i) => !reasons[i])
  const [picked, setChoice] = useState(visit?.choice ?? (initialPod || null))
  const choice =
    picked ??
    (many && accessible.length ? podLabel(accessible[0].metadata) : '')
  const [container, setContainer] = useState(visit?.container ?? '')
  const [follow, setFollow] = useState(visit?.follow ?? true)
  const [previous, setPrevious] = useState(visit?.previous ?? false)
  const [query, setQuery] = useState(visit?.query ?? '')
  const [level, setLevel] = useState(visit?.level ?? '')
  const [tail, setTail] = useState(visit?.tail ?? 200)
  const [detail, setDetail] = useState(null)
  const scroll = useRef(null)
  const index = items.findIndex((i) => podLabel(i.metadata) === choice)
  const target = items[index]
  const blocked = choice
    ? reasons[index]
    : reasons.includes(checking)
      ? checking
      : !accessible.length && reasons[0]
  const targets = choice ? (target && !blocked ? [target] : []) : accessible
  const containers = [
    ...new Set(
      targets.flatMap(({ spec }) =>
        [
          ...(spec?.containers || []),
          ...(spec?.initContainers || []),
          ...(spec?.ephemeralContainers || []),
        ].map((x) => x.name),
      ),
    ),
  ]
  const selected = containers.includes(container)
    ? container
    : containers[0] || ''
  const key = JSON.stringify([
    choice,
    targets.map((i) => i.metadata.uid || podLabel(i.metadata)),
    selected,
    previous,
    tail,
  ])
  const focused = detail
    ? items.find((i) => podLabel(i.metadata) === detail.pod)
    : targets.length === 1
      ? targets[0]
      : null
  const focus = {
    tab: 'Logs',
    pod: focused?.metadata.name,
    podUid: focused?.metadata.uid,
    namespace: focused?.metadata.namespace,
    container: selected,
    level,
    tail,
    previous,
  }
  useEffect(() => {
    publish?.(focus)
    if (visit)
      Object.assign(visit, {
        container,
        choice: picked,
        follow,
        previous,
        tail,
        query,
        level,
      })
  }, [
    publish,
    visit,
    focused,
    container,
    picked,
    selected,
    follow,
    previous,
    tail,
    query,
    level,
  ])
  const sessions = useMemo(() => new Map(), [key])
  const partialFailure = useRef('')
  const streaming = follow && !previous
  const snapshots = useRef(new Map())
  useEffect(() => {
    snapshots.current.clear()
  }, [key])
  const read = useRead(
    async (stopped) => {
      const results = [],
        failures = []
      let next = 0
      async function worker() {
        while (next < targets.length && !stopped()) {
          const { metadata, spec } = targets[next++]
          const pod = podLabel(metadata)
          if (
            ![
              ...(spec.containers || []),
              ...(spec.initContainers || []),
              ...(spec.ephemeralContainers || []),
            ].some((x) => x.name === selected)
          )
            continue
          try {
            if (streaming && !sessions.has(pod))
              sessions.set(
                pod,
                crypto.randomUUID?.() ??
                  crypto.getRandomValues(new Uint32Array(4)).join('-'),
              )
            const out = await call({
              ...(streaming
                ? { op: 'followLogs', session: sessions.get(pod) }
                : { op: 'logs' }),
              kind: 'pods',
              name: metadata.name,
              namespace: metadata.namespace,
              container: selected,
              previous,
              tail,
              timestamps: true,
            })
            if (stopped()) return
            // Most polls only confirm that the stream is quiet. Avoid parsing
            // the same JSON or allocating a new log entry for every row.
            let cached = snapshots.current.get(pod)
            if (cached?.text !== out) {
              cached = {
                text: out,
                rows: out
                  .split('\n')
                  .filter(Boolean)
                  .map((row) => parseLog(row, pod)),
              }
              snapshots.current.set(pod, cached)
            }
            results.push(...cached.rows.slice(-tail))
            if (results.length > tail * 4) {
              results.sort((a, b) => a.stamp.localeCompare(b.stamp))
              results.splice(0, results.length - tail)
            }
          } catch (e) {
            failures.push(pod + ' · ' + errorText(e))
          }
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(3, targets.length) }, worker),
      )
      if (failures.length && !results.length) throw new Error(failures[0])
      if (!stopped()) {
        if (failures.length && failures[0] !== partialFailure.current)
          notify(failures[0], true)
        partialFailure.current = failures[0] || ''
      }
      return results.sort((a, b) => a.stamp.localeCompare(b.stamp)).slice(-tail)
    },
    key,
    notify,
    streaming && !detail ? 1000 : 0,
    blocked,
  )
  const lines = useMemo(
    () =>
      (read.data || []).filter(
        (l) =>
          (!level || level === l.level) &&
          (l.raw + ' ' + l.pod).toLowerCase().includes(query.toLowerCase()),
      ),
    [query, level, read.data],
  )
  useEffect(() => {
    if (follow && !previous && !detail && scroll.current)
      scroll.current.scrollTop = scroll.current.scrollHeight
  }, [lines, follow, previous, detail])
  const text = lines.map((l) => l.pod + ' ' + l.raw).join('\n')
  return (
    <>
      <div className="ki-bar">
        <select
          aria-label="Pod"
          className="ki-fill"
          value={choice}
          onChange={(e) => {
            setChoice(e.target.value)
            setContainer('')
          }}
        >
          <option value="" disabled={!accessible.length}>
            {accessible.length === items.length
              ? 'All pods (' + items.length + ')'
              : 'Accessible pods (' +
                accessible.length +
                ' of ' +
                items.length +
                ')'}
          </option>
          {items.map(({ metadata: m }, i) => (
            <option
              key={podLabel(m)}
              disabled={!!reasons[i]}
              title={reasons[i] || undefined}
            >
              {podLabel(m)}
            </option>
          ))}
          {choice && !target && <option value={choice}>{choice} (gone)</option>}
        </select>
        <select
          aria-label="Container"
          className="ki-fill"
          disabled={!!blocked}
          title={blocked || undefined}
          value={selected}
          onChange={(e) => setContainer(e.target.value)}
        >
          {containers.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
        <label>
          <input
            type="checkbox"
            disabled={!!blocked}
            title={blocked || undefined}
            checked={previous}
            onChange={(e) => setPrevious(e.target.checked)}
          />{' '}
          Previous
        </label>
        <Action
          icon={follow && !previous ? Pause : Play}
          label={follow && !previous ? 'Pause' : 'Follow'}
          reason={blocked}
          disabled={previous}
          show
          active={follow && !previous}
          onClick={() => setFollow((v) => !v)}
        />
      </div>
      <div className="ki-bar">
        <label className="ki-query">
          <Search size={14} />
          <input
            aria-label="Filter logs"
            type="search"
            placeholder="Search logs"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <select
          aria-label="Log severity"
          value={level}
          onChange={(e) => setLevel(e.target.value)}
        >
          <option value="">All levels</option>
          {['ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
        <select
          aria-label="Log lines"
          disabled={!!blocked}
          title={blocked || undefined}
          value={tail}
          onChange={(e) => setTail(+e.target.value)}
        >
          {[100, 200, 500, 1000].map((x) => (
            <option key={x} value={x}>
              {x} lines
            </option>
          ))}
        </select>
        {standardTools(read, text, obj.metadata.name + '.log', notify, ask)}
      </div>
      <Surface
        read={read}
        scroll={scroll}
        onScroll={(e) => {
          const view = e.currentTarget
          if (
            streaming &&
            !detail &&
            view.scrollHeight - view.clientHeight - view.scrollTop > 30
          )
            setFollow(false)
        }}
      >
        {!lines.length ? (
          <div className="ki-empty">
            {targets.length ? 'No matching log lines' : 'No pods available'}
          </div>
        ) : (
          lines.map((l, i) => (
            <button
              className="ki-log"
              onClick={() => {
                setFollow(false)
                setDetail(l)
              }}
              key={l.stamp + l.pod + i}
              title={l.pod + ' · ' + l.stamp}
            >
              <span>{l.stamp.slice(11, 19)}</span>
              <b data-level={l.level}>{l.level || 'LOG'}</b>
              <span>
                {!choice && items.length > 1 && <small>{l.pod} </small>}
                {l.text}
                {l.json && <em> {'{…}'}</em>}
              </span>
            </button>
          ))
        )}
      </Surface>
      {detail && (
        <Sheet title="Log entry" close={() => setDetail(null)}>
          <small>
            {detail.pod} · {selected} · {detail.stamp}
          </small>
          <pre>{detail.json ? pretty(detail.json) : detail.text}</pre>
          <div className="ki-bar">
            <button onClick={() => copy(detail.raw, notify)}>
              Copy original
            </button>
            <button
              onClick={() => {
                setDetail(null)
                ask(detail.pod + ' ' + detail.raw, focus)
              }}
            >
              Ask agent
            </button>
          </div>
        </Sheet>
      )}
    </>
  )
}

function diffText(before, after) {
  if (before === after) return ''
  const chunks = diffLines(before, after, { timeout: 250 })
  if (!chunks) return '− Previous\n' + before + '\n+ Next\n' + after
  return chunks
    .map((part) => {
      const prefix = part.added ? '+ ' : part.removed ? '- ' : '  '
      const lines = part.value.replace(/\n$/, '').split('\n')
      if (!part.added && !part.removed && lines.length > 10)
        lines.splice(
          4,
          lines.length - 8,
          '⋯ ' + (lines.length - 8) + ' unchanged lines',
        )
      return lines.map((line) => prefix + line).join('\n')
    })
    .join('\n')
}

function Source({ text, diff = false }) {
  if (!text) return <div className="ki-empty">No changes</div>
  return (
    <pre className="ki-source">
      {text.split('\n').map((line, i) => {
        const match = !diff && line.match(/^(\s*(?:- )?[^:]+:)(.*)$/)
        return (
          <span key={i} data-mark={diff ? line[0] : undefined}>
            {match ? (
              <>
                <b>{match[1]}</b>
                {match[2]}
              </>
            ) : (
              line
            )}
            {'\n'}
          </span>
        )
      })}
    </pre>
  )
}

// A pasted draft can change its name, namespace or kind, or include a List.
// Bind both stages to this exact draft and cluster. No dry run is sent while
// typing. New objects need create in addition to the server-side apply patch.
function useDraftPermission(call, yaml) {
  const [state, set] = useState(null)
  const current = state?.call === call && state.yaml === yaml ? state : null
  const blocked = usePermission(current?.checks)
  useEffect(() => {
    if (!yaml || current?.done || blocked) return
    let active = true
    const checkMissing = !!current
    const timer = setTimeout(
      async () => {
        try {
          const checks = await call({
            op: 'manifestChecks',
            yaml,
            checkMissing,
          })
          if (!Array.isArray(checks) || (!checkMissing && !checks.length))
            throw Error('Could not resolve the manifest targets.')
          if (active)
            set({
              call,
              yaml,
              done: checkMissing,
              checks: [...(current?.checks || []), ...checks],
            })
        } catch (error) {
          if (active) set({ call, yaml, done: true, error: errorText(error) })
        }
      },
      checkMissing ? 0 : 300,
    )
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [call, yaml, current, blocked])
  if (!yaml) return ''
  return current?.error || blocked || (current?.done ? '' : checking)
}

export function Edit({ call, notify, scope, refresh, initial, close }) {
  const [draft, setDraft] = useState(initial)
  const blocked = useDraftPermission(
    call,
    draft.trim() && draft !== initial ? draft : '',
  )
  const [review, setReview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const edit = useRef(null)
  const caret = useRef([0, 0, 0])
  useEffect(() => {
    if (!edit.current) return
    edit.current.focus()
    edit.current.setSelectionRange(caret.current[0], caret.current[1])
    edit.current.scrollTop = caret.current[2]
  }, [review])
  function back() {
    if (busy) return
    if (review !== null) {
      setError('')
      setReview(null)
    } else close()
  }
  async function submit() {
    if (blocked || busy) return
    setBusy(true)
    setError('')
    try {
      if (review === null) {
        const node = edit.current
        caret.current = [node.selectionStart, node.selectionEnd, node.scrollTop]
        const actual = await call({ op: 'diff', yaml: draft })
        setReview(actual)
      } else {
        const result = await call({ op: 'apply', yaml: draft })
        close()
        notify(result.trim() || 'Applied')
        refresh()
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet
      title={review === null ? 'Edit manifest' : 'Review cluster changes'}
      close={back}
      locked={busy}
      wide
    >
      <small>
        {scope.context} / {scope.namespace || 'Cluster'} / {scope.name}
      </small>
      {review === null ? (
        <textarea
          aria-label="Manifest draft"
          spellCheck="false"
          ref={edit}
          readOnly={busy}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      ) : (
        <div className="ki-review">
          <Source text={review} diff />
        </div>
      )}
      <div className="ki-bar">
        <button disabled={busy} onClick={back}>
          {review === null ? 'Cancel' : 'Back to edit'}
        </button>
        <span className="grow" />
        <Permit reason={blocked}>
          <button
            disabled={
              busy || !draft.trim() || draft === initial || review === ''
            }
            className="primary"
            onClick={submit}
          >
            {busy ? <LoaderCircle size={16} /> : null}
            {review === null ? 'Review diff' : 'Apply changes'}
          </button>
        </Permit>
      </div>
      {error && (
        <div className="ki-error" role="alert">
          <span className="grow">{error}</span>
          <Action icon={X} onClick={() => setError('')} label="Dismiss error" />
        </div>
      )}
    </Sheet>
  )
}

function Manifest(props) {
  const { tab, call, notify, ask, obj, refresh, scope } = props
  const editable = tab === 'YAML'
  const [draft, setDraft] = useState(null)
  const check = inspectorChecks(tab, scope, obj)
  const read = useRead(
    () => call({ op: editable ? 'yaml' : 'describe' }),
    tab,
    notify,
    0,
    usePermission(check),
  )
  const text = read.data || ''
  return (
    <>
      <div className="ki-bar">
        {editable && (
          <Permit
            checks={[
              check,
              need('patch', scope.kind, scope.namespace, scope.name),
            ]}
          >
            <button
              className="primary"
              disabled={!text}
              onClick={() => setDraft(text)}
            >
              <FilePenLine size={15} />
              Edit
            </button>
          </Permit>
        )}
        <span className="grow" />
        {standardTools(
          read,
          text,
          obj.metadata.name + (editable ? '.yaml' : '.txt'),
          notify,
          ask,
        )}
      </div>
      <Surface read={read}>
        {editable ? <Source text={text} /> : <pre>{text}</pre>}
      </Surface>
      {draft !== null && (
        <Edit
          {...props}
          initial={draft}
          close={() => setDraft(null)}
          refresh={() => {
            read.reload()
            refresh()
          }}
        />
      )}
    </>
  )
}

function Events({ call, notify, ask, obj, scope, pods = [], visit }) {
  const { uid, namespace } = obj.metadata
  const subjects = new Map([[uid, obj.metadata.name]])
  if (namespace && obj.kind !== 'Pod') {
    for (const { metadata: m } of pods) {
      if (m.uid && m.namespace === namespace) subjects.set(m.uid, m.name)
    }
  }
  const related = subjects.size > 1
  const subject = (e) => subjects.get(e.involvedObject?.uid ?? e.regarding?.uid)
  const read = useRead(
    () =>
      call(
        related
          ? { op: 'events', name: '', uid: '', namespace }
          : { op: 'events', uid },
      ),
    uid + ':' + related,
    notify,
    10000,
    usePermission(inspectorChecks('Events', scope, obj)),
  )
  const [query, setQuery] = useState(visit?.query || '')
  useEffect(() => {
    if (visit) visit.query = query
  }, [visit, query])
  const rows = (read.data || [])
    .filter((e) => !related || subject(e))
    .map((e) => ({
      key: e.metadata.uid,
      resource: related ? subject(e) : '',
      stamp:
        e.series?.lastObservedTime ||
        e.lastTimestamp ||
        e.eventTime ||
        e.metadata.creationTimestamp,
      reason: e.reason,
      type: e.type,
      count: e.series?.count || e.count || 1,
      text: e.message || e.note,
      source: e.reportingController || e.source?.component,
    }))
    .filter((e) =>
      Object.values(e).join(' ').toLowerCase().includes(query.toLowerCase()),
    )
  return (
    <>
      <div className="ki-bar">
        <label className="ki-query">
          <Search size={14} />
          <input
            type="search"
            aria-label="Filter events"
            placeholder="Filter events"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        {standardTools(
          read,
          rows
            .map((e) =>
              [e.stamp, e.type, e.resource, e.reason, e.text]
                .filter(Boolean)
                .join(' '),
            )
            .join('\n'),
          obj.metadata.name + '-events.txt',
          notify,
          ask,
        )}
      </div>
      <Surface read={read}>
        {rows.length ? (
          rows.map((e) => {
            const warning = e.type === 'Warning',
              Icon = warning ? AlertTriangle : CheckCircle2
            return (
              <article className="ki-event" key={e.key}>
                <Icon
                  size={16}
                  color={warning ? 'var(--gold)' : 'var(--green)'}
                  aria-label={e.type}
                />
                <div>
                  <strong>{e.reason}</strong>
                  {e.count > 1 && <small> × {e.count}</small>}
                  <div>{e.text}</div>
                  <small>
                    {new Date(e.stamp).toLocaleString()}
                    {e.resource && ' · ' + e.resource}
                    {e.source && ' · ' + e.source}
                  </small>
                </div>
              </article>
            )
          })
        ) : (
          <div className="ki-empty">
            {query
              ? 'No matching events'
              : 'No events returned for this resource'}
          </div>
        )}
      </Surface>
    </>
  )
}

const revisionOf = (rs) =>
  String(rs.metadata.annotations?.['deployment.kubernetes.io/revision'] || '')
function template(rs) {
  if (!rs) return ''
  const t = structuredClone(rs.spec.template)
  if (t.metadata?.labels) delete t.metadata.labels['pod-template-hash']
  return stringify(t, { lineWidth: 0, sortMapEntries: true })
}
export function revisionDiff(versions) {
  const [current, previous] = versions
    .filter(revisionOf)
    .sort((a, b) => Number(revisionOf(b)) - Number(revisionOf(a)))
  return previous ? diffText(template(previous), template(current)) : ''
}
function Revisions({ call, notify, ask, obj, scope, refresh, publish, visit }) {
  const check = inspectorChecks('Revisions', scope, obj)
  const blocked = usePermission([
    check,
    need('get', 'deployments.apps', scope.namespace, scope.name),
    need('patch', 'deployments.apps', scope.namespace, scope.name),
  ])
  const read = useRead(
    () => call({ op: 'revisions', uid: obj.metadata.uid }),
    obj.metadata.uid,
    notify,
    0,
    usePermission(check),
  )
  const [left, setLeft] = useState(visit?.left || ''),
    [right, setRight] = useState(visit?.right || '')
  const [rollback, setRollback] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const versions = (read.data || []).filter(revisionOf)
  const pick = (id, pos) =>
    versions.find((v) => revisionOf(v) === id) || versions[pos]
  const a = pick(left, 1),
    b = pick(right, 0)
  useEffect(() => {
    if (visit) Object.assign(visit, { left, right })
    if (a && b)
      publish?.({
        tab: 'Revisions',
        revision: revisionOf(b),
        range: revisionOf(a) + ' → ' + revisionOf(b),
      })
  }, [left, right, visit, publish, a, b])
  const changes = useMemo(
    () => (a && b ? diffText(template(a), template(b)) : ''),
    [a, b],
  )
  const selector = (label, item, change) => (
    <select
      aria-label={label}
      disabled={!item}
      value={item ? revisionOf(item) : ''}
      onChange={(e) => change(e.target.value)}
    >
      {versions.map((v) => (
        <option key={v.metadata.uid} value={revisionOf(v)}>
          Revision {revisionOf(v)}
        </option>
      ))}
    </select>
  )
  async function undo() {
    if (busy || blocked) return
    setBusy(true)
    try {
      const result = await call({
        op: 'rollback',
        revision: rollback,
        uid: obj.metadata.uid,
      })
      setRollback('')
      notify(result.trim() || 'Rollback requested')
      setLeft('')
      setRight('')
      read.reload()
      refresh()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const current =
    obj.metadata.annotations?.['deployment.kubernetes.io/revision'] ||
    (versions[0] && revisionOf(versions[0]))
  return (
    <>
      <div className="ki-bar">
        {selector('From revision', a, setLeft)}
        <ArrowRight size={14} />
        {selector('To revision', b, setRight)}
        <span className="grow" />
        <Refresh read={read} />
        <Action
          icon={Sparkles}
          label="Ask agent about revisions"
          disabled={!changes}
          onClick={() =>
            ask(
              'Revision ' +
                revisionOf(a) +
                ' → ' +
                revisionOf(b) +
                '\n' +
                changes,
            )
          }
        />
      </div>
      <Surface read={read}>
        {a && b ? (
          <Source text={changes} diff />
        ) : (
          <div className="ki-empty">
            Two saved ReplicaSets are needed to compare revisions.
          </div>
        )}
      </Surface>
      <div className="ki-bar">
        <History size={15} />
        <small className="grow">Live revision {current || 'unknown'}</small>
        <Permit reason={blocked}>
          <button
            disabled={!a || revisionOf(a) === current}
            onClick={() => {
              setError('')
              setRollback(revisionOf(a))
            }}
          >
            <RotateCcw size={15} />
            Roll back{a ? ' to ' + revisionOf(a) : ''}
          </button>
        </Permit>
      </div>
      {rollback && (
        <Sheet
          title={'Roll back to revision ' + rollback + '?'}
          close={() => setRollback('')}
          locked={busy}
        >
          <p>
            Replace the pod template for{' '}
            <b>
              {obj.metadata.namespace}/{obj.metadata.name}
            </b>{' '}
            with revision {rollback}. Kubernetes starts a new rollout.
          </p>
          <div className="ki-bar">
            <button disabled={busy} onClick={() => setRollback('')}>
              Cancel
            </button>
            <span className="grow" />
            <Permit reason={blocked}>
              <button className="primary" disabled={busy} onClick={undo}>
                Roll back
              </button>
            </Permit>
          </div>
          {error && (
            <div role="alert" className="ki-error">
              {error}
              <Action icon={X} label="Dismiss" onClick={() => setError('')} />
            </div>
          )}
        </Sheet>
      )}
    </>
  )
}

export default function Inspector(props) {
  const { tab, obj } = props
  const View = { Logs, Events, Revisions }[tab] || Manifest
  return (
    <section className="ki-root" aria-label={tab} key={tab + obj.metadata.uid}>
      <View {...props} />
    </section>
  )
}
