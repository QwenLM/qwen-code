import React, { useState } from 'react';
import ReactDOM from 'react-dom/client';
import '../styles/globals.css';
import '../styles/standalone.css';
import appStyles from '../App.module.css';
import { DaemonSessionProvider } from '../daemon/session/DaemonSessionProvider';
import { DaemonWorkspaceProvider } from '../daemon/workspace/DaemonWorkspaceProvider';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { ThemeProvider, WebShellThemeId } from '../themeContext';
import { DialogShell } from '../components/dialogs/DialogShell';
import { WorkspaceHooksDialog } from '../components/dialogs/WorkspaceHooksDialog';

const params = new URLSearchParams(window.location.search);
const cwd = params.get('workspaceCwd') ?? '/tmp/qwen-hooks-mgmt-e2e';
const theme = WebShellThemeId.Dark;
document.documentElement.classList.add('theme-dark', 'dark');

function HarnessRoot() {
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const rootClassName = [appStyles.app, appStyles.themeDark, 'dark']
    .filter(Boolean)
    .join(' ');
  return (
    <ThemeProvider value={theme}>
      <I18nProvider
        language={
          (params.get('lang') ?? 'en') as React.ComponentProps<
            typeof I18nProvider
          >['language']
        }
      >
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <DaemonWorkspaceProvider
            baseUrl={window.location.origin}
            workspaceCwd={cwd}
            autoConnect
          >
            {/* The dialog reads the session connection, so the harness must
                nest the session provider exactly as the app shell does. */}
            <DaemonSessionProvider
              workspaceCwd={cwd}
              prefetchGitBranch={false}
              prefetchSkills={false}
            >
              <div
                className={rootClassName}
                data-web-shell-root
                data-web-shell-shadcn
                style={{ minHeight: '100vh', padding: '24px' }}
              >
                <DialogShell title="Hooks" size="md" onClose={() => {}}>
                  <WorkspaceHooksDialog workspaceCwd={cwd} />
                </DialogShell>
                <div
                  ref={setPortalRoot}
                  data-web-shell-portal-root
                  data-web-shell-shadcn
                  className={rootClassName}
                  style={{
                    position: 'relative',
                    height: 0,
                    minHeight: 0,
                    overflow: 'visible',
                    padding: 0,
                    background: 'transparent',
                  }}
                />
              </div>
            </DaemonSessionProvider>
          </DaemonWorkspaceProvider>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    </ThemeProvider>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <HarnessRoot />
  </React.StrictMode>,
);
