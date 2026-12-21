import React, { useId, useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'

const more = (
  <>
    More <ChevronDown size={14} aria-hidden="true" />
  </>
)

export default function ResourceNav({ labels, active, children }) {
  const row = useRef(null)
  const measure = useRef(null)
  const id = useId()
  const [count, setCount] = useState(labels.length)
  const names = labels.join('|')
  const current = labels.includes(active) ? active : labels[0]

  useLayoutEffect(() => {
    const nav = row.current
    const sizes = measure.current
    function fit() {
      const gap = parseFloat(getComputedStyle(nav).columnGap)
      const widths = Array.from(sizes.children, (el) =>
        parseFloat(getComputedStyle(el).width),
      )
      const moreWidth = widths.pop()
      const available = parseFloat(getComputedStyle(nav).width)
      if (widths.reduce((sum, width) => sum + width + gap, -gap) <= available) {
        setCount(widths.length)
        return
      }
      // Reserve the current view, then fill the row in its normal order.
      const selected = labels.indexOf(current)
      let space = available - moreWidth - gap - widths[selected]
      let n = 1
      for (const [index, width] of widths.entries()) {
        if (index === selected) continue
        if (width + gap > space) break
        space -= width + gap
        n++
      }
      setCount(n)
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(nav)
    observer.observe(sizes)
    return () => observer.disconnect()
  }, [names, current])

  const buttons = React.Children.toArray(children)
  const visible = new Set([current])
  for (const label of labels) {
    if (visible.size >= count) break
    visible.add(label)
  }
  const hidden = buttons.filter((_, i) => !visible.has(labels[i]))
  return (
    <nav aria-label="Resource views" ref={row}>
      {/* Measure just the labels, never mount a second set of permission checks. */}
      <div className="viewMeasure" ref={measure} aria-hidden="true">
        {labels.map((label) => (
          <span key={label}>{label}</span>
        ))}
        <span>{more}</span>
      </div>
      {buttons.filter((_, i) => visible.has(labels[i]))}
      {hidden.length > 0 && (
        <>
          <button className="viewMore" popoverTarget={id}>
            {more}
          </button>
          <div
            id={id}
            className="viewMenu"
            popover="auto"
            onClick={(event) => {
              if (event.target.closest('button'))
                event.currentTarget.hidePopover()
            }}
          >
            {hidden}
          </div>
        </>
      )}
    </nav>
  )
}
