import { createRoot } from 'react-dom/client';
import '../../styles/globals.css';
import { I18nProvider } from '../../i18n';
import { createJavaManagedAgentProvider } from '../../components/managed/java-managed-agent-provider';
import { ManagedTrajectoryView } from '../../trajectory/ManagedTrajectoryView';

const provider = createJavaManagedAgentProvider({
  baseUrl: window.location.origin,
  productScope: 'managed-trajectory-test:actor',
  getHeaders: () => ({ 'X-Qwen-Tenant-Id': 'managed-trajectory-test' }),
});

const params = new URLSearchParams(window.location.search);
const traceBase = params.get('traceBase');

createRoot(document.getElementById('root')!).render(
  // The managed shell defaults to the dark theme; match it so before/after
  // evidence screenshots share one theme.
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
        sessionId={params.get('session') ?? 's1'}
        clientId="e2e-client"
        buildTraceUrl={
          traceBase ? (traceId) => `${traceBase}${traceId}` : undefined
        }
        session={{
          capabilities: {
            canSend: false,
            canCancel: false,
            tasks: false,
            actions: false,
            artifacts: false,
            diagnostics: true,
            workspaceTurns: false,
          },
        }}
      />
    </I18nProvider>
  </div>,
);
