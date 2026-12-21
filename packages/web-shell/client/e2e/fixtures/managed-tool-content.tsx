import { createRoot } from 'react-dom/client';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import { WebShellThemeId } from '../../themeContext';

const params = new URLSearchParams(window.location.search);

createRoot(document.getElementById('root')!).render(
  <ManagedAgentWebShell
    sessionId={params.get('session') ?? undefined}
    baseUrl={params.get('api') ?? window.location.origin}
    productScope="managed-s6-test:actor"
    getHeaders={() => ({ 'X-Qwen-Tenant-Id': 'managed-s6-test' })}
    enableWorkspaceBinding
    modelPresets={[{ agentId: 'agent-a', label: 'Model A' }]}
    language={params.get('language') === 'zh-CN' ? 'zh-CN' : 'en'}
    theme={
      params.get('theme') === 'dark'
        ? WebShellThemeId.Dark
        : WebShellThemeId.Light
    }
    style={{ height: '100%' }}
  />,
);
