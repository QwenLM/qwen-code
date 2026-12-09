// @vitest-environment jsdom
/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  OPEN_REMOTE_SESSION_EVENT,
  openSessionHref,
  parseRemoteSessionHref,
  remotePanelLinkOpener,
} from './session-link';

function listen(type: string) {
  const details: unknown[] = [];
  const handler = (event: Event) =>
    details.push((event as CustomEvent<unknown>).detail);
  window.addEventListener(type, handler);
  cleanups.push(() => window.removeEventListener(type, handler));
  return details;
}
const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

const REMOTE =
  'qwen-remote-session://dev.box/child-1?workspace=ws-b&generation=gen-b';

describe('parseRemoteSessionHref', () => {
  it('reads the link name, session and binding', () => {
    expect(parseRemoteSessionHref(REMOTE)).toEqual({
      daemonLink: 'dev.box',
      sessionId: 'child-1',
      workspaceId: 'ws-b',
      workspaceGeneration: 'gen-b',
    });
  });

  it.each([
    'qwen-remote-session://devbox',
    'qwen-remote-session://devbox/a/b',
    'qwen-remote-session://%E0%A4%A/child',
  ])('refuses %s', (href) => {
    expect(parseRemoteSessionHref(href)).toBeUndefined();
  });
});

describe('openSessionHref', () => {
  it('asks the app shell to look up a linked daemon', () => {
    const remote = listen(OPEN_REMOTE_SESSION_EVENT);
    const local = listen('qwen:open-session');
    openSessionHref(REMOTE);
    expect(remote).toEqual([parseRemoteSessionHref(REMOTE)]);
    expect(local).toEqual([]);
  });

  it('opens a plain session link on the page daemon', () => {
    const local = listen('qwen:open-session');
    openSessionHref('qwen-session://child-1?workspace=%2Fsrv%2Fa');
    expect(local).toEqual([
      { sessionId: 'child-1', workspaceCwd: '/srv/a', source: 'session-link' },
    ]);
  });
});

describe('remotePanelLinkOpener', () => {
  const panel = {
    daemonLink: 'devbox',
    origin: 'https://devbox.example',
    workspaceCwd: '/srv/b',
    workspaceGeneration: 'gen-b',
  };

  it("opens the panel daemon's own sessions there, never on the page daemon", () => {
    const remote = listen(OPEN_REMOTE_SESSION_EVENT);
    const local = listen('qwen:open-session');
    const open = remotePanelLinkOpener(panel);
    open('qwen-session://same');
    open('qwen-session://other?workspace=%2Fsrv%2Fother');
    expect(local).toEqual([]);
    expect(remote).toEqual([
      {
        daemonLink: 'devbox',
        sessionId: 'same',
        origin: panel.origin,
        workspaceCwd: '/srv/b',
        workspaceGeneration: 'gen-b',
      },
      // Another workspace there: its generation is not known here.
      {
        daemonLink: 'devbox',
        sessionId: 'other',
        origin: panel.origin,
        workspaceCwd: '/srv/other',
      },
    ]);
  });

  it('looks up a remote link found in the panel like any other', () => {
    const remote = listen(OPEN_REMOTE_SESSION_EVENT);
    remotePanelLinkOpener(panel)(REMOTE);
    expect(remote).toEqual([parseRemoteSessionHref(REMOTE)]);
  });
});
