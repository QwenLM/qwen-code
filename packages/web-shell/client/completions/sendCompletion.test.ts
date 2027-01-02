import { describe, expect, it } from 'vitest';
import { parseSendCommand } from '../utils/sendCommand';
import {
  createSendArgumentCompleter,
  resolveSendCompletionCwd,
} from './sendCompletion';
import { getSlashCommandCompletionResult } from './slashCompletion';

const complete = createSendArgumentCompleter({
  workspaces: [
    { value: 'web', label: 'web', cwd: '/work/web' },
    { value: 'backend', label: 'Backend', cwd: '/work/backend' },
    { value: '/work/my repo', label: 'repo', cwd: '/work/my repo' },
    { value: '--daemon', label: '--daemon', cwd: '/work/--daemon' },
    { value: '--workspace', label: '--workspace', cwd: '/work/--workspace' },
  ],
  currentWorkspaceCwd: '/work/web',
  resolveWorkspace: (value) =>
    ['backend', 'backend-id'].includes(value.toLowerCase())
      ? '/work/backend'
      : value,
  sessionsFor: (cwd) =>
    cwd === '/work/backend'
      ? [
          { value: 'kid-1', label: 'Docs pass' },
          { value: 'kid-2', label: 'Fix build' },
        ]
      : cwd === '/work/web'
        ? [{ value: 'own-1', label: 'Here' }]
        : undefined,
  optionDetail: (option) => `about ${option}`,
});

const applies = (line: string) =>
  complete(line)?.items.map((item) => item.apply) ?? null;

describe('send argument completion', () => {
  it.each([
    ['/send --session-id ', '/work/web'],
    ['/send --workspace backend --session-id ', '/work/backend'],
    ['/send --workspace managed:docs --session-id ', undefined],
    ['/send --daemon peer --workspace backend --session-id ', undefined],
  ])('selects the local session catalog while typing %s', (line, expected) => {
    const workspaces = [
      { id: 'backend', cwd: '/work/backend', primary: false, trusted: true },
    ];
    expect(resolveSendCompletionCwd(line, workspaces, '/work/web')).toBe(
      expected,
    );
    expect(parseSendCommand(line.slice('/send'.length))).toMatchObject({
      ok: false,
      error: 'missing-value',
      option: '--session-id',
    });
  });

  it('never replaces a typed Managed target with a colliding local label', () => {
    const managedComplete = createSendArgumentCompleter({
      workspaces: [
        { value: 'local', label: 'managed:docs', cwd: '/work/local' },
      ],
      currentWorkspaceCwd: '/work/local',
      resolveWorkspace: (value) =>
        value === 'managed:docs' ? '/work/local' : value,
      sessionsFor: () => [{ value: 's1', label: 'Local session' }],
      optionDetail: () => '',
    });
    expect(managedComplete('/send --workspace managed:docs')).toBeNull();
    expect(
      managedComplete('/send --workspace managed:docs --session-id '),
    ).toBeNull();
  });

  it('keeps the status row out of the way once a query is typed', () => {
    const managedComplete = createSendArgumentCompleter({
      workspaces: [{ value: 'web', label: 'web', cwd: '/work/web' }],
      managed: [],
      managedStatus: 'Loading Managed workspaces…',
      currentWorkspaceCwd: '/work/web',
      resolveWorkspace: (value) => value,
      sessionsFor: () => undefined,
      optionDetail: () => '',
    });
    const result = managedComplete('/send --workspace ');
    expect(
      result?.items.some(
        (item) => item.id === 'managed-status' && item.disabled,
      ),
    ).toBe(true);
    expect(managedComplete('/send --workspace zzz')).toBeNull();
  });

  it('filters Managed targets while the workspace value is typed', () => {
    const managedComplete = createSendArgumentCompleter({
      workspaces: [{ value: 'web', label: 'web', cwd: '/work/web' }],
      managed: [{ value: 'managed:docs', label: 'Managed · Docs · docs' }],
      currentWorkspaceCwd: '/work/web',
      resolveWorkspace: (value) => value,
      sessionsFor: () => undefined,
      optionDetail: () => '',
    });
    expect(
      managedComplete('/send --workspace managed:do')?.items.map(
        (item) => item.apply,
      ),
    ).toEqual(['/send --workspace managed:docs ']);
    expect(
      managedComplete('/send --workspace managed:docs --session-id'),
    ).toBeNull();
  });

  it('offers the options first, and nothing once the message starts', () => {
    expect(applies('/send ')).toEqual([
      '/send --workspace ',
      '/send --session-id ',
    ]);
    expect(applies('/send --s')).toEqual(['/send --session-id ']);
    expect(complete('/send check the build')).toBeNull();
    expect(complete('/send --workspace web fix it')).toBeNull();
    expect(complete('/sendx')).toBeUndefined();
    expect(complete('/send')).toBeNull();
  });

  it('offers workspaces, quoting a path with spaces', () => {
    expect(applies('/send --workspace ')).toEqual([
      '/send --workspace web ',
      '/send --workspace backend ',
      '/send --workspace "/work/my repo" ',
      '/send --workspace "--daemon" ',
      '/send --workspace "--workspace" ',
    ]);
    expect(applies('/send --workspace back')).toEqual([
      '/send --workspace backend ',
    ]);
  });

  it.each(['--daemon', '--workspace'])(
    'parses the completed workspace %s as a local destination',
    (workspace) => {
      const line = applies(`/send --workspace ${workspace}`)?.[0];
      expect(parseSendCommand(`${line?.slice('/send'.length)}hello`)).toEqual({
        ok: true,
        workspace,
        message: 'hello',
      });
    },
  );

  it('never offers local workspaces or sessions for a linked send', () => {
    expect(complete('/send --daemon peer --workspace ')).toBeNull();
    expect(complete('/send --daemon peer --session-id ')).toBeNull();
    expect(
      complete('/send --workspace web --daemon peer --session-id '),
    ).toBeNull();
  });

  it("offers the chosen workspace's sessions, or the current one's", () => {
    expect(applies('/send --workspace Backend --session-id ')).toEqual([
      '/send --workspace Backend --session-id kid-1 ',
      '/send --workspace Backend --session-id kid-2 ',
    ]);
    expect(applies('/send --workspace backend-id --session-id fix')).toEqual([
      '/send --workspace backend-id --session-id kid-2 ',
    ]);
    expect(applies('/send --workspace backend --session-id fix')).toEqual([
      '/send --workspace backend --session-id kid-2 ',
    ]);
    expect(applies('/send --session-id ')).toEqual([
      '/send --session-id own-1 ',
    ]);
    expect(
      complete('/send --workspace backend --session-id kid-1 '),
    ).toBeNull();
    expect(
      complete('/send --workspace "/work/my repo" --session-id '),
    ).toBeNull();
  });

  it('plugs into the slash menu at the right offsets', () => {
    const text = 'first line\n/send --workspace ba';
    const result = getSlashCommandCompletionResult(
      text,
      text.length,
      [],
      [],
      'en',
      (key) => key,
      undefined,
      false,
      complete,
    );
    expect(result).toMatchObject({
      from: 'first line\n'.length,
      to: text.length,
      items: [{ apply: '/send --workspace backend ' }],
    });
  });
});
