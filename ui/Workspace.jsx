import React, { useEffect, useState, useRef } from 'react'
import { Maximize2, Minimize2 } from 'lucide-react'
import { run } from './bridge.js'
import Wave from './Wave.jsx'
import './Workspace.css'

const wide = !!globalThis.orca?.document
export const viewLabel = wide
  ? 'Return to Keel sidebar'
  : 'Open Keel in workspace'
export const ViewIcon = wide ? Minimize2 : Maximize2

// Only the receiving frame mounts the live resource tree. The other frame
// stays available for a return, even if the user closes the tab themselves.
export default function Workspace({ App, Mark }) {
  const [session, setSession] = useState(wide ? null : {})
  const [moving, setMoving] = useState(false)
  const [waiting, setWaiting] = useState(wide)
  const [error, setError] = useState('')
  const mounted = useRef(false)
  const generation = useRef(0)
  const active = useRef(false)
  active.current = !!session
  const [hint, setHint] = useState('')
  async function resume() {
    setMoving(true)
    try {
      const result = await run({ op: 'view.resume' })
      if (result.available) setSession({ id: ++generation.current })
      else setHint('Use Return to Keel sidebar in the open workspace tab.')
    } catch (e) {
      setHint(e.message)
    } finally {
      setMoving(false)
    }
  }
  useEffect(() => {
    mounted.current = true
    let target
    async function receive(event) {
      if (!target || (event && event.target !== target)) return
      try {
        const r = await run({ op: 'view.receive', target })
        if (r?.selection && mounted.current) {
          setError('')
          setSession({ selection: r.selection, id: ++generation.current })
        }
      } catch (e) {
        setError(e.message)
      } finally {
        setWaiting(false)
      }
    }
    const sub = globalThis.orca?.plugin?.on?.('keel.move', receive)
    const probe =
      wide &&
      globalThis.orca.plugin.on('keel.probe', ({ id }) => {
        if (active.current) run({ op: 'view.present', id }).catch(() => {})
      })
    if (wide) {
      globalThis.orca.document
        .get()
        .then(({ content }) => {
          target = content.kind === 'text' ? content.text.trim() : ''
          if (!/^[a-f0-9-]{36}$/.test(target))
            throw Error('Use Open Keel in workspace from the sidebar.')
          return receive()
        })
        .catch((e) => {
          setError(e.message)
          setWaiting(false)
        })
    } else {
      target = 'sidebar'
      if (sub) receive()
    }
    return () => {
      mounted.current = false
      sub?.dispose?.()
      probe?.dispose?.()
    }
  }, [])
  async function move(selection) {
    setMoving(true)
    try {
      const result = await run({ op: 'view.move', wide: !wide, selection })
      if (!result?.moved) throw Error('Orca did not switch views.')
      setHint('')
      setSession(null)
    } finally {
      setMoving(false)
    }
  }
  return (
    <div className={'keelViews ' + (wide ? 'full' : 'compact')}>
      {session ? (
        <div
          className={'viewSurface ' + (moving ? 'leaving' : '')}
          key={session.id || 0}
          inert={moving}
          aria-busy={moving}
        >
          <App selection={session.selection} move={move} />
        </div>
      ) : waiting ? (
        <Wave label="Opening Keel" />
      ) : (
        <section className="keelRest" aria-live="polite">
          <Mark />
          <h2>Keel workspace</h2>
          {error ? (
            <p role="alert">{error}</p>
          ) : (
            <>
              <p>
                {wide
                  ? 'Keel is available in the sidebar. Close this tab to return to your previous work.'
                  : hint || 'Continue here if you closed the Keel tab.'}
              </p>
              {!wide && (
                <button disabled={moving} onClick={resume}>
                  Resume in sidebar
                </button>
              )}
            </>
          )}
        </section>
      )}
    </div>
  )
}
