/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type {
  DaemonSession,
  DaemonWorkspaceCapability,
} from '@qwen-code/sdk/daemon';
import {
  getDaemonErrorCode,
  getStandaloneConnectionState,
  isDaemonErrorExplicitlyNonRetryable,
  isStandaloneDaemonSession,
  resolveActionSessionContext,
  resolveCreationWorkspaceCwd,
  resolveDraftSessionContext,
  resolveLiveSessionWorkspaceCwd,
  resolveProviderSessionContext,
  restoreSessionContextMatches,
  sessionContextKey,
} from './session-context.js';

describe('workspace for session creation', () => {
  const draft = {
    context: { kind: 'workspace', cwd: '/old' },
    selected: undefined,
    locked: undefined,
    connected: '/old',
    capabilities: undefined,
    workspaces: [],
  } as const;

  it('allows the connected cwd when missing from a legacy catalog', () => {
    expect(resolveCreationWorkspaceCwd(draft)).toBe('/old');
  });

  it('rejects a missing workspace other than the connected cwd', () => {
    expect(() =>
      resolveCreationWorkspaceCwd({ ...draft, connected: '/other' }),
    ).toThrow('unavailable or untrusted');
  });

  it('rejects an explicitly untrusted connected workspace', () => {
    const entry = {
      id: 'old',
      cwd: '/old',
      primary: true,
      trusted: false,
      removable: false,
    };
    expect(() =>
      resolveCreationWorkspaceCwd({ ...draft, workspaces: [entry] }),
    ).toThrow('unavailable or untrusted');
  });
});

describe('session context', () => {
  it('normalizes legacy workspace inputs at the provider boundary', () => {
    expect(
      resolveProviderSessionContext(undefined, '/project', '/primary'),
    ).toEqual({ kind: 'workspace', cwd: '/project' });
    expect(
      resolveProviderSessionContext(undefined, undefined, '/primary'),
    ).toEqual({ kind: 'workspace', cwd: '/primary' });
  });

  it('accepts matching explicit workspace inputs after path normalization', () => {
    expect(
      resolveProviderSessionContext(
        { kind: 'workspace', cwd: 'C:\\repo\\' },
        'C:/repo',
        '/primary',
      ),
    ).toEqual({ kind: 'workspace', cwd: 'C:\\repo\\' });
  });

  it('rejects conflicting or workspace-qualified non-workspace contexts', () => {
    expect(() =>
      resolveProviderSessionContext(
        { kind: 'workspace' } as unknown as Parameters<
          typeof resolveProviderSessionContext
        >[0],
        undefined,
        undefined,
      ),
    ).toThrow('Workspace session context requires a cwd');
    expect(() =>
      resolveProviderSessionContext(
        { kind: 'workspace', cwd: '/one' },
        '/two',
        undefined,
      ),
    ).toThrow('sessionContext.cwd conflicts with workspaceCwd');
    expect(() =>
      resolveProviderSessionContext(
        { kind: 'standalone' },
        '/primary',
        undefined,
      ),
    ).toThrow('standalone session context cannot include workspaceCwd');
    expect(() =>
      resolveProviderSessionContext({ kind: 'live' }, '/primary', undefined),
    ).toThrow('live session context cannot include workspaceCwd');
  });

  it('does not treat an inherited workspace as a conflict for explicit non-workspace contexts', () => {
    expect(
      resolveProviderSessionContext(
        { kind: 'standalone' },
        undefined,
        '/primary',
      ),
    ).toEqual({ kind: 'standalone' });
  });

  it('uses the active context only when an action supplies no override', () => {
    expect(
      resolveActionSessionContext(undefined, undefined, {
        kind: 'standalone',
      }),
    ).toEqual({ kind: 'standalone' });
    expect(
      resolveActionSessionContext(undefined, '/project', {
        kind: 'standalone',
      }),
    ).toEqual({ kind: 'workspace', cwd: '/project' });
  });

  it('rejects standalone-shaped connection state from another source', () => {
    expect(
      getStandaloneConnectionState({
        sourceType: 'default',
        context: { kind: 'standalone' },
        projectlessOutputDirectory: '/output',
        workingDirectory: { state: 'ready' },
      } as unknown as DaemonSession),
    ).toBeUndefined();
  });

  it('identifies standalone sessions by sourceType and context alone', () => {
    expect(isStandaloneDaemonSession(undefined)).toBe(false);
    expect(
      isStandaloneDaemonSession({
        sourceType: 'standalone',
        context: { kind: 'standalone' },
      } as unknown as DaemonSession),
    ).toBe(true);
    expect(
      isStandaloneDaemonSession({
        sourceType: 'standalone',
      } as unknown as DaemonSession),
    ).toBe(false);
    expect(
      isStandaloneDaemonSession({
        sourceType: 'standalone',
        context: { kind: 'workspace' },
      } as unknown as DaemonSession),
    ).toBe(false);
    expect(
      isStandaloneDaemonSession({
        sourceType: 'default',
        context: { kind: 'standalone' },
      } as unknown as DaemonSession),
    ).toBe(false);
  });

  it('resolves one uniquely trusted non-primary Live runtime', () => {
    expect(
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'primary',
            cwd: '/project',
            primary: true,
            trusted: true,
          },
          {
            id: 'live',
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toBe('/conversations');
  });

  it('opens a Live session on a daemon serving a single project', () => {
    // The reported failure: one project workspace, so the daemon withholds
    // `multi_workspace_sessions` (it counts user workspaces and drops the Live
    // entry as internal) while advertising the Live workspace in the same
    // payload. Shape copied from a real 0.24.3 `/capabilities`.
    expect(
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['realtime_voice_web', 'session_load'],
        modelServices: [],
        workspaces: [
          {
            id: 'b3b7ec583d548205',
            cwd: '/Users/me/Desktop/qwen-code',
            primary: true,
            trusted: true,
          },
          {
            id: '6899bd1e20ba5254',
            cwd: '/Users/me/Documents/Qwen Code/Conversations',
            displayName: 'Conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toBe('/Users/me/Documents/Qwen Code/Conversations');
  });

  it('fails closed for missing, ambiguous, or untrusted Live runtimes', () => {
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: [],
        modelServices: [],
        workspaces: [],
      }),
    ).toThrow('does not advertise a Live session runtime');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [],
      }),
    ).toThrow('does not advertise a Live session runtime');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live-1',
            cwd: '/one',
            primary: false,
            trusted: true,
            kind: 'live',
          },
          {
            id: 'live-2',
            cwd: '/two',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toThrow('multiple Live session runtimes');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '/conversations',
            primary: false,
            trusted: false,
            kind: 'live',
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 7,
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          } as unknown as DaemonWorkspaceCapability,
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '/conversations',
            trusted: true,
            kind: 'live',
          } as unknown as DaemonWorkspaceCapability,
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: 'C:\\conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
          {
            id: 'other',
            cwd: 'C:/conversations/',
            primary: false,
            trusted: true,
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
          {
            id: 'live',
            cwd: '/other',
            primary: false,
            trusted: true,
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: '',
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '',
            primary: false,
            trusted: true,
            kind: 'live',
          },
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            primary: false,
            trusted: true,
            kind: 'live',
          } as unknown as DaemonWorkspaceCapability,
        ],
      }),
    ).toThrow('not uniquely trusted');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        modelServices: [],
        workspaces: [],
      } as unknown as Parameters<typeof resolveLiveSessionWorkspaceCwd>[0]),
    ).toThrow('does not advertise a Live session runtime');
    expect(() =>
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: { live: '/conversations' },
      } as unknown as Parameters<typeof resolveLiveSessionWorkspaceCwd>[0]),
    ).toThrow('does not advertise a Live session runtime');
    expect(
      resolveLiveSessionWorkspaceCwd({
        v: 1,
        mode: 'native',
        features: ['multi_workspace_sessions'],
        modelServices: [],
        workspaces: [
          {
            id: 'live',
            cwd: '/conversations',
            primary: false,
            trusted: true,
            kind: 'live',
          },
          {
            id: 'other',
            cwd: 7,
            primary: false,
            trusted: true,
          } as unknown as DaemonWorkspaceCapability,
        ],
      }),
    ).toBe('/conversations');
  });

  it('builds stable keys and reads structured daemon error codes', () => {
    expect(sessionContextKey({ kind: 'workspace', cwd: 'C:\\repo\\' })).toBe(
      'workspace:C:/repo',
    );
    expect(sessionContextKey({ kind: 'standalone' })).toBe('standalone');
    expect(
      restoreSessionContextMatches(undefined, {
        kind: 'workspace',
        cwd: '/primary',
      }),
    ).toBe(true);
    expect(restoreSessionContextMatches(undefined, { kind: 'live' })).toBe(
      false,
    );
    expect(
      restoreSessionContextMatches(
        { kind: 'workspace', cwd: '/same' },
        { kind: 'workspace', cwd: '/same' },
      ),
    ).toBe(true);
    expect(
      restoreSessionContextMatches(
        { kind: 'workspace', cwd: '/one' },
        { kind: 'workspace', cwd: '/two' },
      ),
    ).toBe(false);
    expect(
      restoreSessionContextMatches(
        { kind: 'standalone' },
        { kind: 'standalone' },
      ),
    ).toBe(true);
    expect(
      restoreSessionContextMatches({ kind: 'live' }, { kind: 'live' }),
    ).toBe(true);
    expect(
      restoreSessionContextMatches({ kind: 'standalone' }, undefined),
    ).toBe(false);
    expect(
      getDaemonErrorCode({ body: { code: 'working_directory_missing' } }),
    ).toBe('working_directory_missing');
    expect(getDaemonErrorCode(new Error('no body'))).toBeUndefined();
    expect(
      isDaemonErrorExplicitlyNonRetryable({
        body: { code: 'working_directory_compromised', retryable: false },
      }),
    ).toBe(true);
    expect(
      isDaemonErrorExplicitlyNonRetryable({
        body: { code: 'working_directory_missing', retryable: true },
      }),
    ).toBe(false);
  });

  it('resolves standalone and empty-workspace session contexts safely', async () => {
    const { daemonClientSessionContext } = await import('./session-context.js');
    expect(
      daemonClientSessionContext({
        session: {
          sessionId: 'sa-1',
          workspaceCwd: '',
          attached: false,
          sourceType: 'standalone',
          context: { kind: 'standalone' },
        },
        workspaceCwd: '',
      } as unknown as Parameters<typeof daemonClientSessionContext>[0]),
    ).toEqual({ kind: 'standalone' });
    expect(
      daemonClientSessionContext({
        session: {
          sessionId: 'ws-empty',
          workspaceCwd: '',
          attached: false,
        },
        workspaceCwd: '',
      } as unknown as Parameters<typeof daemonClientSessionContext>[0]),
    ).toBeUndefined();
  });
});

describe('resolveDraftSessionContext', () => {
  it('lets the pending pick win over the connection context', () => {
    expect(
      resolveDraftSessionContext(
        { kind: 'workspace', cwd: '/picked' },
        { kind: 'workspace', cwd: '/leftover' },
        undefined,
      ),
    ).toEqual({ kind: 'workspace', cwd: '/picked' });
    expect(
      resolveDraftSessionContext(
        { kind: 'standalone' },
        { kind: 'workspace', cwd: '/work' },
        'session-1',
      ),
    ).toEqual({ kind: 'standalone' });
  });

  it('keeps a live session on its own context', () => {
    expect(
      resolveDraftSessionContext(
        undefined,
        { kind: 'workspace', cwd: '/work' },
        'session-1',
      ),
    ).toEqual({ kind: 'workspace', cwd: '/work' });
    expect(
      resolveDraftSessionContext(undefined, undefined, 'session-1'),
    ).toBeUndefined();
  });

  it('drops the leftover workspace context of a session-less draft', () => {
    // The #16992 rule: a terminated session's workspace context is not
    // inherited into a draft that starts elsewhere.
    expect(
      resolveDraftSessionContext(
        undefined,
        { kind: 'workspace', cwd: '/leftover' },
        undefined,
      ),
    ).toBeUndefined();
  });

  it('keeps non-workspace contexts for a session-less draft', () => {
    expect(
      resolveDraftSessionContext(undefined, { kind: 'standalone' }, undefined),
    ).toEqual({ kind: 'standalone' });
    expect(
      resolveDraftSessionContext(undefined, { kind: 'live' }, undefined),
    ).toEqual({ kind: 'live' });
    expect(
      resolveDraftSessionContext(undefined, undefined, undefined),
    ).toBeUndefined();
  });
});
