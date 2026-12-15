import React from 'react'
import ReactDOM from 'react-dom/client'
import { App } from './app/App'
import './app/index.css'
import { installDesignLab } from './features/campaign/qa/design-lab'

// Read-only QA hook for the design harness (scripts/qa-design-lab.mjs).
installDesignLab()

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
