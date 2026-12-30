import { createRoot } from 'react-dom/client';
import {
  ManagedAgentWebShell,
  type ManagedAgentWebShellProps,
} from '../../ManagedAgentWebShell';
import { renderManagedAgentWebShell } from '../../managed-host';
import { WebShellThemeId } from '../../themeContext';

const params = new URLSearchParams(window.location.search);
const props: ManagedAgentWebShellProps = {
  sessionId: params.get('session') ?? undefined,
  baseUrl: params.get('api') ?? window.location.origin,
  productScope: 'managed-s6-test:actor',
  getHeaders: () => ({ 'X-Qwen-Tenant-Id': 'managed-s6-test' }),
  enableWorkspaceBinding: true,
  modelPresets: [{ agentId: 'agent-a', label: 'Model A' }],
  language: params.get('language') === 'zh-CN' ? 'zh-CN' : 'en',
  theme:
    params.get('theme') === 'dark'
      ? WebShellThemeId.Dark
      : WebShellThemeId.Light,
  style: { height: '100%' },
};
const root = document.getElementById('root')!;

if (params.get('shadow') === '1') {
  const shadowRoot = root.attachShadow({ mode: 'open' });
  const container = document.createElement('div');
  container.style.height = '100%';
  shadowRoot.append(container);
  renderManagedAgentWebShell(container, props);
} else {
  createRoot(root).render(<ManagedAgentWebShell {...props} />);
}
