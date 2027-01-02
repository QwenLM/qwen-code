import { renderManagedAgentWebShell } from '../../managed-host';

const params = new URLSearchParams(window.location.search);
const baseUrl = params.get('daemon') ?? '';
const sessionId = params.get('session') ?? 'real-s5-session';
const root = document.getElementById('root');

if (root) {
  renderManagedAgentWebShell(root, {
    sessionId,
    baseUrl,
    productScope: 'managed-realroute:test',
    getHeaders: () => ({ 'X-Qwen-Tenant-Id': 'managed-realroute' }),
    enableWorkspaceBinding: true,
    language: 'en',
    style: { height: '100%' },
  });
}
