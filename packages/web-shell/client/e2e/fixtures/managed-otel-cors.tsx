import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { createJavaManagedAgentProvider } from '../../components/managed/java-managed-agent-provider';

function Fixture() {
  const [result, setResult] = useState('pending');

  async function run() {
    const params = new URLSearchParams(window.location.search);
    const provider = createJavaManagedAgentProvider({
      baseUrl: params.get('api') ?? window.location.origin,
      enableLocalTelemetry: true,
      getHeaders: () => ({ Authorization: 'Bearer test-token' }),
    });
    try {
      const telemetry = await provider.diagnostics?.getModelTelemetry?.(
        'sess-1',
        { clientId: 'cors-test' },
      );
      setResult(telemetry ? `records:${telemetry.recordCount}` : 'undefined');
    } catch (error) {
      setResult(`error:${String(error)}`);
    }
  }

  return (
    <div>
      <button type="button" onClick={() => void run()}>
        Fetch telemetry
      </button>
      <div data-testid="result">{result}</div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
