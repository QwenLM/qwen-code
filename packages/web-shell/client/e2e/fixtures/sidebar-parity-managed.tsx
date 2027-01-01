/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Test-only harness: mounts the REAL ManagedAgentWebShell in host-embedded
 * (navigationTarget) mode, the entry shape whose session list renders
 * ManagedSessionNavigationRow — the Managed consumer of the shared row
 * vocabulary. The spec mocks the Java Managed backend over page.route; no
 * production code is modified or stubbed here.
 */

import { createRoot } from 'react-dom/client';
import { ManagedAgentWebShell } from '../../ManagedAgentWebShell';
import { installWebShellShadowStyles } from '../../shadowDom';
import { WebShellThemeId } from '../../themeContext';

const params = new URLSearchParams(window.location.search);
const workspaceGit = params.has('git');

const navSlot = document.createElement('div');
navSlot.id = 'host-nav-slot';
navSlot.dataset.theme = params.get('theme') === 'light' ? 'light' : 'dark';
document.body.prepend(navSlot);

let root = document.getElementById('root')!;
if (params.has('shadow')) {
  const shadow = root.attachShadow({ mode: 'open' });
  installWebShellShadowStyles(shadow);
  root = shadow.appendChild(document.createElement('div'));
  root.style.height = '100%';
}

createRoot(root).render(
  <ManagedAgentWebShell
    sessionId={params.get('session') ?? undefined}
    baseUrl={window.location.origin}
    productScope="sidebar-parity-test:actor"
    enableWorkspaceBinding={workspaceGit}
    enableWorkspaceGit={workspaceGit}
    getHeaders={() => ({ 'X-Qwen-Tenant-Id': 'sidebar-parity-test' })}
    navigationTarget={navSlot}
    navigationActive
    language="en"
    theme={
      params.get('theme') === 'light'
        ? WebShellThemeId.Light
        : WebShellThemeId.Dark
    }
    style={{ height: '100%' }}
  />,
);
