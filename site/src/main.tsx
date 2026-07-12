import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ProofPage } from './ProofPage.js'
import { generatedEvidenceMedia, generatedProofManifest } from './generated-proof.js'
import './styles.css'

function App() {
  return <ProofPage manifest={generatedProofManifest} media={generatedEvidenceMedia} />
}

const container = document.getElementById('root')

if (container === null) {
  throw new Error('Missing root container')
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>
)
