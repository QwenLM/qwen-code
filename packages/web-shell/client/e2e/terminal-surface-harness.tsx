/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Mounts the production ManagedTerminalPanel against a real daemon terminal
// endpoint. The Managed relay is unavailable in local verification, so the
// provider's ticket endpoint is a stub returning the daemon bearer token in
// base64url form (the shape the relay consumes verbatim) and webSocketUrl
// points at the daemon's /terminal route. Only ticket issuance is stubbed;
// the panel, dialog guards, and PTY transport are production code.

import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nProvider } from '../i18n';
import { ThemeProvider, type WebShellTheme } from '../themeContext';
import { ManagedTerminalPanel } from '../components/managed/ManagedTerminalPanel';
import { newManagedTerminalId } from '../components/managed/managed-terminal-protocol';

const params = new URLSearchParams(window.location.search);
// The dev CSP widens connect-src from the ?daemon= http origin; derive ws here.
const daemon = (params.get('daemon') ?? '').replace(/^http/, 'ws');
const ticket = params.get('ticket') ?? '';
const cwd = params.get('cwd') ?? '';
const theme = (params.get('theme') ?? 'dark') as WebShellTheme;

const provider = {
  ticket: async () => ({ ticket, expiresInSeconds: 300 }),
  webSocketUrl: (_sessionId: string, terminalId: string) =>
    `${daemon}/terminal?terminalId=${encodeURIComponent(terminalId)}&replay=1&cwd=${encodeURIComponent(cwd)}`,
};

function Harness() {
  const [entry, setEntry] = useState(() => ({
    session: 0,
    terminalId: newManagedTerminalId(),
  }));
  const [open, setOpen] = useState(true);
  const sessionId = `harness-session-${entry.session}`;
  return (
    <div style={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <div style={{ padding: 8, display: 'flex', gap: 8 }}>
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
      {open && (
        <ManagedTerminalPanel
          key={`${sessionId}:${entry.terminalId}`}
          terminal={provider}
          sessionId={sessionId}
          terminalId={entry.terminalId}
          clientId="harness-client"
          onClose={() => setOpen(false)}
          restoreFocus={() => {
            (
              document.querySelector('[data-harness-switch]') as HTMLElement
            )?.focus();
          }}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <ThemeProvider value={theme}>
    <I18nProvider language="en">
      <Harness />
    </I18nProvider>
  </ThemeProvider>,
);
