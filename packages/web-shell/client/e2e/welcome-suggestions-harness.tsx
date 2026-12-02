import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  WebShellWithProviders,
  type WebShellWelcomeSuggestionScope,
  type WebShellWelcomeSuggestionsOptions,
} from '../index';
import '../styles/standalone.css';

const params = new URLSearchParams(location.search);

function TestHost() {
  const [scope, setScope] = useState<WebShellWelcomeSuggestionScope | null>(
    null,
  );
  const [mounted, setMounted] = useState(true);
  const [pending, setPending] = useState(0);
  const [connectionStatus, setConnectionStatus] = useState('');
  useEffect(() => {
    if (params.get('refreshOnBlur') !== 'true' || !scope || !mounted) return;
    const onBlur = () => void scope.refreshIfStale();
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [scope, mounted]);

  const welcomeSuggestions: WebShellWelcomeSuggestionsOptions = {
    contextKey: params.get('contextKey') ?? 'fixture-account',
    getContext: (workspace) =>
      `Host context for ${workspace.displayName ?? workspace.cwd}`,
    onScopeChange: setScope,
    render:
      params.get('render') === 'custom'
        ? ({ suggestions, onSelect }) => (
            <div aria-label="Host task suggestions">
              {suggestions.map(({ title }, index) => (
                <button
                  key={index}
                  type="button"
                  style={{ border: '1px solid', padding: '0.25rem 0.75rem' }}
                  onClick={() => onSelect(index)}
                >
                  Use {title}
                </button>
              ))}
            </div>
          )
        : undefined,
  };

  return (
    <>
      <div style={{ display: 'flex', gap: '1rem', padding: '0.5rem' }}>
        <button
          type="button"
          disabled={!scope || !mounted}
          aria-busy={pending > 0}
          onClick={() => {
            if (!scope) return;
            setPending((value) => value + 1);
            void scope
              .refreshIfStale()
              .finally(() => setPending((value) => value - 1));
          }}
        >
          Refresh suggestions
        </button>
        <button type="button" onClick={() => setMounted((value) => !value)}>
          {mounted ? 'Unmount Web Shell' : 'Mount Web Shell'}
        </button>
        <output data-testid="welcome-suggestions-workspace">
          {mounted ? (scope?.workspace.id ?? 'none') : 'none'}
        </output>
        <output data-testid="welcome-suggestions-connection">
          {connectionStatus}
        </output>
      </div>
      {mounted && (
        <WebShellWithProviders
          baseUrl={params.get('daemon') ?? location.origin}
          token={params.get('token') ?? undefined}
          workspaceId={params.get('workspaceId') ?? undefined}
          language="en"
          theme="light"
          sidebar={false}
          onConnectionChange={setConnectionStatus}
          welcomeSuggestions={welcomeSuggestions}
        />
      )}
    </>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TestHost />
  </StrictMode>,
);
