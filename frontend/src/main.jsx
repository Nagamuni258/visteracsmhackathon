import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
// Only the alphabets the app uses; Telugu comes from the phone itself
import '@fontsource/ibm-plex-sans/latin-400.css'
import '@fontsource/ibm-plex-sans/latin-500.css'
import '@fontsource/ibm-plex-sans/latin-600.css'
import '@fontsource/ibm-plex-sans-devanagari/devanagari-400.css'
import '@fontsource/ibm-plex-sans-devanagari/devanagari-500.css'
import '@fontsource/ibm-plex-sans-devanagari/devanagari-600.css'
import '@fontsource/overpass/latin-700.css'
import './index.css'
import App from './App.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'
import { installGlobalErrorHandlers } from './utils/errorReporter'

// Report uncaught errors and rejected promises (opt-out in Settings)
installGlobalErrorHandlers()

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)
