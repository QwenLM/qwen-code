import { createRoot } from 'react-dom/client';
import '../../styles/globals.css';
import { I18nProvider } from '../../i18n';
import { createJavaManagedAgentProvider } from '../../components/managed/java-managed-agent-provider';
import { ManagedTrajectoryView } from '../../trajectory/ManagedTrajectoryView';

// Real-environment fixture: the provider talks to a local contract-faithful
// HTTP/SSE server (no Playwright route mocks). ?api= points at it.
const api =
  new URLSearchParams(window.location.search).get('api') ??
  window.location.origin;

const provider = createJavaManagedAgentProvider({
  baseUrl: api,
  productScope: 'managed-trajectory-real:actor',
  getHeaders: () => ({ 'X-Qwen-Tenant-Id': 'managed-trajectory-real' }),
});

createRoot(document.getElementById('root')!).render(
  <div
    className="dark"
    data-web-shell-root=""
    data-web-shell-shadcn=""
    style={{
      height: '100%',
      background: 'var(--background)',
      color: 'var(--foreground)',
    }}
  >
    <I18nProvider language="en">
      <ManagedTrajectoryView
        provider={provider}
        sessionId="s1"
        clientId="real-client"
        session={{
          capabilities: {
            canSend: false,
            canCancel: false,
            tasks: false,
            actions: false,
            artifacts: true,
            diagnostics: true,
            modelAttempts: true,
            workspaceTurns: false,
          },
        }}
      />
    </I18nProvider>
  </div>,
);
