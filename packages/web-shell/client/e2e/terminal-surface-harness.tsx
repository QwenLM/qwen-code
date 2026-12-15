/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Mounts the production ManagedTerminalPanel against a real daemon terminal
// endpoint, reproducing the production mount (scoped Web Shell root, portal
// root, theme classes, global stylesheet) so dialog geometry and theme are
// real. The Managed relay is unavailable in local verification, so the
// provider's ticket endpoint is a stub returning the daemon bearer token in
// base64url form (the shape the relay consumes verbatim) and webSocketUrl
// points at the daemon's /terminal route. Only ticket issuance is stubbed;
// the panel, dialog guards, and PTY transport are production code.
//
// Launch requirements (the daemon's CSWSH gate and workspace selector):
//   node dist/cli.js serve --port 0 --hostname 127.0.0.1 --workspace <ws> \
//     --allow-origin http://127.0.0.1:<vite-port>
//   ?daemon=<http origin>&ticket=<base64url token>&cwd=<workspace>&theme=dark
// Without --allow-origin the cross-origin upgrade is refused (403); without
// cwd the route closes 4002. Missing inputs render a harness notice instead
// of retrying forever.

import '../styles/globals.css';
import '../styles/standalone.css';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { createRoot } from 'react-dom/client';
import appStyles from '../App.module.css';
import { I18nProvider } from '../i18n';
import { WebShellPortalRootContext } from '../portalRoot';
import { ThemeProvider, type WebShellTheme } from '../themeContext';
import { ManagedTerminalPanel } from '../components/managed/ManagedTerminalPanel';
import { newManagedTerminalId } from '../components/managed/managed-terminal-protocol';
import {
  buildHarnessTerminalUrl,
  harnessMissingInputs,
} from '../components/terminal/harness-terminal-url';

const params = new URLSearchParams(window.location.search);
const daemon = params.get('daemon') ?? '';
const ticket = params.get('ticket') ?? '';
const cwd = params.get('cwd') ?? '';
const theme = (params.get('theme') ?? 'dark') as WebShellTheme;
const missing = harnessMissingInputs(daemon, ticket, cwd);

document.documentElement.classList.remove('theme-dark', 'theme-light', 'dark');
document.documentElement.classList.add(
  theme === 'light' ? 'theme-light' : 'theme-dark',
  ...(theme === 'light' ? [] : ['dark']),
);

const provider = {
  ticket: async () => ({ ticket, expiresInSeconds: 300 }),
  webSocketUrl: (_sessionId: string, terminalId: string) =>
    buildHarnessTerminalUrl(daemon, terminalId, cwd),
};

function Harness() {
  const [entry, setEntry] = useState(() => ({
    session: 0,
    terminalId: newManagedTerminalId(),
  }));
  const [open, setOpen] = useState(true);
  const [portalRoot, setPortalRoot] = useState<HTMLElement | null>(null);
  const sessionId = `harness-session-${entry.session}`;
  const rootClassName = [
    appStyles.app,
    theme === 'light' ? appStyles.themeLight : appStyles.themeDark,
    theme === 'light' ? undefined : 'dark',
  ]
    .filter(Boolean)
    .join(' ');

  // Controls live in the portal root (the dialog's own portal container) and
  // opt back into pointer events / a top stacking context so they stay
  // clickable while the modal dialog is open (R1-7).
  const controls = (
    <div
      style={{
        position: 'fixed',
        bottom: 0,
        left: 0,
        zIndex: 2147483647,
        pointerEvents: 'auto',
        padding: 8,
        display: 'flex',
        gap: 8,
        background: 'transparent',
      }}
    >
      <button
        type="button"
        data-harness-switch
        onClick={() =>
          setEntry({
            session: entry.session + 1,
            terminalId: newManagedTerminalId(),
          })
        }
      >
        Switch session
      </button>
      <button type="button" data-harness-reopen onClick={() => setOpen(true)}>
        Reopen
      </button>
      <span data-harness-session>{sessionId}</span>
    </div>
  );

  return (
    <ThemeProvider value={theme}>
      <I18nProvider language="en">
        <WebShellPortalRootContext.Provider value={portalRoot}>
          <div
            className={rootClassName}
            data-web-shell-root
            data-web-shell-shadcn
            style={{ minHeight: '100vh', height: 'auto', overflow: 'visible' }}
          >
            {missing.length > 0 ? (
              <div role="alert" style={{ padding: 24 }}>
                Harness missing launch inputs: {missing.join(', ')}. See the
                header comment for the daemon --allow-origin / cwd launch line.
              </div>
            ) : (
              open && (
                <ManagedTerminalPanel
                  key={`${sessionId}:${entry.terminalId}`}
                  terminal={provider}
                  sessionId={sessionId}
                  terminalId={entry.terminalId}
                  clientId="harness-client"
                  onClose={() => setOpen(false)}
                  restoreFocus={() => {
                    (
                      document.querySelector(
                        '[data-harness-switch]',
                      ) as HTMLElement
                    )?.focus();
                  }}
                />
              )
            )}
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
            {portalRoot && createPortal(controls, portalRoot)}
          </div>
        </WebShellPortalRootContext.Provider>
      </I18nProvider>
    </ThemeProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Harness />);
