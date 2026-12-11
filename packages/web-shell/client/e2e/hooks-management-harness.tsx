import React from 'react';
import ReactDOM from 'react-dom/client';
import '../styles/standalone.css';
import { DaemonWorkspaceProvider } from '../daemon/workspace/DaemonWorkspaceProvider';
import { I18nProvider } from '../i18n';
import { DialogShell } from '../components/dialogs/DialogShell';
import { WorkspaceHooksDialog } from '../components/dialogs/WorkspaceHooksDialog';

const params = new URLSearchParams(window.location.search);
const cwd = params.get('workspaceCwd') ?? '/tmp/qwen-hooks-mgmt-e2e';
document.documentElement.classList.add('theme-dark', 'dark');

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <DaemonWorkspaceProvider
      baseUrl={window.location.origin}
      workspaceCwd={cwd}
      autoConnect
    >
      <I18nProvider language={params.get('lang') ?? 'en'}>
        <DialogShell title="Hooks" size="md" onClose={() => {}}>
          <WorkspaceHooksDialog workspaceCwd={cwd} />
        </DialogShell>
      </I18nProvider>
    </DaemonWorkspaceProvider>
  </React.StrictMode>,
);
