import React, {
  cloneElement,
  createContext,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { createPortal } from 'react-dom'
import { permissionStore, checking } from './permissionStore.js'
export { checking, anyOf, need } from './permissionStore.js'
import './Permissions.css'

const Access = createContext(null)
const Driver = createContext('secret')
export function PermissionsProvider({ store, call, helmDriver, children }) {
  const access = useMemo(() => store || permissionStore(call), [store, call])
  return (
    <Access.Provider value={access}>
      <Driver.Provider value={helmDriver || 'secret'}>
        {children}
      </Driver.Provider>
    </Access.Provider>
  )
}
export function useHelmDriver() {
  return useContext(Driver)
}
export function usePermissions(checks, override) {
  const provided = useContext(Access)
  const store = override || provided
  const key = JSON.stringify(checks)
  const subscription = useMemo(() => {
    const list = JSON.parse(key)
    return {
      subscribe: (notify) => store.subscribe(list, notify),
      read: () => JSON.stringify(list.map(store.reason)),
    }
  }, [store, key])
  const value = useSyncExternalStore(subscription.subscribe, subscription.read)
  return useMemo(() => JSON.parse(value), [value])
}
export function usePermission(checks, store) {
  return usePermissions([checks], store)[0]
}

function Tooltip({ anchor, id, reason }) {
  const ref = useRef()
  useLayoutEffect(() => {
    const tip = ref.current
    tip.showPopover?.()
    const place = () => {
      const r = anchor.getBoundingClientRect()
      const w = tip.offsetWidth,
        h = tip.offsetHeight
      const x = Math.min(
        window.innerWidth - w - 8,
        Math.max(8, r.left + (r.width - w) / 2),
      )
      const y =
        r.bottom + 8 + h <= window.innerHeight - 8
          ? r.bottom + 8
          : Math.max(8, r.top - h - 8)
      tip.style.left = x + 'px'
      tip.style.top = y + 'px'
    }
    place()
    window.addEventListener('resize', place)
    document.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', place, true)
      tip.hidePopover?.()
    }
  }, [anchor, reason])
  return createPortal(
    <div
      className="accessTip"
      popover="manual"
      role="tooltip"
      ref={ref}
      id={id}
    >
      {reason}
    </div>,
    anchor.closest('dialog') || document.body,
  )
}

// Keep disabled buttons in the keyboard focus order so their explanation is
// available without a pointer. Remove activation and native submit behavior.
export function Permit({ checks, reason: extra, children, lazy = false }) {
  const item = useRef()
  const [seen, setSeen] = useState(false)
  const deferred = lazy && !seen
  useLayoutEffect(() => {
    if (!deferred || !item.current) return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setSeen(true)
      },
      { rootMargin: '80px' },
    )
    observer.observe(item.current)
    return () => observer.disconnect()
  }, [deferred])
  const decision = usePermission(deferred ? null : checks)
  const reason = extra || (deferred ? checking : decision)
  const [anchor, show] = useState(null)
  const id = useId()
  useLayoutEffect(() => {
    if (!reason || !anchor) {
      if (anchor) show(null)
      return
    }
    const dismiss = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        show(null)
      }
    }
    document.addEventListener('keydown', dismiss, true)
    return () => document.removeEventListener('keydown', dismiss, true)
  }, [reason, anchor])
  if (!reason || !children) return children
  const block = (e) => {
    e.preventDefault()
    e.stopPropagation()
  }
  const button = children.type === 'button'
  const control = cloneElement(children, {
    ...(deferred ? { ref: item } : {}),
    disabled: !button,
    ...(button ? { type: 'button' } : {}),
    'aria-disabled': true,
    'aria-description': reason,
    'aria-describedby': anchor ? id : undefined,
    'data-keel-denied': reason === checking ? 'pending' : 'denied',
    'aria-busy': reason === checking || undefined,
    title: undefined,
    onClick: block,
    onPointerDown: undefined,
    onMouseDown: undefined,
    onKeyDown: (e) => {
      if (e.key === 'Enter' || e.key === ' ') block(e)
    },
    onPointerEnter: (e) => show(e.currentTarget),
    onPointerMove: (e) => {
      if (!anchor) show(e.currentTarget)
    },
    onPointerLeave: () => show(null),
    onFocus: (e) => show(e.currentTarget),
    onBlur: () => show(null),
  })
  return (
    <>
      {control}
      {anchor && <Tooltip anchor={anchor} reason={reason} id={id} />}
    </>
  )
}
