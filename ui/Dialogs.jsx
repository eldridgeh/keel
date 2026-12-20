import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  X,
  Search,
  Send,
  Boxes,
  Copy,
  FolderOpen,
  Network,
} from 'lucide-react'
import { handoff, basics, health } from './model.js'

import Access from './Access.jsx'
import Fleet, { fleetRead } from './Fleet.jsx'
import Topology, { topologyRead } from './Topology.jsx'
import Telemetry from './Telemetry.jsx'
import Monitor from './Monitor.jsx'
import Objects, { objectRead } from './Objects.jsx'
import { views, resourceViews } from './features.js'
import Ops from './Ops.jsx'
import { Permit, need, usePermission, anyOf, checking } from './Permissions.jsx'
import { execChecks, forwardChecks } from './opsPermissions.js'
import { Edit, revisionDiff } from './Inspector.jsx'

export function actionChecks(
  mode,
  scope,
  obj,
  pods = [],
  resources,
  namespaceFallback,
) {
  const { kind, namespace, name } = scope
  const target = need('get', kind, namespace, name)
  switch (mode) {
    case 'scale':
      return need('patch', kind, namespace, name, 'scale')
    case 'restart':
      return need('patch', kind, namespace, name)
    case 'delete':
      return need('delete', kind, namespace, name)
    case 'runJob':
      return [target, need('create', 'jobs.batch', namespace)]
    case 'pod':
      return anyOf(...pods.map(execChecks))
    case 'exec':
      return execChecks(obj)
    case 'forward':
      return forwardChecks(obj)
    case 'overview':
    case 'node':
      return fleetRead(mode, scope)
    case 'scheduling':
      return obj?.kind === 'Pod'
        ? fleetRead(mode, scope)
        : anyOf(...pods.map((p) => fleetRead(mode, p.metadata)))
    case 'scaling':
    case 'jobs':
    case 'data':
    case 'schema':
      return objectRead(mode, scope)
    case 'network':
    case 'storage':
      return topologyRead(
        mode,
        namespace ||
          obj?.spec?.claimRef?.namespace ||
          obj?.spec?.volumeSnapshotRef?.namespace ||
          namespaceFallback ||
          '',
        resources,
      )
    case 'timeline':
      return target
    default:
      return null
  }
}

export function Icon({ label, icon: Icon, styleName = '', ...args }) {
  return (
    <button
      className={'bare icon ' + styleName}
      aria-label={label}
      title={label}
      {...args}
    >
      <Icon size={17} />
    </button>
  )
}
const panels = {
  overview: Fleet,
  node: Fleet,
  scheduling: Fleet,
  network: Topology,
  storage: Topology,
  monitoring: Telemetry,
  timeline: Telemetry,
  setup: Monitor,
  access: Access,
  data: Objects,
  schema: Objects,
  jobs: Objects,
  scaling: Objects,
}
function Sheet({
  close,
  title,
  children,
  back,
  busy,
  detail,
  covered,
  icon: Glyph,
}) {
  const id = React.useId()
  const ref = useRef()
  useLayoutEffect(() => {
    const d = ref.current
    d.showModal()
    d.querySelector('[data-focus]')?.focus()
    return () => d.close()
  }, [])
  return (
    <dialog
      className={detail ? 'sheet featureSheet' : 'sheet'}
      ref={ref}
      onCancel={(e) => {
        if (e.target !== e.currentTarget) return
        e.preventDefault()
        if (!busy) (back || close)()
      }}
      aria-labelledby={id}
      inert={covered}
      aria-hidden={covered || undefined}
    >
      <div className="row sheetHead">
        {back && (
          <Icon
            icon={ArrowLeft}
            label="Go back"
            disabled={busy}
            onClick={back}
          />
        )}
        {Glyph && <Glyph className="blue" size={21} />}
        <div className="grow">
          <h2 id={id}>{title}</h2>
          {detail && <small title={detail}>{detail}</small>}
        </div>
        <Icon icon={X} label="Close" disabled={busy} onClick={close} />
      </div>
      <div className="sheetBody">{children}</div>
    </dialog>
  )
}

function Agents({
  call,
  focus = {},
  scope,
  obj,
  pods,
  evidence,
  submit,
  busy,
  notify,
}) {
  const [prompt, setPrompt] = useState(null)
  const [question, setQuestion] = useState(
    health(obj)[0] === 'red'
      ? 'Why is this workload unhealthy? What changed, and what would you do next?'
      : 'Summarize the current state and investigate any problems.',
  )
  const [options, setOptions] = useState(null),
    [dest, setDest] = useState(''),
    [agent, setAgent] = useState('codex')
  const [include, setInclude] = useState([]),
    [reading, collect] = useState(false)
  const area = useRef()
  const pod = focus.pod
    ? pods.find(
        (p) =>
          p.metadata.name === focus.pod &&
          (!focus.namespace || p.metadata.namespace === focus.namespace) &&
          (!focus.podUid || p.metadata.uid === focus.podUid),
      )
    : focus.tab === 'Logs'
      ? null
      : pods.find((p) => health(p)[0] === 'red') || pods[0]
  const selectedContainer = focus.container || pod?.spec?.containers?.[0]?.name
  const workspace = dest.startsWith('w')
  const remaining = 4096 - (prompt?.length || 0)

  const sensitive = obj.kind === 'Secret'
  const choices =
    sensitive || obj.kind === 'Cluster'
      ? []
      : [
          'Events',
          ...(pod ? ['Logs'] : []),
          ...(obj.kind === 'Deployment' ? ['Revision diff'] : []),
        ]
  useEffect(() => {
    let live = true
    call({ op: 'targets' })
      .then((x) => {
        if (live) {
          setOptions(x)
          setDest(
            x.bots.length
              ? 'b' + x.bots[0].id
              : x.workspaces.length
                ? 'w' + x.workspaces[0].id
                : '',
          )
        }
      })
      .catch((e) => {
        if (live) notify(e, true)
      })
    return () => {
      live = false
    }
  }, [call, notify])
  async function copy() {
    area.current.focus()
    area.current.select()
    try {
      await navigator.clipboard.writeText(prompt)
    } catch {
      if (!document.execCommand('copy'))
        return notify('Use the copy shortcut on the selected prompt.', true)
    }
    notify('Prompt copied')
  }
  const evidenceChecks = {
    Events: need('list', 'events', scope.namespace),
    Logs:
      pod &&
      ['', 'log'].map((sub) =>
        need('get', 'pods', pod.metadata.namespace, pod.metadata.name, sub),
      ),
    'Revision diff': need('list', 'replicasets.apps', scope.namespace),
  }
  const previewChecks = include.map((option) => evidenceChecks[option])
  const blocked = usePermission(previewChecks)
  async function preview() {
    if (blocked) return
    collect(true)
    try {
      const pieces = await Promise.all(
        include.map(async (option) => {
          let text
          if (option === 'Logs') {
            const name = pod.metadata.name,
              container = selectedContainer
            const logs = await call({
              op: 'logs',
              kind: 'pods',
              name,
              namespace: pod.metadata.namespace,
              container,
              uid: pod.metadata.uid,
              previous: !!focus.previous,
              tail: 20,
              timestamps: true,
            })
            text =
              name +
              ' / ' +
              container +
              '\n' +
              (logs.trimEnd().slice(-2400) || 'No recent output')
          } else if (option === 'Events') {
            const ids = new Set([obj, ...pods].map((x) => x.metadata.uid))
            const events = await call({
              op: 'events',
              uid: pods.length ? '' : obj.metadata.uid,
              name: '',
            })
            text =
              events
                .filter((e) => ids.has(e.involvedObject?.uid))
                .slice(0, 8)
                .map((e) =>
                  [e.involvedObject.name, e.reason, e.message].join(' · '),
                )
                .join('\n')
                .slice(0, 2200) || 'No matching events'
          } else {
            const versions = await call({
              op: 'revisions',
              uid: obj.metadata.uid,
            })
            text =
              revisionDiff(versions).slice(0, 3200) ||
              'No template changes available'
          }
          return option + '\n' + text
        }),
      )
      setPrompt(
        handoff(
          obj,
          scope,
          [evidence, ...pieces].filter(Boolean).join('\n\n'),
          question,
          focus,
        ),
      )
    } catch (e) {
      notify(e, true)
    } finally {
      collect(false)
    }
  }
  const review = prompt !== null
  return (
    <div className="stack handoff">
      <div className="row destination">
        <label className="stack grow">
          Send to
          <select
            aria-label="Send to"
            value={dest}
            onChange={(e) => setDest(e.target.value)}
          >
            {!dest && (
              <option value="">
                {options ? 'No targets available' : 'Loading Orca…'}
              </option>
            )}
            {!!options?.bots.length && (
              <optgroup label="Orca bots">
                {options.bots.map((x) => (
                  <option key={x.id} value={'b' + x.id}>
                    {x.name}
                  </option>
                ))}
              </optgroup>
            )}
            {!!options?.workspaces.length && (
              <optgroup label="Workspaces">
                {options.workspaces.map((x) => (
                  <option key={x.id} value={'w' + x.id}>
                    {x.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        {dest.startsWith('w') && (
          <label className="stack">
            Agent
            <select value={agent} onChange={(e) => setAgent(e.target.value)}>
              <option value="codex">Codex</option>
              <option value="claude">Claude</option>
              <option value="gemini">Gemini</option>
            </select>
          </label>
        )}
      </div>
      {review ? (
        <label className="stack">
          <span className="row">
            Review message
            <span className="grow" />
            {workspace && (
              <small aria-live="polite" className={remaining < 0 ? 'red' : ''}>
                {remaining < 0
                  ? -remaining + ' over limit'
                  : remaining + ' left'}
              </small>
            )}
          </span>
          <textarea
            aria-label="Review message"
            ref={area}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            spellCheck="false"
            rows="13"
          />
        </label>
      ) : (
        <>
          <div className="summary">
            <small>
              {scope.context} / {scope.namespace || 'Cluster'}
            </small>
            <strong>
              {obj.kind} / {scope.name}
            </strong>
            <small>
              {pod && !sensitive
                ? [
                    pod.metadata.name,
                    selectedContainer,
                    focus.previous ? 'previous' : '',
                  ]
                    .filter(Boolean)
                    .join(' / ')
                : sensitive
                  ? 'Secret contents are excluded.'
                  : evidence
                    ? 'Selected evidence included.'
                    : 'Resource identity and status included.'}
            </small>
          </div>
          <label className="stack">
            Question
            <textarea
              aria-label="Question"
              rows="3"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
            />
          </label>
          {!!choices.length && (
            <div className="row choices">
              {choices.map((label) => (
                <label key={label}>
                  <Permit
                    checks={
                      include.includes(label) ? null : evidenceChecks[label]
                    }
                  >
                    <input
                      type="checkbox"
                      checked={include.includes(label)}
                      disabled={reading}
                      onChange={(e) =>
                        setInclude((a) =>
                          e.target.checked
                            ? [...a, label]
                            : a.filter((v) => v !== label),
                        )
                      }
                    />
                  </Permit>
                  {label}
                </label>
              ))}
            </div>
          )}
        </>
      )}
      <small>
        {dest.startsWith('b')
          ? 'A one-time run replies in bot chat.'
          : 'Orca starts a workspace terminal and reports prompt delivery.'}{' '}
        Orca CLI arguments can be visible to local processes. Review sensitive
        data before sending. Keel MCP can use any context in the loaded
        kubeconfig, including contexts with more access.
      </small>
      <div className="row">
        {(options?.botError || options?.workspaceError) && (
          <button
            onClick={() =>
              notify(options.botError || options.workspaceError, true)
            }
          >
            Target details
          </button>
        )}
        {review && (
          <button onClick={() => setPrompt(null)} disabled={busy}>
            <ArrowLeft size={15} />
            Back
          </button>
        )}
        <span className="grow" />
        {review ? (
          <>
            <button onClick={copy}>
              <Copy size={15} />
              Copy
            </button>
            <button
              className="primary"
              disabled={
                !dest || !prompt.trim() || busy || (workspace && remaining < 0)
              }
              onClick={() =>
                submit(() =>
                  call({
                    op: 'send',
                    prompt,
                    ...(dest.startsWith('b')
                      ? { botId: dest.slice(1) }
                      : { workspaceId: dest.slice(1), agent }),
                  }),
                )
              }
            >
              <Send size={15} />
              {busy ? 'Sending…' : 'Send'}
            </button>
          </>
        ) : (
          <Permit checks={previewChecks}>
            <button
              className="primary"
              disabled={reading || !question.trim()}
              onClick={preview}
            >
              {reading ? 'Reading…' : 'Preview handoff'}
              <ChevronRight size={15} />
            </button>
          </Permit>
        )}
      </div>
    </div>
  )
}
function Kinds({ resources, choose, active, namespace }) {
  const [filter, query] = useState('')
  const container = useRef()
  const [pending, select] = useState('')
  const resourceCheck = (x) =>
    x && need('list', x.resource, x.namespaced === false ? '' : namespace)
  const list = resources.filter((x) =>
    (x.kind + ' ' + x.resource)
      .toLowerCase()
      .includes(filter.trim().toLowerCase()),
  )
  const first = list[0]
  const blocked = usePermission(resourceCheck(first))
  // If Enter beats the review, finish the exact filtered selection once it
  // arrives. Changing the search or closing the dialog cancels the intent.
  useEffect(() => {
    if (!pending || pending !== first?.resource || blocked === checking) return
    select('')
    if (blocked) container.current?.querySelector('button')?.focus()
    else choose(first)
  }, [pending, blocked, first, choose])
  return (
    <div className="stack">
      <label className="find row">
        <Search size={16} />
        <input
          placeholder="Find a kind or API group"
          data-focus=""
          value={filter}
          onChange={(e) => {
            select('')
            query(e.target.value)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && list[0]) {
              e.preventDefault()
              select(list[0].resource)
            }
          }}
        />
      </label>
      <div className="kindlist" ref={container}>
        {list.map((x) => (
          <Permit
            lazy={x !== first && list.length > 20}
            key={x.resource}
            checks={resourceCheck(x)}
          >
            <button className="item" onClick={() => choose(x)}>
              <Boxes size={16} />
              <span className="grow">
                {x.kind}
                <small>{x.resource}</small>
              </span>
              {x.resource === active ? (
                <Check size={17} />
              ) : !x.namespaced ? (
                <small>Cluster</small>
              ) : null}
            </button>
          </Permit>
        ))}
        {!list.length && <p>No matching kinds</p>}
      </div>
    </div>
  )
}
const headings = {
  config: 'Kubeconfig',
  kinds: 'Resource kinds',
  agents: 'Ask an agent',
  exec: 'Pod terminal',
  forward: 'Port forwards',
  helm: 'Helm',
  actions: 'Resource actions',
  scale: 'Scale replicas',
  delete: 'Delete resource',
  restart: 'Restart rollout',
  runJob: 'Run job now',
  namespace: 'Namespace',
  tools: 'Cluster tools',
  pod: 'Choose a pod',
}
export default function Dialogs(props) {
  const {
    modal,
    close,
    show,
    call,
    notify,
    scope,
    obj,
    pods,
    refresh,
    connect,
    resources,
    choose,
    setNamespace,
  } = props
  const { mode, evidence, pod } = modal
  const Feature = panels[mode]
  const publish = React.useCallback(
    (value) => props.publishFor(modal, value),
    [props.publishFor, modal],
  )
  const back = modal.parent
    ? () => show(modal.parent)
    : modal.from
      ? () => show({ mode: modal.from })
      : null
  const push = (child, details = {}) =>
    show({
      mode: child,
      parent: modal,
      from: mode,
      global: mode === 'tools' || modal.global,
      ...details,
    })
  const globalMode = modal.global && !!Feature
  const featureScope = React.useMemo(
    () =>
      globalMode
        ? { ...scope, namespace: props.namespace, name: '', kind: '' }
        : scope,
    [scope, globalMode, props.namespace],
  )
  const featureCall = React.useCallback(
    (a) => call({ ...featureScope, ...a }),
    [call, featureScope],
  )
  const [busy, setBusy] = useState(false)
  const [paste, setPaste] = useState(false),
    [source, setSource] = useState('')
  const [path, setPath] = useState(scope.config || '')
  const [ns, changeNs] = useState(scope.namespace || '')
  const [replicas, scale] = useState(obj?.spec?.replicas ?? 1)
  const [jobName, job] = useState(
    (scope.name || 'job').slice(0, 45) + '-' + Date.now().toString(36),
  )
  const kind = obj?.kind
  const target = pod || obj
  const toolbar = mode === 'helm' || mode === 'create'
  const opScope = toolbar
    ? { ...scope, namespace: props.namespace, name: '' }
    : pod
      ? {
          ...scope,
          name: pod.metadata.name,
          kind: 'pods',
          namespace: pod.metadata.namespace,
        }
      : scope
  const scopedCall = React.useCallback(
    (a) => call({ ...opScope, ...a }),
    [call, pod, props.namespace],
  )
  const checks = (id) =>
    actionChecks(
      id,
      mode === 'tools'
        ? { ...scope, kind: '', namespace: props.namespace, name: '' }
        : scope,
      mode === 'tools' ? null : obj,
      pods,
      resources,
      props.namespace,
    )
  const submitChecks = ['restart', 'scale', 'delete', 'runJob'].includes(mode)
    ? checks(mode)
    : null
  const blocked = usePermission(submitChecks)
  async function submit(action, reload = false) {
    if (busy || blocked) return
    setBusy(true)
    try {
      const result = await action()
      close()
      if (result) notify(result)
      if (reload) refresh()
    } catch (e) {
      notify(e, true)
    } finally {
      setBusy(false)
    }
  }
  if (mode === 'create')
    return (
      <Edit
        call={scopedCall}
        notify={notify}
        scope={{ ...opScope, name: 'New manifest' }}
        refresh={refresh}
        initial=""
        close={close}
      />
    )
  const menu = (items) => (
    <div className={'stack options ' + (mode === 'tools' ? 'toolMenu' : '')}>
      {items.filter(Boolean).map(([id, label]) => (
        <Permit key={id} checks={checks(id)}>
          <button
            className={'item ' + (id === 'delete' ? 'danger' : '')}
            onClick={() => push(id)}
          >
            {views[id] &&
              React.createElement(views[id][1], {
                size: 17,
                className: 'blue',
              })}
            <span className="grow">
              {label || headings[id] || views[id]?.[0]}
            </span>
            <ChevronRight size={15} />
          </button>
        </Permit>
      ))}
    </div>
  )
  return (
    <Sheet
      title={headings[mode] || views[mode]?.[0]}
      icon={views[mode]?.[1]}
      covered={props.covered}
      detail={
        Feature &&
        [
          scope.context,
          ['setup', 'overview'].includes(mode)
            ? 'Cluster'
            : featureScope.namespace ||
              (globalMode ? 'All namespaces' : 'Cluster'),
          featureScope.name,
        ]
          .filter(Boolean)
          .join('  /  ')
      }
      close={close}
      busy={busy}
      back={back}
    >
      {Feature ? (
        <Feature
          {...props}
          setBusy={setBusy}
          publish={publish}
          mode={mode}
          scope={featureScope}
          obj={globalMode ? undefined : obj}
          pods={globalMode ? [] : pods}
          call={featureCall}
          go={(id) => push(id)}
          ask={(evidence) =>
            push('agents', {
              focus: props.focus,
              evidence:
                typeof evidence === 'string' ? evidence.slice(0, 3600) : '',
              global: globalMode,
            })
          }
        />
      ) : mode === 'config' ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            submit(() => connect(path.trim(), {}, paste ? source : undefined))
          }}
        >
          <div className="row">
            <button
              type="button"
              aria-pressed={!paste}
              onClick={() => setPaste(false)}
            >
              Host path
            </button>
            <button
              type="button"
              aria-pressed={paste}
              onClick={() => setPaste(true)}
            >
              Import a copy
            </button>
          </div>
          <div className="stack source">
            {paste ? (
              <>
                <label className="stack">
                  Kubeconfig YAML
                  <textarea
                    data-focus=""
                    value={source}
                    onChange={(e) => setSource(e.target.value)}
                    spellCheck="false"
                    autoComplete="off"
                    rows="6"
                    required
                    placeholder="apiVersion: v1"
                  />
                </label>
                <small>
                  Saves a copy in ~/.kube/keel on this Orca host until you
                  remove the file. Use embedded certificates or absolute paths.
                  Keel leaves your default config untouched.
                </small>
              </>
            ) : (
              <>
                <label className="stack">
                  File path on the Orca host
                  <input
                    data-focus=""
                    placeholder="~/.kube/config"
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                  />
                </label>
                <small>
                  Leave blank for ~/.kube/config. Separate paths with a colon on
                  macOS and Linux, or a semicolon on Windows. Credential helpers
                  run on this host.
                </small>
              </>
            )}
          </div>
          <small>
            Use trusted configs only. A kubeconfig can run commands as your
            user.
          </small>
          <div className="row">
            <span className="grow" />
            <button className="primary" disabled={busy}>
              <FolderOpen size={16} />
              {busy ? 'Reading…' : paste ? 'Save and connect' : 'Load contexts'}
            </button>
          </div>
        </form>
      ) : mode === 'namespace' ? (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            setNamespace(ns.trim())
            close()
          }}
        >
          <label className="stack">
            Namespace name
            <input
              data-focus=""
              value={ns}
              onChange={(e) => changeNs(e.target.value)}
              placeholder="All namespaces"
            />
          </label>
          <button className="primary">Select namespace</button>
        </form>
      ) : mode === 'kinds' ? (
        <Kinds
          resources={resources.length ? resources : basics}
          choose={choose}
          active={scope.kind}
          namespace={props.namespace}
        />
      ) : mode === 'agents' ? (
        <Agents
          focus={props.focus}
          {...{ call, scope, obj, pods, evidence, submit, busy, notify }}
          {...(modal.global
            ? {
                obj: { kind: 'Cluster', metadata: { name: scope.context } },
                scope: {
                  ...scope,
                  kind: '',
                  name: '',
                  namespace: props.focus?.namespace ?? props.namespace,
                },
                pods: [],
              }
            : {})}
        />
      ) : mode === 'tools' ? (
        menu([
          ...(scope.context
            ? [
                'overview',
                'monitoring',
                'network',
                'storage',
                'access',
                'setup',
              ].map((id) => [id])
            : []),
          ['config'],
          scope.context && ['create', 'Apply a manifest'],
          scope.context && ['helm'],
          ['forward'],
        ])
      ) : mode === 'actions' ? (
        menu([
          ...resourceViews(obj, scope.kind).map((id) => [id]),
          kind !== 'Pod' &&
            kind !== 'Node' &&
            pods.length > 0 && ['scheduling'],
          ['agents'],
          [
            'Deployment',
            'ReplicaSet',
            'StatefulSet',
            'ReplicationController',
          ].includes(kind) && ['scale'],
          ['Deployment', 'StatefulSet', 'DaemonSet'].includes(kind) && [
            'restart',
          ],
          kind === 'CronJob' && ['runJob'],
          pods.length > 0 && [
            kind === 'Pod' ? 'exec' : 'pod',
            'Open pod terminal',
          ],
          ['Deployment', 'Service', 'Pod'].includes(kind) && ['forward'],
          ['create', 'Apply a manifest'],
          ['delete'],
        ])
      ) : mode === 'pod' ? (
        <div className="kindlist">
          {pods.map((p) => (
            <Permit lazy checks={execChecks(p)} key={p.metadata.uid}>
              <button className="item" onClick={() => push('exec', { pod: p })}>
                <Network size={16} />
                {p.metadata.name}
              </button>
            </Permit>
          ))}
        </div>
      ) : ['helm', 'forward', 'exec'].includes(mode) ? (
        <Ops
          mode={mode}
          obj={
            mode === 'forward' &&
            (!['Service', 'Deployment', 'Pod'].includes(kind) ||
              modal.from === 'tools')
              ? null
              : target
          }
          scope={opScope}
          call={scopedCall}
          close={close}
          notify={notify}
          refresh={refresh}
        />
      ) : (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            submit(
              () =>
                call({ op: mode, replicas, jobName, uid: obj?.metadata.uid }),
              true,
            )
          }}
        >
          <div className="summary">
            <small>
              {scope.context} / {scope.namespace || 'Cluster'}
            </small>
            {kind} / {scope.name}
          </div>
          {mode === 'scale' && (
            <label className="stack">
              Desired replicas
              <input
                type="number"
                min="0"
                data-focus=""
                required
                value={replicas}
                onChange={(e) => scale(e.target.value)}
              />
            </label>
          )}
          {mode === 'runJob' && (
            <label className="stack">
              Job name
              <input
                required
                value={jobName}
                onChange={(e) => job(e.target.value)}
              />
            </label>
          )}
          {mode === 'delete' && (
            <p>Delete this {kind} and its dependent resources?</p>
          )}
          <div className="row">
            <span className="grow" />
            <Permit checks={submitChecks}>
              <button
                className={mode === 'delete' ? 'destructive' : 'primary'}
                disabled={busy}
              >
                {busy ? 'Working…' : headings[mode]}
              </button>
            </Permit>
          </div>
        </form>
      )}
    </Sheet>
  )
}
