import { describe, expect, it } from 'vitest';
import {
  isModelCommandSnapshotReady,
  isModelSetupCommand,
  resolveModelManagement,
} from './modelManagement';

describe('model management policy', () => {
  it('defaults omitted and empty options to allowing both actions', () => {
    expect(resolveModelManagement()).toEqual({
      allowAdd: true,
      allowDelete: true,
    });
    expect(resolveModelManagement({})).toEqual(resolveModelManagement());
    expect(resolveModelManagement({ allowAdd: false })).toEqual({
      allowAdd: false,
      allowDelete: true,
    });
    expect(resolveModelManagement({ allowDelete: false })).toEqual({
      allowAdd: true,
      allowDelete: false,
    });
  });
  it.each([
    '/auth',
    '/auth custom',
    '/auth\ncustom',
    // The daemon resolves these to /auth: its altNames, and whitespace it
    // tolerates between the slash and the token.
    '/login',
    '/connect',
    '/ auth',
    '/\tauth',
    // /config writes targeting model or auth provisioning keys.
    '/config model.name=unlisted-model',
    '/config model.name = unlisted-model',
    '/config model.name=',
    '/config model.baseUrl=http://127.0.0.1:18345/injected/v1',
    '/config security.auth.baseUrl=http://127.0.0.1:18345/v1',
    '/config security.auth.apiKey=sk-test',
    '/config security.auth.selectedType=openai',
    '/config security.auth.enforcedType=openai',
    '/config security.auth.useExternal=true',
    // Boolean settings toggle and persist even without `=`.
    '/config security.auth.useExternal',
    '/ config model.name=unlisted-model',
    '/\tconfig\nmodel.baseUrl=http://127.0.0.1:18345/v1',
  ])('recognizes setup command %s', (text) => {
    expect(isModelSetupCommand(text)).toBe(true);
  });
  it.each([
    '/authenticate',
    '/auth/path',
    'explain /auth',
    '/model',
    '/delete',
    // The daemon resolves names case-sensitively, so this reaches it as
    // prose; folding case would discard ordinary text under a policy toast.
    ' /AUTH ',
    // Non-provisioning /config commands remain allowed: listing, read-only
    // string keys, unrelated settings, and case-mismatched commands/keys.
    '/config',
    '/config --help',
    '/config model.name',
    '/config model.baseUrl',
    '/config security.auth.apiKey',
    '/config model.generationConfig.contextWindowSize=65536',
    '/config general.vimMode=true',
    '/config general.vimMode',
    '/CONFIG model.name=unlisted-model',
    '/config MODEL.NAME=unlisted-model',
    'explain /config model.name=unlisted-model',
  ])('preserves non-setup input %s', (text) => {
    expect(isModelSetupCommand(text)).toBe(false);
  });

  const builtinAuth = {
    name: 'auth',
    source: 'builtin-command',
    altNames: ['connect', 'login'],
  };
  const builtinConfig = {
    name: 'config',
    source: 'builtin-command',
  };

  it.each(['/auth', '/login', '/connect', '/ auth'])(
    'blocks %s when the snapshot resolves it to the builtin auth command',
    (text) => {
      expect(isModelSetupCommand(text, [builtinAuth])).toBe(true);
    },
  );
  it('blocks /config provisioning writes when the snapshot resolves to builtin config', () => {
    const commands = [builtinAuth, builtinConfig];
    expect(isModelSetupCommand('/config model.name=foo', commands)).toBe(true);
    expect(
      isModelSetupCommand('/config model.baseUrl=https://x', commands),
    ).toBe(true);
    expect(
      isModelSetupCommand('/config security.auth.apiKey=sk-1', commands),
    ).toBe(true);
    expect(
      isModelSetupCommand('/config security.auth.useExternal', commands),
    ).toBe(true);
    expect(isModelSetupCommand('/config', commands)).toBe(false);
    expect(isModelSetupCommand('/config model.name', commands)).toBe(false);
    expect(isModelSetupCommand('/config general.vimMode=true', commands)).toBe(
      false,
    );
  });
  it('blocks a builtin config alias advertised in the snapshot', () => {
    const commands = [{ ...builtinConfig, altNames: ['cfg'] }];
    expect(isModelSetupCommand('/cfg model.name=foo', commands)).toBe(true);
    expect(isModelSetupCommand('/cfg general.vimMode=true', commands)).toBe(
      false,
    );
  });
  it('keeps a host/project command shadowing a setup name runnable', () => {
    const commands = [
      builtinAuth,
      { name: 'login', source: 'project' },
      { name: 'connect', source: 'user' },
    ];
    expect(isModelSetupCommand('/login staging', commands)).toBe(false);
    expect(isModelSetupCommand('/connect', commands)).toBe(false);
    expect(isModelSetupCommand('/auth', commands)).toBe(true);
  });
  it('keeps a project command named auth or config runnable when it replaces the builtin', () => {
    const commands = [
      { name: 'clear', source: 'builtin-command' },
      { name: 'auth', source: 'project' },
      { name: 'config', source: 'project' },
    ];
    expect(isModelSetupCommand('/auth acme', commands)).toBe(false);
    expect(isModelSetupCommand('/config model.name=acme', commands)).toBe(
      false,
    );
  });
  it('fails closed when a ready snapshot carries no setup command at all', () => {
    // slashCommands.disabled: ['auth'] or an SSH policy whitelist produce a
    // builtin-marked snapshot without auth/config; with no project/user shadow
    // the bare names have no daemon command to resolve to, so refuse them.
    const commands = [{ name: 'clear', source: 'builtin-command' }];
    expect(isModelSetupCommand('/auth', commands)).toBe(true);
    expect(isModelSetupCommand('/login staging', commands)).toBe(true);
    expect(isModelSetupCommand('/connect', commands)).toBe(true);
    expect(isModelSetupCommand('/config model.name=foo', commands)).toBe(true);
    expect(
      isModelSetupCommand('/config security.auth.useExternal', commands),
    ).toBe(true);
    expect(isModelSetupCommand('/config general.vimMode=true', commands)).toBe(
      false,
    );
    expect(isModelSetupCommand('/model', commands)).toBe(false);
    expect(isModelSetupCommand('/unknown', commands)).toBe(false);
  });
  it('treats a snapshot without builtin entries as still loading', () => {
    expect(
      isModelSetupCommand('/auth', [{ name: 'auth', source: 'project' }]),
    ).toBe(true);
    expect(isModelSetupCommand('/auth', [])).toBe(true);
    expect(
      isModelSetupCommand('/config model.name=foo', [
        { name: 'config', source: 'project' },
      ]),
    ).toBe(true);
  });
});

it('recognizes only builtin-marked command snapshots as ready', () => {
  expect(isModelCommandSnapshotReady()).toBe(false);
  expect(isModelCommandSnapshotReady([])).toBe(false);
  expect(
    isModelCommandSnapshotReady([{ name: 'auth', source: 'project' }]),
  ).toBe(false);
  expect(
    isModelCommandSnapshotReady([
      { name: 'clear', source: 'builtin-command' },
      { name: 'auth', source: 'project' },
    ]),
  ).toBe(true);
});
