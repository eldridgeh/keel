import ResourceNav from './ResourceNav.jsx'
import Workspace, { ViewIcon, viewLabel } from './Workspace.jsx'
import React, {
  useState,
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useMemo,
} from 'react'
import { createPortal } from 'react-dom'
import Wave from './Wave.jsx'
import useResources, { subscribe, merge } from './useResources.js'
import { createRoot } from 'react-dom/client'
import {
  ArrowLeft,
  Boxes,
  Check,
  ChevronDown,
  CircleAlert,
  Ellipsis,
  FolderKey,
  Layers,
  Menu,
  Moon,
  PanelLeft,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Sun,
  X,
  Clock,
  Pause,
  Server,
  Box,
} from 'lucide-react'
import './theme.css'
import Overview from './Overview.jsx'
import Inspector, { inspectorChecks } from './Inspector.jsx'
import Dialogs, { Icon, actionChecks } from './Dialogs.jsx'
import { views, resourceViews } from './features.js'
import {
  PermissionsProvider,
  Permit,
  usePermissions,
  need,
  checking,
} from './Permissions.jsx'
import { permissionStore } from './permissionStore.js'
import { run, reviewBatch } from './bridge.js'
import { basics, health, identity, related, servicesFor } from './model.js'

const initial = {
  config: '',
  context: '',
  namespace: '',
  kind: 'deployments.apps',
  name: '',
  ns: '',
  tab: 'Overview',
  pod: '',
  filter: '',
  attention: false,
  podView: null,
}
const empty = { pods: [], services: [] }
const uid = (s) =>
  JSON.stringify([s.binding, s.config, s.context, s.kind, s.namespace])
const nameOf = (o) => o.metadata.name
const errorText = (e) => String(e?.message || e)
const darkDefault = () =>
  document.documentElement.classList.contains('light') ? 'light' : 'dark'
function Mark() {
  return (
    <svg viewBox="0 0 28 30" width="27" height="29" aria-hidden="true">
      <path fill="#80c5ff" d="M2 21 16 1v20z" />
      <path fill="#5081f6" d="M18 8v13h9z" />
      <path fill="#7ea5ff" d="M1 23h26l-6 5H6z" />
    </svg>
  )
}
function Toast({ item, clear }) {
  const el = useRef()
  useLayoutEffect(() => {
    const n = el.current
    n.showPopover?.()
    return () => n.hidePopover?.()
  }, [])
  useEffect(() => {
    const timer = setTimeout(clear, item.error ? 14000 : 3800)
    return () => clearTimeout(timer)
  }, [])
  return (
    <div
      ref={el}
      role={item.error ? 'alert' : 'status'}
      popover="manual"
      className={'row toast ' + (item.error ? 'red' : 'green')}
    >
      {item.error ? <CircleAlert size={18} /> : <Check size={17} />}
      <span className="grow">{item.text}</span>
      <Icon icon={X} label="Dismiss" onClick={clear} />
    </div>
  )
}
function Notice(props) {
  const [host, attach] = useState(null)
  useLayoutEffect(() => {
    const sync = () =>
      attach(
        [...document.querySelectorAll('dialog[open]:not([inert])')].at(-1) ||
          document.body,
      )
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['open', 'inert'],
    })
    return () => observer.disconnect()
  }, [])
  return host && createPortal(<Toast {...props} />, host)
}
function App({ selection, move }) {
  const [nav, setNav] = useState(initial),
    [contexts, setContexts] = useState([]),
    [resources, setResources] = useState(basics),
    [namespaces, setNamespaces] = useState([])
  const [theme, setTheme] = useState(darkDefault),
    [connected, setConnected] = useState(false),
    [starting, start] = useState(true)
  const [modal, show] = useState(null),
    [toast, setToast] = useState(null),
    [drawer, toggle] = useState(false),
    [hidden, collapse] = useState(false)
  const [version, reload] = useState(0),
    [links, link] = useState(empty),
    [auto, watch] = useState(true)
  const podState = useRef(null),
    history = useRef([]),
    area = useRef(),
    side = useRef(),
    search = useRef(),
    restore = useRef(),
    saving = useRef(Promise.resolve()),
    lastSave = useRef(null)
  const refresh = useCallback(() => reload((v) => v + 1), [])
  const notify = useCallback(
    (msg, error = false) =>
      setToast({ text: errorText(msg), error, id: performance.now() }),
    [],
  )
  const close = useCallback(() => show(null), [])
  const { binding, config, context, kind, namespace, attention, filter, tab } =
    nav
  const [expired, expire] = useState(false)
  useEffect(() => {
    const changed = (e) => {
      if (e.detail !== binding || expired) return
      expire(true)
      notify(
        'Kubeconfig changed. Open Kubeconfig and select Load contexts to reconnect.',
        true,
      )
    }
    window.addEventListener('keel:configChanged', changed)
    return () => window.removeEventListener('keel:configChanged', changed)
  }, [binding, expired, notify])
  const type =
    resources.find((x) => x.resource === kind) ||
    basics.find((x) => x.resource === kind)
  const [helmDriver, setDriver] = useState('secret')
  const [batchReviews, setBatchReviews] = useState(false)
  const [reviewVersion, recheck] = useState(0)
  const review = () => {
    recheck((v) => v + 1)
    refresh()
  }
  const access = useMemo(() => {
    const check = (a) => {
      if (expired || !connected) throw Error('Reconnect kubeconfig')
      return run({ binding, config, context, ...a })
    }
    return permissionStore(batchReviews ? reviewBatch(check) : check)
  }, [
    binding,
    config,
    context,
    expired,
    connected,
    reviewVersion,
    batchReviews,
  ])
  const listScope = type?.namespaced === false ? '' : namespace
  const [listBlocked, watchBlocked, namespaceBlocked] = usePermissions(
    connected && !expired
      ? [
          need('list', kind, listScope),
          auto && need('watch', kind, listScope),
          need('list', 'namespaces'),
        ]
      : [],
    access,
  )
  const key = uid(nav)
  const { list, busy, more, loadMore, polling, visible } = useResources({
    key,
    connected: connected && !expired,
    listBlocked,
    watchBlocked,
    holdDenied: !!modal && !!listBlocked,
    binding,
    config,
    context,
    kind,
    type,
    namespace,
    version,
    enabled: auto && !modal,
    notify,
    refresh,
    restore,
  })
  useLayoutEffect(() => {
    access.setActive(visible)
  }, [access, visible])
  const items = key === list.key ? list.items : []
  const filtered = useMemo(
    () =>
      items.filter(
        (o) =>
          (!attention || ['red', 'gold'].includes(health(o)[0])) &&
          [o.metadata.name, o.metadata.namespace]
            .join(' ')
            .toLowerCase()
            .includes(filter.toLowerCase()),
      ),
    [items, attention, filter],
  )
  const obj = nav.name
    ? items.find(
        (o) =>
          nameOf(o) === nav.name &&
          (!nav.ns || o.metadata.namespace === nav.ns),
      )
    : items[0]
  const name = obj?.metadata.name || '',
    ns = obj?.metadata.namespace || ''
  const targetKey = key + ':' + (obj ? identity(obj) : '')
  const scope = useMemo(
    () => ({
      binding,
      config,
      context,
      kind,
      name,
      namespace: obj ? ns : namespace,
    }),
    [binding, config, context, kind, name, ns, namespace, !!obj],
  )
  const call = useCallback(
    async (a) => {
      if (a.op === 'send') await saving.current
      return run({ ...scope, ...a })
    },
    [scope],
  )
  const [podBlock, serviceBlock, feedBlock] = usePermissions(
    obj
      ? [
          (obj.kind === 'Node' || !!obj.spec?.selector) &&
            obj.kind !== 'Pod' &&
            need('list', 'pods', ns),
          !['Node', 'Service'].includes(obj.kind) &&
            (obj.kind === 'Pod' || !!obj.spec?.selector) &&
            need('list', 'services', ns),
          auto &&
            obj.kind !== 'Pod' &&
            (obj.kind === 'Node' || !!obj.spec?.selector) &&
            need('watch', 'pods', ns),
        ]
      : [],
    access,
  )
  // A status update doesn't change a selector. Keep the live Pod feed in
  // place and refresh the snapshot on a new LIST, selector, scope or grant.
  const relationKey = JSON.stringify([
    obj?.kind,
    obj?.spec?.selector,
    obj?.kind === 'Pod' ? obj.metadata.labels : null,
  ])
  const currentObject = useRef(obj)
  currentObject.current = obj
  const { pods, services } = useMemo(() => {
    if (links.key !== targetKey || links.relationKey !== relationKey)
      return empty
    if (obj?.kind === 'Pod')
      return {
        pods: [obj],
        services: servicesFor([obj], links.candidates || []),
      }
    return links
  }, [links, targetKey, relationKey, obj])
  const [tone, reason] = obj ? health(obj) : ['mut', '']
  const rev = obj?.metadata.annotations?.['deployment.kubernetes.io/revision']
  const linked =
    !!obj && (['Pod', 'Node'].includes(obj.kind) || !!obj.spec?.selector)
  const linking =
    linked && (links.key !== targetKey || links.relationKey !== relationKey)
  const tabs = [
    'Overview',
    ...(linked || tab === 'Logs' ? ['Logs'] : []),
    'Events',
    'YAML',
    ...(obj?.kind === 'Deployment' ? ['Revisions'] : []),
    'Describe',
  ]
  const reports = useRef(new WeakMap())
  const [, report] = React.useReducer((n) => n + 1, 0)
  const pageSource = useMemo(() => ({}), [targetKey, tab])
  const publishFor = useCallback((origin, value) => {
    if (JSON.stringify(reports.current.get(origin)) === JSON.stringify(value))
      return
    reports.current.set(origin, value)
    report()
  }, [])
  const publish = useCallback(
    (value) => publishFor(pageSource, value),
    [pageSource, publishFor],
  )
  const ask = useCallback(
    (evidence, detail) =>
      show({
        focus: { ...reports.current.get(pageSource), ...detail },
        mode: 'agents',
        evidence: typeof evidence === 'string' ? evidence.slice(0, 3600) : '',
      }),
    [pageSource],
  )
  const tools = (mode) => () =>
    show({ mode, global: ['overview', 'monitoring'].includes(mode) })
  const stack = []
  for (let current = modal; current; current = current.parent)
    stack.unshift(current)
  const activePanel = stack.findLast((entry) => views[entry.mode])
  const focus = modal?.focus || reports.current.get(activePanel || pageSource)
  const focusKey = JSON.stringify(focus)
  const view = activePanel ? views[activePanel.mode][0] : tab
  const viewNamespace = ['overview', 'setup'].includes(activePanel?.mode)
    ? ''
    : activePanel?.global
      ? namespace
      : scope.namespace
  const contextual = resourceViews(obj, kind)
  const shortcuts =
    contextual[0] === 'timeline'
      ? contextual
          .filter((m) => !['network', 'storage'].includes(m))
          .slice(0, 2)
      : contextual.slice(0, 1)
  useLayoutEffect(() => {
    document.body.dataset.theme = theme
  }, [theme])
  useEffect(() => {
    const sub = globalThis.orca?.on?.('theme', (x) => setTheme(x.colorScheme))
    return () => sub?.dispose()
  }, [])
  const connect = useCallback(
    async (path, saved = {}, text) => {
      const result = text
        ? await run({ op: 'importConfig', text })
        : await run({ op: 'contexts', config: path, binding: saved.binding })
      if (text) path = result.config
      if (!result.contexts?.length)
        throw Error(
          'No contexts found. Choose a kubeconfig with at least one context.',
        )
      const chosen =
        result.contexts.find((x) => x.name === saved.context) ||
        result.contexts.find((x) => x.name === result.current) ||
        result.contexts[0]
      expire(false)
      setBatchReviews(!!result.batchReviews)
      setDriver(result.helmDriver || 'secret')
      recheck((v) => v + 1)
      setContexts(result.contexts)
      history.current = []
      setNav({
        ...initial,
        ...(chosen.name === saved.context ? saved : {}),
        binding: result.binding,
        config: path,
        context: chosen.name,
        namespace:
          chosen.name === saved.context
            ? (saved.namespace ?? chosen.namespace)
            : chosen.namespace,
      })
      setConnected(true)
      setToast(null)
      refresh()
      if (text) return 'Imported to ' + path
    },
    [refresh],
  )
  useEffect(() => {
    async function init() {
      try {
        const s = selection?.nav || (await run({ op: 'settings' }))
        if (s.theme) setTheme(s.theme)
        setNav((n) => ({ ...n, config: s.config || '' }))
        await connect(s.config || '', s)
        if (selection) {
          restore.current = selection
          history.current = selection.history
          podState.current = s.podView
          watch(selection.auto)
          collapse(selection.hidden)
        }
      } catch (e) {
        notify(e, true)
      } finally {
        start(false)
      }
    }
    init()
  }, [connect, notify, selection])
  useEffect(() => {
    if (!connected) return
    let alive = true
    setNamespaces([])
    if (!expired && !namespaceBlocked)
      run({ op: 'namespaces', binding, config, context })
        .then((rows) => {
          if (alive) setNamespaces(rows.sort())
        })
        .catch((e) => {
          if (alive) notify(e, true)
        })
    return () => {
      alive = false
    }
  }, [connected, binding, config, context, namespaceBlocked, notify, expired])
  useEffect(() => {
    if (!connected || expired) return
    let alive = true
    setResources(basics)
    run({ op: 'resources', binding, config, context })
      .then((rows) => {
        if (!alive) return
        const map = new Map([...basics, ...rows].map((x) => [x.resource, x]))
        setResources([...map.values()])
      })
      .catch((e) => {
        if (alive) notify(e, true)
      })
    return () => {
      alive = false
    }
  }, [connected, binding, config, context, expired, notify])
  const hasMore = list.key === key && !!list.cursor && !list.error
  useEffect(() => {
    if (expired || !hasMore || busy || more || modal) return
    if ((nav.name && !obj) || !items.length) return loadMore()
    if ((filter || attention) && filtered.length < 50) {
      const timer = setTimeout(loadMore, 130)
      return () => clearTimeout(timer)
    }
  }, [
    expired,
    hasMore,
    more,
    busy,
    modal,
    nav.name,
    obj,
    items,
    filter,
    attention,
    filtered.length,
    loadMore,
  ])
  useEffect(() => {
    if (!obj || nav.name) return
    setNav((current) =>
      current.name || uid(current) !== key
        ? current
        : { ...current, name: nameOf(obj), ns: obj.metadata.namespace || '' },
    )
  }, [obj, key, nav.name])
  useLayoutEffect(() => {
    side.current?.scrollTo({ top: 0 })
  }, [filter, attention, key])
  useEffect(() => {
    const obj = currentObject.current
    if (!obj || expired || podBlock === checking || serviceBlock === checking)
      return
    let live = true
    related(obj, (a) =>
      (a.kind === 'pods' && podBlock) || (a.kind === 'services' && serviceBlock)
        ? Promise.resolve([])
        : call(a),
    )
      .then((result) => {
        if (live) link({ ...result, key: targetKey, relationKey })
      })
      .catch((e) => {
        if (live) {
          link({ ...empty, key: targetKey, relationKey })
          notify(e, true)
        }
      })
    return () => {
      live = false
    }
  }, [
    targetKey,
    relationKey,
    list.state,
    call,
    notify,
    podBlock,
    serviceBlock,
    expired,
  ])
  useEffect(() => {
    const feed = links.feed
    if (
      expired ||
      !auto ||
      !visible ||
      modal ||
      feedBlock ||
      !feed ||
      links.key !== targetKey ||
      links.relationKey !== relationKey
    )
      return
    const state = { ...feed, args: { ...scope, ...feed.args } }
    let timer
    const stop = subscribe(
      state,
      (events) =>
        link((old) => {
          if (old.feed !== feed) return old
          const pods = merge({ items: old.pods }, events).items
          return { ...old, pods, services: servicesFor(pods, old.candidates) }
        }),
      refresh,
      () => {
        timer = setTimeout(refresh, 15000)
      },
    )
    return () => {
      feed.rv = state.rv
      clearTimeout(timer)
      stop()
    }
  }, [
    expired,
    auto,
    visible,
    modal,
    links.feed,
    relationKey,
    targetKey,
    scope,
    refresh,
    feedBlock,
  ])
  const outstanding = key !== list.key || (!obj && hasMore)
  const stale = expired || (key === list.key && !!list.error)
  useEffect(() => {
    if (!connected || expired) return
    const save = () =>
      run({
        op: 'save',
        binding,
        focus,
        loading: outstanding,
        stale,
        view,
        viewNamespace,
        uid: obj?.metadata.uid || '',
        config,
        context,
        namespace,
        kind,
        name,
        ns,
        theme,
      }).catch((e) => notify(e, true))
    // Keep at most the write in progress and the newest selection.
    lastSave.current = save
    saving.current = saving.current.then(() =>
      lastSave.current === save ? save() : undefined,
    )
  }, [
    expired,
    focusKey,
    outstanding,
    stale,
    key,
    name,
    ns,
    theme,
    connected,
    list.error,
    targetKey,
    view,
    viewNamespace,
  ])
  function travel(changes, remember = true, returnModal = null) {
    if (remember) {
      history.current.push({
        modal: returnModal,
        count: items.length,
        nav: { ...nav, name, ns, podView: podState.current },
        top: area.current?.scrollTop || 0,
        side: side.current?.scrollTop || 0,
      })
      if (history.current.length > 50) history.current.shift()
    }
    podState.current = null
    setNav((n) => ({
      ...n,
      podView: null,
      visit: {},
      tab: 'Overview',
      pod: '',
      ...changes,
    }))
    toggle(false)
  }
  function back() {
    const last = history.current.pop()
    if (!last) return
    restore.current = last
    podState.current = last.nav.podView
    setNav(last.nav)
    toggle(false)
  }
  useLayoutEffect(() => {
    if (!area.current || key !== list.key || outstanding) return
    if (restore.current && obj && tab === 'Overview' && links.key !== targetKey)
      return
    area.current.scrollTop = restore.current?.top || 0
    if (restore.current) {
      side.current.scrollTop = restore.current.side
      if (restore.current.modal) show(restore.current.modal)
      restore.current = null
    }
  }, [targetKey, tab, list.key, links.key, outstanding, nav.tab])
  const go = (tab, pod = '') => travel({ name, ns, tab, pod })
  const openResource = (value, resourceName, resourceNs) => {
    const o =
      typeof value === 'string'
        ? {
            kind: value,
            metadata: { name: resourceName, namespace: resourceNs },
          }
        : value
    const row =
      resources.find((r) => r.resource === o.kind) ||
      resources.find(
        (r) => r.kind === o.kind && r.apiVersion === o.apiVersion,
      ) ||
      resources.find(
        (r) => r.kind === o.kind || r.resource.split('.')[0] === o.kind,
      )
    if (!row) return notify('This resource kind is unavailable.', true)
    close()
    travel(
      {
        namespace: o.metadata.namespace || namespace,
        kind: row.resource,
        name: nameOf(o),
        ns: o.metadata.namespace || '',
        filter: '',
        attention: false,
      },
      true,
      modal,
    )
  }
  const choose = (x) => {
    reset({ kind: x.resource })
    close()
    if (matchMedia('(max-width:760px)').matches) toggle(true)
  }
  const reset = (change) =>
    travel({ name: '', ns: '', filter: '', attention: false, ...change })
  const setNamespace = (namespace) => reset({ namespace })
  useEffect(() => {
    function keydown(e) {
      if (document.querySelector('dialog[open]')) return
      if (e.key === 'Escape') toggle(false)
      if (e.key === 'ArrowLeft' && e.altKey) {
        e.preventDefault()
        back()
      }
      if (
        (e.key === '/' &&
          !['TEXTAREA', 'INPUT', 'SELECT'].includes(e.target.tagName)) ||
        ((e.metaKey || e.ctrlKey) && e.key === 'k')
      ) {
        e.preventDefault()
        collapse(false)
        toggle(true)
        requestAnimationFrame(() => search.current?.focus())
      }
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [])
  const shared = {
    obj,
    scope,
    pods,
    services,
    call,
    notify,
    go,
    openResource,
    ask,
    focus,
    publish,
    publishFor,
    refresh,
  }
  const attentionCount = items.filter((o) =>
    ['red', 'gold'].includes(health(o)[0]),
  ).length
  const ready = key === list.key
  const pending = outstanding || busy
  return (
    <PermissionsProvider store={access} helmDriver={helmDriver}>
      <div className="frame">
        <header className="row bar">
          <div className="row brand">
            <Mark />
            <span>Keel</span>
          </div>
          {connected && (
            <>
              <select
                className="context"
                value={context}
                onChange={(e) => {
                  const c = contexts.find((c) => c.name === e.target.value)
                  reset({ context: c.name, namespace: c.namespace })
                }}
                title={context}
                aria-label="Cluster context"
              >
                {contexts.map((c) => (
                  <option key={c.name}>{c.name}</option>
                ))}
              </select>
              <select
                className="namespace"
                value={namespace}
                onChange={(e) =>
                  e.target.value === ':other'
                    ? show({ mode: 'namespace' })
                    : setNamespace(e.target.value)
                }
                title={namespace || 'All namespaces'}
                aria-label="Namespace"
              >
                <option value="">All namespaces</option>
                {[...new Set([namespace, ...namespaces])]
                  .filter(Boolean)
                  .map((n) => (
                    <option key={n}>{n}</option>
                  ))}
                <option value=":other">Enter name…</option>
              </select>
            </>
          )}
          <div className="grow" />
          {connected &&
            ['overview', 'monitoring'].map((id) => {
              const [label, Glyph] = views[id]
              return (
                <Permit key={id} checks={actionChecks(id, scope, obj, pods)}>
                  <button
                    className="bare clusterShortcut"
                    title={label}
                    aria-label={label}
                    onClick={tools(id)}
                  >
                    <Glyph size={17} />
                    <span>{id === 'overview' ? 'Cluster' : label}</span>
                  </button>
                </Permit>
              )
            })}
          <Icon
            label="Kubeconfig"
            icon={FolderKey}
            styleName="wide"
            onClick={tools('config')}
          />
          {connected && (
            <>
              <button className="bare wide" onClick={tools('helm')}>
                <Layers size={16} />
                Helm
              </button>
              <Icon
                icon={Plus}
                label="Apply a manifest"
                styleName="wide"
                onClick={tools('create')}
              />
            </>
          )}
          <Icon
            icon={theme === 'light' ? Moon : Sun}
            label="Change theme"
            styleName="normal"
            onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}
          />
          <Icon
            icon={Settings2}
            label="Cluster tools"
            onClick={tools('tools')}
          />
          <Icon
            icon={ViewIcon}
            label={viewLabel}
            disabled={starting || expired}
            onClick={async () => {
              try {
                await saving.current
                await move({
                  nav: {
                    ...nav,
                    name,
                    ns,
                    theme,
                    podView: podState.current ?? nav.podView,
                  },
                  history: history.current.map(({ modal, ...entry }) => entry),
                  auto,
                  hidden,
                  count: items.length,
                  top: area.current?.scrollTop || 0,
                  side: side.current?.scrollTop || 0,
                })
              } catch (e) {
                notify(e, true)
              }
            }}
          />
        </header>
        {connected ? (
          <div
            className={
              'layout ' + (drawer ? 'open ' : '') + (hidden ? 'hidden' : '')
            }
          >
            <aside>
              <div className="row">
                <h2 className="grow">Resources</h2>
                <Icon
                  icon={PanelLeft}
                  label="Collapse resources"
                  styleName="desktop"
                  onClick={() => collapse(true)}
                />
                <Icon
                  icon={X}
                  label="Close resources"
                  styleName="mobile"
                  onClick={() => toggle(false)}
                />
              </div>
              <button
                className="kind row"
                onClick={tools('kinds')}
                title={kind}
                aria-label="Select resource kind"
              >
                <Boxes size={17} />
                <span className="grow">{kind.split('.')[0]}</span>
                <ChevronDown size={15} />
              </button>
              <label className="find row">
                <Search size={16} />
                <input
                  ref={search}
                  aria-label="Filter resources"
                  placeholder="Find a resource…"
                  value={filter}
                  onChange={(e) => setNav({ ...nav, filter: e.target.value })}
                />
                {filter ? (
                  <Icon
                    label="Clear search"
                    icon={X}
                    onClick={() => setNav({ ...nav, filter: '' })}
                  />
                ) : (
                  <kbd>/</kbd>
                )}
              </label>
              <div>
                <button
                  className={'item ' + (!attention ? 'chosen' : '')}
                  onClick={() => setNav({ ...nav, attention: false })}
                >
                  <Box size={16} />
                  <span className="grow">All resources</span>
                  <small>
                    {items.length}
                    {hasMore ? '+' : ''}
                  </small>
                </button>
                <button
                  className={'item ' + (attention ? 'chosen' : '')}
                  onClick={() => setNav({ ...nav, attention: true })}
                >
                  <CircleAlert
                    size={16}
                    className={attentionCount ? 'red' : ''}
                  />
                  <span className="grow">Needs attention</span>
                  <small>
                    {attentionCount}
                    {hasMore ? '+' : ''}
                  </small>
                </button>
              </div>
              <div className="row cap">
                <span className="grow">{type?.kind || kind}</span>
                <span>Status</span>
              </div>
              <div
                className="list grow"
                ref={side}
                onScroll={(e) => {
                  const el = e.currentTarget
                  if (
                    hasMore &&
                    !busy &&
                    el.scrollTop + el.clientHeight >= el.scrollHeight - 260
                  )
                    loadMore()
                }}
              >
                {filtered.map((o) => {
                  const [c, r] = health(o)
                  return (
                    <button
                      key={identity(o)}
                      aria-current={obj === o ? 'true' : undefined}
                      title={nameOf(o)}
                      className={'item entry ' + (obj === o ? 'current' : '')}
                      onClick={() =>
                        travel({
                          name: nameOf(o),
                          ns: o.metadata.namespace || '',
                        })
                      }
                    >
                      <i className={'dot ' + c} />
                      <span className="grow">
                        {nameOf(o)}
                        {!namespace && <small>{o.metadata.namespace}</small>}
                      </span>
                      <small className={c}>{r.replace(' ready', '')}</small>
                    </button>
                  )
                })}
                {!filtered.length &&
                  (pending || hasMore ? (
                    <Wave compact label="Reading resources" />
                  ) : (
                    <div className="empty">
                      {list.error ? 'List unavailable' : 'No matches'}
                    </div>
                  ))}
                {!!filtered.length && hasMore && (
                  <button
                    className="item"
                    disabled={busy || more}
                    onClick={loadMore}
                  >
                    {more ? 'Loading…' : 'Load more'}
                  </button>
                )}
                {list.error && ready && (
                  <button className="item" disabled={busy} onClick={review}>
                    Retry list
                  </button>
                )}
              </div>
            </aside>
            <main>
              <div className="row title">
                <Icon
                  label="Browse resources"
                  icon={Menu}
                  styleName={hidden ? '' : 'mobile'}
                  onClick={() => {
                    toggle(matchMedia('(max-width:760px)').matches)
                    collapse(false)
                  }}
                />
                <Icon
                  label="Back"
                  disabled={!history.current.length}
                  icon={ArrowLeft}
                  onClick={back}
                />
                <div className="grow">
                  <div className="crumb">
                    {obj?.kind || type?.kind || kind} <span>/</span>{' '}
                    {ns ||
                      (!type?.namespaced
                        ? 'Cluster'
                        : namespace || 'All namespaces')}
                  </div>
                  <h1 title={name}>
                    {name ||
                      (pending
                        ? 'Loading…'
                        : list.error
                          ? 'Unable to load'
                          : nav.name
                            ? 'Selection unavailable'
                            : 'No resources')}
                  </h1>
                  <div className="row status">
                    {reason && (
                      <span className={tone}>
                        <i className="dot" /> {reason}
                      </span>
                    )}
                    {rev && <span>Revision {rev}</span>}
                    {stale && ready && <span className="gold">Stale</span>}
                  </div>
                </div>
                {obj && (
                  <>
                    <button
                      className="primary ask"
                      aria-label="Ask an agent"
                      onClick={() => ask()}
                    >
                      <Sparkles size={17} />
                      <span>Ask agent</span>
                    </button>
                    <Icon
                      icon={Ellipsis}
                      label="Resource actions"
                      onClick={tools('actions')}
                    />
                  </>
                )}
              </div>
              <ResourceNav
                labels={[...tabs, ...shortcuts.map((mode) => views[mode][0])]}
                active={tab}
              >
                {tabs.map((x) => (
                  <Permit
                    key={x}
                    checks={inspectorChecks(x, scope, obj, pods)}
                    reason={
                      x === 'Logs' && !pods.length && obj?.kind !== 'Pod'
                        ? podBlock
                        : null
                    }
                  >
                    <button
                      disabled={
                        !obj ||
                        (x === 'Logs' && !pods.length && obj?.kind !== 'Pod')
                      }
                      aria-current={tab === x ? 'page' : undefined}
                      className={tab === x ? 'on' : ''}
                      onClick={() => {
                        if (tab !== x) go(x)
                      }}
                    >
                      {x}
                    </button>
                  </Permit>
                ))}
                {shortcuts.map((mode) => (
                  <Permit
                    key={mode}
                    checks={actionChecks(
                      mode,
                      scope,
                      obj,
                      pods,
                      resources,
                      namespace,
                    )}
                  >
                    <button className="quickView" onClick={tools(mode)}>
                      {views[mode][0]}
                    </button>
                  </Permit>
                ))}
              </ResourceNav>
              <div ref={area} className="content">
                {obj && linking && tab === 'Overview' ? (
                  <Wave label="Reading related resources" />
                ) : obj ? (
                  <div className="fade" key={targetKey + tab}>
                    {tab === 'Overview' ? (
                      <Overview
                        {...shared}
                        podView={nav.podView}
                        onPodView={(value) => {
                          podState.current = value
                        }}
                      />
                    ) : (
                      <Inspector
                        {...shared}
                        visit={nav.visit}
                        tab={tab}
                        initialPod={nav.pod}
                      />
                    )}
                  </div>
                ) : (
                  <div className="empty">
                    {pending ? (
                      <Wave label="Reading cluster" />
                    ) : list.error ? (
                      <div className="stack">
                        {list.denied && <span>{list.denied}</span>}
                        <button onClick={review}>Retry</button>
                      </div>
                    ) : nav.name ? (
                      <>
                        <span>{nav.name} is no longer in this list.</span>
                        <button onClick={() => reset({})}>
                          Return to resources
                        </button>
                      </>
                    ) : (
                      <button onClick={tools('create')}>
                        <Plus size={15} />
                        Apply a manifest
                      </button>
                    )}
                  </div>
                )}
              </div>
            </main>
          </div>
        ) : (
          <section className="landing">
            <Server size={36} />
            <h1>{starting ? 'Reading contexts…' : 'Connect to Kubernetes'}</h1>
            {!starting && (
              <>
                <p>Choose a kubeconfig on the host running Orca.</p>
                <button className="primary" onClick={tools('config')}>
                  <FolderKey size={16} />
                  Choose kubeconfig
                </button>
              </>
            )}
          </section>
        )}
        <footer className="row">
          <i
            className={
              'dot ' + (connected && ready && !stale ? 'green' : 'gold')
            }
          />
          <span>
            {expired
              ? 'Reconnect kubeconfig'
              : connected
                ? busy
                  ? 'Refreshing'
                  : list.error
                    ? 'Refresh failed'
                    : list.time
                      ? 'Updated ' + list.time.toLocaleTimeString()
                      : 'Connecting'
                : 'Keel for Kubernetes'}
          </span>
          <div className="grow" />
          {connected && (
            <>
              <button className="bare" onClick={tools('forward')}>
                Port forwards
              </button>
              <button
                className="bare"
                aria-label="Auto refresh"
                disabled={expired}
                aria-pressed={auto && !expired}
                onClick={() => watch(!auto)}
              >
                {auto ? <Pause size={14} /> : <Clock size={14} />}{' '}
                {auto
                  ? modal || expired
                    ? 'Paused'
                    : polling
                      ? 'Every 15s'
                      : 'Live'
                  : 'Manual'}
              </button>
              <Icon
                icon={RefreshCw}
                label={expired ? 'Reconnect' : 'Refresh'}
                disabled={busy && !expired}
                onClick={expired ? tools('config') : review}
              />
            </>
          )}
        </footer>
        {stack.map((entry, index) => (
          <Dialogs
            key={index + entry.mode}
            {...{
              ...shared,
              modal: entry,
              covered: entry !== modal,
              namespaces,
              version,
              show,
              close,
              connect,
              resources,
              choose,
              setNamespace,
              namespace,
            }}
          />
        ))}
        {toast && (
          <Notice item={toast} key={toast.id} clear={() => setToast(null)} />
        )}
      </div>
    </PermissionsProvider>
  )
}
createRoot(document.getElementById('root')).render(
  <Workspace App={App} Mark={Mark} />,
)
