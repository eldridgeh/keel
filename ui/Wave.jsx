import React from 'react'
import './Wave.css'

export default function Wave({ label = 'Loading', compact = false }) {
  return (
    <div
      className={'keel-wave' + (compact ? ' compact' : '')}
      role="status"
      aria-label={label}
      aria-busy="true"
    >
      <div className="kw-water" aria-hidden="true">
        {[0, 1].map((n) => (
          <svg
            key={n}
            viewBox="0 0 600 36"
            preserveAspectRatio="none"
            focusable="false"
          >
            <path d="M0 17q37.5 -23 75 0t75 0t75 0t75 0t75 0t75 0t75 0t75 0V36H0Z" />
          </svg>
        ))}
      </div>
      {[79, 52, 64, 38, 71].map((w) => (
        <div className="kw-row" key={w} aria-hidden="true">
          <i />
          <i style={{ width: w + '%' }} />
          <i />
        </div>
      ))}
    </div>
  )
}
