import { describe, expect, it } from 'vitest';
import { canOpenSenderSession } from './senderNavigation';

const workspaces = [
  {
    cwd: '/work/primary',
    primary: true,
    trusted: true,
  },
  {
    cwd: '/work/foreign',
    primary: false,
    trusted: true,
  },
  {
    cwd: '/work/untrusted',
    primary: false,
    trusted: false,
  },
] as never;

describe('canOpenSenderSession', () => {
  const host = {
    currentSessionId: 'self',
    currentSessionSummary: {
      sessionId: 'self',
      workspaceCwd: '/work/primary',
    },
    currentWorkspaceCwd: '/work/primary',
    workspaces,
  };

  it('allows a sender in a trusted workspace and blocks an untrusted one', () => {
    expect(
      canOpenSenderSession({
        ...host,
        targetWorkspaceCwd: '/work/foreign',
      }),
    ).toBe(true);
    expect(
      canOpenSenderSession({
        ...host,
        targetWorkspaceCwd: '/work/untrusted',
      }),
    ).toBe(false);
  });

  it('blocks a foreign workspace when the sidebar is locked', () => {
    expect(
      canOpenSenderSession({
        ...host,
        lockedWorkspaceCwd: '/work/primary',
        targetWorkspaceCwd: '/work/foreign',
      }),
    ).toBe(false);
  });

  it('blocks a daemon-link foreign path absent from the catalog', () => {
    expect(
      canOpenSenderSession({
        ...host,
        targetWorkspaceCwd: '/remote/daemon-link-workspace',
      }),
    ).toBe(false);
  });

  it('blocks a daemon-link remote caller whose workspace path collides with a local workspace', () => {
    const linked = {
      ...host,
      currentSessionSummary: {
        sessionId: 'self',
        workspaceCwd: '/work/primary',
        parentSessionId: 'daemon-link:grant-1:caller-1',
      },
    };
    expect(
      canOpenSenderSession({
        ...linked,
        targetWorkspaceCwd: '/work/primary',
        targetSessionId: 'caller-1',
      }),
    ).toBe(false);
    expect(
      canOpenSenderSession({
        ...linked,
        targetWorkspaceCwd: '/work/foreign',
        targetSessionId: 'caller-1',
      }),
    ).toBe(false);
    expect(
      canOpenSenderSession({
        ...linked,
        targetWorkspaceCwd: '/work/primary',
        targetSessionId: 'local-session-uuid',
      }),
    ).toBe(true);
  });

  it('keeps the daemon-link collision guard when the live summary is missing or stale', () => {
    expect(
      canOpenSenderSession({
        ...host,
        currentSessionSummary: undefined,
        currentParentSessionId: 'daemon-link:grant-1:caller-1',
        targetWorkspaceCwd: '/work/primary',
        targetSessionId: 'caller-1',
      }),
    ).toBe(false);
    expect(
      canOpenSenderSession({
        ...host,
        currentSessionSummary: {
          sessionId: 'other',
          workspaceCwd: '/work/primary',
          parentSessionId: 'stale-parent',
        },
        currentParentSessionId: 'daemon-link:grant-1:caller-1',
        targetWorkspaceCwd: '/work/primary',
        targetSessionId: 'caller-1',
      }),
    ).toBe(false);
  });

  it('fails closed until the current session lineage resolves', () => {
    expect(
      canOpenSenderSession({
        ...host,
        currentSessionSummary: undefined,
        currentParentSessionId: undefined,
        targetWorkspaceCwd: '/work/primary',
        targetSessionId: 'caller-1',
      }),
    ).toBe(false);
    expect(
      canOpenSenderSession({
        ...host,
        currentSessionSummary: undefined,
        currentParentSessionId: 'local-parent',
        targetWorkspaceCwd: '/work/primary',
        targetSessionId: 'caller-1',
      }),
    ).toBe(true);
    expect(
      canOpenSenderSession({
        ...host,
        currentSessionSummary: undefined,
        currentLineageResolved: true,
        targetWorkspaceCwd: '/work/primary',
        targetSessionId: 'caller-1',
      }),
    ).toBe(true);
  });
});
