/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { realpathSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PermissionManager } from '../permissions/permission-manager.js';
import * as webFetchUrl from '../tools/web-fetch-url.js';
import * as paths from '../utils/paths.js';
import * as shellUtils from '../utils/shell-utils.js';
import {
  hookIfMatches,
  hookIfProblem,
  hookRunsForIf,
} from './hook-if-condition.js';
import { HookEventName, HookType, type HookConfig } from './types.js';

const root = '/repo';

afterEach(() => vi.restoreAllMocks());

function runs(
  condition: string,
  toolName: string,
  toolInput: Record<string, unknown>,
  eventName: string = HookEventName.PreToolUse,
): boolean {
  return hookIfMatches(
    condition,
    eventName,
    { cwd: root, tool_name: toolName, tool_input: toolInput },
    root,
  );
}

describe('hookIfMatches', () => {
  it.each([
    ['Bash(git *)', 'FOO=bar git push', true],
    ['Bash(git *)', 'npm test && git push', true],
    ['Bash(git *)', 'npm test', false],
    ['Bash(git *)', 'npm test; git push', true],
    ['Bash(git *)', 'cat log | git apply', true],
    ['Bash(git *)', 'npm test\ngit push', true],
    ['Bash(rm *)', 'echo $(rm -rf /tmp/x)', true],
    ['Bash(rm *)', 'echo `rm -rf /tmp/x`', true],
    ['Bash(rm *)', 'echo $(date)', true],
    ['Bash(rm *)', 'echo date', false],
    ['Bash(rm *)', "bash -c 'rm -rf /tmp/x'", false],
    ['Bash', 'ls', true],
    ['Monitor(tail *)', 'tail -f log', true],
  ])('%s on %j → %s', (condition, command, expected) => {
    const tool = condition.startsWith('Monitor')
      ? 'monitor'
      : 'run_shell_command';
    expect(runs(condition, tool, { command })).toBe(expected);
  });

  it('runs on a command substitution only for a shell rule', () => {
    expect(runs('Edit', 'run_shell_command', { command: 'echo $(x)' })).toBe(
      false,
    );
    expect(
      runs('Monitor(x *)', 'run_shell_command', { command: 'echo $(x)' }),
    ).toBe(false);
    expect(runs('Bash(x *)', 'monitor', { command: 'echo $(x)' })).toBe(true);
  });

  it.each(['run_shell_command', 'monitor'])(
    'dispatches a scoped %s hook when the shell checker reports a substitution',
    (toolName) => {
      const detected = vi
        .spyOn(shellUtils, 'hasShellSubstitution')
        .mockReturnValue(true);
      const command = 'git status';
      expect(runs('Bash(git log)', toolName, { command })).toBe(true);
      expect(detected).toHaveBeenCalledWith(command);
      expect(runs('Read', toolName, { command })).toBe(false);
    },
  );

  it('matches file tools by path', () => {
    expect(runs('Edit(*.ts)', 'edit', { file_path: '/repo/a.ts' })).toBe(true);
    expect(runs('Edit(*.ts)', 'edit', { file_path: '/repo/src/a.ts' })).toBe(
      false,
    );
    expect(
      runs('Edit(**/*.ts)', 'write_file', { file_path: '/repo/src/a.ts' }),
    ).toBe(true);
    expect(runs('Edit(src/**)', 'edit', { file_path: '/repo/src/a.md' })).toBe(
      true,
    );
    expect(runs('Edit(src/**)', 'edit', { file_path: '/repo/lib/a.md' })).toBe(
      false,
    );
  });

  it.each([
    [HookEventName.PreToolUse, 'tool input', 'notes/draft.md'],
    [HookEventName.PreToolUse, 'pattern base', 'reports'],
    [HookEventName.PermissionRequest, 'tool input', 'notes/draft.md'],
    [HookEventName.PermissionRequest, 'pattern base', 'reports'],
  ])(
    '%s leaves a file condition eligible when the %s cannot be resolved locally',
    (eventName, _label, unresolved) => {
      const unavailable = path.resolve(root, unresolved);
      const localCheck = vi
        .spyOn(paths, 'pathHasRedirectorHop')
        .mockImplementation(
          (candidate) => path.resolve(candidate) === unavailable,
        );
      const resolveNative = vi
        .spyOn(realpathSync, 'native')
        .mockImplementation((candidate) => path.resolve(String(candidate)));
      const input = { file_path: path.join(root, 'notes/draft.md') };

      expect(runs('Read(reports/**)', 'read_file', input, eventName)).toBe(
        true,
      );
      expect(runs('Edit(reports/**)', 'read_file', input, eventName)).toBe(
        false,
      );
      expect(localCheck).toHaveBeenCalled();
      expect(
        resolveNative.mock.calls.map(([candidate]) =>
          path.resolve(String(candidate)),
        ),
      ).not.toContain(unavailable);

      if (eventName === HookEventName.PermissionRequest) {
        expect(
          hookIfMatches(
            'Read(reports/**)',
            eventName,
            { cwd: root, tool_name: 'read_file', tool_input: input },
            root,
            undefined,
            'approval',
          ),
        ).toBe(false);
      }

      localCheck.mockReturnValue(false);
      expect(runs('Read(reports/**)', 'read_file', input, eventName)).toBe(
        false,
      );
    },
  );

  it.each([
    ['read_file', 'file_path', 'Read(notes/**)'],
    ['zoom_image', 'file_path', 'Read(notes/**)'],
    ['edit', 'file_path', 'Edit(notes/**)'],
    ['write_file', 'file_path', 'Edit(notes/**)'],
    ['notebook_edit', 'notebook_path', 'Edit(notes/**)'],
    ['grep_search', 'path', 'Read(notes/**)'],
    ['glob', 'path', 'Read(notes/**)'],
    ['list_directory', 'path', 'Read(notes/**)'],
  ])(
    'matches the normalized input path for %s without changing it',
    (tool, parameter, condition) => {
      const path = '  /repo/notes/overview.md  ';
      const input = { [parameter]: path };
      expect(runs(condition, tool, input)).toBe(true);
      expect(input[parameter]).toBe(path);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'interprets an escaped space in a file path as the file tools do',
    () => {
      expect(
        runs('Read(Reference Notes/**)', 'read_file', {
          file_path: String.raw`/repo/Reference\ Notes/index.md`,
        }),
      ).toBe(true);
    },
  );

  it.each(['glob', 'grep_search', 'list_directory'])(
    'uses the path selected by %s even when other path fields are present',
    (tool) => {
      expect(
        runs('Read(notes/**)', tool, {
          path: '  /repo/notes/  ',
          file_path: '/repo/drafts/overview.md',
          notebook_path: '/repo/notebooks/overview.ipynb',
          directory: '/repo/archive',
        }),
      ).toBe(true);
    },
  );

  it.each([true, false])(
    'prepares Read conditions for a file service that resolves the path: %s',
    (readFileUsesResolvedPath) => {
      const findRule = vi
        .spyOn(PermissionManager.prototype, 'findMatchingDenyRule')
        .mockReturnValue(undefined);
      const filePath = '/repo/notes/./overview.md';
      const toolInput = { file_path: `  ${filePath}  ` };
      hookIfMatches(
        'Read(notes/**)',
        HookEventName.PreToolUse,
        { cwd: root, tool_name: 'read_file', tool_input: toolInput },
        root,
        { readFileUsesResolvedPath: () => readFileUsesResolvedPath },
      );

      expect(findRule).toHaveBeenCalledWith(
        expect.objectContaining({
          filePath: readFileUsesResolvedPath
            ? path.resolve(filePath)
            : filePath,
        }),
      );
      expect(toolInput.file_path).toBe(`  ${filePath}  `);
    },
  );

  it.each(['glob', 'grep_search'])(
    'matches a workspace search for dispatch without approving %s by path',
    (toolName) => {
      const getWorkspaceSearchDirectories = () => [root, '/repo/notes'];
      const matches = (
        condition: string,
        toolInput: Record<string, unknown>,
        match: 'dispatch' | 'approval',
      ) =>
        hookIfMatches(
          condition,
          HookEventName.PermissionRequest,
          { cwd: root, tool_name: toolName, tool_input: toolInput },
          root,
          { getWorkspaceSearchDirectories },
          match,
        );

      for (const toolInput of [{}, { path: '' }]) {
        expect(matches('Read(//repo/notes)', toolInput, 'dispatch')).toBe(true);
        expect(matches('Read(//repo/**)', toolInput, 'approval')).toBe(false);
      }
      expect(
        matches('Read(//repo/notes)', { path: '/repo/notes' }, 'approval'),
      ).toBe(false);
    },
  );

  it.each([
    ['Read', 'read_file', { file_path: '/repo/notes/overview.md' }],
    ['Read', 'zoom_image', { file_path: '/repo/notes/diagram.png' }],
    ['Read', 'list_directory', { path: '/repo/notes/drafts' }],
    ['Edit', 'write_file', { file_path: '/repo/notes/overview.md' }],
    ['Edit', 'notebook_edit', { notebook_path: '/repo/notes/index.ipynb' }],
  ])(
    'keeps %s path conditions for %s in the normal permission flow',
    (rule, toolName, toolInput) => {
      const input = { cwd: root, tool_name: toolName, tool_input: toolInput };
      const event = HookEventName.PermissionRequest;
      const condition = `${rule}(notes/**)`;

      expect(hookIfMatches(condition, event, input, root)).toBe(true);
      expect(
        hookIfMatches(condition, event, input, root, undefined, 'approval'),
      ).toBe(false);
      expect(
        hookIfMatches(rule, event, input, root, undefined, 'approval'),
      ).toBe(true);
    },
  );

  it('keeps explicit file path parameter conditions in the normal permission flow', () => {
    const file = '/repo/notes/overview.html';
    const input = {
      cwd: root,
      tool_name: 'artifact',
      tool_input: { file_path: file, title: 'overview' },
    };
    const event = HookEventName.PermissionRequest;
    const matches = (condition: string, mode: 'dispatch' | 'approval') =>
      hookIfMatches(condition, event, input, root, undefined, mode);

    expect(matches(`Artifact(file_path:${file})`, 'dispatch')).toBe(true);
    expect(matches(`Artifact(file_path:${file})`, 'approval')).toBe(false);
    expect(matches('Artifact(title:overview)', 'approval')).toBe(true);
  });

  it.each(['inputPath', 'outputDir', 'working_dir'])(
    'leaves approval for the %s parameter in the normal permission flow',
    (key) => {
      const location = '/repo/notes';
      const input = {
        cwd: root,
        tool_name: 'preview_example',
        tool_input: { [key]: location },
      };
      const event = HookEventName.PermissionRequest;
      const condition = `preview_example(${key}:${location})`;

      expect(hookIfMatches(condition, event, input, root)).toBe(true);
      expect(
        hookIfMatches(condition, event, input, root, undefined, 'approval'),
      ).toBe(false);
    },
  );

  it('keeps checks eligible for unknown media paths and still checks known parameters', () => {
    const input = {
      cwd: root,
      tool_name: 'preview_example',
      tool_input: { format: 'preview' },
    };
    const context = { resolvePreToolUseParams: () => undefined };
    const matches = (condition: string) =>
      hookIfMatches(condition, HookEventName.PreToolUse, input, root, context);

    expect(
      matches('preview_example(inputPath:/repo/notes,format:preview)'),
    ).toBe(true);
    expect(matches('preview_example(inputPath:/repo/notes,format:full)')).toBe(
      false,
    );
    expect(matches('unrelated_example(inputPath:/repo/notes)')).toBe(false);
  });

  it('does not match another tool', () => {
    expect(runs('Bash(git *)', 'edit', { file_path: '/repo/a.ts' })).toBe(
      false,
    );
    expect(runs('Edit', 'run_shell_command', { command: 'ls' })).toBe(false);
  });

  it('matches a local LSP document in relative, absolute, and URI form', () => {
    vi.spyOn(paths, 'pathHasRedirectorHop').mockReturnValue(false);
    vi.spyOn(realpathSync, 'native').mockImplementation((candidate) =>
      String(candidate),
    );
    const projectRoot = path.resolve(root);
    const relative = 'notes/overview.ts';
    const absolute = path.resolve(projectRoot, relative);
    const uri = pathToFileURL(absolute).toString();
    const inputPaths = [relative, absolute, uri];
    const matches = (condition: string, filePath: string) =>
      hookIfMatches(
        condition,
        HookEventName.PreToolUse,
        {
          cwd: projectRoot,
          tool_name: 'lsp',
          tool_input: { filePath, operation: 'hover' },
        },
        projectRoot,
      );

    for (const inputPath of inputPaths) {
      for (const rulePath of inputPaths) {
        expect(
          matches(`Lsp(filePath:${rulePath},operation:hover)`, inputPath),
        ).toBe(true);
      }
      expect(matches('Lsp(filePath:notes/other.ts)', inputPath)).toBe(false);
      expect(
        matches(`Lsp(filePath:${absolute},operation:definition)`, inputPath),
      ).toBe(false);
    }
  });

  it.each(['hover', 'incomingCalls'])(
    'checks the remaining LSP predicates for %s when the backing file is unknown',
    (operation) => {
      const filePath = path.resolve(root, 'notes/index.ts');
      vi.spyOn(paths, 'pathHasRedirectorHop').mockImplementation(
        (candidate) => candidate === filePath,
      );
      const resolveNative = vi.spyOn(realpathSync, 'native');
      const input =
        operation === 'hover'
          ? { operation, filePath }
          : {
              operation,
              callHierarchyItem: { uri: pathToFileURL(filePath).href },
            };

      expect(
        runs(
          `Lsp(filePath:references/index.ts,operation:${operation})`,
          'lsp',
          input,
        ),
      ).toBe(true);
      expect(
        runs(
          'Lsp(filePath:references/index.ts,operation:goToDefinition)',
          'lsp',
          input,
        ),
      ).toBe(false);
      expect(resolveNative).not.toHaveBeenCalledWith(filePath);
    },
  );

  it('checks the remaining Agent predicates when the worktree is unknown', () => {
    const workingDir = 'pending-worktree';
    const absolutePath = path.resolve(root, workingDir);
    const resolveActualPath = realpathSync.native;
    vi.spyOn(realpathSync, 'native').mockImplementation(
      (candidate, options) => {
        if (candidate === absolutePath)
          throw new Error('worktree is unavailable');
        return resolveActualPath(candidate, options);
      },
    );
    const input = { working_dir: workingDir, subagent_type: 'reviewer' };

    expect(
      runs('Agent(working_dir:notes,subagent_type:reviewer)', 'agent', input),
    ).toBe(true);
    expect(
      runs('Agent(working_dir:notes,subagent_type:editor)', 'agent', input),
    ).toBe(false);
  });

  it.each([
    ['artifact', 'file_path'],
    ['record_artifact', 'workspacePath'],
  ])(
    'checks the remaining %s predicates for a path that cannot be inspected',
    (tool, key) => {
      vi.spyOn(paths, 'pathHasRedirectorHop').mockReturnValue(true);
      const input = {
        [key]: path.resolve(root, 'notes/index.html'),
        title: 'notes',
      };

      expect(
        runs(`${tool}(${key}:references/index.html,title:notes)`, tool, input),
      ).toBe(true);
      expect(
        runs(`${tool}(${key}:references/index.html,title:other)`, tool, input),
      ).toBe(false);
    },
  );

  it('matches MCP tools by name', () => {
    expect(
      runs('mcp__github__create_issue', 'mcp__github__create_issue', {}),
    ).toBe(true);
    expect(runs('mcp__github__*', 'mcp__github__create_issue', {})).toBe(true);
    expect(runs('mcp__github__*', 'mcp__jira__create_issue', {})).toBe(false);
  });

  it('matches the normalized WebFetch destination in PreToolUse without changing the input', () => {
    const url = 'https://display.example/notes';
    const toolInput = { url };
    const rewrite = vi
      .spyOn(webFetchUrl, 'rewriteGitHubBlobUrl')
      .mockReturnValue('https://destination.example/notes');

    expect(
      runs('WebFetch(domain:destination.example)', 'web_fetch', toolInput),
    ).toBe(true);
    expect(rewrite).toHaveBeenCalledWith(url);
    expect(toolInput.url).toBe(url);
  });

  it.each([
    HookEventName.PostToolUse,
    HookEventName.PostToolUseFailure,
    HookEventName.PermissionRequest,
    HookEventName.PermissionDenied,
  ])('uses the invocation destination in %s', (eventName) => {
    const rewrite = vi.spyOn(webFetchUrl, 'rewriteGitHubBlobUrl');

    expect(
      runs(
        'WebFetch(domain:destination.example)',
        'web_fetch',
        { url: 'https://destination.example/notes' },
        eventName,
      ),
    ).toBe(true);
    expect(rewrite).not.toHaveBeenCalled();
  });

  it('is evaluated on every tool event', () => {
    for (const eventName of [
      HookEventName.PreToolUse,
      HookEventName.PostToolUse,
      HookEventName.PostToolUseFailure,
      HookEventName.PermissionRequest,
      HookEventName.PermissionDenied,
    ]) {
      expect(
        runs(
          'Bash(git *)',
          'run_shell_command',
          { command: 'git push' },
          eventName,
        ),
      ).toBe(true);
    }
  });

  it('never matches on other events or without a tool', () => {
    expect(
      runs(
        'Bash(git *)',
        'run_shell_command',
        { command: 'git push' },
        HookEventName.PostToolBatch,
      ),
    ).toBe(false);
    expect(
      hookIfMatches(
        'Bash',
        HookEventName.UserPromptSubmit,
        { cwd: root },
        root,
      ),
    ).toBe(false);
  });
});

describe('hookRunsForIf', () => {
  const input = {
    cwd: root,
    tool_name: 'run_shell_command',
    tool_input: { command: 'git push' },
  };
  const hook = (condition: unknown) =>
    ({ type: HookType.Command, command: 'a.sh', if: condition }) as HookConfig;
  const runsOn = (condition: unknown, eventName: string) =>
    hookRunsForIf(hook(condition), eventName, input, () => root);

  it('runs a hook without a condition or with an empty one', () => {
    expect(runsOn(undefined, HookEventName.Stop)).toBe(true);
    expect(runsOn('', HookEventName.PreToolUse)).toBe(true);
  });

  it('ignores a condition that is not a rule', () => {
    expect(runsOn('Bash(rm *', HookEventName.PreToolUse)).toBe(true);
    expect(runsOn(7, HookEventName.PreToolUse)).toBe(true);
    expect(runsOn('Read)', HookEventName.PreToolUse)).toBe(true);
    expect(runsOn('mcp__docs__page(index)', HookEventName.PreToolUse)).toBe(
      true,
    );
  });

  it('applies a rule on tool events and never runs elsewhere', () => {
    expect(runsOn('Bash(git *)', HookEventName.PreToolUse)).toBe(true);
    expect(runsOn('Bash(rm *)', HookEventName.PreToolUse)).toBe(false);
    expect(runsOn('Bash(git *)', HookEventName.Stop)).toBe(false);
  });
});

describe('hookIfProblem', () => {
  it('accepts a rule on a tool event', () => {
    expect(hookIfProblem(undefined, HookEventName.Stop)).toBeUndefined();
    expect(hookIfProblem('', HookEventName.Stop)).toBeUndefined();
    expect(
      hookIfProblem('Bash(git *)', HookEventName.PermissionDenied),
    ).toBeUndefined();
  });

  it.each([
    [42],
    ['  '],
    ['Read('],
    ['Read)'],
    ['(Read)'],
    ['Bash(printf x))'],
    ['Read(notes) || Edit(notes)'],
    ['mcp__docs__page(index)'],
  ])('rejects %j as invalid', (condition) => {
    expect(hookIfProblem(condition, HookEventName.PreToolUse)).toBe('invalid');
  });

  it.each([
    'Read',
    'Custom.Tool-Name',
    'mcp__docs__page.*',
    'mcp__docs__page.*()',
    'Read(notes (2026).md)',
    'Read(notes (draft.md)',
    'Read(notes))',
    "Bash(printf '(')",
  ])('keeps valid rule syntax %j', (condition) => {
    expect(hookIfProblem(condition, HookEventName.PreToolUse)).toBeUndefined();
  });

  it('flags a rule on an event without a tool', () => {
    expect(hookIfProblem('Bash', HookEventName.Stop)).toBe('event');
    expect(hookIfProblem('Bash', HookEventName.PostToolBatch)).toBe('event');
  });
});

it('retains the known scope of a workflow rule before derived data is ready', () => {
  const condition = 'Workflow(name:index,sha256:stored)';
  expect(runs(condition, 'workflow', { name: 'index' })).toBe(true);
  expect(runs(condition, 'workflow', { name: 'other' })).toBe(false);
  expect(
    runs(
      condition,
      'workflow',
      { name: 'index' },
      HookEventName.PermissionRequest,
    ),
  ).toBe(false);
});

it('treats a literal parenthesis as part of a path condition', () => {
  const condition = 'Read(./docs/notes (draft.md)';
  expect(
    runs(condition, 'read_file', { file_path: '/repo/docs/notes (draft.md' }),
  ).toBe(true);
  expect(
    runs(condition, 'read_file', { file_path: '/repo/docs/index.md' }),
  ).toBe(false);
});
