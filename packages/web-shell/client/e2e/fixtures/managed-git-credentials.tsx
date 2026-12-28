import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ManagedGitCredentialsDialog } from '../../components/managed/ManagedGitCredentialsDialog';
import { JavaManagedAgentClient } from '../../components/managed/java-managed-agent-client';
import { I18nProvider } from '../../i18n';
import { WebShellPortalRootContext } from '../../portalRoot';
import '../../styles/globals.css';

const client = new JavaManagedAgentClient({ baseUrl: window.location.origin });

function Fixture() {
  const [open, setOpen] = useState(false);
  return (
    <I18nProvider language="en">
      <button onClick={() => setOpen(true)}>Open credentials</button>
      <WebShellPortalRootContext.Provider
        value={document.getElementById('portal')}
      >
        {open && (
          <ManagedGitCredentialsDialog
            client={client}
            workspaceId="one"
            onClose={() => setOpen(false)}
          />
        )}
      </WebShellPortalRootContext.Provider>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Fixture />);
