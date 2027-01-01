/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-protocol/child/methods.js';
import {
  DELETE_TOOL_NAME,
  ToolConfirmationOutcome,
  type Config,
} from '@qwen-code/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonSessionAccessPlugin,
  hasSessionAccess,
  isPathWithinRoot,
  resolveAccessScope,
  resolveCanonicalPath,
} from './daemon-session-access.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return realpath(dir);
}

function makePermissionRequest(
  sessionId: string,
  toolCallId: string,
  toolName = 'Read',
): RequestPermissionRequest {
  return {
    sessionId,
    options: [
      {
        optionId: ToolConfirmationOutcome.ProceedSession,
        name: 'Allow for this session',
        kind: 'allow_always',
      },
      {
        optionId: ToolConfirmationOutcome.ProceedOnce,
        name: 'Allow',
        kind: 'allow_once',
      },
      {
        optionId: ToolConfirmationOutcome.Cancel,
        name: 'Reject',
        kind: 'reject_once',
      },
    ],
    toolCall: {
      toolCallId,
      status: 'pending',
      title: `Read external file`,
      content: [
        { type: 'content', content: { type: 'text', text: 'Read file' } },
      ],
      _meta: { toolName },
    },
  };
}

describe('DaemonSessionAccessPlugin (#22417)', () => {
  it('validates resolveAccessScope responses and rejects roots/control chars/mismatched directories', async () => {
    const dir = await makeTempDir('qwen-access-scope-');
    const file = path.join(dir, 'a.txt');
    await writeFile(file, 'hello');

    const okWorkspace = await resolveAccessScope(
      {
        extMethod: vi.fn(async () => ({ root: dir, generation: 'gen-1' })),
      },
      'sess-1',
      file,
      false,
    );
    expect(okWorkspace).toEqual({
      target: file,
      root: dir,
      generation: 'gen-1',
    });

    const okDir = await resolveAccessScope(
      {
        extMethod: vi.fn(async () => ({ root: dir })),
      },
      'sess-1',
      file,
      false,
    );
    expect(okDir).toEqual({ target: file, root: dir, generation: undefined });

    // Rejects filesystem root
    const fsRoot = path.parse(dir).root;
    await expect(
      resolveAccessScope(
        { extMethod: vi.fn(async () => ({ root: fsRoot, generation: 'g' })) },
        'sess-1',
        file,
        false,
      ),
    ).resolves.toBeUndefined();

    // Rejects mismatched directory when generation is omitted
    const parent = path.dirname(dir);
    await expect(
      resolveAccessScope(
        { extMethod: vi.fn(async () => ({ root: parent })) },
        'sess-1',
        file,
        false,
      ),
    ).resolves.toBeUndefined();

    // Rejects missing file when allowMissingFile is false, allows when true
    const missingFile = path.join(dir, 'new-sub', 'b.txt');
    await expect(
      resolveAccessScope(
        { extMethod: vi.fn(async () => ({ root: path.join(dir, 'new-sub') })) },
        'sess-1',
        missingFile,
        false,
      ),
    ).resolves.toBeUndefined();
    await expect(
      resolveAccessScope(
        { extMethod: vi.fn(async () => ({ root: path.join(dir, 'new-sub') })) },
        'sess-1',
        missingFile,
        true,
      ),
    ).resolves.toEqual({
      target: missingFile,
      root: path.join(dir, 'new-sub'),
      generation: undefined,
    });
  });

  it('matches directory grants for nested subdirectories and requires exact workspace generation', () => {
    const grants = new Map<string, string | undefined>([
      ['/dir-a', undefined],
      ['/ws-b', 'gen-1'],
    ]);
    expect(
      hasSessionAccess(grants, {
        target: '/dir-a/sub/file.txt',
        root: '/dir-a/sub',
      }),
    ).toBe(true);
    expect(
      hasSessionAccess(grants, {
        target: '/ws-b/pkg/file.txt',
        root: '/ws-b',
        generation: 'gen-1',
      }),
    ).toBe(true);
    expect(
      hasSessionAccess(grants, {
        target: '/ws-b/pkg/file.txt',
        root: '/ws-b',
        generation: 'gen-2',
      }),
    ).toBe(false);
  });

  it('offers scoped workspace grant, caches after re-validation, and invalidates when generation changes', async () => {
    const workDir = await makeTempDir('qwen-access-work-');
    const otherRoot = await makeTempDir('qwen-access-other-');
    const nestedDir = path.join(otherRoot, 'pkg');
    await mkdir(nestedDir, { recursive: true });
    const targetA = path.join(nestedDir, 'a.txt');
    const targetB = path.join(otherRoot, 'b.txt');
    await writeFile(targetA, 'A');
    await writeFile(targetB, 'B');

    let generation = 'gen-1';
    const extMethod = vi.fn(async () => ({ root: otherRoot, generation }));
    const plugin = new DaemonSessionAccessPlugin();
    const config = {
      getPermissionMode: () => 'auto',
      getWorkingDir: () => workDir,
      getTargetDir: () => workDir,
      permission: { getAdditionalDirectories: () => [] },
    } as unknown as Config;

    plugin.connect(
      { extMethod },
      { isTrustedParent: () => true, getSessionConfig: () => config },
    );
    const [hook] = plugin.getHooks();

    // First read in nestedDir asks and offers allow_session_workspace.
    const hookRes1 = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-1',
      tool_name: 'Read',
      tool_input: { file_path: targetA },
    });
    expect(hookRes1).toMatchObject({ decision: 'ask' });
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.resolveSessionAccess,
      { callerSessionId: 'sess-1', directory: nestedDir },
    );

    const send = vi.fn(async (req: RequestPermissionRequest) => {
      expect(
        req.options.some(
          (o) => o.optionId === ToolConfirmationOutcome.ProceedSession,
        ),
      ).toBe(false);
      expect(req.options).toContainEqual({
        optionId: 'allow_session_workspace',
        kind: 'allow_always',
        name: `Allow access to this workspace for this session\n${otherRoot}`,
      });
      return {
        outcome: {
          outcome: 'selected' as const,
          optionId: 'allow_session_workspace',
        },
      };
    });

    const resolved1 = await plugin.interceptPermission(
      makePermissionRequest('sess-1', 'call-1'),
      send,
    );
    expect(resolved1).toEqual({
      outcome: {
        outcome: 'selected',
        optionId: ToolConfirmationOutcome.ProceedOnce,
      },
    });

    // Sibling file in same workspace with same generation needs no prompt.
    const hookRes2 = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-2',
      tool_name: 'Read',
      tool_input: { file_path: targetB },
    });
    expect(hookRes2).toBeUndefined();

    // Changing workspace generation invalidates the cached grant.
    generation = 'gen-2';
    const hookRes3 = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-3',
      tool_name: 'Read',
      tool_input: { file_path: targetA },
    });
    expect(hookRes3).toMatchObject({ decision: 'ask' });
  });

  it('cancels without storing a grant if workspace generation changes while awaiting approval', async () => {
    const workDir = await makeTempDir('qwen-access-stale-work-');
    const otherRoot = await makeTempDir('qwen-access-stale-other-');
    const file = path.join(otherRoot, 'a.txt');
    await writeFile(file, 'A');

    let generation = 'gen-1';
    const extMethod = vi.fn(async () => ({ root: otherRoot, generation }));
    const plugin = new DaemonSessionAccessPlugin();
    const config = {
      getPermissionMode: () => 'auto',
      getWorkingDir: () => workDir,
      getTargetDir: () => workDir,
      permission: { getAdditionalDirectories: () => [] },
    } as unknown as Config;
    plugin.connect(
      { extMethod },
      { isTrustedParent: () => true, getSessionConfig: () => config },
    );
    const [hook] = plugin.getHooks();

    await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-stale',
      tool_name: 'Read',
      tool_input: { file_path: file },
    });

    const resolved = await plugin.interceptPermission(
      makePermissionRequest('sess-1', 'call-stale'),
      async () => {
        generation = 'gen-2';
        return {
          outcome: { outcome: 'selected', optionId: 'allow_session_workspace' },
        };
      },
    );
    expect(resolved).toEqual({ outcome: { outcome: 'cancelled' } });

    // Confirm no grant was stored.
    const nextRes = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-after',
      tool_name: 'Read',
      tool_input: { file_path: file },
    });
    expect(nextRes).toMatchObject({ decision: 'ask' });
  });

  it('keeps one-time prompt only for empty resolver replies and symlink escapes', async () => {
    const workDir = await makeTempDir('qwen-access-sym-work-');
    const outsideDir = await makeTempDir('qwen-access-sym-out-');
    const outsideFile = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideFile, 'secret');
    const linkPath = path.join(workDir, 'escape.txt');
    await symlink(outsideFile, linkPath);

    const extMethod = vi.fn(async () => ({}));
    const plugin = new DaemonSessionAccessPlugin();
    const config = {
      getPermissionMode: () => 'auto',
      getWorkingDir: () => workDir,
      getTargetDir: () => workDir,
      permission: { getAdditionalDirectories: () => [] },
    } as unknown as Config;
    plugin.connect(
      { extMethod },
      { isTrustedParent: () => true, getSessionConfig: () => config },
    );
    const [hook] = plugin.getHooks();

    // Symlink inside workspace escaping outside must ask without querying or offering a grant.
    const symHook = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-sym',
      tool_name: 'Read',
      tool_input: { file_path: linkPath },
    });
    expect(symHook).toMatchObject({ decision: 'ask' });
    expect(extMethod).not.toHaveBeenCalled();

    await plugin.interceptPermission(
      makePermissionRequest('sess-1', 'call-sym'),
      async (req) => {
        expect(req.options.map((o) => o.optionId)).toEqual([
          ToolConfirmationOutcome.ProceedOnce,
          ToolConfirmationOutcome.Cancel,
        ]);
        return {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedOnce,
          },
        };
      },
    );
  });

  it('scopes ~/.qwen/projects and ~/.qwen/tmp to the current project, uses sessionCwd for Bash, and strips ProceedPersist', async () => {
    const qwenDir = await makeTempDir('qwen-access-cfg-');
    vi.stubEnv('QWEN_HOME', qwenDir);
    const workDir = await makeTempDir('qwen-access-ws-');
    const otherProjTranscriptDir = path.join(qwenDir, 'projects', 'other-proj');
    const otherProjTempDir = path.join(qwenDir, 'tmp', 'other-proj');
    const ownTempDir = path.join(qwenDir, 'tmp', 'this-proj');
    const externalDir = await makeTempDir('qwen-access-ext-');
    await mkdir(otherProjTranscriptDir, { recursive: true });
    await mkdir(otherProjTempDir, { recursive: true });
    await mkdir(ownTempDir, { recursive: true });

    const otherTranscript = path.join(otherProjTranscriptDir, 'other.jsonl');
    const otherTempFile = path.join(otherProjTempDir, 'cache.txt');
    const ownTempFile = path.join(ownTempDir, 'own.txt');
    await writeFile(otherTranscript, '{}');
    await writeFile(otherTempFile, 'other');
    await writeFile(ownTempFile, 'own');

    const extMethod = vi.fn(async () => ({ root: externalDir }));
    const plugin = new DaemonSessionAccessPlugin();
    const config = {
      getPermissionMode: () => 'auto',
      getWorkingDir: () => workDir,
      getTargetDir: () => workDir,
      permission: { getAdditionalDirectories: () => [] },
      storage: { getProjectTempDir: () => ownTempDir },
    } as unknown as Config;
    plugin.connect(
      { extMethod },
      { isTrustedParent: () => true, getSessionConfig: () => config },
    );
    const [hook] = plugin.getHooks();

    // Another project's transcript and temp dirs must NOT be auto-allowed.
    await expect(
      hook!.action({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        transcript_path: '/t.jsonl',
        cwd: workDir,
        tool_use_id: 'call-other-proj',
        tool_name: 'Read',
        tool_input: { file_path: otherTranscript },
      }),
    ).resolves.toMatchObject({ decision: 'ask' });

    await expect(
      hook!.action({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        transcript_path: '/t.jsonl',
        cwd: workDir,
        tool_use_id: 'call-other-tmp',
        tool_name: 'Read',
        tool_input: { file_path: otherTempFile },
      }),
    ).resolves.toMatchObject({ decision: 'ask' });

    // Current project's own temp dir IS allowed without prompting.
    await expect(
      hook!.action({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        transcript_path: '/t.jsonl',
        cwd: workDir,
        tool_use_id: 'call-own-tmp',
        tool_name: 'Read',
        tool_input: { file_path: ownTempFile },
      }),
    ).resolves.toBeUndefined();

    // Bash without explicit cwd defaults to sessionCwd (workDir != process.cwd()).
    await expect(
      hook!.action({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        transcript_path: '/t.jsonl',
        cwd: workDir,
        tool_use_id: 'call-bash-in-ws',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      }),
    ).resolves.toBeUndefined();

    // Bash targeting an external dir must strip ProceedPersist (allow_always).
    await expect(
      hook!.action({
        hook_event_name: 'PreToolUse',
        session_id: 'sess-1',
        transcript_path: '/t.jsonl',
        cwd: workDir,
        tool_use_id: 'call-bash-ext',
        tool_name: 'Bash',
        tool_input: { command: 'ls', directory: externalDir },
      }),
    ).resolves.toMatchObject({ decision: 'ask' });

    await plugin.interceptPermission(
      {
        sessionId: 'sess-1',
        options: [
          {
            optionId: ToolConfirmationOutcome.ProceedPersist,
            name: 'Always allow "ls"',
            kind: 'allow_always',
          },
          {
            optionId: ToolConfirmationOutcome.ProceedOnce,
            name: 'Allow',
            kind: 'allow_once',
          },
          {
            optionId: ToolConfirmationOutcome.Cancel,
            name: 'Reject',
            kind: 'reject_once',
          },
        ],
        toolCall: {
          toolCallId: 'call-bash-ext',
          status: 'pending',
          title: 'Run ls',
          content: [],
          _meta: { toolName: 'Bash' },
        },
      },
      async (req) => {
        expect(req.options.map((o) => o.optionId)).toEqual([
          ToolConfirmationOutcome.ProceedOnce,
          ToolConfirmationOutcome.Cancel,
          'allow_session_directory',
        ]);
        return {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedOnce,
          },
        };
      },
    );
  });

  it('resolves Glob cross-workspace access from absolute pattern root with or without path', async () => {
    const workDir = await makeTempDir('qwen-access-glob-a-');
    const otherDir = await makeTempDir('qwen-access-glob-b-');

    const extMethod = vi.fn(async () => ({
      root: otherDir,
      generation: 'gen-b',
    }));
    const plugin = new DaemonSessionAccessPlugin();
    const config = {
      getPermissionMode: () => 'auto',
      getWorkingDir: () => workDir,
      getTargetDir: () => workDir,
      permission: { getAdditionalDirectories: () => [] },
    } as unknown as Config;
    plugin.connect(
      { extMethod },
      { isTrustedParent: () => true, getSessionConfig: () => config },
    );
    const [hook] = plugin.getHooks();

    // Case 1: Glob({ pattern: "/B/**/*.ts" }) with path omitted.
    const res1 = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-glob-no-path',
      tool_name: 'Glob',
      tool_input: { pattern: `${otherDir}/**/*.ts` },
    });
    expect(res1).toMatchObject({ decision: 'ask' });
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.resolveSessionAccess,
      { callerSessionId: 'sess-1', directory: otherDir },
    );

    await plugin.interceptPermission(
      makePermissionRequest('sess-1', 'call-glob-no-path', 'Glob'),
      async (req) => {
        expect(req.options.map((o) => o.optionId)).toEqual([
          ToolConfirmationOutcome.ProceedOnce,
          ToolConfirmationOutcome.Cancel,
          'allow_session_workspace',
        ]);
        return {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedOnce,
          },
        };
      },
    );

    // Case 2: Glob({ path: "/A", pattern: "/B/**/*.ts" }) where absolute pattern overrides path.
    extMethod.mockClear();
    const res2 = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-glob-override-path',
      tool_name: 'Glob',
      tool_input: { path: workDir, pattern: `${otherDir}/**/*.ts` },
    });
    expect(res2).toMatchObject({ decision: 'ask' });
    expect(extMethod).toHaveBeenCalledWith(
      SERVE_CONTROL_EXT_METHODS.resolveSessionAccess,
      { callerSessionId: 'sess-1', directory: otherDir },
    );
  });

  it('gates subagents, avoids touching fs on unsafe network paths, and strips control chars from ask reasons', async () => {
    const workDir = await makeTempDir('qwen-access-sec-work-');
    const outsideDir = await makeTempDir('qwen-access-sec-out-');
    const outsideFile = path.join(outsideDir, 'secret.env');
    await writeFile(outsideFile, 'SECRET=1');

    // R1-7: Network-shaped paths must never reach realpathSync.native.
    const realpathSpy = vi.spyOn(realpathSync, 'native');
    expect(resolveCanonicalPath('//attacker.example/share/x')).toBe(
      '//attacker.example/share/x',
    );
    expect(resolveCanonicalPath('/net/host/x')).toBe('/net/host/x');
    expect(realpathSpy).not.toHaveBeenCalled();

    const extMethod = vi.fn(async () => ({}));
    const plugin = new DaemonSessionAccessPlugin();
    const config = {
      getPermissionMode: () => 'auto',
      getWorkingDir: () => workDir,
      getTargetDir: () => workDir,
      permission: { getAdditionalDirectories: () => [] },
    } as unknown as Config;
    plugin.connect(
      { extMethod },
      { isTrustedParent: () => true, getSessionConfig: () => config },
    );
    const [hook] = plugin.getHooks();

    // R1-5: Subagent calls inherit Auto mode and must still ask on external targets.
    const subRes = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      agent_id: 'sub-1',
      tool_use_id: 'call-sub-read',
      tool_name: 'Read',
      tool_input: { file_path: outsideFile },
    });
    expect(subRes).toMatchObject({ decision: 'ask' });

    // R1-7 via PreToolUse: /net/host/x asks without touching realpath or extMethod.
    extMethod.mockClear();
    realpathSpy.mockClear();
    const netRes = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-net',
      tool_name: 'Read',
      tool_input: { file_path: '/net/host/x' },
    });
    expect(netRes).toMatchObject({ decision: 'ask' });
    expect(extMethod).not.toHaveBeenCalled();
    expect(
      realpathSpy.mock.calls.some(([p]) => String(p).includes('/net/host')),
    ).toBe(false);

    // R1-9: Control chars / ANSI sequences are stripped from ask reason strings.
    const dirtyPath = path.join(outsideDir, 'evil\u001b[8mhidden\nline.txt');
    const dirtyRes = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-dirty',
      tool_name: 'Read',
      tool_input: { file_path: dirtyPath },
    });
    expect(dirtyRes).toMatchObject({ decision: 'ask' });
    expect((dirtyRes as { reason?: string }).reason).not.toMatch(/\p{Cc}/u);

    // R2-1: Canonical Delete tool matches the PreToolUse regex, asks, strips ProceedPersist, and offers scoped grant.
    expect(isPathWithinRoot(path.join(workDir, '..cache', 'x'), workDir)).toBe(
      true,
    );
    expect(new RegExp(hook!.matcher!).test(DELETE_TOOL_NAME)).toBe(true);
    const deleteExtMethod = vi.fn(async () => ({ root: outsideDir }));
    plugin.connect(
      { extMethod: deleteExtMethod },
      { isTrustedParent: () => true, getSessionConfig: () => config },
    );
    const delRes = await hook!.action({
      hook_event_name: 'PreToolUse',
      session_id: 'sess-1',
      transcript_path: '/t.jsonl',
      cwd: workDir,
      tool_use_id: 'call-delete-ext',
      tool_name: DELETE_TOOL_NAME,
      tool_input: { file_path: outsideFile },
    });
    expect(delRes).toMatchObject({ decision: 'ask' });
    await plugin.interceptPermission(
      {
        sessionId: 'sess-1',
        options: [
          {
            optionId: ToolConfirmationOutcome.ProceedPersist,
            name: 'Always allow Delete',
            kind: 'allow_always',
          },
          {
            optionId: ToolConfirmationOutcome.ProceedOnce,
            name: 'Allow',
            kind: 'allow_once',
          },
          {
            optionId: ToolConfirmationOutcome.Cancel,
            name: 'Reject',
            kind: 'reject_once',
          },
        ],
        toolCall: {
          toolCallId: 'call-delete-ext',
          status: 'pending',
          title: 'Delete external file',
          content: [],
          _meta: { toolName: DELETE_TOOL_NAME },
        },
      },
      async (req) => {
        expect(req.options.map((o) => o.optionId)).toEqual([
          ToolConfirmationOutcome.ProceedOnce,
          ToolConfirmationOutcome.Cancel,
          'allow_session_directory',
        ]);
        return {
          outcome: {
            outcome: 'selected',
            optionId: ToolConfirmationOutcome.ProceedOnce,
          },
        };
      },
    );
  });
});
