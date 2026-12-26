import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import { WebShellThemeId } from '../../themeContext';

const params = new URLSearchParams(window.location.search);

// Mirror the production app root (main.tsx) so effect double-invocation is
// exercised by the managed E2E fixtures too.
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ManagedAgentWebShell
      sessionId={params.get('session') ?? undefined}
      baseUrl={window.location.origin}
      productScope="managed-ui-test:actor"
      getHeaders={() => ({ 'X-Qwen-Tenant-Id': 'managed-ui-test' })}
      enableWorkspaceBinding
      enableServiceStatus={params.get('status') === '1'}
      hostSessionOnly={params.get('home') === '1'}
      modelPresets={[
        { agentId: 'agent-a', label: 'Model A' },
        { agentId: 'agent-b', label: 'Model B' },
      ]}
      language={
        params.get('language') === 'zh-CN'
          ? 'zh-CN'
          : params.get('language') === 'ru'
            ? 'ru'
            : 'en'
      }
      theme={
        params.get('theme') === 'light'
          ? WebShellThemeId.Light
          : WebShellThemeId.Dark
      }
      style={{ height: '100%' }}
    />
  </StrictMode>,
);
