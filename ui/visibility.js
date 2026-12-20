import { useSyncExternalStore } from 'react'

// A retained Orca iframe can be hidden by CSS while its document stays visible.
// Observe its viewport too, and keep one observer per frame.
const listeners = new Set()
let observer
let inView = true
function visible() {
  return inView && !document.hidden
}
function changed() {
  for (const listener of listeners) listener()
}
function subscribe(listener) {
  listeners.add(listener)
  if (listeners.size === 1) {
    document.addEventListener('visibilitychange', changed)
    if (typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver((entries) => {
        const last = entries.at(-1)
        inView =
          last.isIntersecting &&
          last.intersectionRect.width > 0 &&
          last.intersectionRect.height > 0
        changed()
      })
      observer.observe(document.documentElement)
    }
  }
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      observer?.disconnect()
      document.removeEventListener('visibilitychange', changed)
      inView = true
    }
  }
}
export function useViewVisible() {
  return useSyncExternalStore(subscribe, visible)
}
