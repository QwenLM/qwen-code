import { describe, expect, it } from 'vitest';
import {
  getSendWorkspace,
  isManagedSend,
  parseSendCommand,
  resolveSendWorkspace,
  shouldRefuseManagedDraft,
} from './sendCommand';

it('refuses a Managed send with an inline Codex chip but allows literal @codex text', () => {
  const draftText = '/send --workspace managed:docs ask @codex';
  const hidden = new Set<string>();
  expect(shouldRefuseManagedDraft(draftText, { draftText }, hidden)).toBe(
    false,
  );
  expect(
    shouldRefuseManagedDraft(
      draftText,
      { draftText, codexTags: [{ id: 'builtin:codex', serialized: '@codex' }] },
      hidden,
    ),
  ).toBe(true);
});

describe('parseSendCommand', () => {
  it.each([
    '--session-id --workspace managed:docs run',
    '--session-id a --session-id b --workspace managed:docs run',
    '--session-id= --workspace managed:docs run',
    '--session-id\n--workspace managed:docs run',
    '--workspace="managed:docs" run',
  ])(
    'finds a later Managed --workspace even after an earlier option error: %s',
    (args) => {
      expect(isManagedSend(args)).toBe(true);
      expect(getSendWorkspace(args)).toBeNull();
    },
  );

  it('agrees with parseSendCommand on space-separated equals syntax', () => {
    expect(isManagedSend('--workspace = "managed:docs" run')).toBe(false);
    expect(parseSendCommand('--workspace = "managed:docs" run')).toMatchObject({
      workspace: '=',
    });
  });

  it('does not match managed: text inside another option value', () => {
    const args = '--session-id "x --workspace managed:docs" hello';
    expect(isManagedSend(args)).toBe(false);
    expect(getSendWorkspace(args)).not.toBeNull();
  });

  it('reserves the Managed prefix in any case', () => {
    expect(isManagedSend('--workspace MANAGED:ws look')).toBe(true);
    expect(getSendWorkspace('--workspace MANAGED:ws look')).toBeNull();
    expect(getSendWorkspace('--workspace "Managed:ws look')).toBeNull();
    expect(parseSendCommand('--workspace Managed:ws look')).toMatchObject({
      ok: true,
      workspace: 'Managed:ws',
    });
  });

  it('falls back to the local id for a workspace named like the prefix', () => {
    const local = {
      id: 'loc-1',
      displayName: 'Managed:docs',
      cwd: '/work/local',
      trusted: true,
      primary: true,
    };
    expect(resolveSendWorkspace([local], 'Managed:docs')).toBe('Managed:docs');
    expect(resolveSendWorkspace([local], 'loc-1')).toBe('/work/local');
  });

  it('never completes a Managed target as a local workspace', () => {
    const args = '--workspace " managed:ws " look';
    expect(getSendWorkspace(args)).toBeNull();
    const local = {
      id: 'local',
      displayName: 'managed:ws',
      cwd: '/work/local',
      trusted: true,
      primary: true,
    };
    expect(resolveSendWorkspace([local], 'managed:ws')).toBe('managed:ws');
    expect(resolveSendWorkspace([local], 'local')).toBe('/work/local');
    expect(parseSendCommand(args)).toEqual({
      ok: true,
      workspace: 'managed:ws',
      message: 'look',
    });
  });

  it('treats a Managed selector prefix case-insensitively', () => {
    expect(getSendWorkspace('--workspace MANAGED:ws look')).toBeNull();
    expect(getSendWorkspace('--workspace "Managed:ws look')).toBeNull();
    expect(parseSendCommand('--workspace MANAGED:ws look')).toEqual({
      ok: true,
      workspace: 'MANAGED:ws',
      message: 'look',
    });
  });

  it('keeps a malformed Managed or linked target out of the model', () => {
    expect(getSendWorkspace('--workspace --daemon managed:ws look')).toBeNull();
    expect(getSendWorkspace('--workspace "" managed:ws look')).toBeNull();
    expect(getSendWorkspace('--workspace --daemon peer look')).toBeNull();
    expect(getSendWorkspace('--workspace "" look')).toBeNull();
    expect(
      getSendWorkspace('--workspace "" tell me about managed:sessions'),
    ).toBeNull();
    expect(getSendWorkspace('tell me about managed:sessions')).toBeUndefined();
  });

  it('takes everything after the options as the message', () => {
    expect(
      parseSendCommand(
        ' --workspace backend --session-id abc-1 check the build\nthen report',
      ),
    ).toEqual({
      ok: true,
      workspace: 'backend',
      sessionId: 'abc-1',
      message: 'check the build\nthen report',
    });
  });

  it('starts a new session in the current workspace without options', () => {
    expect(parseSendCommand(' hello there')).toEqual({
      ok: true,
      message: 'hello there',
    });
  });

  it('keeps an option-like local workspace name as a value', () => {
    expect(parseSendCommand('--workspace --workspace hello')).toEqual({
      ok: true,
      workspace: '--workspace',
      message: 'hello',
    });
  });

  it('reads quoted and = values', () => {
    expect(
      parseSendCommand(`--workspace "/work/my repo" --session-id=x1 go`),
    ).toEqual({
      ok: true,
      workspace: '/work/my repo',
      sessionId: 'x1',
      message: 'go',
    });
  });

  it('treats options after the message as message text', () => {
    expect(parseSendCommand('fix --workspace and --daemon parsing')).toEqual({
      ok: true,
      message: 'fix --workspace and --daemon parsing',
    });
  });

  it('reads a linked target without treating it as a local workspace', () => {
    const args = '--workspace "/work/my repo" --daemon=peer --session-id=x1 go';
    expect(parseSendCommand(args)).toEqual({
      ok: true,
      daemon: 'peer',
      workspace: '/work/my repo',
      sessionId: 'x1',
      message: 'go',
    });
    expect(getSendWorkspace(args)).toBeNull();
    expect(getSendWorkspace('--workspace a --daemon ')).toBeNull();
  });

  it.each([
    ['--daemon peer go', '--workspace'],
    ['--daemon peer --workspace --session-id id go', '--workspace'],
    ['--daemon --workspace a go', '--daemon'],
    ['--workspace --daemon peer go', '--workspace'],
    ['--daemon="" --workspace a go', '--daemon'],
    ['--session-id --daemon peer --workspace a go', '--session-id'],
  ])('rejects a missing value in %s', (args, option) => {
    expect(parseSendCommand(args)).toEqual({
      ok: false,
      error: 'missing-value',
      option,
    });
  });

  it('rejects two daemon options', () => {
    expect(parseSendCommand('--daemon a --daemon b --workspace x go')).toEqual({
      ok: false,
      error: 'duplicate-option',
      option: '--daemon',
    });
  });

  it('refuses a missing message, value, or a repeated option', () => {
    expect(parseSendCommand('--workspace backend')).toEqual({
      ok: false,
      error: 'missing-message',
    });
    expect(parseSendCommand('--session-id')).toEqual({
      ok: false,
      error: 'missing-value',
      option: '--session-id',
    });
    expect(parseSendCommand('--workspace "/unterminated go')).toEqual({
      ok: false,
      error: 'missing-value',
      option: '--workspace',
    });
    expect(parseSendCommand('--workspace a --workspace b go')).toEqual({
      ok: false,
      error: 'duplicate-option',
      option: '--workspace',
    });
  });
});
