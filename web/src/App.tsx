import { useEffect, useState } from 'react';

// Phase 0 placeholder: proves the web container can reach the API (via the nginx /api proxy)
// and read deployments.json. The wallet flow replaces this in Phase 5.
export function App() {
  const [health, setHealth] = useState<string>('loading…');
  const [deployment, setDeployment] = useState<string>('loading…');

  useEffect(() => {
    fetch('/api/health')
      .then((r) => r.text())
      .then(setHealth)
      .catch((e: unknown) => setHealth(`error: ${String(e)}`));
    fetch('/deployments/deployments.json')
      .then((r) => (r.ok ? r.text() : `not deployed yet (HTTP ${r.status}); run make seed`))
      .then(setDeployment)
      .catch((e: unknown) => setDeployment(`error: ${String(e)}`));
  }, []);

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 720, margin: '2rem auto' }}>
      <h1>AndX Vault</h1>
      <p>Local test chain only (chainId 31337). No real funds.</p>
      <h2>API health</h2>
      <pre>{health}</pre>
      <h2>Deployment</h2>
      <pre>{deployment}</pre>
    </main>
  );
}
