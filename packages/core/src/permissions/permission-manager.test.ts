/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluatePermissionRules } from '../core/permission-helpers.js';
import { runWithTurnSkillSnapshot } from '../skills/turn-skill-snapshot.js';
import {
  parseRule,
  parseRules,
  matchesRule,
  matchesCommandPattern,
  matchesPathPattern,
  matchesDomainPattern,
  resolveToolName,
  getToolNameAliases,
  resolvePathPattern,
  getSpecifierKind,
  toolMatchesRuleToolName,
  splitCompoundCommand,
  splitCompoundCommandSegments,
  buildPermissionRules,
  getRuleDisplayName,
  buildHumanReadableRuleLabel,
  TOOL_NAME_ALIASES,
} from './rule-parser.js';
import { PermissionManager } from './permission-manager.js';
import type { PermissionManagerConfig } from './permission-manager.js';
import type { PermissionCheckContext, PermissionRule } from './types.js';
import { extractShellOperationsAcrossCommand } from './shell-semantics.js';
import {
  generateLegacyMcpToolName,
  normalizeToolNameForProvider,
} from '../utils/tool-name-utils.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import type { CallableTool } from '@google/genai';
import { ToolNames, ToolDisplayNames } from '../tools/tool-names.js';
import { ToolMode } from '../tools/code-mode.js';

// Builds the tool exactly as MCP discovery builds it, so the permission
// aliases under test are the tool's own advertised `permissionAliases` — the
// exact raw identity first, then the legacy spelling — never a hand-written
// stand-in that could drift from the producer (same pattern as
// mcp-server-rule-collision.test.ts).
const callableTool = { callTool: async () => [] } as unknown as CallableTool;
function prodTool(
  serverName: string,
  serverToolName: string,
): DiscoveredMCPTool {
  return new DiscoveredMCPTool(
    callableTool,
    serverName,
    serverToolName,
    'test tool',
    {},
  );
}

const debugLoggerMock = vi.hoisted(() => ({
  isEnabled: vi.fn().mockReturnValue(false),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

const shellTypeMock = vi.hoisted(() => ({
  value: 'bash' as 'bash' | 'cmd' | 'powershell',
}));

vi.mock('../utils/debugLogger.js', () => ({
  createDebugLogger: () => debugLoggerMock,
}));

vi.mock('../utils/shell-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shell-utils.js')>();
  return {
    ...actual,
    getShellConfiguration: () => ({
      ...actual.getShellConfiguration(),
      shell: shellTypeMock.value,
    }),
  };
});

// `shellTypeMock` backs the file-level `vi.mock` above: reset it file-wide,
// not just in `describe('PermissionManager')`, so no later describe inherits
// a shell type an earlier test left behind.
beforeEach(() => {
  shellTypeMock.value = 'bash';
});

// ─── Shared helpers ──────────────────────────────────────────────────────────

/** `matchesRule` with only a literal specifier and/or tool params set. */
const matchesAgent = (
  rule: PermissionRule,
  toolParams?: Record<string, unknown>,
  specifier?: string,
  toolName = 'agent',
) =>
  matchesRule(
    rule,
    toolName,
    undefined,
    undefined,
    undefined,
    undefined,
    specifier,
    toolParams,
  );

/** A parsed `key:value` param matcher, as `parseRule` emits it. */
const paramMatcher = (key: string, valuePattern: string) => ({
  key,
  valuePattern,
});

/** `matchesRule` with only a file path set. */
const matchesPath = (
  rule: PermissionRule,
  toolName: string,
  filePath: string,
  pathCtx = { projectRoot: '/project', cwd: '/project' },
) => matchesRule(rule, toolName, undefined, filePath, undefined, pathCtx);

/** Runs `run` against a fresh temp directory and always removes it. */
async function withTempRoot(run: (root: string) => unknown): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-permission-'));
  try {
    await run(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Makes `<root>/<name>` (holding `files`) and a `<root>/link` symlink to it. */
function linkDir(
  root: string,
  files: Record<string, string> = {},
  name = 'protected',
) {
  const dir = path.join(root, name);
  const link = path.join(root, 'link');
  fs.mkdirSync(dir);
  for (const [file, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), text);
  }
  fs.symlinkSync(dir, link, 'dir');
  return { dir, link };
}

type PmOpts = Partial<{
  permissionsAllow: string[];
  permissionsAsk: string[];
  permissionsDeny: string[];
  coreTools: string[];
  projectRoot: string;
  cwd: string;
  approvalMode: string;
  /**
   * `settings.tools.eager`: tools whose schemas ride in the initial request.
   * Absent = no restriction; `[]` is active and defers every non-exempt
   * tool. Independent of the permission rules (#10075).
   */
  eagerTools: string[];
  /** Live explicit folder trust; absent denies repository grants. */
  isExplicitlyTrustedFolder: () => boolean;
}>;

function makeConfig(opts: PmOpts = {}): PermissionManagerConfig {
  return {
    ...(opts.isExplicitlyTrustedFolder
      ? { isExplicitlyTrustedFolder: opts.isExplicitlyTrustedFolder }
      : {}),
    getPermissionsAllow: () => opts.permissionsAllow,
    getPermissionsAsk: () => opts.permissionsAsk,
    getPermissionsDeny: () => opts.permissionsDeny,
    getCoreTools: () => opts.coreTools,
    getEagerTools: () => opts.eagerTools,
    getProjectRoot: () => opts.projectRoot ?? '/project',
    getCwd: () => opts.cwd ?? '/project',
    getApprovalMode: () => opts.approvalMode ?? 'default',
  };
}

/** An initialized PermissionManager over `makeConfig(opts)`. */
function makePm(opts?: PmOpts): PermissionManager {
  const manager = new PermissionManager(makeConfig(opts));
  manager.initialize();
  return manager;
}

/** Sets the mocked shell first: the manager must be built under that shell. */
function makeShellPm(shell: typeof shellTypeMock.value, opts?: PmOpts) {
  shellTypeMock.value = shell;
  return makePm(opts);
}

/** A shell-like tool context; `cwd` is set only when given. */
const shellCtx =
  (toolName: string) =>
  (command: string, cwd?: string): PermissionCheckContext => ({
    toolName,
    command,
    ...(cwd === undefined ? {} : { cwd }),
  });
const sh = shellCtx('run_shell_command');
const mon = shellCtx('monitor');

/** An `agent` context: optional literal specifier plus tool params. */
const agentCtx = (
  toolParams: Record<string, unknown>,
  specifier?: string,
): PermissionCheckContext => ({
  toolName: 'agent',
  ...(specifier === undefined ? {} : { specifier }),
  toolParams,
});

/** Object.prototype keys that must never resolve via the alias table (#10400). */
const PROTO_KEYS = [
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__proto__',
];

/** The session allow list, which has no public accessor. */
const sessionAllowRules = (pm: PermissionManager) =>
  (pm as unknown as { sessionRules: { allow: unknown[] } }).sessionRules.allow;

it.each(['read_file', 'run_shell_command'])(
  'enforces source and staged Read restrictions for %s',
  async (toolName) => {
    const source = path.resolve('/project/skills/fixture/SKILL.md');
    const staged = path.resolve('/snapshot/0/SKILL.md');
    const request = (name: string) => {
      const filePath = path.join(path.dirname(staged), name);
      return toolName === 'read_file'
        ? { toolName, filePath }
        : { toolName, command: `cat "${filePath}"` };
    };
    const deny = makePm({
      permissionsDeny: ['Read(./skills/fixture/private.txt)'],
    });
    const ask = makePm({
      permissionsAsk: ['Read(./skills/fixture/review.txt)'],
    });
    const stagedFile = path
      .join(path.dirname(staged), 'local.txt')
      .replaceAll(path.sep, '/');
    const stagedDeny = makePm({
      permissionsDeny: [
        `Read(${stagedFile.startsWith('/') ? '/' : ''}${stagedFile})`,
      ],
    });

    await runWithTurnSkillSnapshot(
      {
        version: 1,
        id: 'fixture',
        digest: 'fixture',
        skills: [
          {
            name: 'fixture',
            description: 'fixture',
            body: 'fixture',
            level: 'project',
            filePath: staged,
            sourceFilePath: source,
          },
        ],
      },
      async () => {
        await expect(
          evaluatePermissionRules(deny, 'allow', request('private.txt')),
        ).resolves.toEqual({ finalPermission: 'deny', pmForcedAsk: false });
        await expect(
          evaluatePermissionRules(ask, 'allow', request('review.txt')),
        ).resolves.toEqual({ finalPermission: 'ask', pmForcedAsk: true });
        await expect(
          evaluatePermissionRules(ask, 'ask', request('public.txt')),
        ).resolves.toEqual({ finalPermission: 'ask', pmForcedAsk: false });
        await expect(
          evaluatePermissionRules(stagedDeny, 'allow', request('local.txt')),
        ).resolves.toEqual({ finalPermission: 'deny', pmForcedAsk: false });
      },
    );
  },
);

// ─── getToolNameAliases ──────────────────────────────────────────────────────

describe('getToolNameAliases', () => {
  it('lists every name that resolves to the tool', () => {
    expect(getToolNameAliases('run_shell_command')).toEqual(
      expect.arrayContaining([
        'run_shell_command',
        'Shell',
        'ShellTool',
        'Bash',
      ]),
    );
    expect(getToolNameAliases('read_file')).toEqual(
      expect.arrayContaining(['read_file', 'ReadFile', 'Read']),
    );
    for (const [alias, canonical] of Object.entries(TOOL_NAME_ALIASES)) {
      expect(getToolNameAliases(canonical)).toContain(alias);
    }
  });

  it('does not expand permission meta-categories', () => {
    expect(getToolNameAliases('grep_search')).not.toContain('Read');
    expect(getToolNameAliases('write_file')).not.toContain('Edit');
    expect(getToolNameAliases('monitor')).not.toContain('Bash');
  });

  it('returns nothing for a name that is not a canonical tool name', () => {
    expect(getToolNameAliases('mcp__server__tool')).toEqual([]);
    expect(getToolNameAliases('Bash')).toEqual([]);
  });
});

// ─── resolveToolName ─────────────────────────────────────────────────────────

describe('resolveToolName', () => {
  it('resolves display-name aliases', async () => {
    expect(resolveToolName('Shell')).toBe('run_shell_command');
    expect(resolveToolName('ShellTool')).toBe('run_shell_command');
    expect(resolveToolName('Bash')).toBe('run_shell_command');
    expect(resolveToolName('ReadFile')).toBe('read_file');
    expect(resolveToolName('ReadFileTool')).toBe('read_file');
    expect(resolveToolName('EditTool')).toBe('edit');
    expect(resolveToolName('NotebookEdit')).toBe('notebook_edit');
    expect(resolveToolName('NotebookEditTool')).toBe('notebook_edit');
    expect(resolveToolName('WriteFileTool')).toBe('write_file');
  });

  it('resolves "Read" and "Edit" meta-categories', async () => {
    expect(resolveToolName('Read')).toBe('read_file');
    expect(resolveToolName('Edit')).toBe('edit');
    expect(resolveToolName('Write')).toBe('write_file');
  });

  // Rows without a canonical name expect every name back unchanged.
  it.each<[string, string[], string?]>([
    ['resolves canonical names', ['run_shell_command', 'read_file']],
    ['resolves Agent category', ['Agent', 'agent', 'AgentTool'], 'agent'],
    [
      'resolves legacy task aliases to agent',
      ['task', 'Task', 'TaskTool'],
      'agent',
    ],
    // `TodoList` is the UI display name, so allow: ["TodoList"] must resolve
    // rather than be silently dropped; `TodoWrite` is the legacy name.
    [
      'resolves TodoList aliases (incl. legacy TodoWrite) to todo_write',
      ['todo_write', 'TodoList', 'TodoWrite', 'TodoWriteTool'],
      'todo_write',
    ],
    [
      'returns unknown names unchanged',
      ['my_mcp_tool', 'mcp__server__tool', 'constructor'],
    ],
    // Inherited keys must never resolve to the prototype value (e.g. the
    // `constructor` function): only own alias-table keys are aliases.
    ['returns Object.prototype-keyed names unchanged (#10400)', PROTO_KEYS],
  ])('%s', (_title, names, canonical) => {
    for (const name of names) {
      expect(resolveToolName(name)).toBe(canonical ?? name);
    }
  });
});

// ─── resolveToolName exhaustiveness (#9827) ─────────────────────────────────

describe('resolveToolName exhaustiveness (#9827)', () => {
  // Every built-in tool's canonical AND display name must resolve through
  // TOOL_NAME_ALIASES: a tool added to tool-names.ts without an alias entry
  // silently matches no permission rule (#9827), so drift must fail CI.
  it.each(
    Object.entries(ToolDisplayNames).map(([key, displayName]) => ({
      key,
      displayName,
      canonicalName: ToolNames[key as keyof typeof ToolNames],
    })),
  )(
    'covers $key ($displayName -> $canonicalName)',
    ({ displayName, canonicalName }) => {
      expect(canonicalName).toBeDefined();
      // The canonical name itself is a valid rule spelling.
      expect(resolveToolName(canonicalName)).toBe(canonicalName);
      // So must the /tools display name, the spelling users copy into rules.
      expect(resolveToolName(displayName)).toBe(canonicalName);
    },
  );

  it('registers every canonical tool name in the alias map', () => {
    for (const canonicalName of Object.values(ToolNames)) {
      expect(TOOL_NAME_ALIASES[canonicalName]).toBe(canonicalName);
    }
  });
});

// ─── getSpecifierKind ────────────────────────────────────────────────────────

describe('getSpecifierKind', () => {
  it.each([
    ['command', 'shell', ['run_shell_command']],
    ['domain', 'web fetch', ['web_fetch']],
    ['literal', 'other', ['Agent', 'task', 'mcp__server']],
  ])('returns "%s" for %s tools', async (kind, _label, toolNames) => {
    for (const toolName of toolNames) {
      expect(getSpecifierKind(toolName)).toBe(kind);
    }
  });

  it('returns "path" for file read/edit tools', async () => {
    expect(getSpecifierKind('read_file')).toBe('path');
    expect(getSpecifierKind('zoom_image')).toBe('path');
    expect(getSpecifierKind('edit')).toBe('path');
    expect(getSpecifierKind('notebook_edit')).toBe('path');
    expect(getSpecifierKind('write_file')).toBe('path');
    expect(getSpecifierKind('grep_search')).toBe('path');
    expect(getSpecifierKind('glob')).toBe('path');
    expect(getSpecifierKind('list_directory')).toBe('path');
  });
});

// ─── toolMatchesRuleToolName ─────────────────────────────────────────────────

describe('toolMatchesRuleToolName', () => {
  it('exact match', async () => {
    expect(toolMatchesRuleToolName('read_file', 'read_file')).toBe(true);
    expect(toolMatchesRuleToolName('edit', 'edit')).toBe(true);
  });

  it('"Read" (read_file) covers all read-only file tools', async () => {
    expect(toolMatchesRuleToolName('read_file', 'zoom_image')).toBe(true);
    expect(toolMatchesRuleToolName('read_file', 'grep_search')).toBe(true);
    expect(toolMatchesRuleToolName('read_file', 'glob')).toBe(true);
    expect(toolMatchesRuleToolName('read_file', 'list_directory')).toBe(true);
  });

  it('"Edit" (edit) covers write_file and notebook_edit', async () => {
    expect(toolMatchesRuleToolName('edit', 'write_file')).toBe(true);
    expect(toolMatchesRuleToolName('edit', 'notebook_edit')).toBe(true);
  });

  it('"Bash" (run_shell_command) covers monitor', async () => {
    expect(toolMatchesRuleToolName('run_shell_command', 'monitor')).toBe(true);
  });

  it('monitor rules do not cover run_shell_command', async () => {
    expect(toolMatchesRuleToolName('monitor', 'run_shell_command')).toBe(false);
  });

  it('does not cross categories', async () => {
    expect(toolMatchesRuleToolName('read_file', 'edit')).toBe(false);
    expect(toolMatchesRuleToolName('edit', 'read_file')).toBe(false);
    expect(toolMatchesRuleToolName('read_file', 'run_shell_command')).toBe(
      false,
    );
  });
});

// ─── parseRule ───────────────────────────────────────────────────────────────

describe('parseRule', () => {
  it('parses a simple tool name', async () => {
    const r = parseRule('ShellTool');
    expect(r.raw).toBe('ShellTool');
    expect(r.toolName).toBe('run_shell_command');
    expect(r.specifier).toBeUndefined();
    expect(r.specifierKind).toBeUndefined();
  });

  it.each([
    ['Bash', 'run_shell_command'],
    ['Monitor', 'monitor'],
  ])('parses %s alias', async (raw, toolName) => {
    expect(parseRule(raw).toolName).toBe(toolName);
  });

  it('parses a shell tool with a specifier', async () => {
    const r = parseRule('Bash(git *)');
    expect(r.toolName).toBe('run_shell_command');
    expect(r.specifier).toBe('git *');
    expect(r.specifierKind).toBe('command');
  });

  // Rows: display name and specifier kind (the title), rule, tool, specifier.
  it.each([
    ['Monitor', 'command', 'Monitor(tail -f *)', 'monitor', 'tail -f *'],
    ['Read', 'path', 'Read(./secrets/**)', 'read_file', './secrets/**'],
    ['Edit', 'path', 'Edit(/src/**/*.ts)', 'edit', '/src/**/*.ts'],
    [
      'WebFetch',
      'domain',
      'WebFetch(domain:example.com)',
      'web_fetch',
      'domain:example.com',
    ],
    ['Agent', 'literal', 'Agent(Explore)', 'agent', 'Explore'],
  ])(
    'parses %s with %s specifier',
    async (_name, kind, raw, toolName, specifier) => {
      const r = parseRule(raw);
      expect(r.toolName).toBe(toolName);
      expect(r.specifier).toBe(specifier);
      expect(r.specifierKind).toBe(kind);
    },
  );

  it('handles unknown tools without specifier', async () => {
    const r = parseRule('mcp__my_server__my_tool');
    expect(r.toolName).toBe('mcp__my_server__my_tool');
    expect(r.specifier).toBeUndefined();
  });

  it('handles legacy :* suffix (deprecated)', async () => {
    const r = parseRule('Bash(git:*)');
    expect(r.toolName).toBe('run_shell_command');
    expect(r.specifier).toBe('git *');
  });

  it('handles malformed pattern (no closing paren)', async () => {
    const r = parseRule('Bash(git status');
    expect(r.invalid).toBe(true);
    expect(r.toolName).toBe('run_shell_command');
    expect(r.specifier).toBeUndefined();
    expect(matchesRule(r, 'run_shell_command', 'git status')).toBe(false);
    expect(matchesRule(r, 'run_shell_command', 'rm -rf /')).toBe(false);
  });

  it('handles malformed pattern with trailing junk after paren', async () => {
    const r = parseRule('Bash(rm -rf /)*');
    expect(r.invalid).toBe(true);
    expect(matchesRule(r, 'run_shell_command', 'git status')).toBe(false);
    expect(matchesRule(r, 'run_shell_command', 'rm -rf /')).toBe(false);
  });

  it('handles malformed pattern with only open paren', async () => {
    const r = parseRule('Bash(');
    expect(r.invalid).toBe(true);
    expect(matchesRule(r, 'run_shell_command', 'ls')).toBe(false);
  });

  it('still parses well-formed rules correctly', async () => {
    const r = parseRule('Bash(rm -rf /)');
    expect(r.invalid).toBeUndefined();
    expect(matchesRule(r, 'run_shell_command', 'rm -rf /')).toBe(true);
    expect(matchesRule(r, 'run_shell_command', 'git status')).toBe(false);
  });
});

// ─── parseRules ──────────────────────────────────────────────────────────────

describe('parseRules', () => {
  it('filters empty strings', async () => {
    const rules = parseRules(['ShellTool', '', '  ', 'ReadFileTool']);
    expect(rules).toHaveLength(2);
  });
});

// ─── matchesCommandPattern (Shell glob) ──────────────────────────────────────

describe('matchesCommandPattern', () => {
  const matches = matchesCommandPattern;

  describe('prefix matching without glob', () => {
    it('exact match', async () => {
      expect(matches('git', 'git')).toBe(true);
    });

    it('prefix + space', async () => {
      expect(matches('git', 'git status')).toBe(true);
      expect(matches('git commit', 'git commit -m "test"')).toBe(true);
    });

    it('does not match as substring', async () => {
      expect(matches('git', 'gitcommit')).toBe(false);
    });
  });

  describe('wildcard at tail', () => {
    it('matches any arguments', async () => {
      expect(matches('git *', 'git status')).toBe(true);
      expect(matches('git *', 'git commit -m "test"')).toBe(true);
      expect(matches('npm run *', 'npm run build')).toBe(true);
    });

    it('matches commands with leading env var assignments', async () => {
      expect(
        matches('python3 *', 'PYTHONPATH=/tmp/lib python3 -c "print(1)"'),
      ).toBe(true);
    });

    it('matches commands containing embedded newlines (dotAll)', async () => {
      expect(
        matches('python3 *', 'python3 -c "\nimport sys\nprint(sys.version)\n"'),
      ).toBe(true);
    });

    it('space-star requires word boundary (ls * does not match lsof)', async () => {
      expect(matches('ls *', 'ls -la')).toBe(true);
      expect(matches('ls *', 'lsof')).toBe(false);
    });

    it('no-space-star allows prefix matching (ls* matches lsof)', async () => {
      expect(matches('ls*', 'ls -la')).toBe(true);
      expect(matches('ls*', 'lsof')).toBe(true);
    });

    it('does not match different command', async () => {
      expect(matches('git *', 'echo hello')).toBe(false);
    });
  });

  describe('wildcard at head', () => {
    it('matches any command ending with pattern', async () => {
      expect(matches('* --version', 'node --version')).toBe(true);
      expect(matches('* --version', 'npm --version')).toBe(true);
      expect(matches('* --help *', 'npm --help install')).toBe(true);
    });

    it('does not match non-matching suffix', async () => {
      expect(matches('* --version', 'node --help')).toBe(false);
    });
  });

  describe('wildcard in middle', () => {
    it('matches middle segments', async () => {
      expect(matches('git * main', 'git checkout main')).toBe(true);
      expect(matches('git * main', 'git merge main')).toBe(true);
    });

    it('does not match different suffix', async () => {
      expect(matches('git * main', 'git checkout dev')).toBe(false);
    });
  });

  describe('word boundary rule (space before *)', () => {
    it('Bash(ls *): matches "ls -la" but NOT "lsof"', async () => {
      expect(matches('ls *', 'ls -la')).toBe(true);
      expect(matches('ls *', 'ls')).toBe(true); // "ls" alone
      expect(matches('ls *', 'lsof')).toBe(false);
    });

    it('Bash(ls*): matches both "ls -la" and "lsof"', async () => {
      expect(matches('ls*', 'ls -la')).toBe(true);
      expect(matches('ls*', 'lsof')).toBe(true);
      expect(matches('ls*', 'ls')).toBe(true);
    });

    it('Bash(npm *): matches "npm run" but NOT "npmx"', async () => {
      expect(matches('npm *', 'npm run build')).toBe(true);
      expect(matches('npm *', 'npmx install')).toBe(false);
    });
  });

  // matchesCommandPattern sees simple commands only: on a compound `git *`
  // would match `git status && rm -rf /` and `rm *` would not. evaluate()
  // splits compounds first; these pin matching on the sub-commands.
  describe('simple command matching (no operators)', () => {
    it('matches when no operators are present', async () => {
      expect(matches('git *', 'git commit -m "hello world"')).toBe(true);
    });

    it('operators inside quotes are not boundaries for splitCompoundCommand', async () => {
      expect(matches('echo *', "echo 'a && b'")).toBe(true);
    });
  });

  describe('lone wildcard', () => {
    it('* matches any single command', async () => {
      expect(matches('*', 'anything here')).toBe(true);
    });
  });

  describe('exact command specifier', () => {
    it('Bash(npm run build) matches exact command', async () => {
      expect(matches('npm run build', 'npm run build')).toBe(true);
    });
    it('Bash(npm run build) also matches with trailing args (prefix)', async () => {
      expect(matches('npm run build', 'npm run build --verbose')).toBe(true);
    });
    it('Bash(npm run build) does not match different command', async () => {
      expect(matches('npm run build', 'npm run test')).toBe(false);
    });
  });
});

// ─── splitCompoundCommand ────────────────────────────────────────────────────

describe('splitCompoundCommand', () => {
  const split = splitCompoundCommand;

  it.each([
    ['splits on &&', 'git status && rm -rf /', ['git status', 'rm -rf /']],
    ['splits on ||', 'git push || echo failed', ['git push', 'echo failed']],
    ['splits on ;', 'echo hello; echo world', ['echo hello', 'echo world']],
    ['splits on |', 'git log | grep fix', ['git log', 'grep fix']],
    ['handles three-part compound', 'a && b && c', ['a', 'b', 'c']],
    ['handles mixed operators', 'a && b | c; d', ['a', 'b', 'c', 'd']],
    [
      'trims whitespace around sub-commands',
      '  git status  &&  rm -rf /  ',
      ['git status', 'rm -rf /'],
    ],
  ])('%s', async (_title, command, parts) => {
    expect(split(command)).toEqual(parts);
  });

  it.each([
    ['simple command returns single-element array', 'git status'],
    ['does not split on operators inside single quotes', "echo 'a && b'"],
    ['does not split on operators inside double quotes', 'echo "a && b"'],
    // A backslash escapes exactly one character, so `\&` is a literal
    // ampersand argument and the command really is a single one.
    ['handles escaped characters', 'echo a \\& b'],
  ])('%s', async (_title, command) => {
    expect(split(command)).toEqual([command]);
  });

  it('escapes only the first of two ampersands', async () => {
    // `echo a \&& b` is not an escaped `&&`: the backslash consumes the first
    // ampersand and the second is a live async operator. `bash -x` runs it as
    // two commands, `echo a '&'` and `b`, so the splitter has to see two.
    expect(split('echo a \\&& b')).toEqual(['echo a \\&', 'b']);
  });

  // Rows starting with a plain `'c\'` are split only by bash's reading, so
  // they pin the ANSI-C tracking.
  it.each([
    ["echo 'a\\' ; touch /tmp/x", ["echo 'a\\'", 'touch /tmp/x']],
    ["echo 'a\\' && touch /tmp/x", ["echo 'a\\'", 'touch /tmp/x']],
    ["echo 'a\\' | sh", ["echo 'a\\'", 'sh']],
    ["echo 'a\\' & touch /tmp/x", ["echo 'a\\'", 'touch /tmp/x']],
    ["echo 'a\\'\ntouch /tmp/x", ["echo 'a\\'", 'touch /tmp/x']],
    ["echo $'a\\'' ; touch /tmp/x", ["echo $'a\\''", 'touch /tmp/x']],
    [
      "echo 'c\\' $'a\\'' ; touch /tmp/x",
      ["echo 'c\\' $'a\\''", 'touch /tmp/x'],
    ],
    [
      "echo 'c\\' $'a\\'' && touch /tmp/x",
      ["echo 'c\\' $'a\\''", 'touch /tmp/x'],
    ],
    ["echo 'c\\' $'a\\'' | sh", ["echo 'c\\' $'a\\''", 'sh']],
    [
      "echo 'c\\' $'a\\'' & touch /tmp/x",
      ["echo 'c\\' $'a\\''", 'touch /tmp/x'],
    ],
    [
      "echo 'c\\' $'a\\''\ntouch /tmp/x",
      ["echo 'c\\' $'a\\''", 'touch /tmp/x'],
    ],
    [
      "echo 'c\\' \\\\$'a\\'' ; touch /tmp/x",
      ["echo 'c\\' \\\\$'a\\''", 'touch /tmp/x'],
    ],
    [
      "echo 'c\\' $\\\n'a\\'' ; touch /tmp/x",
      ["echo 'c\\' $\\\n'a\\''", 'touch /tmp/x'],
    ],
    [
      "echo 'c\\' $\\\n'a\\'' & touch /tmp/x",
      ["echo 'c\\' $\\\n'a\\''", 'touch /tmp/x'],
    ],
    [
      "echo 'c\\' $\\\n'a\\''\ntouch /tmp/x",
      ["echo 'c\\' $\\\n'a\\''", 'touch /tmp/x'],
    ],
    ["echo \\$'a\\' ; touch /tmp/x", ["echo \\$'a\\'", 'touch /tmp/x']],
    ["echo $$'a\\' ; touch /tmp/x", ["echo $$'a\\'", 'touch /tmp/x']],
    // A `$` opens ANSI-C only when the quote follows it directly.
    ["echo $x'a\\' ; touch /tmp/x", ["echo $x'a\\'", 'touch /tmp/x']],
    ['echo "$"\'a\\\' ; touch /tmp/x', ['echo "$"\'a\\\'', 'touch /tmp/x']],
  ])('splits after the quoted word in %s', async (command, parts) => {
    expect(split(command)).toEqual(parts);
  });

  it('keeps an escaped quote inside double quotes and a line continuation', async () => {
    expect(split('echo "a\\" ; touch /tmp/x"')).toEqual([
      'echo "a\\" ; touch /tmp/x"',
    ]);
    expect(split('echo a\\\nb')).toEqual(['echo a\\\nb']);
  });

  // The `echo 'a\'' ; rm x'` row is one command to bash but stays split, as on
  // main.
  it.each([
    [
      "echo done # note 'a\\''\nrm -rf /tmp/x",
      ["echo done # note 'a\\''", 'rm -rf /tmp/x'],
    ],
    [
      "echo `echo 'a\\''` ; rm -rf /tmp/x",
      ["echo `echo 'a\\''`", 'rm -rf /tmp/x'],
    ],
    [
      "cat <<EOF\necho safe 'a\\''\nEOF\nrm -rf /tmp/x",
      ['cat <<EOF', "echo safe 'a\\''", 'EOF', 'rm -rf /tmp/x'],
    ],
    ["echo 'a\\'' ; rm x'", ["echo 'a\\''", "rm x'"]],
    // Two carriers in a row: the newline before `touch` is found by the
    // escape-everywhere reading alone and comes after a bash-reading boundary,
    // so merging the scans unsorted drops it as an overlap and `touch` joins
    // the `echo` segment. bash runs four commands here.
    [
      "echo done # note 'a\\''\ntouch /tmp/x # it's\necho z ; echo w",
      ["echo done # note 'a\\''", "touch /tmp/x # it's", 'echo z', 'echo w'],
    ],
  ])('keeps the boundaries main found in %s', async (command, parts) => {
    expect(split(command)).toEqual(parts);
  });

  // The #11851 rows below put the target in a segment that ends at an operator;
  // the last segment is trimmed separately.
  it('keeps a redirection target bash does not treat as whitespace in the last segment', async () => {
    expect(split('cat f & echo x >\u00a0')).toEqual([
      'cat f',
      'echo x >\u00a0',
    ]);
    expect(split('cat f & echo x >\v')).toEqual(['cat f', 'echo x >\v']);
  });

  // The async operator. Everything after a bare `&` is a separate command that
  // the shell will run, so leaving it joined let one segment's allow rule
  // authorise whatever followed it.
  it.each([
    [
      'splits on the async operator',
      'git status & rm -rf /tmp/x',
      ['git status', 'rm -rf /tmp/x'],
    ],
    ['splits on repeated async operators', 'a & b & c', ['a', 'b', 'c']],
    ['splits a mix of long and bare operators', 'a && b & c', ['a', 'b', 'c']],
    [
      'drops the empty segment after a trailing async operator',
      'npm test &',
      ['npm test'],
    ],
    // Not a special case: an unquoted `&` in a URL really is the async
    // operator, and bash runs `b=2` as its own command.
    [
      'splits an unquoted URL query the way the shell does',
      'curl http://x?a=1&b=2',
      ['curl http://x?a=1', 'b=2'],
    ],
  ])('%s', async (_title, command, parts) => {
    expect(split(command)).toEqual(parts);
  });

  it.each([
    ['build &> log.txt'],
    ['build &>> log.txt'],
    ['ls /nope 2>&1'],
    ['echo err >&2'],
    ['ls /nope > out.txt 2>& 1'],
    // Input-descriptor duplication: the `<` branch of the backward scan.
    ['exec 3<&4'],
    ['cat <&3'],
  ])('does not split %s, where & belongs to a redirection', async (command) => {
    expect(split(command)).toEqual([command]);
  });

  it.each([["echo 'x & y'"], ['echo "x & y"']])(
    'does not split %s, where & is quoted',
    async (command) => {
      expect(split(command)).toEqual([command]);
    },
  );

  // #11851: bash separates words only on space, tab and newline, so in
  // `echo x >\r& rm …` the `\r` (likewise `\v`, `\f`, `\u00a0`) is the redirect
  // target and `&` the async operator: two commands. Skipping those four as
  // whitespace kept one segment, so the first allow rule covered the second.
  // Titles use the escaped spelling: raw characters are invisible in a
  // terminal, and a `\v` or `\f` collapses a line break in the JUnit XML.
  it.each([
    ['\\r', 'echo x >\r& rm -rf /tmp/x', 'echo x >\r'],
    ['\\v', 'echo x >\v& rm -rf /tmp/x', 'echo x >\v'],
    ['\\f', 'echo x >\f& rm -rf /tmp/x', 'echo x >\f'],
    ['\\u00a0', 'echo x >\u00a0& rm -rf /tmp/x', 'echo x >\u00a0'],
    // Spaced variant: real separators around the non-IFS character.
    ['\\r (spaced)', 'echo x > \r & rm -rf /tmp/x', 'echo x > \r'],
  ])(
    'splits a command with %s between the > and the &',
    async (_label, command, first) => {
      // The character is the redirect target, so it stays: trimming drops only
      // what bash's lexer drops, not `String.prototype.trim`'s wider set.
      expect(split(command)).toEqual([first, 'rm -rf /tmp/x']);
    },
  );

  // A `\n` terminator drops the `\r` of a CRLF pair with it, so a
  // Windows-pasted script still splits and still trims — unless that `\r` *is*
  // the whole redirection target of the line, which bash names the file after.
  it.each([
    [
      'a plain CRLF line ending',
      'echo x\r\nrm -rf /tmp/x',
      ['echo x', 'rm -rf /tmp/x'],
    ],
    [
      'a CR that is the whole redirect target',
      'echo x >\r\necho y',
      ['echo x >\r', 'echo y'],
    ],
    [
      'a CR target on a command that takes arguments',
      'cat >\r\necho hi',
      ['cat >\r', 'echo hi'],
    ],
    [
      'a CR target behind the clobber operator',
      'cat >|\r\necho hi',
      ['cat >|\r', 'echo hi'],
    ],
  ])('splits on a newline with %s', async (_label, command, parts) => {
    expect(split(command)).toEqual(parts);
  });

  // Over-correction guard: the longer operators must keep winning over the
  // bare `&`, so these two pass both before and after the change.
  it.each([
    ['a && b', ['a', 'b']],
    ['a |& b', ['a', 'b']],
  ])('keeps %s splitting on the longer operator', async (command, expected) => {
    expect(split(command)).toEqual(expected);
  });

  // The backward redirection scan must respect escaping: `\>` is a literal
  // argument, so bash backgrounds the `echo` and runs the `rm`; reading it as
  // a redirection kept one segment and the `echo` allow rule covered the `rm`.
  it.each([
    ['echo a \\> & rm -rf /tmp/x', ['echo a \\>', 'rm -rf /tmp/x']],
    ['echo a \\< & rm -rf /tmp/x', ['echo a \\<', 'rm -rf /tmp/x']],
  ])('splits %s, where the redirection is escaped', async (command, parts) => {
    expect(split(command)).toEqual(parts);
  });

  it('keeps an escaped backslash before a real redirection unsplit', async () => {
    // Two backslashes are a literal backslash, so the `>` really is a
    // redirection and the `&` really does duplicate a descriptor.
    expect(split('echo a \\\\>& 2')).toEqual(['echo a \\\\>& 2']);
  });

  // Inside `$(( … ))` / `(( … ))` a bare `&` is bitwise AND. Splitting there
  // produced two fragments that match no rule, so an otherwise allowed command
  // stopped matching its own allow rule.
  it.each([
    ['VAR=$(( FLAGS & MASK ))'],
    ['(( a & b ))'],
    ['echo $(( (x & y) + z ))'],
  ])('does not split %s, where & is arithmetic', async (command) => {
    expect(split(command)).toEqual([command]);
  });

  it('still splits a bare & that follows an arithmetic expansion', async () => {
    // Over-correction guard: the depth counter has to come back down.
    expect(split('echo $(( a & b )) & rm -rf /tmp/x')).toEqual([
      'echo $(( a & b ))',
      'rm -rf /tmp/x',
    ]);
  });

  // The backward scan runs off the front of the string: nothing precedes the
  // `&`, so it cannot be part of a redirection and is the async operator.
  it.each([['& echo hi'], ['   & echo hi']])(
    'treats the leading & in %s as the async operator',
    async (command) => {
      expect(split(command)).toEqual(['echo hi']);
    },
  );
});

// ─── splitCompoundCommandSegments ────────────────────────────────────────────

describe('splitCompoundCommandSegments', () => {
  const segments = splitCompoundCommandSegments;

  it('reports the operator that terminated each segment', async () => {
    expect(segments('a & b && c | d')).toEqual([
      { command: 'a', terminator: '&' },
      { command: 'b', terminator: '&&' },
      { command: 'c', terminator: '|' },
      { command: 'd', terminator: '' },
    ]);
  });

  it('reports an empty terminator for a single command', async () => {
    expect(segments('git status')).toEqual([
      { command: 'git status', terminator: '' },
    ]);
  });

  it('keeps the async terminator on a trailing background command', async () => {
    expect(segments('npm test &')).toEqual([
      { command: 'npm test', terminator: '&' },
    ]);
  });

  it('reports the terminator across a quote the two readings disagree on', async () => {
    // shell-semantics reads `&` as backgrounded, so the `cd` must not move the
    // cwd the write is attributed to — `&&` must, and the merge loop is what
    // decides which operator a boundary carries.
    expect(segments("cd 'a\\' & echo {} > settings.json")).toEqual([
      { command: "cd 'a\\'", terminator: '&' },
      { command: 'echo {} > settings.json', terminator: '' },
    ]);
    expect(segments("cd 'a\\' && echo {} > settings.json")).toEqual([
      { command: "cd 'a\\'", terminator: '&&' },
      { command: 'echo {} > settings.json', terminator: '' },
    ]);
  });

  // `>|` is the clobber override, not a pipe: bash runs it as one command
  // that writes the file. Splitting at its `|` dropped the write.
  it('keeps a clobber redirect inside its command', async () => {
    expect(segments("echo '{}' >| .qwen/settings.json")).toEqual([
      { command: "echo '{}' >| .qwen/settings.json", terminator: '' },
    ]);
    expect(segments("echo '{}' >|.qwen/settings.json")).toEqual([
      { command: "echo '{}' >|.qwen/settings.json", terminator: '' },
    ]);
    expect(segments('echo hi >| out.txt && cat out.txt')).toEqual([
      { command: 'echo hi >| out.txt', terminator: '&&' },
      { command: 'cat out.txt', terminator: '' },
    ]);
  });

  it('still splits a real pipe after a clobber redirect', async () => {
    expect(segments('echo hi >| out.txt | cat')).toEqual([
      { command: 'echo hi >| out.txt', terminator: '|' },
      { command: 'cat', terminator: '' },
    ]);
  });

  // An escaped `\>` is a literal argument (bash prints `hi >`), so the `|`
  // after it really is a pipe.
  it('still splits the pipe after an escaped `>`', async () => {
    expect(segments('echo hi \\>| cat')).toEqual([
      { command: 'echo hi \\>', terminator: '|' },
      { command: 'cat', terminator: '' },
    ]);
  });
});

// ─── resolvePathPattern ──────────────────────────────────────────────────────

describe('resolvePathPattern', () => {
  const projectRoot = '/project';
  const cwd = '/project/subdir';
  const resolve = (pattern: string) =>
    resolvePathPattern(pattern, projectRoot, cwd);

  it('// prefix → absolute from filesystem root', async () => {
    expect(resolve('//Users/alice/secrets/**')).toBe('/Users/alice/secrets/**');
  });

  it('~/ prefix → relative to home directory', async () => {
    const result = resolve('~/Documents/*.pdf');
    expect(result).toContain('Documents/*.pdf');
    // The home dir starts with '/' on POSIX and may be 'C:/Users/foo' on
    // Windows; either way the result begins with the normalized home dir.
    const normalizedHome = os.homedir().replace(/\\/g, '/');
    expect(result.startsWith(normalizedHome)).toBe(true);
  });

  it('/ prefix → relative to project root (NOT absolute)', async () => {
    expect(resolve('/src/**/*.ts')).toBe('/project/src/**/*.ts');
  });

  it('./ prefix → relative to cwd', async () => {
    expect(resolve('./secrets/**')).toBe('/project/subdir/secrets/**');
  });

  it('no prefix → relative to cwd', async () => {
    expect(resolve('*.env')).toBe('/project/subdir/*.env');
  });

  it('/Users/alice/file is relative to project root, NOT absolute', async () => {
    expect(resolve('/Users/alice/file')).toBe('/project/Users/alice/file');
  });

  // A Windows absolute path carries its own root. Joined onto cwd it became
  // `<cwd>/D:/probe/**`, which no candidate path ever matched (#17802).
  it.each([
    ['drive letter, forward slashes', 'D:/probe/**'],
    ['drive letter, backslashes', 'D:\\probe\\**'],
    ['`//` prefix + drive letter', '//D:/probe/**'],
    ['`//` prefix + drive letter, backslashes', '//D:\\probe\\**'],
  ])('resolves %s to the drive-rooted pattern', (_label, pattern) => {
    expect(resolve(pattern)).toBe('D:/probe/**');
  });

  it('resolves a UNC root to its forward-slash form', async () => {
    expect(resolve('\\\\server\\share\\**')).toBe('//server/share/**');
  });
});

// ─── matchesPathPattern ──────────────────────────────────────────────────────

describe('matchesPathPattern', () => {
  const projectRoot = '/project';
  const cwd = '/project';
  const matches = (pattern: string, filePath: string) =>
    matchesPathPattern(pattern, filePath, projectRoot, cwd);
  /** Canonical-mode match with `root` as both project root and cwd. */
  const matchesCanonical = (pattern: string, filePath: string, root: string) =>
    matchesPathPattern(pattern, filePath, root, root, 'canonical');

  it('matches dotfiles (e.g. .env)', async () => {
    expect(matches('.env', '/project/.env')).toBe(true);
    expect(matches('*.env', '/project/.env')).toBe(true);
  });

  // The three spellings a Windows user can write for one absolute directory.
  // Every row was `false` before, so a `deny` on `D:` silently did not apply
  // and an "Always Allow" entry never stopped the repeat prompt (#17802).
  it.each(['D:/probe/**', 'D:\\probe\\**', '//D:/probe/**'])(
    'matches a Windows drive path against %s',
    async (pattern) => {
      expect(matches(pattern, 'D:\\probe\\p.txt')).toBe(true);
      expect(matches(pattern, 'D:/probe/nested/p.txt')).toBe(true);
      expect(matches(pattern, 'D:\\other\\p.txt')).toBe(false);
      expect(matches(pattern, '/project/probe/p.txt')).toBe(false);
    },
  );

  // A line terminator is an ordinary word character to bash, so a redirect
  // target can end in one, and picomatch's `.`-based `**` body matches none of
  // the four JS line terminators. Unsubstituted, every row was `false` and a
  // `deny` silently became an `allow` (#11865).
  it.each([
    ['\\r', '/project/out\r'],
    ['\\n', '/project/out\n'],
    ['\\u2028', '/project/out '],
    ['\\u2029', '/project/out '],
    ['a whole-target \\r', '/project/\r'],
  ])('matches a path ending in %s against **', async (_label, filePath) => {
    expect(matches('//project/**', filePath)).toBe(true);
    expect(matches('./out*', filePath)).toBe(filePath !== '/project/\r');
  });

  it('still keeps * from crossing / for a line-terminator path', async () => {
    expect(matches('//project/*', '/project/a/out\r')).toBe(false);
    expect(matches('//project/*', '/project/out\r')).toBe(true);
  });

  it('** matches recursively across directories', async () => {
    const file = '/project/secrets/deep/nested/file.txt';
    expect(matches('./secrets/**', file)).toBe(true);
  });

  it('* matches single directory only', async () => {
    expect(matches('/src/*.ts', '/project/src/index.ts')).toBe(true);
    expect(matches('/src/*.ts', '/project/src/nested/index.ts')).toBe(false);
  });

  it('/docs/** matches under project root docs', async () => {
    expect(matches('/docs/**', '/project/docs/readme.md')).toBe(true);
    expect(matches('/docs/**', '/project/src/docs/readme.md')).toBe(false);
  });

  it('//tmp/scratch.txt matches absolute path', async () => {
    expect(matches('//tmp/scratch.txt', '/tmp/scratch.txt')).toBe(true);
  });

  it('does not match unrelated paths', async () => {
    expect(matches('./secrets/**', '/project/public/index.html')).toBe(false);
  });

  it('matches a path after resolving parent-directory traversal', () =>
    withTempRoot((root) => {
      const protectedDir = path.join(root, 'protected');
      const nestedDir = path.join(root, 'workspace', 'nested');
      fs.mkdirSync(protectedDir);
      fs.mkdirSync(nestedDir, { recursive: true });
      const file = `${nestedDir}${path.sep}..${path.sep}..${path.sep}protected${path.sep}new.txt`;
      const pattern = `/${path.basename(protectedDir)}/**`;
      expect(matchesCanonical(pattern, file, root)).toBe(true);
    }));

  it('matches the canonical target of a symlinked path', () =>
    withTempRoot((root) => {
      const { link } = linkDir(root, { 'existing.txt': 'protected' });
      const file = path.join(link, 'existing.txt');
      expect(matchesPathPattern('/protected/**', file, root, root)).toBe(false);
      expect(matchesCanonical('/protected/**', file, root)).toBe(true);
    }));

  it('canonicalizes through a file that causes ENOTDIR', () =>
    withTempRoot((root) => {
      const { link } = linkDir(root, { 'config.json': '{}' });
      const file = path.join(link, 'config.json', 'nested.txt');
      expect(matchesCanonical('/protected/**', file, root)).toBe(true);
    }));

  it('canonicalizes a symlinked project root in restrictive rules', () =>
    withTempRoot((root) => {
      const realRoot = path.join(root, 'real');
      const linkedRoot = path.join(root, 'linked');
      const protectedDir = path.join(realRoot, 'protected');
      fs.mkdirSync(protectedDir, { recursive: true });
      fs.writeFileSync(path.join(protectedDir, 'file.txt'), 'protected');
      fs.symlinkSync(realRoot, linkedRoot, 'dir');
      const file = path.join(protectedDir, 'file.txt');
      expect(matchesCanonical('/protected/**', file, linkedRoot)).toBe(true);
    }));

  it('canonicalizes the nearest existing ancestor for a new path', () =>
    withTempRoot((root) => {
      const { link } = linkDir(root);
      const file = path.join(link, 'new', 'file.txt');
      expect(matchesCanonical('/protected/**', file, root)).toBe(true);
    }));

  it('matches the target of a dangling symlink', () =>
    withTempRoot((root) => {
      const protectedDir = path.join(root, 'protected');
      const target = path.join(protectedDir, 'new.txt');
      const link = path.join(root, 'link.txt');
      fs.mkdirSync(protectedDir);
      fs.symlinkSync(target, link, 'file');
      expect(matchesCanonical('/protected/**', link, root)).toBe(true);
    }));

  // Win32 normalizes `..` before traversing a reparse point; POSIX follows the
  // symlink first and applies `..` to its target.
  const targetRoot = process.platform === 'win32' ? 'project' : 'outside';
  const otherRoot = process.platform === 'win32' ? 'outside' : 'project';

  // Title names the platform assumption so a future realpath-based resolution
  // in matchesPathPattern is seen to break it, not silently re-asserted.
  it('preserves traversal semantics in a dangling symlink target (win32 collapses .. before the reparse point; POSIX follows the link first)', () =>
    withTempRoot((root) => {
      const projectDir = path.join(root, 'project');
      const outsideDir = path.join(root, 'outside');
      fs.mkdirSync(projectDir);
      fs.mkdirSync(path.join(outsideDir, 'dir'), { recursive: true });
      fs.mkdirSync(path.join(outsideDir, 'safe'));
      const inner = path.join(projectDir, 'inner');
      fs.symlinkSync(path.join(outsideDir, 'dir'), inner, 'dir');
      const link = path.join(projectDir, 'link.txt');
      const up = `${path.sep}..${path.sep}`;
      fs.symlinkSync(`inner${up}safe${path.sep}new.txt`, link);
      expect(matchesCanonical(`/${targetRoot}/safe/**`, link, root)).toBe(true);
      expect(matchesCanonical(`/${otherRoot}/safe/**`, link, root)).toBe(false);
    }));

  it('resolves parent traversal after following a directory symlink (win32 collapses .. before the reparse point; POSIX follows the link first)', () =>
    withTempRoot((root) => {
      const projectDir = path.join(root, 'project');
      const outsideDir = path.join(root, 'outside');
      const outsideSafeDir = path.join(outsideDir, 'safe');
      fs.mkdirSync(path.join(projectDir, 'safe'), { recursive: true });
      fs.mkdirSync(path.join(outsideDir, 'dir'), { recursive: true });
      fs.mkdirSync(outsideSafeDir);
      fs.writeFileSync(path.join(outsideSafeDir, 'file.txt'), 'outside');
      const link = path.join(projectDir, 'link');
      fs.symlinkSync(path.join(outsideDir, 'dir'), link, 'dir');
      const file = `${link}${path.sep}..${path.sep}safe${path.sep}file.txt`;
      expect(matchesCanonical(`/${targetRoot}/safe/**`, file, root)).toBe(true);
      expect(matchesCanonical(`/${otherRoot}/safe/**`, file, root)).toBe(false);
    }));

  it('preserves matching against the lexical symlink path', () =>
    withTempRoot((root) => {
      const { link } = linkDir(root);
      const file = path.join(link, 'new.txt');
      expect(matchesPathPattern('/link/**', file, root, root)).toBe(true);
    }));
});

// ─── matchesDomainPattern ────────────────────────────────────────────────────

describe('matchesDomainPattern', () => {
  const matches = matchesDomainPattern;

  it.each([
    ['matches exact domain', 'domain:example.com', 'example.com', true],
    [
      'does not match different domain',
      'domain:example.com',
      'notexample.com',
      false,
    ],
    ['is case-insensitive', 'domain:Example.COM', 'example.com', true],
    ['handles missing prefix', 'example.com', 'example.com', true],
  ])('%s', async (_title, pattern, domain, expected) => {
    expect(matches(pattern, domain)).toBe(expected);
  });

  it('matches subdomain', async () => {
    expect(matches('domain:example.com', 'sub.example.com')).toBe(true);
    expect(matches('domain:example.com', 'deep.sub.example.com')).toBe(true);
  });
});

// ─── matchesRule (unified) ───────────────────────────────────────────────────

describe('matchesRule', () => {
  it('simple tool-name rule matches any invocation', async () => {
    const rule = parseRule('ShellTool');
    expect(matchesRule(rule, 'run_shell_command')).toBe(true);
    expect(matchesRule(rule, 'run_shell_command', 'git status')).toBe(true);
  });

  it('does not match a different tool', async () => {
    const rule = parseRule('ShellTool');
    expect(matchesRule(rule, 'read_file')).toBe(false);
  });

  it('specifier rule requires a command for shell tools', async () => {
    const rule = parseRule('Bash(git *)');
    expect(matchesRule(rule, 'run_shell_command')).toBe(false); // no command
    expect(matchesRule(rule, 'run_shell_command', 'git status')).toBe(true);
    expect(matchesRule(rule, 'run_shell_command', 'echo hello')).toBe(false);
  });

  it('Monitor rule matches monitor invocations with command specifier', async () => {
    const rule = parseRule('Monitor(tail -f *)');
    expect(matchesRule(rule, 'monitor')).toBe(false); // no command
    expect(matchesRule(rule, 'monitor', 'tail -f /var/log/app.log')).toBe(true);
    expect(matchesRule(rule, 'monitor', 'echo hello')).toBe(false);
  });

  it('Monitor rule does not match run_shell_command', async () => {
    const rule = parseRule('Monitor(tail -f *)');
    expect(
      matchesRule(rule, 'run_shell_command', 'tail -f /var/log/app.log'),
    ).toBe(false);
  });

  it('Bash rule also covers monitor (shell deny rules block monitor)', async () => {
    const rule = parseRule('Bash(tail -f *)');
    expect(matchesRule(rule, 'monitor', 'tail -f /var/log/app.log')).toBe(true);
    expect(matchesRule(rule, 'monitor', 'echo hello')).toBe(false);
  });

  it('matchesRule checks individual simple commands (compound splitting is at PM level)', async () => {
    const rule = parseRule('Bash(git *)');
    expect(matchesRule(rule, 'run_shell_command', 'git status')).toBe(true);
    expect(matchesRule(rule, 'run_shell_command', 'rm -rf /')).toBe(false);
  });

  it('Read rule matches grep_search, glob, list_directory', async () => {
    const rule = parseRule('Read');
    expect(matchesRule(rule, 'read_file')).toBe(true);
    expect(matchesRule(rule, 'grep_search')).toBe(true);
    expect(matchesRule(rule, 'glob')).toBe(true);
    expect(matchesRule(rule, 'list_directory')).toBe(true);
    expect(matchesRule(rule, 'edit')).toBe(false); // not a read tool
  });

  it('Edit rule matches edit, write_file, and notebook_edit', async () => {
    const rule = parseRule('Edit');
    expect(matchesRule(rule, 'edit')).toBe(true);
    expect(matchesRule(rule, 'write_file')).toBe(true);
    expect(matchesRule(rule, 'notebook_edit')).toBe(true);
    expect(matchesRule(rule, 'read_file')).toBe(false); // not an edit tool
  });

  it('Read with path specifier requires filePath', async () => {
    const rule = parseRule('Read(.env)');
    expect(matchesRule(rule, 'read_file')).toBe(false);
    expect(matchesPath(rule, 'read_file', '/project/.env')).toBe(true);
    expect(matchesPath(rule, 'read_file', '/project/other.txt')).toBe(false);
  });

  it('Edit path specifier matches write_file too', async () => {
    const rule = parseRule('Edit(/src/**/*.ts)');
    expect(matchesPath(rule, 'write_file', '/project/src/index.ts')).toBe(true);
    expect(matchesPath(rule, 'write_file', '/project/docs/readme.md')).toBe(
      false,
    );
  });

  it('Edit path specifier matches notebook_edit too', async () => {
    const rule = parseRule('Edit(/src/**/*.ipynb)');
    const inSrc = '/project/src/analysis.ipynb';
    const inDocs = '/project/docs/analysis.ipynb';
    expect(matchesPath(rule, 'notebook_edit', inSrc)).toBe(true);
    expect(matchesPath(rule, 'notebook_edit', inDocs)).toBe(false);
  });

  it('WebFetch domain specifier', async () => {
    const rule = parseRule('WebFetch(domain:example.com)');
    const fetches = (domain: string) =>
      matchesRule(rule, 'web_fetch', undefined, undefined, domain);
    expect(fetches('example.com')).toBe(true);
    expect(fetches('sub.example.com')).toBe(true);
    expect(fetches('other.com')).toBe(false);
    expect(matchesRule(rule, 'web_fetch')).toBe(false);
  });

  it('Agent literal specifier', async () => {
    const rule = parseRule('Agent(Explore)');
    // Agent is an alias for 'task'; specifier matches via the specifier field
    expect(matchesAgent(rule, undefined, 'Explore', 'task')).toBe(true);
    expect(matchesAgent(rule, undefined, 'Plan', 'task')).toBe(false);
    expect(matchesRule(rule, 'task')).toBe(false); // no specifier
  });

  it('MCP tool exact match', async () => {
    const rule = parseRule('mcp__puppeteer__puppeteer_navigate');
    expect(matchesRule(rule, 'mcp__puppeteer__puppeteer_navigate')).toBe(true);
    expect(matchesRule(rule, 'mcp__puppeteer__puppeteer_click')).toBe(false);
  });

  it('matches a legacy dotted MCP rule against its provider-safe name', () => {
    const legacyName = 'mcp__zybio__literature.search_pubmed';
    const providerSafeName = normalizeToolNameForProvider(legacyName);

    expect(providerSafeName).not.toBe(legacyName);
    // Production supplies the tool's advertised `permissionAliases` with the
    // evaluation; for this name the legacy reduction is lossless, so the
    // alias IS the exact raw spelling the matcher compares literally
    // (#10199). Without the alias channel the registered name alone cannot
    // vouch for a legacy unsafe spelling.
    expect(
      matchesRule(
        parseRule(legacyName),
        providerSafeName,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [legacyName],
      ),
    ).toBe(true);
  });

  it('keeps exact provider-safe MCP permission matches collision-safe', () => {
    const dottedName = 'mcp__zybio__literature.search';
    const slashedName = 'mcp__zybio__literature/search';
    const dottedProviderName = normalizeToolNameForProvider(dottedName);
    const slashedProviderName = normalizeToolNameForProvider(slashedName);

    expect(dottedProviderName).not.toBe(slashedProviderName);
    expect(
      matchesRule(
        parseRule(dottedName),
        dottedProviderName,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [dottedName],
      ),
    ).toBe(true);
    // The negative arm threads the alias channel too. Unthreaded it returns
    // `false` for the same structural reason the positive arm does, so it would
    // not be comparing two aliased tools at all and the `.`-versus-`/`
    // invariant this test is named for would go unobserved: both raws sanitize
    // to the identical body `mcp__zybio__literature_search` and differ only in
    // the FNV hash, so admitting a reduced spelling to the comparison has to be
    // caught here.
    expect(
      matchesRule(
        parseRule(dottedName),
        slashedProviderName,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        [slashedName],
      ),
    ).toBe(false);
  });

  it('MCP server-level match (2-part pattern)', async () => {
    const rule = parseRule('mcp__puppeteer');
    expect(matchesRule(rule, 'mcp__puppeteer__puppeteer_navigate')).toBe(true);
    expect(matchesRule(rule, 'mcp__puppeteer__puppeteer_click')).toBe(true);
    expect(matchesRule(rule, 'mcp__other__tool')).toBe(false);
  });

  it('matches a legacy dotted MCP server rule against provider-safe names', () => {
    const rule = parseRule('mcp__zybio.db');

    // Production supplies the tool's own `permissionAliases` with the
    // evaluation; the alias carries the raw spelling the registered name
    // lost (#10199).
    expect(
      matchesRule(
        rule,
        normalizeToolNameForProvider('mcp__zybio.db__query_uniprot'),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ['mcp__zybio.db__query_uniprot'],
      ),
    ).toBe(true);
    expect(matchesRule(rule, 'mcp__other__query_uniprot')).toBe(false);
  });

  it('MCP wildcard match', async () => {
    const rule = parseRule('mcp__puppeteer__*');
    expect(matchesRule(rule, 'mcp__puppeteer__puppeteer_navigate')).toBe(true);
    expect(matchesRule(rule, 'mcp__other__tool')).toBe(false);
  });

  it('matches a legacy dotted MCP wildcard rule against provider-safe names', () => {
    const rule = parseRule('mcp__zybio.db__*');

    expect(
      matchesRule(
        rule,
        normalizeToolNameForProvider('mcp__zybio.db__query_uniprot'),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        ['mcp__zybio.db__query_uniprot'],
      ),
    ).toBe(true);
    expect(matchesRule(rule, 'mcp__other__query_uniprot')).toBe(false);
  });

  it('MCP intra-segment wildcard match (e.g. mcp__chrome__use_*)', async () => {
    const rule = parseRule('mcp__chrome__use_*');
    expect(matchesRule(rule, 'mcp__chrome__use_browser')).toBe(true);
    expect(matchesRule(rule, 'mcp__chrome__use_context')).toBe(true);
    expect(matchesRule(rule, 'mcp__chrome__navigate')).toBe(false);
    expect(matchesRule(rule, 'mcp__other__use_browser')).toBe(false);
  });

  // ─── Tool(param:value) syntax ───────────────────────────────────────────────

  it('parseRule extracts key:value param matchers', async () => {
    const r = parseRule('Agent(model:opus)');
    expect(r.toolName).toBe('agent');
    expect(r.specifier).toBeUndefined();
    expect(r.toolParamMatchers).toEqual([paramMatcher('model', 'opus')]);
  });

  it('parseRule extracts multiple key:value pairs', async () => {
    const r = parseRule('Agent(model:opus,type:code)');
    expect(r.toolParamMatchers).toEqual([
      paramMatcher('model', 'opus'),
      paramMatcher('type', 'code'),
    ]);
  });

  it('parseRule handles mixed specifier and param matchers', async () => {
    const r = parseRule('Agent(coder,model:opus)');
    expect(r.specifier).toBe('coder');
    expect(r.toolParamMatchers).toEqual([paramMatcher('model', 'opus')]);
  });

  it('parseRule supports wildcard in value pattern', async () => {
    const r = parseRule('Agent(model:*)');
    expect(r.toolParamMatchers).toEqual([paramMatcher('model', '*')]);
  });

  it('parseRule does not treat WebFetch domain: as key:value', async () => {
    const r = parseRule('WebFetch(domain:example.com)');
    expect(r.specifierKind).toBe('domain');
    expect(r.toolParamMatchers).toBeUndefined();
  });

  it('parseRule preserves legacy :* for command specifiers', async () => {
    const r = parseRule('Bash(git:*)');
    expect(r.specifier).toBe('git *');
    expect(r.toolParamMatchers).toBeUndefined();
  });

  it('matchesRule matches tool with param matcher', async () => {
    const rule = parseRule('Agent(model:opus)');
    expect(matchesAgent(rule, { model: 'opus' })).toBe(true);
    expect(matchesAgent(rule, { model: 'sonnet' })).toBe(false);
  });

  it('matchesRule fails when toolParams missing for param matcher rule', async () => {
    const rule = parseRule('Agent(model:opus)');
    expect(matchesRule(rule, 'agent')).toBe(false);
  });

  it('matchesRule supports wildcard value pattern', async () => {
    const rule = parseRule('Agent(model:*)');
    expect(matchesAgent(rule, { model: 'opus' })).toBe(true);
    expect(matchesAgent(rule, { model: 'sonnet' })).toBe(true);
    expect(matchesRule(rule, 'agent')).toBe(false); // no toolParams
  });

  it('matchesRule requires all param matchers to match', async () => {
    const rule = parseRule('Agent(model:opus,type:code)');
    expect(matchesAgent(rule, { model: 'opus', type: 'code' })).toBe(true);
    expect(matchesAgent(rule, { model: 'opus', type: 'chat' })).toBe(false);
    expect(matchesAgent(rule, { model: 'opus' })).toBe(false); // missing 'type' param
  });

  it('matchesRule handles mixed specifier and param matchers', async () => {
    const rule = parseRule('Agent(coder,model:opus)');
    expect(matchesAgent(rule, { model: 'opus' }, 'coder')).toBe(true);
    expect(matchesAgent(rule, { model: 'sonnet' }, 'coder')).toBe(false); // param mismatch
    expect(matchesAgent(rule, { model: 'opus' }, 'explore')).toBe(false); // specifier mismatch
  });

  it('parseRule does not extract key:value for MCP tools (backward compat)', async () => {
    const r = parseRule('mcp__server__tool(server_name:myserver)');
    expect(r.toolName).toBe('mcp__server__tool');
    expect(r.specifier).toBe('server_name:myserver');
    expect(r.toolParamMatchers).toBeUndefined();
  });

  it('matchesRule supports partial wildcard patterns', async () => {
    const rule = parseRule('Agent(model:op*)');
    expect(matchesAgent(rule, { model: 'opus' })).toBe(true);
    expect(matchesAgent(rule, { model: 'opera' })).toBe(true);
    expect(matchesAgent(rule, { model: 'sonnet' })).toBe(false);
  });

  it('matchesRule handles multi-wildcard patterns without ReDoS', async () => {
    const rule = parseRule('Agent(prompt:*x*x*x*x*x*y)');
    // Must not hang (ReDoS), and returns false for non-matching input
    expect(matchesAgent(rule, { prompt: 'a'.repeat(1000) })).toBe(false);
    expect(matchesAgent(rule, { prompt: 'xaxaxaxaxay' })).toBe(true);
  });

  it('matchesRule coerces number values to string for matching', async () => {
    const rule = parseRule('Agent(count:42)');
    expect(matchesAgent(rule, { count: 42 })).toBe(true);
    expect(matchesAgent(rule, { count: 43 })).toBe(false);
  });
});

// ─── PermissionManager ──────────────────────────────────────────────────────

describe('PermissionManager', () => {
  let pm: PermissionManager;
  const registration = (toolName: string) =>
    pm.getToolRegistrationStatus(toolName);
  const enabled = (toolName: string) => pm.isToolEnabled(toolName);

  it('does not implicitly allow read-only shell commands under internal sandbox policy', async () => {
    const manager = new PermissionManager({
      ...makeConfig(),
      getShellExecutionSandbox: () => ({}),
    });
    manager.initialize();
    expect(await manager.isCommandAllowed('git status && ls', '/project')).toBe(
      'ask',
    );
  });

  describe('basic rule evaluation', () => {
    beforeEach(() => {
      pm = makePm({
        permissionsAllow: ['ReadFileTool', 'Bash(git *)'],
        permissionsAsk: ['WriteFileTool'],
        permissionsDeny: ['ShellTool'],
      });
    });

    it.each([
      ['returns deny for a denied tool', 'run_shell_command', 'deny'],
      ['returns ask for an ask-rule tool', 'write_file', 'ask'],
      ['returns allow for an allow-rule tool', 'read_file', 'allow'],
      // 'glob' is covered by ReadFileTool via the Read meta-category, so
      // use a tool not in any rule or meta-category.
      ['returns default for unmatched tool', 'agent', 'default'],
    ])('%s', async (_title, toolName, expected) => {
      expect(await pm.evaluate({ toolName })).toBe(expected);
    });

    it('refuses a legacy truncated MCP permission alias on an exact entry', async () => {
      // Built through the real producer: the 31-character server key pushes
      // the raw identity past the 63-character budget, so registration
      // truncates and hashes, and the legacy reduction middle-truncates at
      // slice(0, 28) — keeping only the key's first 23 characters. A cut
      // that reached the server segment vouches for no server, so the
      // producer advertises only the exact raw identity (R12-1), and a
      // persisted allow in the truncated spelling fails closed instead of
      // auto-approving the tool; see mcp-server-rule-collision.test.ts
      // (R8-1) for the two-servers-one-spelling witnesses.
      const tool = prodTool(
        'weather-forecast-server-premium',
        'get_extended_forecast_for_next_week',
      );
      const legacyName = generateLegacyMcpToolName(
        'mcp__weather-forecast-server-premium__get_extended_forecast_for_next_week',
      );
      expect(tool.permissionAliases).not.toContain(legacyName);
      const pm2 = new PermissionManager(
        makeConfig({ permissionsAllow: [legacyName] }),
      );
      pm2.initialize();

      expect(
        await pm2.evaluate({
          toolName: tool.name,
          toolAliases: tool.permissionAliases,
        }),
      ).toBe('default');

      // Control: the same rule in the exact raw identity still names it.
      const rawPm = new PermissionManager(
        makeConfig({
          permissionsAllow: [
            'mcp__weather-forecast-server-premium__get_extended_forecast_for_next_week',
          ],
        }),
      );
      rawPm.initialize();
      expect(
        await rawPm.evaluate({
          toolName: tool.name,
          toolAliases: tool.permissionAliases,
        }),
      ).toBe('allow');
    });

    it('honors legacy MCP wildcard deny rules for provider-safe names', async () => {
      const legacyName = 'mcp__server__literature.search_pubmed';
      const providerSafeName = normalizeToolNameForProvider(legacyName);
      const pm2 = new PermissionManager(
        makeConfig({ permissionsDeny: ['mcp__server__literature.*'] }),
      );
      pm2.initialize();

      // Production supplies the tool's own `permissionAliases` with the
      // evaluation; the alias carries the raw spelling the registered name
      // lost (#10199). For this name the legacy reduction is lossless, so
      // the alias equals the raw spelling.
      expect(
        await pm2.evaluate({
          toolName: providerSafeName,
          toolAliases: [legacyName],
        }),
      ).toBe('deny');
    });

    it('deny takes precedence over ask and allow', async () => {
      const pm2 = makePm({
        permissionsAllow: ['run_shell_command'],
        permissionsAsk: ['run_shell_command'],
        permissionsDeny: ['run_shell_command'],
      });
      const ctx = { toolName: 'run_shell_command' };
      expect(await pm2.evaluate(ctx)).toBe('deny');
    });

    it('ask takes precedence over allow', async () => {
      const pm2 = makePm({
        permissionsAllow: ['write_file'],
        permissionsAsk: ['write_file'],
      });
      expect(await pm2.evaluate({ toolName: 'write_file' })).toBe('ask');
    });
  });

  describe('command-level evaluation', () => {
    beforeEach(() => {
      pm = makePm({
        permissionsAllow: ['Bash(git *)'],
        permissionsDeny: ['Bash(rm *)'],
      });
    });

    it.each([
      ['allows a matching allowed command', 'git status', 'allow'],
      ['denies a matching denied command', 'rm -rf /', 'deny'],
    ])('%s', async (_title, command, expected) => {
      expect(await pm.evaluate(sh(command))).toBe(expected);
    });

    it('resolves default to allow for readonly commands, ask for others', async () => {
      expect(await pm.evaluate(sh('echo hello'))).toBe('allow');
      expect(await pm.evaluate(sh('npm install'))).toBe('ask');
    });

    // Issue #4093: command substitution must never get a hard 'deny' from
    // resolveDefaultPermission. The L4 default branch used to deny any command
    // with $(), backticks, <() or >(), which YOLO could not override and which
    // fired only when hasRelevantRules() was true (e.g. another compound part
    // matched an unrelated allow rule); standalone ones got 'ask' from L3.
    // Both shapes must now resolve to 'ask', whatever the rules.
    describe('command substitution (issue #4093)', () => {
      it.each([
        // No 'python3' rule is configured, but the substitution must not
        // trip a deny — the only acceptable answer is 'ask'.
        [
          'a standalone command with $() substitution',
          'python3 -c "print($(echo hello))"',
        ],
        // The #4093 scenario: `git status` matches `Bash(git *)`, so full
        // evaluation runs; `python3 -c "..."` matches no rule and reaches
        // resolveDefaultPermission, whose old 'deny' made the most-restrictive
        // combine deny the whole compound; now it is 'ask'.
        [
          'a compound command where one sub-command matches an allow rule and another contains $()',
          'git status && python3 -c "print($(echo hello))"',
        ],
        ['backtick command substitution', 'echo `whoami`'],
        ['process substitution <()', 'diff <(ls /a) <(ls /b)'],
        ['>() output process substitution', 'echo data > >(tee log.txt)'],
      ])('returns ask for %s', async (_label, command) => {
        expect(await pm.evaluate(sh(command))).toBe('ask');
      });

      it('still honors explicit deny rules over substitution-bearing commands', async () => {
        // The 'ask' from substitution must never downgrade a real deny rule.
        expect(await pm.evaluate(sh('rm -rf "$(pwd)/build"'))).toBe('deny');
      });
    });

    it('isCommandAllowed delegates to evaluate', async () => {
      expect(await pm.isCommandAllowed('git commit')).toBe('allow');
      expect(await pm.isCommandAllowed('rm -rf /')).toBe('deny');
      // 'ls' is readonly, resolves to 'allow' when no rule matches
      expect(await pm.isCommandAllowed('ls')).toBe('allow');
    });

    // The manager's own cwd is the '/project' default; the invocation's wins.
    it('resolves shell virtual file operations relative to the explicit cwd', async () => {
      const pm2 = makePm({ permissionsAllow: ['Read(./subdir/secret.txt)'] });
      const ctx = sh('cat ./secret.txt', '/project/subdir');
      expect(await pm2.evaluate(ctx)).toBe('allow');
    });

    it('applies relative virtual file rules using the shell invocation cwd', async () => {
      const pm2 = makePm({ permissionsDeny: ['Read(./secret.txt)'] });
      const ctx = sh('cat ./secret.txt', '/project/subdir');
      expect(await pm2.evaluate(ctx)).toBe('deny');
    });
  });

  describe('monitor command-level evaluation', () => {
    it('Monitor(...) allow rule matches monitor invocations', async () => {
      const pm2 = makePm({ permissionsAllow: ['Monitor(tail -f *)'] });
      expect(await pm2.evaluate(mon('tail -f /var/log/app.log'))).toBe('allow');
    });

    it('Monitor(...) allow rule matches wrapped monitor invocations', async () => {
      const pm2 = makePm({ permissionsAllow: ['Monitor(tail -f *)'] });
      const command = `/bin/bash --noprofile -c 'tail -f /var/log/app.log &'`;
      expect(await pm2.evaluate(mon(command))).toBe('allow');
    });

    it('asks by default for wrapped commands with environment prefixes', async () => {
      const pm2 = makePm({});
      const command = String.raw`FOO="bar baz" /bin/bash --noprofile -c 'tail -f /var/log/app.log &'`;
      expect(await pm2.evaluate(mon(command))).toBe('ask');
    });

    it('Monitor(...) deny rule sees shell wrapper suffix commands', async () => {
      const pm2 = makePm({
        permissionsAllow: ['Monitor(tail -f *)'],
        permissionsDeny: ['Monitor(rm *)'],
      });
      const command = `/bin/bash -c 'tail -f /var/log/app.log' && rm -rf /tmp/owned`;
      expect(await pm2.evaluate(mon(command))).toBe('deny');
    });

    it('Monitor(...) deny rule blocks monitor invocations', async () => {
      const pm2 = makePm({ permissionsDeny: ['Monitor(rm *)'] });
      expect(await pm2.evaluate(mon('rm -rf /'))).toBe('deny');
    });

    it('Monitor approval does NOT allow run_shell_command', async () => {
      const pm2 = makePm({ permissionsAllow: ['Monitor(npm *)'] });
      expect(await pm2.evaluate(sh('npm install'))).not.toBe('allow');
    });

    it('Bash approval also allows monitor (shell rules cover monitor)', async () => {
      const pm2 = makePm({ permissionsAllow: ['Bash(npm *)'] });
      expect(await pm2.evaluate(mon('npm install'))).toBe('allow');
    });

    it('Bash deny rule blocks equivalent monitor command', async () => {
      const pm2 = makePm({ permissionsDeny: ['Bash(rm *)'] });
      expect(await pm2.evaluate(mon('rm -rf /'))).toBe('deny');
    });

    it('resolves default to allow for readonly monitor commands', async () => {
      const pm2 = makePm({});
      expect(await pm2.evaluate(mon('echo hello'))).toBe('allow');
    });

    it('applies relative virtual file deny rules using the monitor cwd', async () => {
      // As for run_shell_command above: a monitor's explicit `directory`
      // (forwarded as `cwd` by buildPermissionCheckContext) must anchor
      // relative deny rules, not the config cwd, or switching the monitor's
      // working directory silently bypasses `Read(./secret.txt)`.
      const pm2 = makePm({ permissionsDeny: ['Read(./secret.txt)'] });
      const ctx = mon('cat ./secret.txt', '/project/subdir');
      expect(await pm2.evaluate(ctx)).toBe('deny');
    });

    it('resolves monitor virtual file allow rules relative to the explicit cwd', async () => {
      const pm2 = makePm({ permissionsAllow: ['Read(./subdir/secret.txt)'] });
      const ctx = mon('cat ./secret.txt', '/project/subdir');
      expect(await pm2.evaluate(ctx)).toBe('allow');
    });
  });

  describe('compound command evaluation', () => {
    const echoRm = {
      permissionsAllow: ['Bash(echo *)'],
      permissionsDeny: ['Bash(rm *)'],
    };

    it('keeps Git after a directory change in the confirmation boundary', async () => {
      pm = makePm({ permissionsAllow: ['Bash(cd *)'] });
      const ctx = sh('cd /tmp && git status', process.cwd());
      expect(await pm.evaluate(ctx)).toBe('ask');
    });

    it('all sub-commands allowed → allow', async () => {
      pm = makePm({
        permissionsAllow: ['Bash(safe-cmd *)', 'Bash(one-cmd *)'],
      });
      const ctx = sh('safe-cmd arg1 && one-cmd arg2');
      expect(await pm.evaluate(ctx)).toBe('allow');
    });

    it('one sub-command unmatched (non-readonly) → ask (resolved from default)', async () => {
      pm = makePm({ permissionsAllow: ['Bash(safe-cmd *)'] });
      // 'two-cmd' is unknown/non-readonly, so its default permission is 'ask'
      expect(await pm.evaluate(sh('safe-cmd && two-cmd'))).toBe('ask');
    });

    it('one sub-command denied → deny', async () => {
      pm = makePm({
        permissionsAllow: ['Bash(safe-cmd *)'],
        permissionsDeny: ['Bash(evil-cmd *)'],
      });
      expect(await pm.evaluate(sh('safe-cmd && evil-cmd rm-all'))).toBe('deny');
    });

    it('one sub-command ask + one allow → ask', async () => {
      pm = makePm({
        permissionsAllow: ['Bash(git *)'],
        permissionsAsk: ['Bash(npm *)'],
      });
      expect(await pm.evaluate(sh('git status && npm publish'))).toBe('ask');
    });

    it('pipe compound: all matched → allow', async () => {
      pm = makePm({ permissionsAllow: ['Bash(git *)', 'Bash(grep *)'] });
      expect(await pm.evaluate(sh('git log | grep fix'))).toBe('allow');
    });

    it('pipe compound: second unmatched but readonly → allow (resolved from default)', async () => {
      pm = makePm({ permissionsAllow: ['Bash(git *)'] });
      // 'grep' is a readonly command, so its default permission is 'allow'
      expect(await pm.evaluate(sh('git log | grep fix'))).toBe('allow');
    });

    it('semicolon compound: deny in second → deny', async () => {
      pm = makePm(echoRm);
      expect(await pm.evaluate(sh('echo hello; rm -rf /'))).toBe('deny');
    });

    it.each<[string, string[], string]>([
      ["echo 'a\\' ; rm -rf /tmp/x", [], 'ask'],
      ["echo 'a\\' ; rm -rf /tmp/x", ['Bash(rm *)'], 'deny'],
      ["echo $'a\\'' ; rm -rf /tmp/x", [], 'ask'],
      ["echo $'a\\'' ; rm -rf /tmp/x", ['Bash(rm *)'], 'deny'],
      ["echo 'c\\' $'a\\'' ; rm -rf /tmp/x", [], 'ask'],
      ["echo 'c\\' $'a\\'' ; rm -rf /tmp/x", ['Bash(rm *)'], 'deny'],
      ["echo $\\\n'a\\'' ; rm -rf /tmp/x", ['Bash(rm *)'], 'deny'],
      ["echo done # note 'a\\''\nrm -rf /tmp/x", ['Bash(rm *)'], 'deny'],
      [
        "cat <<EOF\necho safe 'a\\''\nEOF\nrm -rf /tmp/x",
        ['Bash(rm *)'],
        'deny',
      ],
      [
        "echo done # note 'a\\''\necho {} > .qwen/settings.json",
        ['Write(.qwen/settings.json)'],
        'deny',
      ],
      // bash backgrounds the `cd`, so the write lands in the cwd — the
      // permissions file itself. main sees one segment and no write at all.
      [
        "cd 'a\\' & echo {} > .qwen/settings.json",
        ['Write(.qwen/settings.json)'],
        'deny',
      ],
      ["echo 'a\\'' ; rm x'", ['Bash(rm *)'], 'deny'],
    ])('%j with deny %j is %s', async (command, deny, expected) => {
      pm = makePm({
        permissionsAllow: ['Bash(echo *)', 'Bash(cat *)'],
        permissionsDeny: deny,
        cwd: '/repo',
        projectRoot: '/repo',
      });
      expect(await pm.evaluate(sh(command, '/repo'))).toBe(expected);
    });

    // The declared tradeoff: bash runs one command (all from `#` on is a
    // comment), but the pre-fix reading splits inside it, so `Bash(rm *)`
    // refuses a commit with no visible `rm`. Only shapes that bail out of
    // #12096's comment fast path (a newline, or `monitor`) still reach it; the
    // single-line spelling stays one segment for `Bash(...)` rules: allowed.
    it.each<[string, string, string]>([
      [
        'run_shell_command',
        "git commit -m 'x' # saved to 'C:\\'\nrm draft",
        'deny',
      ],
      ['monitor', "git commit -m 'x' # saved to 'C:\\' ; rm draft", 'deny'],
      [
        'run_shell_command',
        "git commit -m 'x' # saved to 'C:\\' ; rm draft",
        'allow',
      ],
    ])('%s %j is %s', async (toolName, command, expected) => {
      pm = makePm({
        permissionsAllow: ['Bash(git *)'],
        permissionsDeny: ['Bash(rm *)'],
      });
      expect(await pm.evaluate({ toolName, command })).toBe(expected);
    });

    it('|| compound: all allowed → allow', async () => {
      pm = makePm({ permissionsAllow: ['Bash(git *)', 'Bash(echo *)'] });
      expect(await pm.evaluate(sh('git push || echo failed'))).toBe('allow');
    });

    it('operators inside quotes: treated as single command', async () => {
      pm = makePm({ permissionsAllow: ['Bash(echo *)'] });
      expect(await pm.evaluate(sh("echo 'a && b'"))).toBe('allow');
    });

    it.each([
      ['bash', `echo 'a' # comment ; rm -rf /tmp/x`, 'allow'],
      ['cmd', `echo 'a' # comment ; rm -rf /tmp/x`, 'deny'],
      ['powershell', `echo 'a' # comment ; rm -rf /tmp/x`, 'deny'],
      ['bash', 'echo $(date) # comment ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo hi # comment\nrm -rf /tmp/x', 'deny'],
      ['bash', 'echo hi ; rm -rf /tmp/x # comment ; echo ignored', 'deny'],
      ['bash', 'echo a#b ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo a\v# comment ; rm -rf /tmp/x', 'deny'],
      ['bash', '# noop ; rm -rf /tmp/x', 'deny'],
      // Leading whitespace must not make the line one comment-only segment:
      // bash runs nothing either way, but collapsing leaves no text for a
      // `Bash(...)` rule to match. The guard is about the line, not the `#` the
      // scan stopped at, so a second word-start `#` must not collapse either:
      // testing `command.slice(0, i).trim() !== ''` instead keeps only the
      // whitespace-led spelling and lets `# noop # ; rm -rf /tmp/x` through.
      ['bash', ' # noop ; rm -rf /tmp/x', 'deny'],
      ['bash', '\t# noop ; rm -rf /tmp/x', 'deny'],
      ['bash', '# noop # ; rm -rf /tmp/x', 'deny'],
      ['bash', ' # a # b ; rm -rf /tmp/x', 'deny'],
      ['bash', "echo 'a # b' ; rm -rf /tmp/x", 'deny'],
      ['bash', 'echo "a # b" ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo hi > /tmp/o # c ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo hi | tee /tmp/o # c ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo hi # c\r; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo hi\t# comment ; rm -rf /tmp/x', 'allow'],
      ['bash', ' echo hi # comment ; rm -rf /tmp/x', 'allow'],
      // `\`, `$` and the backtick are their own disjuncts on the bail line
      // (permission-manager.ts:102), not in the ';&|(){}<>' literal, so each
      // needs a row where it is the FIRST guard the scan meets; otherwise
      // deleting it leaves the suite green (`echo $(date)` cannot pin `$`: the
      // scan still bails at `(`). The backtick row is the security-relevant
      // one: without the bail, `allow` covers a substitution that executes.
      ['bash', 'echo `whoami` # c ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo $HOME # c ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo a\\ b # c ; rm -rf /tmp/x', 'deny'],
      // Same standard for the other single-deletion survivors: the bail
      // literal's `&`, `<`, `(`, `)`, `{`, `}` and the quote cross-checks
      // `&& !inDouble` / `&& !inSingle`. Each row makes its target the FIRST
      // guard the scan meets and carries no OTHER bail character before its
      // `#`, so deleting that one disjunct changes the verdict; hence the
      // unbalanced `(` and `{` probes (a closing counterpart keeps it bailing).
      ['bash', 'echo hi && rm -rf /tmp/x # c', 'deny'],
      ['bash', 'sort < /etc/passwd # c ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo (a # c ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo {a # c ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo a} # c ; rm -rf /tmp/x', 'deny'],
      ['bash', 'echo x) # c ; rm -rf /tmp/x', 'deny'],
      // Mixed quote kinds ahead of the `#`, and the `;` deliberately after it:
      // the intact scan returns at the `#`, while a scan missing either
      // cross-check latches a quote, never sees the `#`, and bails at the `;`.
      ['bash', `echo "don't" # c ; rm -rf /tmp/x`, 'allow'],
      ['bash', `echo 'a"b' # c ; rm -rf /tmp/x`, 'allow'],
      // Characterization rows for #11815's measured table. Bash runs only the
      // `echo`, but `\` bails the fast path and the comment-blind splitter
      // closes `'a\'` as bash does, splitting at the in-comment separator: a
      // fail-closed `ask` where `main` read the quote as unterminated: `allow`.
      ['bash', "echo 'a\\' # note: use ; carefully", 'ask'],
      ['bash', "echo 'a\\' # trailing && touch /tmp/x", 'ask'],
      ['bash', "echo 'a\\' # trailing | touch /tmp/x", 'ask'],
    ] as const)(
      'handles comments conservatively for %s: %s',
      async (shell, command, expected) => {
        pm = makeShellPm(shell, echoRm);
        expect(await pm.evaluate(sh(command))).toBe(expected);
      },
    );

    // Row 6 of the same measured table, kept out because its `git` segment
    // cannot match the table's `Bash(echo *)` rule (the verdict would be the
    // read-only default `ask`). The split is asserted too: a bare `echo B` is
    // also `allow`, so the verdict alone stays green if the apostrophe in
    // `don't` ever stopped masking the `;`.
    it("keeps `git status # don't ; echo B` one allowed segment", async () => {
      const command = "git status # don't ; echo B";
      expect(splitCompoundCommand(command)).toEqual([command]);
      pm = makeShellPm('bash', { permissionsAllow: ['Bash(git *)'] });
      expect(await pm.evaluate(sh(command))).toBe('allow');
    });

    // R7-9: an unresolvable -c payload may be the option terminator, so a
    // wrapper wildcard must not auto-allow the unreadable spelling while
    // the readable twin asks.
    it('does not auto-allow an unresolvable wrapper payload via a wildcard', async () => {
      pm = makeShellPm('bash', { permissionsAllow: ['Bash(bash -c *)'] });
      expect(await pm.evaluate(mon('bash -c $CMD'))).toBe('ask');
      expect(await pm.evaluate(mon("sh -c $(printf -- --) 'echo run'"))).toBe(
        'ask',
      );
      expect(await pm.evaluate(mon("bash -c 'echo hi'"))).toBe('allow');
    });

    // The comment fast path is sound only when the scanned string is what the
    // shell executes: true for run_shell_command, not for monitor, where
    // normalizePermissionContext() analyses the quote-stripped `safetyCommand`
    // but spawns `spawnCommand`, so a `#` inside the wrapper's inner quotes
    // would swallow a separator the spawned command really runs.
    it.each([
      [
        "bash -c 'echo hi # done' ; rm -rf /tmp/x",
        ['Bash(echo *)'],
        ['Bash(rm *)'],
      ],
      ['cmd /c "dir # & del C:\\temp\\x"', ['Bash(dir *)'], ['Bash(del *)']],
    ] as const)(
      'keeps splitting monitor commands whose comment is only apparent: %s',
      async (command, permissionsAllow, permissionsDeny) => {
        pm = makeShellPm('bash', {
          permissionsAllow: [...permissionsAllow],
          permissionsDeny: [...permissionsDeny],
        });
        expect(await pm.evaluate(mon(command))).toBe('deny');
      },
    );

    // `splitCommandForRules` must drive every Bash-rule consumer, not just
    // `evaluate()`: each of the three below re-splits on its own path, and
    // reverting one to `splitCompoundCommand` silently disagrees with
    // `evaluate()` (citing a deny it never applied, or hiding "Always allow"
    // for an allowed command). Each pairs the bash arm (comment recognised →
    // one segment) with the cmd arm (no Bash comments → conservative split).
    const commented = `echo 'a' # comment ; rm -rf /tmp/x`;
    const denyRm = { permissionsDeny: ['Bash(rm *)'] };

    it('findMatchingDenyRule does not cite a rule the comment hid', () => {
      const ctx = sh(commented);
      expect(
        makeShellPm('bash', denyRm).findMatchingDenyRule(ctx),
      ).toBeUndefined();
      expect(makeShellPm('cmd', denyRm).findMatchingDenyRule(ctx)).toBe(
        'Bash(rm *)',
      );
    });

    it('hasRelevantRules drops the segment the comment hid', () => {
      const ctx = sh(commented);
      expect(makeShellPm('bash', denyRm).hasRelevantRules(ctx)).toBe(false);
      expect(makeShellPm('cmd', denyRm).hasRelevantRules(ctx)).toBe(true);
    });

    it('hasMatchingAskRule does not ask for a rule the comment hid', () => {
      const ctx = sh(commented);
      const ask = { permissionsAsk: ['Bash(rm *)'] };
      expect(makeShellPm('bash', ask).hasMatchingAskRule(ctx)).toBe(false);
      expect(makeShellPm('cmd', ask).hasMatchingAskRule(ctx)).toBe(true);
    });

    // The three above pin the rule lookups; this pins their decision. Under a
    // deny-only config the collapse demotes a hard `deny` to the default `ask`,
    // as #11815 asks (bash runs only the pre-comment `echo`, so an `rm` rule
    // has nothing to match), and gating it away would break the allow+deny arm
    // that must stay `allow`. Pinned because `ask` is a behaviour change: its
    // dialog still segments with the comment-blind splitter, listing the
    // never-run `rm -rf /tmp/x` and proposing `Bash(rm *)` (see
    // docs/design/safe-bash-comment-splitting.md, "Risks and constraints").
    // Reverting `splitCommandForRules` reds the bash arm back to `deny`.
    it('deny-only config: the commented command asks instead of denying', async () => {
      const ctx = sh(commented);
      expect(await makeShellPm('bash', denyRm).evaluate(ctx)).toBe('ask');
      expect(await makeShellPm('cmd', denyRm).evaluate(ctx)).toBe('deny');
    });

    // The verdict, not the split, is the guarantee: before the fix the scan
    // read these characters as whitespace, so `&` was no operator, the command
    // was one segment, and the `echo` allow rule covered the `rm`.
    it.each([
      ['\\r', 'echo x >\r& rm -rf /tmp/x'],
      ['\\v', 'echo x >\v& rm -rf /tmp/x'],
      ['\\f', 'echo x >\f& rm -rf /tmp/x'],
      // The NBSP verdict row: the path-deny test below is `deny` even without
      // the splitter fix (base never splits the NBSP payload, and the write op
      // is attributed either way), so this row discriminates for `\u00a0`:
      // `allow` at the merge base, `deny` here.
      ['\\u00a0', 'echo x >\u00a0& rm -rf /tmp/x'],
    ])(
      'compound with %s inside the redirect target: deny in second → deny',
      async (_label, command) => {
        pm = makePm(echoRm);
        expect(await pm.evaluate(sh(command))).toBe('deny');
      },
    );

    it('three-part compound: all must pass', async () => {
      pm = makePm({
        permissionsAllow: ['Bash(git *)', 'Bash(npm *)', 'Bash(echo *)'],
      });
      const ctx = sh('git add . && npm test && echo done');
      expect(await pm.evaluate(ctx)).toBe('allow');
    });

    it('three-part compound: one unmatched (non-readonly) → ask (resolved from default)', async () => {
      pm = makePm({ permissionsAllow: ['Bash(git *)', 'Bash(echo *)'] });
      // 'npm test' is not readonly, so its default permission is 'ask'
      const ctx = sh('git add . && npm test && echo done');
      expect(await pm.evaluate(ctx)).toBe('ask');
    });

    it('isCommandAllowed also handles compound commands', async () => {
      pm = makePm({
        permissionsAllow: ['Bash(safe-cmd *)', 'Bash(one-cmd *)'],
        permissionsDeny: ['Bash(evil-cmd *)'],
      });
      const allowed = (command: string) => pm.isCommandAllowed(command);
      expect(await allowed('safe-cmd a && one-cmd b')).toBe('allow');
      // 'unknown-cmd' is not readonly, resolves to 'ask'
      expect(await allowed('safe-cmd a && unknown-cmd')).toBe('ask');
      expect(await allowed('safe-cmd a && evil-cmd b')).toBe('deny');
    });

    describe('compound default-permission memoization and heredoc partitioning (#18857)', () => {
      type PrivatePm = {
        resolveDefaultPermission(
          command: string,
          cwd?: string,
        ): Promise<'allow' | 'ask'>;
      };

      it('memoizes full-command resolveDefaultPermission when changesDirectory is true', async () => {
        pm = makeShellPm('bash', { permissionsAllow: ['Bash(cd *)'] });
        const spy = vi.spyOn(
          pm as unknown as PrivatePm,
          'resolveDefaultPermission',
        );

        // All subsequent commands are read-only, so memoization prevents
        // re-parsing the full command on every `'default'` segment.
        const readOnlyCmd = 'cd /tmp && ls && pwd && echo ok';
        expect(await pm.evaluate(sh(readOnlyCmd, process.cwd()))).toBe('allow');
        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(readOnlyCmd, process.cwd());

        spy.mockClear();

        // Non-readonly full command resolves to 'ask' once and still checks
        // trailing segments for deny rules.
        pm = makeShellPm('bash', {
          permissionsAllow: ['Bash(cd *)'],
          permissionsDeny: ['Bash(rm *)'],
        });
        const spy2 = vi.spyOn(
          pm as unknown as PrivatePm,
          'resolveDefaultPermission',
        );
        const deniedCmd = 'cd /tmp && cmd1 && cmd2 && cmd3 && rm -rf /tmp/x';
        expect(await pm.evaluate(sh(deniedCmd, process.cwd()))).toBe('deny');
        expect(spy2).toHaveBeenCalledTimes(1);
        expect(spy2).toHaveBeenCalledWith(deniedCmd, process.cwd());
      });

      it('skips resolveDefaultPermission after mostRestrictive reaches ask while still enforcing trailing deny', async () => {
        pm = makeShellPm('bash', { permissionsDeny: ['Bash(rm *)'] });
        const spy = vi.spyOn(
          pm as unknown as PrivatePm,
          'resolveDefaultPermission',
        );

        expect(
          await pm.evaluate(sh('unknown1 && unknown2 && unknown3 && unknown4')),
        ).toBe('ask');
        expect(spy).toHaveBeenCalledTimes(1);

        spy.mockClear();
        expect(
          await pm.evaluate(
            sh('unknown1 && unknown2 && unknown3 && rm -rf /tmp/x'),
          ),
        ).toBe('deny');
        expect(spy).toHaveBeenCalledTimes(1);
      });

      it('skips resolveDefaultPermission entirely once an explicit ask rule matches', async () => {
        pm = makeShellPm('bash', {
          permissionsAsk: ['Bash(first *)'],
          permissionsDeny: ['Bash(rm *)'],
        });
        const spy = vi.spyOn(
          pm as unknown as PrivatePm,
          'resolveDefaultPermission',
        );

        expect(await pm.evaluate(sh('first arg && unknown1 && unknown2'))).toBe(
          'ask',
        );
        expect(spy).not.toHaveBeenCalled();

        expect(
          await pm.evaluate(sh('first arg && unknown1 && rm -rf /tmp/x')),
        ).toBe('deny');
        expect(spy).not.toHaveBeenCalled();
      });

      it('does not let a large quoted heredoc trigger allow-rule relevance or WASM parses (with or without outer cd)', async () => {
        const bodyLines = [
          "import fs from 'node:fs';",
          'cd /work/mini-repo',
          ...Array.from(
            { length: 420 },
            (_, idx) => `const v${idx} = ${idx}; console.log(v${idx});`,
          ),
        ];
        const command = [
          "cat <<'EOF' > /tmp/probe.mjs",
          ...bodyLines,
          'EOF',
          'node /tmp/probe.mjs',
        ].join('\n');

        pm = makeShellPm('bash', {
          permissionsAllow: ['Bash(import *)'],
        });
        expect(pm.hasRelevantRules(sh(command, process.cwd()))).toBe(false);

        const spy = vi.spyOn(
          pm as unknown as PrivatePm,
          'resolveDefaultPermission',
        );
        expect(await pm.evaluate(sh(command, process.cwd()))).toBe('ask');
        expect(spy).not.toHaveBeenCalled();

        // Even with a real top-level `cd` ahead of the heredoc, any unmatched
        // outer command floors non-deny heredoc verdicts at 'ask', so no
        // full-command WASM parse is needed.
        const outerCdCommand = `cd /tmp && ${command}`;
        pm = makeShellPm('bash', {
          permissionsAllow: ['Bash(cd *)'],
          permissionsDeny: ['Bash(rm *)'],
        });
        const spyOuterCd = vi.spyOn(
          pm as unknown as PrivatePm,
          'resolveDefaultPermission',
        );
        expect(await pm.evaluate(sh(outerCdCommand, process.cwd()))).toBe(
          'ask',
        );
        expect(spyOuterCd).not.toHaveBeenCalled();

        // R2-5: ordinary external commands ahead of a quoted heredoc (e.g.
        // `grep`, `sed`, `jq`) stay on the heredoc fast path instead of
        // re-evaluating inert heredoc body lines or triggering a WASM parse.
        const grepPrefixedCommand = `grep -q foo /etc/hosts && ${command}`;
        pm = makeShellPm('bash', { permissionsAllow: ['Bash(import *)'] });
        expect(
          pm.hasRelevantRules(sh(grepPrefixedCommand, process.cwd())),
        ).toBe(false);
        const spyGrep = vi.spyOn(
          pm as unknown as PrivatePm,
          'resolveDefaultPermission',
        );
        expect(await pm.evaluate(sh(grepPrefixedCommand, process.cwd()))).toBe(
          'ask',
        );
        expect(spyGrep).not.toHaveBeenCalled();

        // Single-outer-command heredoc (no trailing command after closing
        // delimiter) also skips AST resolution on the default branch.
        const singleOuterCommand = [
          "cat <<'EOF' > /tmp/only.mjs",
          ...bodyLines,
          'EOF',
        ].join('\n');
        pm = makeShellPm('bash', { permissionsAllow: ['Bash(import *)'] });
        const spySingle = vi.spyOn(
          pm as unknown as PrivatePm,
          'resolveDefaultPermission',
        );
        expect(await pm.evaluate(sh(singleOuterCommand, process.cwd()))).toBe(
          'ask',
        );
        expect(spySingle).not.toHaveBeenCalled();
      });

      it('bounds virtual-op walks and deduplicates restrictive segments on large heredocs (R2-6)', async () => {
        const lines = Array.from(
          { length: 1000 },
          (_, i) => `const value_${i} = ${i};`,
        );
        const largeHeredoc = [
          "cat <<'EOF' > /tmp/out.mjs",
          ...lines,
          'EOF',
        ].join('\n');
        const pm = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Write(.env)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        const evalOpsSpy = vi.spyOn(
          pm as unknown as {
            evaluateShellVirtualOps: (...a: unknown[]) => unknown;
          },
          'evaluateShellVirtualOps',
        );
        const denyOpsSpy = vi.spyOn(
          pm as unknown as {
            findMatchingDenyRuleForVirtualOps: (...a: unknown[]) => unknown;
          },
          'findMatchingDenyRuleForVirtualOps',
        );
        const matchOpsSpy = vi.spyOn(
          pm as unknown as {
            virtualOpsMatchRules: (...a: unknown[]) => unknown;
          },
          'virtualOpsMatchRules',
        );
        const segSpy = vi.spyOn(
          pm as unknown as {
            getHeredocRestrictiveSegments: (
              ...a: unknown[]
            ) => readonly string[];
          },
          'getHeredocRestrictiveSegments',
        );

        const ctx = sh(largeHeredoc, '/repo');
        expect(pm.hasRelevantRules(ctx)).toBe(true);
        expect(await pm.evaluate(ctx)).toBe('allow');
        expect(pm.findMatchingDenyRule(ctx)).toBeUndefined();
        expect(pm.hasMatchingAskRule(ctx)).toBe(false);

        // O(1) virtual-op evaluations (not O(N) per-line walks) and zero
        // restrictive Bash-segment scans when no direct Bash deny/ask rules exist.
        expect(evalOpsSpy.mock.calls.length).toBeLessThanOrEqual(4);
        expect(denyOpsSpy.mock.calls.length).toBeLessThanOrEqual(4);
        expect(matchOpsSpy.mock.calls.length).toBeLessThanOrEqual(4);
        expect(segSpy).not.toHaveBeenCalled();

        // When a direct Bash deny rule is also present, restrictive segments
        // are deduplicated and cached across all four call sites.
        const pmBoth = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Write(.env)', 'Bash(rm *)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        const bothSegSpy = vi.spyOn(
          pmBoth as unknown as {
            getHeredocRestrictiveSegments: (
              ...a: unknown[]
            ) => readonly string[];
          },
          'getHeredocRestrictiveSegments',
        );
        expect(pmBoth.hasRelevantRules(ctx)).toBe(true);
        expect(await pmBoth.evaluate(ctx)).toBe('allow');
        expect(pmBoth.findMatchingDenyRule(ctx)).toBeUndefined();
        expect(bothSegSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
        const segs = bothSegSpy.mock.results[0]!.value as readonly string[];
        expect(segs.length).toBeLessThanOrEqual(1010);
        // Same cached array reference shared across subsequent calls.
        expect(bothSegSpy.mock.results[1]!.value).toBe(segs);
      });

      // Security invariants pinned from PR #16667 (P1–P7 and Q2): partitioning
      // heredoc bodies must NEVER drop deny or ask coverage for interpreter
      // heredocs (both Bash rules and virtual file-operation rules).
      it('preserves Bash deny/ask coverage on interpreter heredoc bodies (P1–P7)', async () => {
        const bashHeredoc = ["bash <<'EOF'", 'rm -rf /tmp/x', 'EOF'].join('\n');
        const shHeredoc = ["sh -s <<'EOF'", 'rm -rf /tmp/x', 'EOF'].join('\n');
        const unquotedHeredoc = ['bash <<EOF', 'rm -rf /tmp/x', 'EOF'].join(
          '\n',
        );

        // P1 & P4: allow Bash(bash *) + deny Bash(rm *)
        const p1 = makeShellPm('bash', {
          permissionsAllow: ['Bash(bash *)'],
          permissionsDeny: ['Bash(rm *)'],
        });
        expect(await p1.evaluate(sh(bashHeredoc))).toBe('deny');
        expect(p1.findMatchingDenyRule(sh(bashHeredoc))).toBe('Bash(rm *)');

        // P2 & P5: deny Bash(rm *) only
        const p2 = makeShellPm('bash', { permissionsDeny: ['Bash(rm *)'] });
        expect(await p2.evaluate(sh(bashHeredoc))).toBe('deny');
        expect(p2.hasRelevantRules(sh(bashHeredoc))).toBe(true);
        expect(p2.findMatchingDenyRule(sh(bashHeredoc))).toBe('Bash(rm *)');

        // P3: allow Bash(bash *) + ask Bash(rm *)
        const p3 = makeShellPm('bash', {
          permissionsAllow: ['Bash(bash *)'],
          permissionsAsk: ['Bash(rm *)'],
        });
        expect(await p3.evaluate(sh(bashHeredoc))).toBe('ask');
        expect(p3.hasMatchingAskRule(sh(bashHeredoc))).toBe(true);

        // P6: sh -s <<'EOF'
        const p6 = makeShellPm('bash', {
          permissionsAllow: ['Bash(sh *)'],
          permissionsDeny: ['Bash(rm *)'],
        });
        expect(await p6.evaluate(sh(shHeredoc))).toBe('deny');

        // P7: unquoted bash <<EOF
        expect(await p1.evaluate(sh(unquotedHeredoc))).toBe('deny');

        // Cross-line glob deny citation still falls through to single-context
        // match on partitioned heredocs (matches unpartitioned base behavior).
        const crossLineGlob = makeShellPm('bash', {
          permissionsDeny: ['Bash(bash *rm*)'],
        });
        expect(crossLineGlob.findMatchingDenyRule(sh(bashHeredoc))).toBe(
          'Bash(bash *rm*)',
        );
      });

      it('preserves path-based virtual-op deny/ask coverage on heredoc bodies (Q2 + cd + nested)', async () => {
        const directWrite = [
          "bash <<'EOF'",
          'echo {} > .qwen/settings.json',
          'EOF',
        ].join('\n');
        const cdWrite = [
          "bash <<'EOF'",
          'cd .qwen',
          'echo {} > settings.json',
          'EOF',
        ].join('\n');
        const nestedHeredocWrite = [
          "bash <<'OUTER'",
          "bash <<'INNER'",
          'echo {} > .qwen/settings.json',
          'INNER',
          'OUTER',
        ].join('\n');

        const denyWrite = makeShellPm('bash', {
          permissionsDeny: ['Write(.qwen/settings.json)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        for (const cmd of [directWrite, cdWrite, nestedHeredocWrite]) {
          expect(await denyWrite.evaluate(sh(cmd, '/repo'))).toBe('deny');
          expect(denyWrite.findMatchingDenyRule(sh(cmd, '/repo'))).toBe(
            'Write(.qwen/settings.json)',
          );
          expect(denyWrite.hasRelevantRules(sh(cmd, '/repo'))).toBe(true);
        }

        const askWrite = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsAsk: ['Write(.qwen/settings.json)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        for (const cmd of [directWrite, cdWrite, nestedHeredocWrite]) {
          expect(await askWrite.evaluate(sh(cmd, '/repo'))).toBe('ask');
          expect(askWrite.hasMatchingAskRule(sh(cmd, '/repo'))).toBe(true);
        }

        // Unclosed quotes inside heredoc bodies (e.g. `# don't` or `# "note`)
        // must not hide subsequent Bash or virtual-op lines across single or
        // multiple heredocs.
        const multiHeredocSingleQuoteComment = [
          "cat <<'A'",
          "don't panic",
          'A',
          "bash <<'B'",
          "# don't delete",
          'rm -rf /tmp/x',
          'B',
        ].join('\n');
        const multiHeredocDoubleQuoteComment = [
          "cat <<'A'",
          'quote " here',
          'A',
          "bash <<'B'",
          '# comment " here',
          'rm -rf /tmp/x',
          'B',
        ].join('\n');
        const multiHeredocQuoteCommentWrite = [
          "cat <<'A'",
          "don't panic",
          'A',
          "bash <<'B'",
          "# don't write",
          'echo {} > .qwen/settings.json',
          'B',
        ].join('\n');
        const multiHeredocMultilineQuoteCloseRm = [
          "cat <<'A'",
          "don't",
          'A',
          "bash <<'B'",
          "# don't",
          'echo "a',
          'b"; rm -rf /tmp/x',
          'B',
        ].join('\n');
        const multiHeredocMultilineQuoteCloseWrite = [
          "cat <<'A'",
          "don't",
          'A',
          "bash <<'B'",
          "# don't",
          'echo "a',
          'b"; echo {} > .qwen/settings.json',
          'B',
        ].join('\n');
        const multiHeredocMultilineDoubleMirrorRm = [
          "cat <<'A'",
          'quote "',
          'A',
          "bash <<'B'",
          '# comment "',
          "echo 'a",
          "b'; rm -rf /tmp/x",
          'B',
        ].join('\n');

        const arithmeticDepthLeakBody = [
          "bash <<'EOF'",
          '# ((',
          'echo ok & rm -rf /tmp/x',
          'EOF',
        ].join('\n');

        const toolWideDenyRm = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Bash(rm *)'],
        });
        const denyRmOnly = makeShellPm('bash', {
          permissionsDeny: ['Bash(rm *)'],
        });
        const toolWideAskRm = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsAsk: ['Bash(rm *)'],
        });
        for (const cmd of [
          multiHeredocSingleQuoteComment,
          multiHeredocDoubleQuoteComment,
          multiHeredocMultilineQuoteCloseRm,
          multiHeredocMultilineDoubleMirrorRm,
          arithmeticDepthLeakBody,
        ]) {
          expect(await toolWideDenyRm.evaluate(sh(cmd))).toBe('deny');
          expect(toolWideDenyRm.findMatchingDenyRule(sh(cmd))).toBe(
            'Bash(rm *)',
          );
          expect(await denyRmOnly.evaluate(sh(cmd))).toBe('deny');
          expect(denyRmOnly.hasRelevantRules(sh(cmd))).toBe(true);
          expect(await toolWideAskRm.evaluate(sh(cmd))).toBe('ask');
          expect(toolWideAskRm.hasMatchingAskRule(sh(cmd))).toBe(true);
        }

        const toolWideDenyWrite = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Write(.qwen/settings.json)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        for (const cmd of [
          multiHeredocQuoteCommentWrite,
          multiHeredocMultilineQuoteCloseWrite,
        ]) {
          expect(await toolWideDenyWrite.evaluate(sh(cmd, '/repo'))).toBe(
            'deny',
          );
          expect(toolWideDenyWrite.findMatchingDenyRule(sh(cmd, '/repo'))).toBe(
            'Write(.qwen/settings.json)',
          );
        }

        // Virtual-op deny citations remain active on plain shell commands and
        // heredocs for Read/Write/WebFetch/ListFiles aliases (R1-3).
        const virtualOpBodyChecks: Array<[string, string, string]> = [
          [
            'Read(//etc/passwd)',
            'cat /etc/passwd',
            "bash <<'EOF'\ncat /etc/passwd\nEOF",
          ],
          [
            'WebFetch(domain:evil.com)',
            'curl https://evil.com/x',
            "bash <<'EOF'\ncurl https://evil.com/x\nEOF",
          ],
          ['ListFiles(//etc)', 'ls /etc', "bash <<'EOF'\nls /etc\nEOF"],
        ];
        for (const [rule, directCmd, heredocCmd] of virtualOpBodyChecks) {
          const denyOp = makeShellPm('bash', {
            permissionsAllow: ['Bash'],
            permissionsDeny: [rule],
            cwd: '/repo',
            projectRoot: '/repo',
          });
          for (const cmd of [directCmd, heredocCmd]) {
            expect(await denyOp.evaluate(sh(cmd, '/repo'))).toBe('deny');
            expect(denyOp.findMatchingDenyRule(sh(cmd, '/repo'))).toBe(rule);
            expect(denyOp.hasRelevantRules(sh(cmd, '/repo'))).toBe(true);
          }
        }

        // R1-5: outer `cd` context propagates into heredoc body virtual-op
        // extraction (static `cd` denies, dynamic `cd` escalates to ask).
        const outerCdIntoHeredoc = [
          "cd .qwen && bash <<'EOF'",
          'echo {} > settings.json',
          'EOF',
        ].join('\n');
        expect(
          await toolWideDenyWrite.evaluate(sh(outerCdIntoHeredoc, '/repo')),
        ).toBe('deny');
        expect(
          toolWideDenyWrite.findMatchingDenyRule(
            sh(outerCdIntoHeredoc, '/repo'),
          ),
        ).toBe('Write(.qwen/settings.json)');
        expect(
          makeShellPm('bash', {
            permissionsDeny: ['Write(.qwen/settings.json)'],
            cwd: '/repo',
            projectRoot: '/repo',
          }).hasRelevantRules(sh(outerCdIntoHeredoc, '/repo')),
        ).toBe(true);

        for (const outerDynamicCdIntoHeredoc of [
          "cd $TARGET && bash <<'EOF'\necho {} > settings.json\nEOF",
          "cd $TARGET && bash <<'EOF'\ntrue # don't\necho {} > settings.json\nEOF",
          "cd $TARGET && bash <<'EOF'\necho $(( 1 << 2 ))\necho {} > settings.json\nEOF",
          "pushd +1 && bash <<'EOF'\necho {} > settings.json\nEOF",
          "popd && bash <<'EOF'\necho {} > settings.json\nEOF",
          "pushd /tmp && popd&>/dev/null && bash <<'EOF'\necho {} > settings.json\nEOF",
        ]) {
          expect(
            await toolWideDenyWrite.evaluate(
              sh(outerDynamicCdIntoHeredoc, '/repo'),
            ),
          ).toBe('ask');
          // R2-9: dynamic-cd cwdUnknown escalation must also be surfaced by
          // hasRelevantRules (deny config) and hasMatchingAskRule (ask config).
          expect(
            makeShellPm('bash', {
              permissionsDeny: ['Write(.qwen/settings.json)'],
              cwd: '/repo',
              projectRoot: '/repo',
            }).hasRelevantRules(sh(outerDynamicCdIntoHeredoc, '/repo')),
          ).toBe(true);
          expect(
            makeShellPm('bash', {
              permissionsAllow: ['Bash'],
              permissionsAsk: ['Write(.qwen/settings.json)'],
              cwd: '/repo',
              projectRoot: '/repo',
            }).hasMatchingAskRule(sh(outerDynamicCdIntoHeredoc, '/repo')),
          ).toBe(true);
        }

        // Large outer segment counts after a heredoc must not overflow the
        // V8 argument stack via spread `.push(...arr)`.
        const manyOuterAfterHeredoc =
          "cat <<'EOF'\nhi\nEOF\n" +
          Array.from({ length: 130_000 }, () => 'true').join(';');
        const pmManyOuter = makeShellPm('bash', {
          permissionsDeny: ['Bash(rm *)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        expect(pmManyOuter.hasRelevantRules(sh(manyOuterAfterHeredoc))).toBe(
          false,
        );
        expect(
          pmManyOuter.findMatchingDenyRule(sh(manyOuterAfterHeredoc)),
        ).toBeUndefined();
      });

      // R2-4: individually labelled `it.each` table for monotonic outer/body
      // cd tracking, R1-10 header comments/CRLF, R2-1 pushd, R2-3 body `<<`,
      // and F2/F3/F4 edge cases so any failure names the exact invariant case.
      const monotonicAndSupersetWriteVariants: Array<[string, string]> = [
        [
          'cd with own heredoc before bash heredoc',
          "cd . <<'A'\nA\nbash <<'B'\necho {} > .qwen/settings.json\nB",
        ],
        [
          'piped cd does not mask invocation cwd',
          "cd build | true && bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'failed cd || bash heredoc',
          "cd /nonexistent_xyz || bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'short-circuited false && cd; bash heredoc',
          "false && cd build; bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'short-circuited true || cd && bash heredoc',
          "true || cd build && bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'sequential failed cd; bash heredoc',
          "cd /nonexistent_xyz; bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'failed cd && true; bash heredoc',
          "cd /nonexistent && true; bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'failed cd && true || bash heredoc',
          "cd /nonexistent && true || bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'false && cd /tmp && true || bash heredoc',
          "false && cd /tmp && true || bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'pipeline RHS cd /tmp && bash heredoc',
          "true | cd /tmp && bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'heredoc followed by sibling cd on header line',
          "bash <<'A'; cd /tmp && true\necho {} > .qwen/settings.json\nA",
        ],
        [
          'two heredocs separated by cd /tmp',
          "bash <<'A' && cd /tmp && cat <<'B'\necho {} > .qwen/settings.json\nA\nhi\nB",
        ],
        [
          '7-level deeply nested heredocs',
          "bash <<'D6'\nbash <<'D5'\nbash <<'D4'\nbash <<'D3'\nbash <<'D2'\nbash <<'D1'\nbash <<'D0'\necho {} > .qwen/settings.json\nD0\nD1\nD2\nD3\nD4\nD5\nD6",
        ],
        [
          "body # don't comment before cd .qwen",
          "bash <<'EOF'\n# don't\ncd .qwen\necho {} > settings.json\nEOF",
        ],
        [
          '9 sequential outer cds ending in .qwen',
          "cd /n1; cd /n2; cd /n3; cd /n4; cd /n5; cd /n6; cd /n7; cd /n8; cd .qwen; bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'body cd /nonexistent || write',
          "bash <<'EOF'\ncd /nonexistent_xyz || echo {} > .qwen/settings.json\nEOF",
        ],
        [
          'body cd /nonexistent; write',
          "bash <<'EOF'\ncd /nonexistent_xyz; echo {} > .qwen/settings.json\nEOF",
        ],
        [
          'body false && cd /tmp; write',
          "bash <<'EOF'\nfalse && cd /tmp; echo {} > .qwen/settings.json\nEOF",
        ],
        [
          'body cd /tmp | true; write',
          "bash <<'EOF'\ncd /tmp | true; echo {} > .qwen/settings.json\nEOF",
        ],
        [
          'body subshell (cd /tmp); write',
          "bash <<'EOF'\n(cd /tmp); echo {} > .qwen/settings.json\nEOF",
        ],
        [
          'body true || cd /tmp; write',
          "bash <<'EOF'\ntrue || cd /tmp; echo {} > .qwen/settings.json\nEOF",
        ],
        [
          'body arithmetic $(( 1 << 2 )) before write',
          "bash <<'EOF'\necho $(( 1 << 2 ))\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'body comment # <<FAKE before write',
          "bash <<'EOF'\n# <<FAKE\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'body param default ${X:-<<FAKE} before write',
          "bash <<'EOF'\necho ${X:-<<FAKE}\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'body subscript a[1 << 2]=1 before write',
          "bash <<'EOF'\na[1 << 2]=1\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          "body mixed-quote nested delimiter <<E'O'F",
          "bash <<'OUTER'\ncat <<E'O'F\nhi\nEOF\necho {} > .qwen/settings.json\nOUTER",
        ],
        [
          "body whitespace nested delimiter <<'EOF '",
          "bash <<'OUTER'\ncat <<'EOF '\nhi\nEOF \necho {} > .qwen/settings.json\nOUTER",
        ],
        [
          'outer cd .qwen&>/dev/null redirect',
          "cd .qwen&>/dev/null && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'outer cd .qwen&>>/dev/null redirect',
          "cd .qwen&>>/dev/null && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'outer cd -P&>/dev/null .qwen redirect',
          "cd -P&>/dev/null .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "outer cd .qwen + body inline true # don't",
          "cd .qwen && bash <<'EOF'\ntrue # don't\necho {} > settings.json\nEOF",
        ],
        [
          'outer cd .qwen + body arithmetic $(( 1 << 2 ))',
          "cd .qwen && bash <<'EOF'\necho $(( 1 << 2 ))\necho {} > settings.json\nEOF",
        ],
        [
          'outer cd .qwen + body cd /nonexistent || write',
          "cd .qwen && bash <<'EOF'\ncd /nonexistent || echo {} > settings.json\nEOF",
        ],
        [
          "F2 single-quoted \\' + synthetic |echo ok' split",
          "cd .qwen >/tmp/'a\\''|echo ok' && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "F2 single-quoted \\' + synthetic &echo ok' split",
          "cd .qwen >/tmp/'a\\''&echo ok' && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "F2 preceding echo 'a\\' + cd .qwen >/tmp/'|echo ok'",
          "echo 'a\\' && cd .qwen >/tmp/'|echo ok' && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F3 fd-close 2>&-.qwen attached to operand',
          "cd 2>&-.qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F3 fd-close >&-.qwen attached to operand',
          "cd >&-.qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F3 fd-close <&-.qwen attached to operand',
          "cd <&-.qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F3 chained fd-close 2>&-1>&-.qwen',
          "cd 2>&-1>&-.qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F3 spaced fd-close 2>& -.qwen',
          "cd 2>& -.qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F4 5 conditional cds after cd .qwen',
          "cd .qwen; false && cd d1; false && cd d2; false && cd d3; false && cd d4; bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R1-10 trailing # comment on heredoc header line',
          "bash <<'ls' # run\ncd .qwen\necho {} > settings.json\nls",
        ],
        [
          'R1-10 CRLF line endings on heredoc',
          "bash <<'ls'\r\ncd .qwen\r\necho {} > settings.json\r\nls\r\n",
        ],
        [
          'R2-1 pushd .qwen before quoted heredoc',
          "pushd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R2-1 pushd .qwen >/dev/null before quoted heredoc',
          "pushd .qwen >/dev/null && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R2-3 body cd .qwen followed by $(( 1 << 2 )) before write',
          "bash <<'EOF'\ncd .qwen\necho $(( 1 << 2 ))\necho {} > settings.json\nEOF",
        ],
        [
          'C1-4a body cd redirection preserved across non-monotonic cd',
          "cd .qwen && bash <<'EOF'\ncd /nonexistent || cd /tmp > settings.json\nEOF",
        ],
        [
          'C1-4b body brace-grouped { cd /nonexistent; } || write',
          "cd .qwen && bash <<'EOF'\n{ cd /nonexistent; } || echo {} > settings.json\nEOF",
        ],
        [
          'C1-4b body leading redirect </dev/null cd /nonexistent || write',
          "cd .qwen && bash <<'EOF'\n</dev/null cd /nonexistent || echo {} > settings.json\nEOF",
        ],
        [
          "C1-4b body single-quoted 'cd' /nonexistent || write",
          "cd .qwen && bash <<'EOF'\n'cd' /nonexistent || echo {} > settings.json\nEOF",
        ],
        [
          'C2-1 body double-quoted "cd" /nonexistent || write',
          'bash <<\'EOF\'\n"cd" /nonexistent || echo {} > .qwen/settings.json\nEOF',
        ],
        [
          'C2-1 body backslash-escaped \\cd /nonexistent || write',
          "bash <<'EOF'\n\\cd /nonexistent || echo {} > .qwen/settings.json\nEOF",
        ],
        [
          "C1-6 outer cd + body true # don't + cd /nonexistent || write",
          "cd .qwen && bash <<'EOF'\ntrue # don't\ncd /nonexistent || echo {} > settings.json\nEOF",
        ],
        [
          "C1-6 body true # don't + cd .qwen + cd /nonexistent || write",
          "bash <<'EOF'\ntrue # don't\ncd .qwen\ncd /nonexistent || echo {} > settings.json\nEOF",
        ],
        [
          "C2-1 body true # don't + (cd /tmp) && write",
          "bash <<'EOF'\ntrue # don't\n(cd /tmp) && echo {} > .qwen/settings.json\nEOF",
        ],
        [
          'C2-2 trailing outer command after <<\\EOF body containing cd /tmp',
          'cd .qwen && cat <<\\EOF\ncd /tmp\nEOF\necho {} > settings.json',
        ],
        [
          'C2-2 trailing outer command after indented EOF line',
          "cd .qwen && cat <<'EOF'\n EOF\ncd /tmp\nEOF\necho {} > settings.json",
        ],
        [
          'C2-2 trailing outer command after tab-indented EOF line',
          "cd .qwen && cat <<'EOF'\n\tEOF\ncd /tmp\nEOF\necho {} > settings.json",
        ],
        [
          "C2-3.1 piped cat <<'EOF' | bash -c 'cd .qwen; bash'",
          "cat <<'EOF' | bash -c 'cd .qwen; bash'\necho {} > settings.json\nEOF",
        ],
        [
          "C2-3.2 quoted command name ba's'h -c 'cd .qwen; bash'",
          "ba's'h -c 'cd .qwen; bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "C2-3.3 timeout 5 bash -c 'cd .qwen; bash'",
          "timeout 5 bash -c 'cd .qwen; bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'D1-1 17-depth ../ relative path defeats fixed-depth cwd probe',
          `cd /nonexistent; cd ${Array.from({ length: 17 }, (_, i) => `d${i + 1}`).join('/')} && bash <<'EOF'\necho {} > ${'../'.repeat(17)}.qwen/settings.json\nEOF`,
        ],
        [
          'D1-2 pushd -n /tmp && cd .qwen preserves invocation cwd',
          "pushd -n /tmp && cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'D2-1 true || cd /tmp && cd .qwen preserves pre-or cwd',
          "true || cd /tmp && cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'D2-1 cd a && true || cd /tmp && cd ../.qwen preserves pre-or cwd',
          "cd a && true || cd /tmp && cd ../.qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "D1-3 env bash -O extglob -c 'cd .qwen && bash'",
          "env bash -O extglob -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "D2-3 bash -c -l 'cd .qwen; bash' unwraps past post-c flags",
          "bash -c -l 'cd .qwen; bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "D2-3 bash -co pipefail 'cd .qwen; bash' unwraps past -co option",
          "bash -co pipefail 'cd .qwen; bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "D2-3 bash -c '</dev/null cd .qwen && bash'",
          "bash -c '</dev/null cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'D1-4 body split-quoted c""d /nonexistent || write',
          'cd .qwen && bash <<\'EOF\'\nc""d /nonexistent || echo {} > settings.json\nEOF',
        ],
        [
          "D1-4 body split-quoted p'ushd' /nonexistent || write",
          "cd .qwen && bash <<'EOF'\np'ushd' /nonexistent || echo {} > settings.json\nEOF",
        ],
        [
          'D1-4 body escaped double-quote redirect > "a\\"b" cd /nonexistent',
          'cd .qwen && bash <<\'EOF\'\n> "a\\"b" cd /nonexistent || echo {} > settings.json\nEOF',
        ],
        [
          "D1-4 body quoted env prefix X='' cd .qwen",
          "bash <<'EOF'\nX='' cd .qwen\necho {} > settings.json\nEOF",
        ],
        [
          'D1-4 body command cd .qwen',
          "bash <<'EOF'\ncommand cd .qwen\necho {} > settings.json\nEOF",
        ],
        [
          'D2-6 body if true; then cd .qwen; write; fi',
          "bash <<'EOF'\nif true; then cd .qwen; echo {} > settings.json; fi\nEOF",
        ],
        [
          "D1-5 body inline # don't + multiline quoted write",
          "bash <<'EOF'\ntrue # don't\necho 'a\nb' > .qwen/settings.json\nEOF",
        ],
        [
          "D1-5 tail inline # don't + multiline quoted write",
          "cat <<'EOF'\nhi\nEOF\ntrue # don't\necho 'a\nb' > .qwen/settings.json",
        ],
        [
          'D1-6 five-less-than <<<<<DELIM neutralized in body',
          "bash <<'EOF'\necho <<<<<DELIM\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'E1-1 ANSI-C quote + escaped \\<<<EOF neutralized in body',
          "bash <<'OUTER'\necho $'\\'' '\\<<<EOF'\necho {} > .qwen/settings.json\nOUTER",
        ],
        [
          'E1-1 subshell (# \\<<<EOF comment stripped in body',
          "bash <<'OUTER'\n(# \\<<<EOF\necho {} > .qwen/settings.json )\nOUTER",
        ],
        [
          "E1-2 env -- FOO=1 bash -c 'cd .qwen && exec bash'",
          "env -- FOO=1 bash -c 'cd .qwen && exec bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "E1-2 env 'FOO=1' bash -c 'cd .qwen && exec bash'",
          "env 'FOO=1' bash -c 'cd .qwen && exec bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "E1-2 env 1=2 bash -c 'cd .qwen && exec bash'",
          "env 1=2 bash -c 'cd .qwen && exec bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'E2-1 body cd /nonexistent && true followed by newline write',
          "bash <<'EOF'\ncd /nonexistent_xyz && true\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'E2-1 post-heredoc cd /nonexistent && true followed by newline write',
          "cd .qwen\ncat <<'EOF'\nhi\nEOF\ncd /nonexistent_xyz && true\necho {} > settings.json",
        ],
        [
          'E1-3 body command cd .qwen && write',
          "bash <<'EOF'\ncommand cd .qwen && echo {} > settings.json\nEOF",
        ],
        [
          'E1-3 body if true; then cd .qwen && write; fi',
          "bash <<'EOF'\nif true; then cd .qwen && echo {} > settings.json; fi\nEOF",
        ],
        [
          'E1-4 body split-quoted pu""shd .qwen',
          'bash <<\'EOF\'\npu""shd .qwen\ncd /nonexistent || echo {} > settings.json\nEOF',
        ],
        [
          "E1-4 body ANSI-C empty-quote c$''d .qwen",
          "bash <<'EOF'\nc$''d .qwen\ncd /nonexistent || echo {} > settings.json\nEOF",
        ],
        [
          'E2-11 body split-quoted ba""sh -c write',
          "bash <<'EOF'\nba\"\"sh -c 'cd .qwen && echo {} > settings.json'\nEOF",
        ],
        [
          'E1-6a subshell (# " \\ trailing-slash quote recovery',
          "bash <<'OUTER'\n(# \"foo\\\necho {} > .qwen/settings.json )\nOUTER",
        ],
        [
          "E2-6 ANSI-C $'it\\'s' before inline # \" \\ comment",
          "bash <<'EOF'\necho $'it\\'s' # \" \\\necho {} > .qwen/settings.json\n# \"\nEOF",
        ],
        [
          "E1-6b bash -c - 'cd .qwen && bash'",
          "bash -c - 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "E1-6b bash -oc pipefail 'cd .qwen && bash'",
          "bash -oc pipefail 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "E2-8 exec bash -c 'cd .qwen && bash'",
          "exec bash -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "E2-5 FOO+=1 bash -c 'cd .qwen && bash'",
          "FOO+=1 bash -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "E2-7 flock /tmp/t.lock bash -c 'cd .qwen && bash'",
          "flock /tmp/t.lock bash -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'E2-7 script -q -e -c "cd .qwen && bash" /dev/null',
          'script -q -e -c "cd .qwen && bash" /dev/null <<\'EOF\'\necho {} > settings.json\nEOF',
        ],
        [
          'E2-9 command cd .qwen <<EOF + trailing write',
          "command cd .qwen <<'EOF'\nhi\nEOF\necho {} > settings.json",
        ],
        [
          'F2-2 $(echo "a #") after $(( 1 << 2 )) not truncated by comment stripper',
          'bash <<\'EOF\'\necho $(( 1 << 2 ))\necho "$(echo "a #")" && echo \'{}\' > .qwen/settings.json\nEOF',
        ],
        [
          'F1-1 sudo -u git bash -c not short-circuited by username git',
          "sudo -u git bash -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F1-4 script -qc"cd .qwen && bash" attached payload unwrapped',
          'script -qc"cd .qwen && bash" /dev/null <<\'EOF\'\necho {} > settings.json\nEOF',
        ],
        [
          'F1-4 exec -ca fake bash -c unwrapped',
          "exec -ca fake bash -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F1-2 eval true + script -c still unwraps when cwdUnknown already true',
          "cd .qwen && bash <<'EOF'\neval true\nscript -c 'echo {} > settings.json' /dev/null\nEOF",
        ],
        [
          'F1-3 bash -eo pipefail -c and -coo clusters unwrapped',
          "bash -eo pipefail -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F1-3 bash -coo pipefail errexit unwrapped',
          "bash -coo pipefail errexit 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'F1-5 command cd with escaped quote redirect target in body',
          'bash <<\'EOF\'\ncommand cd >"a\\" tmp" .qwen\necho {} > settings.json\nEOF',
        ],
        [
          "F1-5 ANSI-C bash $'-c' unwrapped in body",
          "bash <<'EOF'\nbash $'-c' 'cd .qwen' && echo {} > settings.json\nEOF",
        ],
        [
          'G1-1 body pipe-RHS true | cd /tmp && write preserves outer cwd',
          "bash <<'EOF'\ntrue | cd /tmp && echo '{}' > .qwen/settings.json\nEOF",
        ],
        [
          'G1-1 body pipe-RHS true |& cd /tmp && write preserves outer cwd',
          "bash <<'EOF'\ntrue |& cd /tmp && echo '{}' > .qwen/settings.json\nEOF",
        ],
        [
          'G1-1 post-heredoc pipe-RHS true | cd /tmp && write preserves outer cd',
          "cd .qwen && cat <<'EOF'\nhi\nEOF\ntrue | cd /tmp && echo '{}' > settings.json",
        ],
        [
          'G1-2 body cd /nonexistent || echo "$(echo "a #")" > protected',
          'bash <<\'EOF\'\ncd /nonexistent || echo "$(echo "a #")" > .qwen/settings.json\nEOF',
        ],
        [
          'G2-4 body x="$(echo "a #")"; command cd .qwen + write',
          'bash <<\'EOF\'\nx="$(echo "a #")"; command cd .qwen\necho {} > settings.json\nEOF',
        ],
        [
          'G1-4.2 / G2-2 body array-subscript FOO[0]=1 cd .qwen',
          "bash <<'EOF'\nFOO[0]=1 cd .qwen\necho {} > settings.json\nEOF",
        ],
        [
          'G1-4.3 body exec -aa bash -c does not swallow bash',
          "bash <<'EOF'\nexec -aa bash -c 'echo {} > .qwen/settings.json'\nEOF",
        ],
        [
          "G2-3 body command >$'a\\' tmp' cd .qwen skips ANSI-C redirect",
          "bash <<'EOF'\ncommand >$'a\\' tmp' cd .qwen\necho {} > settings.json\nEOF",
        ],
        [
          "G2-3 body bash >$'a\\' tmp' -c unwraps past ANSI-C redirect",
          "bash <<'EOF'\nbash >$'a\\' tmp' -c 'cd .qwen; echo {} > settings.json'\nEOF",
        ],
        [
          'H-1 body failed cd && true | cd /tmp; cd .qwen resets activeCwds',
          "bash <<'EOF'\ncd /nonexistent && true | cd /tmp; cd .qwen && echo {} > settings.json\nEOF",
        ],
        [
          'H-1 body failed cd && echo ok; cd .qwen resets activeCwds',
          "bash <<'EOF'\ncd /nonexistent && echo ok; cd .qwen && echo {} > settings.json\nEOF",
        ],
        [
          'I-1 body subshell (command cd .qwen && write) tracks inner cd',
          "bash <<'EOF'\n(command cd .qwen && echo {} > settings.json)\nEOF",
        ],
        [
          'I-1 body subshell (cd .qwen; cd /nonexistent || write) tracks inner cd',
          "bash <<'EOF'\n(cd .qwen; cd /nonexistent || echo {} > settings.json)\nEOF",
        ],
        [
          'I-1 body lastpipe true | command cd .qwen && write tracks cd',
          "bash <<'EOF'\nshopt -s lastpipe\ntrue | command cd .qwen && echo {} > settings.json\nEOF",
        ],
        [
          'K-1 cross-segment $(echo a && echo b) inside subshell preserves outer cd',
          "cd .qwen && bash <<'EOF'\n(echo $(echo a && echo b) && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          'K-1 cross-segment $(( 1 && 1 )) inside subshell preserves outer cd',
          "cd .qwen && bash <<'EOF'\n(echo $(( 1 && 1 )) && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          'K-1 echo $(echo a && cd /tmp && echo b) && cd .qwen preserves invocation cwd',
          "bash <<'EOF'\necho $(echo a && cd /tmp && echo b) && cd .qwen && echo {} > settings.json\nEOF",
        ],
        [
          'K-2 nested double quotes inside "$(echo "a)")" do not close subshell early',
          'cd .qwen && bash <<\'EOF\'\n(echo "$(echo "a)")" && cd /tmp && echo ok) && echo {} > settings.json\nEOF',
        ],
        [
          'K-3 case pattern a) inside subshell does not close subshell early',
          "cd .qwen && bash <<'EOF'\n(case x in a) echo hi;; esac && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          'L-1 case branch echo esac does not close caseDepth early',
          "cd .qwen && bash <<'EOF'\n(case x in a) echo esac;; b) echo hi;; esac && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          'L-1 nested case in same segment preserves outer caseDepth',
          "cd .qwen && bash <<'EOF'\n(case x in a) case y in b) echo hi;; esac;; c) echo ok;; esac && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          'L-2 cross-segment "$(echo "a && b" "))")" preserves double-quote stack',
          'cd .qwen && bash <<\'EOF\'\n(echo "$(echo "a && b" "))")" && cd /tmp && echo ok) && echo {} > settings.json\nEOF',
        ],
        [
          'M-1 "$(case ...)" inside subshell stays monotonically protected',
          'cd .qwen && bash <<\'EOF\'\n(echo "$(case x in a) echo "b && esac && c)";; esac)" && cd /tmp && echo ok) && echo {} > settings.json\nEOF',
        ],
        [
          'M-2 POSIX case optional leading paren (a) stays monotonically protected',
          "cd .qwen && bash <<'EOF'\n(case x in (a) case y in b) echo hi;; esac;; c) echo ok;; esac && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          'M-3 case alternation a|esac) inside subshell stays monotonically protected',
          "cd .qwen && bash <<'EOF'\n(case x in a|esac) echo hi;; esac && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          'M-4 param expansion ${x:-)} inside subshell stays monotonically protected',
          "cd .qwen && bash <<'EOF'\n(echo ${x:-)} && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          'M-5 while case ... inside subshell stays monotonically protected',
          "cd .qwen && bash <<'EOF'\n(while case a in a) false;; esac; do :; done && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          'N1-1 backtick command substitution `true && cd /tmp` preserves outer cd',
          "cd .qwen && bash <<'EOF'\necho `true && cd /tmp && echo ok` && echo {} > settings.json\nEOF",
        ],
        [
          "N1-2 even-dollar $$'\\' before $(true && cd /tmp) does not enter ANSI-C quote",
          "cd .qwen && bash <<'EOF'\necho $$'\\' $(true && cd /tmp && echo ok) && echo {} > settings.json\nEOF",
        ],
        [
          "N1-2 even-dollar A=$$'\\' env prefix before cd .qwen in body",
          "bash <<'EOF'\nA=$$'\\' cd .qwen && echo {} > settings.json\nEOF",
        ],
        [
          "N1-2 even-dollar A=$$'\\' env prefix before bash -c in body",
          "bash <<'EOF'\nA=$$'\\' bash -c 'cd .qwen && echo {} > settings.json'\nEOF",
        ],
        [
          "N1-2 outer cd >/tmp/$$'\\' .qwen stays on heredoc fast path",
          "cd >/tmp/$$'\\' .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          "N1-3 split-quoted sc''ript -q -c in body",
          "cd .qwen && bash <<'EOF'\nsc''ript -q -c 'echo {} > settings.json' /dev/null\nEOF",
        ],
        [
          'N1-3 script GNU getopt_long abbreviation --com / --com= in body',
          "cd .qwen && bash <<'EOF'\nscript -q --com 'echo {} > settings.json' /dev/null\nEOF",
        ],
        [
          'N1-3 script GNU getopt_long abbreviation --com= in body',
          "cd .qwen && bash <<'EOF'\nscript -q --com='echo {} > settings.json' /dev/null\nEOF",
        ],
        [
          "N2-1 escaped leading backslash \\$$'...' before cd .qwen in body",
          "bash <<'EOF'\nX=\\$$'/a\\'' cd .qwen\necho {} > settings.json\nEOF",
        ],
        [
          "N2-1 escaped leading backslash \\$$$'\\' before backtick in body",
          "bash <<'EOF'\ncd .qwen && echo \\$$$'\\' `true && cd /tmp && true` && echo {} > settings.json\nEOF",
        ],
        [
          'N2-2 script single-letter GNU getopt_long abbreviation --c in body',
          "bash <<'EOF'\nscript -q --c 'cd .qwen; echo {} > settings.json' /dev/null\nEOF",
        ],
        [
          'N2-3 locale quote c$""d .qwen in body',
          'bash <<\'EOF\'\nX=1 c$""d .qwen\necho {} > settings.json\nEOF',
        ],
        [
          'N2-3 locale quote sc$""ript -q -c in body',
          "bash <<'EOF'\nsc$\"\"ript -q -c 'cd .qwen; echo {} > settings.json' /dev/null\nEOF",
        ],
        [
          'R4-verify leading redirect </dev/null cd .qwen before heredoc',
          "</dev/null cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R4-verify spaced leading redirect < /dev/null cd .qwen before heredoc',
          "< /dev/null cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R4-verify fd-redirect 2>/dev/null cd .qwen before heredoc',
          "2>/dev/null cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R4-verify fd-close 2>&-cd .qwen before heredoc',
          "2>&-cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R4-verify attached redirect cd>/dev/null .qwen before heredoc',
          "cd>/dev/null .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'Q1 attached redirect cd&>/dev/null .qwen before heredoc',
          "cd&>/dev/null .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'Q1 attached redirect pushd&>/dev/null .qwen before heredoc',
          "pushd&>/dev/null .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'Q1 attached redirect cd&>/dev/null .qwen inside heredoc body',
          "bash <<'EOF'\ncd&>/dev/null .qwen\necho {} > settings.json\nEOF",
        ],
        [
          'R4-verify unclosed double quote in body without # recovers trailing write',
          "bash <<'EOF'\necho \"unclosed\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'R4-verify unclosed single quote in body without # recovers trailing write',
          "bash <<'EOF'\necho 'unclosed\necho {} > .qwen/settings.json\nEOF",
        ],
        [
          'Q3-1 cross-heredoc quote pairing preserves virtual-op deny coverage',
          'cat <<"A" > /tmp/s.sh && cat <<"B" >> /tmp/s.sh && bash /tmp/s.sh\necho \'open\nA\nclose\' && echo hacked > .qwen/settings.json\nB',
        ],
        [
          'R1-2 cross-heredoc quote pairing with $(( 1 << 2 )) in body A',
          'cat <<"A" && cat <<"B"\necho $(( 1 << 2 )) \'open\nA\nclose\' && echo hacked > .qwen/settings.json\nB',
        ],
        [
          'R1-2 cross-heredoc quote pairing with cd /tmp in body A',
          'cat <<"A" && cat <<"B"\ncd /tmp\necho \'open\nA\nclose\' && echo hacked > .qwen/settings.json\nB',
        ],
        [
          'R1-2 cross-heredoc quote pairing with cd /nonexistent || in body B',
          'cat <<"A" && cat <<"B"\necho \'open\nA\nclose\' && cd /nonexistent || echo hacked > .qwen/settings.json\nB',
        ],
        [
          'R1-1 flock bash bash -c does not skip second bash',
          "flock bash bash -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R1-1 script -q bash --command= does not skip --command=',
          "script -q bash --command='cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R2-1 strace -o bash -oout bash -c does not skip real bash via option operand',
          "strace -o bash -oout bash -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R2-1 sudo -u bash -pfoo bash -c does not skip real bash via option operand',
          "sudo -u bash -pfoo bash -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R2-2 flock lock -c / --command unwraps shell command payload',
          "flock lock -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R3-1 flock -- lock -c unwraps command payload after --',
          "flock -- lock -c 'cd .qwen && bash' <<'EOF'\necho {} > settings.json\nEOF",
        ],
        [
          'R3-2 flock --close lock -c does not misread --close as --command',
          "bash <<'EOF'\nflock --close lock -c 'cd .qwen && echo {} > settings.json'\nEOF",
        ],
        [
          'R3-3 strace -o bash -c bash -c does not exit early on fake bash operand',
          "bash <<'EOF'\nstrace -o bash -c bash -c 'cd .qwen && echo {} > settings.json'\nEOF",
        ],
        [
          'R3-3 flock nice -c does not exit early on lockfile named nice',
          "bash <<'EOF'\nflock nice -c 'cd .qwen && echo {} > settings.json'\nEOF",
        ],
        [
          'R5-1 postCPayloadIndex keeps visitedOptionIndices separate for nested --rcfile -c',
          "bash <<'EOF'\nnice bash -c -o bash -l --rcfile foo -c 'cd .qwen && echo {} > settings.json'\nEOF",
        ],
      ];

      it.each(monotonicAndSupersetWriteVariants)(
        'denies protected heredoc write: %s',
        async (_label, cmd) => {
          const toolWideDenyWrite = makeShellPm('bash', {
            permissionsAllow: ['Bash'],
            permissionsDeny: ['Write(.qwen/settings.json)'],
            cwd: '/repo',
            projectRoot: '/repo',
          });
          expect(await toolWideDenyWrite.evaluate(sh(cmd, '/repo'))).toBe(
            'deny',
          );
          expect(toolWideDenyWrite.findMatchingDenyRule(sh(cmd, '/repo'))).toBe(
            'Write(.qwen/settings.json)',
          );
        },
      );

      it('tracks deep multi-hop outer cd chains, shell -c wrappers (R2-2), omitted pathCtx, and read ops', async () => {
        // F4 deep chain: 16 consecutive `cd` hops keep the deepest resolved
        // path in `state.cwds` without evicting it on the same step.
        const deep16Path = Array.from(
          { length: 16 },
          (_, i) => `d${i + 1}`,
        ).join('/');
        const deep16Cmd =
          Array.from({ length: 16 }, (_, i) => `cd d${i + 1}`).join(' && ') +
          " && bash <<'EOF'\necho {} > settings.json\nEOF";
        const denyDeep16 = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: [`Write(${deep16Path}/settings.json)`],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        expect(await denyDeep16.evaluate(sh(deep16Cmd, '/repo'))).toBe('deny');
        expect(denyDeep16.findMatchingDenyRule(sh(deep16Cmd, '/repo'))).toBe(
          `Write(${deep16Path}/settings.json)`,
        );

        // Multi-hop outer `cd` retains intermediate directories even across
        // skipped, failed, or pipeline-RHS `cd` segments, and R2-2 shell
        // wrappers changing cwd (`bash -c`, `ksh -c`, `env -C`) deny or ask.
        const denySubQwenWrite = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Write(a/.qwen/settings.json)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        for (const cmd of [
          "cd a && false && cd other; cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
          "cd a; cd /nonexistent; cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
          "cd a && echo hi | cd /tmp && cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
          "bash <<'EOF'\ncd a && (cd /tmp) && cd .qwen && echo {} > settings.json\nEOF",
          "bash <<'EOF'\ncd a && (true && cd /tmp) && cd .qwen && echo {} > settings.json\nEOF",
          "bash <<'EOF'\ncd a && (cd /tmp && cd /var) && cd .qwen && echo {} > settings.json\nEOF",
          "bash <<'EOF'\n(cd a && (cd /tmp) && cd .qwen && echo {} > settings.json)\nEOF",
          "bash <<'EOF'\ncd a && ( (cd /tmp) && cd /tmp/other ) && cd .qwen && echo {} > settings.json\nEOF",
          "bash <<'EOF'\ncd a && (echo $(echo hi) && cd /tmp/other) && cd .qwen && echo {} > settings.json\nEOF",
          "bash <<'EOF'\ncd a && (echo foo\\) && cd /tmp/other) && cd .qwen && echo {} > settings.json\nEOF",
          "bash <<'EOF'\ncd a && ! (true && cd /tmp && false) && cd .qwen && echo {} > settings.json\nEOF",
          "bash -c 'cd a; bash' <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "ksh -c 'cd a; bash' <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "bash <<'EOF' -c 'cd a; bash'\necho {} > .qwen/settings.json\nEOF",
          "true | bash -c 'cd a; bash' <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "bash -c 'cd a; bash' <<'EOF' | cat\necho {} > .qwen/settings.json\nEOF",
          "bash -c 'cd a; bash' <<'EOF' &\necho {} > .qwen/settings.json\nEOF\nwait",
          "</dev/null bash -c 'cd a; bash' <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "nice bash --rcfile /dev/null -c 'cd a; bash' <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ]) {
          expect(await denySubQwenWrite.evaluate(sh(cmd, '/repo'))).toBe(
            'deny',
          );
          expect(denySubQwenWrite.findMatchingDenyRule(sh(cmd, '/repo'))).toBe(
            'Write(a/.qwen/settings.json)',
          );
        }
        for (const cmd of [
          "bash -c 'cd $TARGET; bash' <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "true | env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env -C a bash <<'EOF' | cat\necho {} > .qwen/settings.json\nEOF",
          "env -C a bash <<'EOF' &\necho {} > .qwen/settings.json\nEOF",
          "cat <<'EOF' | env -C a bash\necho {} > .qwen/settings.json\nEOF",
          "FOO=1 env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "</dev/null env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "<<'EOF' env -C a bash\necho {} > .qwen/settings.json\nEOF",
          'env "-C" a bash <<\'EOF\'\necho {} > .qwen/settings.json\nEOF',
          "e'n'v -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env -iC a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env -iCa bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          'env -S "-C a bash" <<\'EOF\'\necho {} > .qwen/settings.json\nEOF',
          "eval 'cd a; bash' <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "exec env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "command env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "timeout 5 env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "nice env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "nohup env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "stdbuf -o0 env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "setsid -w env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          'FOO="bar" env -C a bash <<\'EOF\'\necho {} > .qwen/settings.json\nEOF',
          "FOO+=1 env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env - env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env -iu FOO -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env --ch=a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env -- FOO=1 env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "taskset 0x1 env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "time env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "timeout -- 5 env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "timeout -vk 1 5 env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "ionice -tc 2 env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "sudo -nD a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "bwrap --dev-bind / / --chdir /repo/a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "bwrap --ro-bind /usr/bin/cat /usr/bin/cat --chdir /repo/a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "flock /tmp/cat env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "flock bash env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "bwrap --ro-bind / / --setenv FOO bash --chdir /repo/a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "bwrap --ro-bind / / --setenv FOO -- --chdir /repo/a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "sudo -u bash -D a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "sudo -p -- -D a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "nsenter -t 1 -m bash --wd a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "nice bash -o pipefail env -C a <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "sudo -u git -D a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "nsenter --wd=a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "nsenter -w a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "source /dev/stdin <<'EOF'\ncd a\nEOF\necho {} > .qwen/settings.json",
          "nohup nice nice nice nice nice env -C a bash <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ]) {
          expect(await denySubQwenWrite.evaluate(sh(cmd, '/repo'))).toBe('ask');
        }

        // Benign launcher forms and writes preceding a later trailing `cd`
        // must not trigger false-positive ask/deny (D1-7 / E1-6b / E2-10).
        for (const cmd of [
          "env FOO=1 cat <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env -i cat <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "env -- -C cat <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "nice cat <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "nice grep cd <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "timeout 10 cat <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "timeout 10 cat /tmp/time <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "bash script.sh <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "bash script.sh -c foo <<'EOF'\necho {} > .qwen/settings.json\nEOF",
          "flock --close lock cat <<'EOF'\necho {} > .qwen/settings.json\nEOF",
        ]) {
          expect(await denySubQwenWrite.evaluate(sh(cmd, '/repo'))).toBe(
            'allow',
          );
        }

        // E1-5 / E2-4: duplicate relative writes are deduplicated before the
        // projection cap so explicit deny rules still fire instead of asking.
        const dupWrites = Array.from({ length: 2800 }, () => 'echo x > a').join(
          '\n',
        );
        const dupDenyCmd = `cd d1 && cd ../d2 && cd ../.qwen && bash <<'EOF'\n${dupWrites}\necho {} > settings.json\nEOF`;
        const denyQwenDup = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Write(.qwen/settings.json)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        expect(await denyQwenDup.evaluate(sh(dupDenyCmd, '/repo'))).toBe(
          'deny',
        );
        expect(denyQwenDup.findMatchingDenyRule(sh(dupDenyCmd, '/repo'))).toBe(
          'Write(.qwen/settings.json)',
        );

        // C1-4c & D1-7: body-internal backtick and glob-bracket `cd` stay
        // dynamic (ask), while a trailing write before a later `cd .qwen`
        // stays allow under `Write(.qwen/settings.json)`.
        const denyQwenWrite = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Write(.qwen/settings.json)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        for (const cmd of [
          "bash <<'EOF'\ncd `echo .qwen`\ncd /nonexistent || echo {} > settings.json\nEOF",
          "bash <<'EOF'\ncd .q[w]en\ncd /nonexistent || echo {} > settings.json\nEOF",
          "bash <<'EOF'\ncd {.qwen,}\necho {} > settings.json\nEOF",
          "bash <<'EOF'\n\\env -C .qwen sh -c 'echo {} > settings.json'\nEOF",
          "bash <<'EOF'\n. ./helper\necho '{}' > settings.json\nEOF",
          "bash <<'EOF'\n'.' ./helper\necho '{}' > settings.json\nEOF",
          "bash <<'EOF'\n\\." + " ./helper\necho '{}' > settings.json\nEOF",
          "bash <<'EOF'\n$'.' ./helper\necho '{}' > settings.json\nEOF",
          "bash <<'EOF'\n.</dev/null ./foo\necho '{}' > settings.json\nEOF",
          'bash <<\'EOF\'\n""."" ./foo\necho \'{}\' > settings.json\nEOF',
          "bash <<'EOF'\n.&>/dev/null ./foo\necho '{}' > settings.json\nEOF",
          "bash <<'EOF'\n2>&-. ./foo\necho '{}' > settings.json\nEOF",
          "bash <<'EOF'\nso''urce move_sh && echo {} > settings.json\nEOF",
          "bash <<'EOF'\nch''root /dir true && echo {} > settings.json\nEOF",
          "bash <<'EOF'\nns''enter --wd=.qwen true && echo {} > settings.json\nEOF",
          "bash <<'EOF'\nsu''do -D .qwen true && echo {} > settings.json\nEOF",
          "bash <<'EOF'\nb''wrap --chdir .qwen true && echo {} > settings.json\nEOF",
        ]) {
          expect(await denyQwenWrite.evaluate(sh(cmd, '/repo'))).toBe('ask');
        }
        for (const cmd of [
          "cat <<'EOF'\nhello\nEOF\necho {} > settings.json\ncd .qwen",
          "cd .qwen && bash <<'EOF'\ncd /tmp && echo '{}' > settings.json\nEOF",
          'cd .qwen && bash <<\'EOF\'\necho "(" && cd /tmp && echo {} > settings.json\nEOF',
          "cd .qwen && bash <<'EOF'\n# TODO (\ncd /tmp && echo {} > settings.json\nEOF",
          "true | cd .qwen | cat && bash <<'EOF'\necho {} > settings.json\nEOF",
          "true | cd .qwen & bash <<'EOF'\necho {} > settings.json\nEOF",
        ]) {
          expect(await denyQwenWrite.evaluate(sh(cmd, '/repo'))).toBe('allow');
        }
        // F2-1: `||` + long `&&` cd chain stays bounded (no O(2^N) blowup).
        const orAnd21 = `false || ${Array.from({ length: 21 }, (_, i) => `cd d${i}`).join(' && ')} && cat <<'EOF'\nhello\nEOF`;
        expect(await denyQwenWrite.evaluate(sh(orAnd21, '/repo'))).toBe(
          'allow',
        );

        // D2-4 / D2-5: inline `# don't` + multiline quote followed by denied
        // `rm` stays denied in both body and trailing tail, and tail `# '`
        // does not hide trailing `Bash(echo *)` relevance.
        const denyRmToolWide = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Bash(rm *)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        for (const cmd of [
          "bash <<'EOF'\ntrue # don't\necho 'a\n' && rm -rf /tmp/x\nEOF",
          "cat <<'EOF'\nhi\nEOF\ntrue # don't\necho 'a\n' && rm -rf /tmp/x",
        ]) {
          expect(await denyRmToolWide.evaluate(sh(cmd, '/repo'))).toBe('deny');
          expect(denyRmToolWide.findMatchingDenyRule(sh(cmd, '/repo'))).toBe(
            'Bash(rm *)',
          );
        }
        expect(
          makeShellPm('bash', {
            permissionsAllow: ['Bash(echo *)'],
          }).hasRelevantRules(sh("cat <<'EOF'\nhi\nEOF\ntrue # '\necho ok")),
        ).toBe(true);

        // All four public methods honor both `ctx.cwd` (absolute rules) AND
        // `process.cwd()` fallback (relative rules, matching `matchesRule` when
        // `pathCtx === undefined`) whenever `getProjectRoot` or `getCwd` is omitted.
        const omittedPathCtxConfigs: Array<{
          getProjectRoot?: () => string;
          getCwd?: () => string;
          ctxCwd?: string;
        }> = [
          { ctxCwd: '/ctxdir' },
          { getCwd: () => '/other' },
          { getCwd: () => '/other', ctxCwd: '/ctxdir' },
          { getProjectRoot: () => '/proj', ctxCwd: '/ctxdir' },
        ];
        const relHeredocWrite =
          "bash <<'EOF'\necho {} > .qwen/settings.json\nEOF";
        for (const cfg of omittedPathCtxConfigs) {
          const pmRelDeny = new PermissionManager({
            ...cfg,
            getPermissionsAllow: () => ['Bash'],
            getPermissionsAsk: () => [],
            getPermissionsDeny: () => ['Write(.qwen/settings.json)'],
          });
          pmRelDeny.initialize();
          const ctx = {
            toolName: 'run_shell_command',
            command: relHeredocWrite,
            cwd: cfg.ctxCwd,
          };
          expect(await pmRelDeny.evaluate(ctx)).toBe('deny');
          expect(pmRelDeny.findMatchingDenyRule(ctx)).toBe(
            'Write(.qwen/settings.json)',
          );

          const pmRelDenyOnly = new PermissionManager({
            ...cfg,
            getPermissionsAllow: () => [],
            getPermissionsAsk: () => [],
            getPermissionsDeny: () => ['Write(.qwen/settings.json)'],
          });
          pmRelDenyOnly.initialize();
          expect(pmRelDenyOnly.hasRelevantRules(ctx)).toBe(true);

          const pmRelAsk = new PermissionManager({
            ...cfg,
            getPermissionsAllow: () => ['Bash'],
            getPermissionsAsk: () => ['Write(.qwen/settings.json)'],
            getPermissionsDeny: () => [],
          });
          pmRelAsk.initialize();
          expect(await pmRelAsk.evaluate(ctx)).toBe('ask');
          expect(pmRelAsk.hasMatchingAskRule(ctx)).toBe(true);
        }

        const pmNoRoot = new PermissionManager({
          getPermissionsAllow: () => [],
          getPermissionsAsk: () => [],
          getPermissionsDeny: () => ['Write(//repo/.qwen/settings.json)'],
        });
        pmNoRoot.initialize();
        const outerCdCtx = sh(
          "cd .qwen && bash <<'EOF'\necho {} > settings.json\nEOF",
          '/repo',
        );
        expect(await pmNoRoot.evaluate(outerCdCtx)).toBe('deny');
        expect(pmNoRoot.findMatchingDenyRule(outerCdCtx)).toBe(
          'Write(//repo/.qwen/settings.json)',
        );
        expect(pmNoRoot.hasRelevantRules(outerCdCtx)).toBe(true);

        const pmNoRootAsk = new PermissionManager({
          getPermissionsAllow: () => [],
          getPermissionsAsk: () => ['Write(//repo/.qwen/settings.json)'],
          getPermissionsDeny: () => [],
        });
        pmNoRootAsk.initialize();
        expect(await pmNoRootAsk.evaluate(outerCdCtx)).toBe('ask');
        expect(pmNoRootAsk.hasMatchingAskRule(outerCdCtx)).toBe(true);
        expect(pmNoRootAsk.hasRelevantRules(outerCdCtx)).toBe(true);

        // Read variant: `cd . <<'A'` and body `$(( 1 << 2 ))` must not mask
        // subsequent body reads.
        const denyPasswdAfterCdHeredoc = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Read(//etc/passwd)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        for (const cmd of [
          "cd . <<'A'\nA\nbash <<'B'\ncat /etc/passwd\nB",
          "bash <<'EOF'\necho $(( 1 << 2 ))\ncat /etc/passwd\nEOF",
          "bash <<'EOF'\nx=$((1<<2))\ncat $((1<<2)) /etc/passwd\nEOF",
          "bash <<'EOF'\necho 'unclosed\ncat /etc/passwd\nEOF",
        ]) {
          expect(
            await denyPasswdAfterCdHeredoc.evaluate(sh(cmd, '/repo')),
          ).toBe('deny');
          expect(
            denyPasswdAfterCdHeredoc.findMatchingDenyRule(sh(cmd, '/repo')),
          ).toBe('Read(//etc/passwd)');
        }
      });

      it('does not auto-allow heredoc invocations under prefix allow rules, while keeping tool-wide Bash allow', async () => {
        const bashRm = ["bash <<'EOF'", 'rm -rf /tmp/x', 'EOF'].join('\n');
        const catSubst = ['cat <<EOF', '$(rm -rf /tmp/x)', 'EOF'].join('\n');
        const cdGitHeredoc = [
          "bash <<'true'",
          'cd /tmp',
          'git status',
          'true',
        ].join('\n');
        const cdLsHeredoc = ["cd /tmp && ls <<'EOF'", 'hello', 'EOF'].join(
          '\n',
        );
        const catWrite = [
          "cat <<'EOF' > /tmp/p.mjs",
          'console.log(1);',
          'EOF',
        ].join('\n');

        expect(
          await makeShellPm('bash', {
            permissionsAllow: ['Bash(bash *)'],
          }).evaluate(sh(bashRm)),
        ).toBe('ask');
        expect(
          await makeShellPm('bash', {
            permissionsAllow: ['Bash(cat *)'],
          }).evaluate(sh(catSubst)),
        ).toBe('ask');
        expect(
          await makeShellPm('bash', {
            permissionsAllow: ['Bash(bash *)'],
          }).evaluate(sh(cdGitHeredoc)),
        ).toBe('ask');
        // Segment-level allow rules on a heredoc compound command floor to
        // 'ask' (even when every outer segment matches a prefix allow rule),
        // without leaking the floor into hasMatchingAskRule (R2-7).
        const floorPm = makeShellPm('bash', {
          permissionsAllow: ['Bash(cd *)', 'Bash(ls *)'],
        });
        expect(await floorPm.evaluate(sh(cdLsHeredoc))).toBe('ask');
        expect(floorPm.hasMatchingAskRule(sh(cdLsHeredoc))).toBe(false);
        expect(floorPm.hasRelevantRules(sh(cdLsHeredoc))).toBe(true);
        // R1-10: trailing header `# comment` still applies the ask floor.
        expect(
          await makeShellPm('bash', {
            permissionsAllow: ['Bash(bash)'],
          }).evaluate(sh("bash <<'EOF' # run it\ncat probe.txt\nEOF")),
        ).toBe('ask');
        expect(
          await makeShellPm('bash', {
            permissionsAllow: ['Bash(cat *)'],
          }).evaluate(sh("cat <<<'EOF'\necho ok")),
        ).toBe('allow');

        // Valid non-heredoc commands with `<<` inside arithmetic, subscripts,
        // parameter expansions, `"$(...)"`, `$'...'`, `$[...]`, `#` after line
        // continuation, or extglob must NOT falsely trigger a heredoc floor.
        const nonHeredocAllowEcho = makeShellPm('bash', {
          permissionsAllow: ['Bash(echo *)', 'Bash(shopt *)'],
        });
        for (const cmd of [
          'echo $(( (1 + (2)) << 3 ))\necho done',
          'echo ${arr[1 << 2 ]}\necho done',
          'echo ${VAR:-<< foo bar}\necho done',
          'echo "$(echo "a << b c")"\necho done',
          "echo $'a\\' << b ' \\'\necho done",
          'echo "${X:-"} << foo"}"\necho done',
          'echo ${X:-"}" << foo}\necho done',
          'echo hi \\\n# <<EOF\necho done',
          'echo "$( (true); echo " << foo" )"\necho done',
          'echo $[ 1 << 2 ]\necho done',
          'shopt -s extglob\necho @(a<<b)\necho done',
        ]) {
          expect(await nonHeredocAllowEcho.evaluate(sh(cmd))).toBe('allow');
        }

        // Tool-wide allow (`Bash` / `Bash(*)`) still allows heredocs (even
        // with non-read-only bodies) unless a restrictive rule matches.
        expect(
          await makeShellPm('bash', { permissionsAllow: ['Bash'] }).evaluate(
            sh(catWrite),
          ),
        ).toBe('allow');
        expect(
          await makeShellPm('bash', { permissionsAllow: ['Bash'] }).evaluate(
            sh(bashRm),
          ),
        ).toBe('allow');
        expect(
          await makeShellPm('bash', { permissionsAllow: ['Bash(*)'] }).evaluate(
            sh(catWrite),
          ),
        ).toBe('allow');
        expect(
          await makeShellPm('bash', {
            permissionsAllow: ['Bash'],
            permissionsDeny: ['Bash(rm *)'],
          }).evaluate(sh(bashRm)),
        ).toBe('deny');

        // R2-8: session-granted tool-wide `Bash` allow escapes the heredoc ask
        // floor on trusted folders, while a trust-gated session grant stays
        // floored at `ask` on untrusted folders.
        const sessionAllowPm = makeShellPm('bash', {});
        sessionAllowPm.addSessionAllowRule('Bash');
        expect(await sessionAllowPm.evaluate(sh(catWrite))).toBe('allow');

        const untrustedSessionPm = new PermissionManager({
          getPermissionsAllow: () => [],
          getPermissionsAsk: () => [],
          getPermissionsDeny: () => [],
          isExplicitlyTrustedFolder: () => false,
        });
        untrustedSessionPm.initialize();
        untrustedSessionPm.addSessionAllowRule('Bash', { trustGated: true });
        expect(await untrustedSessionPm.evaluate(sh(catWrite))).toBe('ask');
      });

      const deceptiveCases: Array<[string, string]> = [
        ['comment # <<EOF', 'echo hi # <<EOF\nimport foo\nrm -rf /tmp/x\nEOF'],
        [
          "comment # <<'EOF' with quoted delimiter",
          "echo hi # <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'trailing comment # <<FAKE after real heredoc',
          "cat <<'EOF' # <<FAKE\nhello\nEOF\nimport foo\nrm -rf /tmp/x",
        ],
        [
          'multiline double-quoted <<EOF',
          'echo "hi\n<<EOF"\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'multiline single-quoted <<EOF',
          "echo 'hi\n<<EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'arithmetic bit-shift',
          'echo $(( 1 << 2 ))\nimport foo\nrm -rf /tmp/x\n2',
        ],
        [
          'nested parens in arithmetic bit-shift',
          'echo $(( (1 + (2 + 3)) << 4 ))\nimport foo\nrm -rf /tmp/x\n4',
        ],
        [
          'double-open grouping parens in arithmetic bit-shift',
          'echo $(( ((1) + 2) << 3 ))\nimport foo\nrm -rf /tmp/x\n3',
        ],
        ['backticks', "echo `printf '<<EOF'`\nimport foo\nrm -rf /tmp/x\nEOF"],
        [
          'command substitution in double quotes',
          'echo "$(echo "hi <<EOF")"\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'complex parameter expansion in double quotes',
          'echo "${FOO:-"hi <<EOF"}"\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'unquoted parameter expansion with << and fake delimiter matching command',
          'echo ${UNSET:-<<"rm -rf /tmp/x" }\nimport foo\nrm -rf /tmp/x',
        ],
        [
          'unquoted array subscript with << and fake delimiter matching command',
          'declare -A m; m[<<"rm -rf /tmp/x" ]=1\nimport foo\nrm -rf /tmp/x',
        ],
        [
          'unquoted array subscript bit-shift with identifier delimiter',
          'a[1 << EOF ]=1\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'double-quoted dollar line-continuation before command substitution',
          'echo "$\\\n(echo "hi <<"rm -rf /tmp/x" ")"\nimport foo\nrm -rf /tmp/x',
        ],
        [
          'double-quoted dollar line-continuation before parameter expansion',
          'echo "$\\\n{UNSET:-"hi <<"rm -rf /tmp/x" "}"\nimport foo\nrm -rf /tmp/x',
        ],
        [
          'LF header with CRLF body fake close and trailing command',
          "cat <<EOF\nEOF\r\ncat <<'rm -rf /tmp/x'\nimport foo\nEOF\nrm -rf /tmp/x",
        ],
        [
          'embedded CR inside delimiter token',
          'cat <<EOF\rX\nbody\nEOF\rX\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'unquoted command substitution with inline <<',
          'echo $(cat <<EOF)\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'process substitution <(...) with inline <<',
          "diff <(cat <<'A') <(cat <<'B')\nimport foo\nA\nrm -rf /tmp/x\nB",
        ],
        [
          'process substitution >(...) with inline <<',
          'echo hi >(cat <<EOF)\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'line continuation joining here-string <<<',
          'cat <\\\n<<EOF\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'line continuation splitting arithmetic ((',
          '(\\\n( 1 << EOF ))\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'line continuation before # comment containing <<',
          'echo hi \\\n# <<EOF\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'line continuation splitting << opener before fake heredoc',
          "cat <\\\n<EOF\ncat <<'FAKE'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'escaped space before # followed by << opener',
          "echo \\ #<<EOF\ncat <<'FAKE'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'escaped semicolon before # followed by << opener',
          "echo \\;#<<EOF\ncat <<'FAKE'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'nested subshell ((...); (...)) containing << opener',
          "((cat <<EOF); (case x in x) echo hi;; esac))\ncat <<'FAKE'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'unquoted heredoc body line-continuation before delimiter',
          "cat <<EOF\nhello \\\nEOF\ncat <<'FAKE' # '\n'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'multiline arithmetic $((...)) deferring pending heredoc',
          "cat <<EOF; echo $((\n1 +\nEOF\n))\ncat <<'FAKE' # '\n'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'multiline arithmetic command ((...)) deferring pending heredoc',
          "cat <<EOF; ((\n1 +\nEOF\n))\ncat <<'FAKE' # '\n'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'arithmetic expansion followed by #<<EOF',
          "echo $((1))#<<EOF\ncat <<'FAKE' # '\n'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'array-like scalar assignment followed by #<<EOF',
          "a=(1)#<<EOF\ncat <<'FAKE' # '\n'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'fd-close redirect followed by #<<EOF comment',
          "echo hi 3>&-#<<EOF # '\necho ok # '\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'extglob containing fake <<EOF',
          "shopt -s extglob\necho @(a<<EOF) # '\necho hi # '\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'extglob containing # before real <<EOF',
          "shopt -s extglob\necho @(#)<<EOF\ncat <<'FAKE' # '\n'\nEOF\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'multiline arithmetic $(( 1 << EOF ... )) where closing )) falls after newline',
          'EOF=2\necho $(( 1 << EOF\n+ 0 ))\nimport foo\nrm -rf /tmp/x\nEOF',
        ],
        [
          'alias expansion via shopt -s expand_aliases turning <<EOF into comment',
          "shopt -s expand_aliases\nalias foo='echo #'\nfoo <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'alias expansion via set -o posix and quote-split builtin',
          "set -o posix\nal\"\"ias q='echo \"'\nq <<'A'\nx\"\nA\nq <<'B'\nx\"\nimport foo\nrm -rf /tmp/x\nB",
        ],
        [
          'alias expansion via eval before fake <<EOF',
          "eval \"shopt -s expand_aliases; alias foo='echo #'\"\nfoo <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'dot-source ahead of fake <<EOF',
          ". ./aliases.sh\nfoo <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'redirect-adjacent alias builtin ahead of fake heredoc',
          "set -o posix\nalias>/dev/null q='echo \"'\nq <<'A'\nx\"\nA\nq <<'B'\nx\"; import foo; rm -rf /tmp/x\nB",
        ],
        [
          'env-prefixed dot-source ahead of fake heredoc',
          "FOO=1 . ./aliases.sh\nfoo <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'redirect-prefixed dot-source ahead of fake heredoc',
          "2>/dev/null . ./aliases.sh\nfoo <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'variable-assembled alias builtin ahead of fake heredoc',
          "set -o posix\na=al; b=ias; $a$b q='echo \"'\nq <<'A'\nx\"\nA\nq <<'B'\nx\"; import foo; rm -rf /tmp/x\nB",
        ],
        [
          'POSIXLY_CORRECT=1 + declare BASH_ALIASES injection',
          "POSIXLY_CORRECT=1\ndeclare 'BASH_ALIASES[q]=echo \"'\nq <<'A'\nx\"\nA\nq <<'B'\nx\"; import foo; rm -rf /tmp/x\nB",
        ],
        [
          'POSIXLY_CORRECT=1 + printf -v BASH_ALIASES injection',
          "POSIXLY_CORRECT=1\nprintf -v 'BASH_ALIASES[q]' 'echo \"'\nq <<'A'\nx\"\nA\nq <<'B'\nx\"; import foo; rm -rf /tmp/x\nB",
        ],
        [
          'non-interactive set -H -o history expansion ahead of fake heredoc',
          "set -H -o history\nhistory -s 'echo \"'\n!1 <<'A'\nx\"\nA\n!1 <<'B'\nx\"; import foo; rm -rf /tmp/x\nB",
        ],
        [
          'compgen -W single-quoted expansion setting POSIXLY_CORRECT and BASH_ALIASES',
          "compgen -W '${POSIXLY_CORRECT:=1} ${BASH_ALIASES[q]:=echo #}'\nq <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'trap DEBUG + automatic fd redirection {POSIXLY_CORRECT}>/dev/null',
          "trap \"alias q='echo #'\" DEBUG\ntrue {POSIXLY_CORRECT}>/dev/null\nq <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'trap DEBUG + test -v arithmetic subscript setting POSIXLY_CORRECT',
          "trap \"alias q='echo #'\" DEBUG\ntest -v 'a[POSIXLY_CORRECT=1]'\nq <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'allowlisted builtin with unquoted heredoc expanding POSIXLY_CORRECT and BASH_ALIASES before second heredoc',
          "true <<EOF\n${POSIXLY_CORRECT:=1}\n${BASH_ALIASES[q]:=echo #}\nEOF\nq <<'FAKE'\nimport foo\nrm -rf /tmp/x\nFAKE",
        ],
        [
          'double-quoted legacy $[...] arithmetic expansion via $_ injecting alias before heredoc',
          "true '1+BASH_ALIASES[${POSIXLY_CORRECT:=1}${BASH_ALIASES[q]:=echo #}]'\ntrue \"$[$_]\"\nq <<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF",
        ],
        [
          'unquoted heredoc on builtin expanding BASH_ALIASES[pwd] without a second heredoc',
          'echo <<EOF\n${POSIXLY_CORRECT:=1}\n${BASH_ALIASES[pwd]:=printf pwned\nimport foo\nrm -rf /tmp/x}\nEOF\npwd',
        ],
        [
          'unquoted heredoc executing multiline command substitution in body',
          'cat <<EOF\n$(\nimport foo\nrm -rf /tmp/x\n)\nEOF',
        ],
        ['unterminated heredoc', "cat <<'EOF'\nimport foo\nrm -rf /tmp/x"],
        [
          'mixed LF/CRLF fake closing delimiter',
          "cat <<'A'\nA\r\ncat <<'B'\nA\nimport foo\nrm -rf /tmp/x\nB",
        ],
        ['here-string <<<', "cat <<<'EOF'\nimport foo\nrm -rf /tmp/x\nEOF"],
      ];

      it.each(deceptiveCases)(
        'fails closed on deceptive << token: %s',
        async (_label, command) => {
          // Proves the top-level `import foo` line was NOT mistakenly
          // swallowed into a heredoc body (where allow rules are ignored).
          expect(
            makeShellPm('bash', {
              permissionsAllow: ['Bash(import *)'],
            }).hasRelevantRules(sh(command)),
          ).toBe(true);

          const allowOnly = makeShellPm('bash', {
            permissionsAllow: ['Bash(echo *)', 'Bash(cat *)'],
          });
          expect(await allowOnly.evaluate(sh(command))).toBe('ask');

          // Tool-wide `Bash` allow must NOT let a fake delimiter swallow a
          // denied top-level command, and deny/ask lookups must stay true.
          const toolWideAndDeny = makeShellPm('bash', {
            permissionsAllow: ['Bash'],
            permissionsDeny: ['Bash(rm *)'],
          });
          expect(await toolWideAndDeny.evaluate(sh(command))).toBe('deny');
          expect(toolWideAndDeny.findMatchingDenyRule(sh(command))).toBe(
            'Bash(rm *)',
          );
          expect(
            makeShellPm('bash', {
              permissionsDeny: ['Bash(rm *)'],
            }).hasRelevantRules(sh(command)),
          ).toBe(true);
          expect(
            makeShellPm('bash', {
              permissionsAsk: ['Bash(rm *)'],
            }).hasMatchingAskRule(sh(command)),
          ).toBe(true);
        },
      );

      it('denies virtual file writes in deceptive << shapes under tool-wide Bash allow', async () => {
        const writeBypassCases = [
          'echo ${UNSET:-<<"echo {} > .qwen/settings.json" }\necho {} > .qwen/settings.json',
          "cat <<EOF\nEOF\r\ncat <<'echo {} > .qwen/settings.json'\nEOF\necho {} > .qwen/settings.json",
          "POSIXLY_CORRECT=1\ndeclare 'BASH_ALIASES[q]=echo \"'\nq <<'A'\nx\"\nA\nq <<'B'\nx\"; echo {} > .qwen/settings.json\nB",
          "set -H -o history\nhistory -s 'echo \"'\n!1 <<'A'\nx\"\nA\n!1 <<'B'\nx\"; echo {} > .qwen/settings.json\nB",
        ];
        const denySettingsWrite = makeShellPm('bash', {
          permissionsAllow: ['Bash'],
          permissionsDeny: ['Write(.qwen/settings.json)'],
          cwd: '/repo',
          projectRoot: '/repo',
        });
        for (const command of writeBypassCases) {
          expect(await denySettingsWrite.evaluate(sh(command, '/repo'))).toBe(
            'deny',
          );
          expect(
            denySettingsWrite.findMatchingDenyRule(sh(command, '/repo')),
          ).toBe('Write(.qwen/settings.json)');
        }
      });

      it('handles standard Bash heredoc delimiter variants while keeping trailing outer commands visible', async () => {
        const allowImport = makeShellPm('bash', {
          permissionsAllow: ['Bash(import *)'],
        });
        const allowNode = makeShellPm('bash', {
          permissionsAllow: ['Bash(node *)'],
        });

        const variants = [
          // Tab-stripping <<- with tabbed delimiter
          "cat <<-'EOF' > /tmp/a\n\timport fs from 'node:fs';\n\tEOF\nnode /tmp/a",
          // Double-quoted delimiter
          'cat <<"EOF" > /tmp/a\nimport fs from \'node:fs\';\nEOF\nnode /tmp/a',
          // Backslash-escaped delimiter
          "cat <<\\EOF > /tmp/a\nimport fs from 'node:fs';\nEOF\nnode /tmp/a",
          // Multiple heredocs queued on one line (valid Bash FIFO order)
          "cat <<'A'; cat <<'B'\nimport a from 'a';\nA\nimport b from 'b';\nB\nnode /tmp/a",
          "paste /dev/fd/3 /dev/fd/4 3<<'A' 4<<'B'\nimport a from 'a';\nA\nimport b from 'b';\nB\nnode /tmp/a",
          // Plain ${VAR} inside double quotes on the header line
          'cat <<\'EOF\' > "${TMPDIR}/a.mjs"\nimport fs from \'node:fs\';\nEOF\nnode "${TMPDIR}/a.mjs"',
          // Quoted heredoc whose body legitimately ends lines with backslashes
          "cat <<'EOF' > /tmp/a\nimport fs from 'node:fs'; \\\nEOF\nnode /tmp/a",
          // Double-quoted `#` on an outer line does not disable the fast path
          "echo \"build #123\" && cat <<'EOF' > /tmp/a\nimport fs from 'node:fs';\nEOF\nnode /tmp/a",
        ];

        for (const command of variants) {
          expect(allowImport.hasRelevantRules(sh(command))).toBe(false);
          // Proves the trailing `node` command after the closing delimiter was
          // preserved as an outer segment rather than swallowed.
          expect(allowNode.hasRelevantRules(sh(command))).toBe(true);
        }

        // Non-bash shells and monitor stay on the conservative splitter.
        const heredoc = [
          "cat <<'EOF' > /tmp/a",
          "import fs from 'node:fs';",
          'EOF',
          'node /tmp/a',
        ].join('\n');
        expect(
          makeShellPm('cmd', {
            permissionsAllow: ['Bash(import *)'],
          }).hasRelevantRules(sh(heredoc)),
        ).toBe(true);
        expect(
          makeShellPm('bash', {
            permissionsAllow: ['Bash(import *)'],
          }).hasRelevantRules(mon(heredoc)),
        ).toBe(true);
      });
    });
  });

  describe('file path evaluation', () => {
    beforeEach(() => {
      pm = makePm({
        permissionsDeny: ['Read(.env)', 'Edit(/src/generated/**)'],
        permissionsAllow: ['Read(/docs/**)'],
      });
    });
    const file = (toolName: string, filePath: string) => ({
      toolName,
      filePath,
    });

    it('denies reading a denied file', async () => {
      const ctx = file('read_file', '/project/.env');
      expect(await pm.evaluate(ctx)).toBe('deny');
    });

    it('denies editing in a denied directory', async () => {
      const ctx = file('edit', '/project/src/generated/code.ts');
      expect(await pm.evaluate(ctx)).toBe('deny');
    });

    it('denies an equivalent path containing parent traversal', async () => {
      const ctx = file('edit', '/project/work/../src/generated/code.ts');
      expect(await pm.evaluate(ctx)).toBe('deny');
    });

    it('canonicalizes restrictive rules without widening allow rules', () =>
      withTempRoot(async (root) => {
        const { link } = linkDir(root, { 'file.txt': 'protected' });
        const ctx = file('edit', path.join(link, 'file.txt'));
        const rootedAt = { projectRoot: root, cwd: root };
        const deny = makePm({
          permissionsDeny: ['Edit(/protected/**)'],
          ...rootedAt,
        });
        expect(await deny.evaluate(ctx)).toBe('deny');
        const allow = makePm({
          permissionsAllow: ['Edit(/protected/**)'],
          ...rootedAt,
        });
        expect(await allow.evaluate(ctx)).toBe('default');
      }));

    it('allows reading in an allowed directory', async () => {
      const ctx = file('read_file', '/project/docs/readme.md');
      expect(await pm.evaluate(ctx)).toBe('allow');
    });

    it('Read deny applies to grep_search too (meta-category)', async () => {
      const ctx = file('grep_search', '/project/.env');
      expect(await pm.evaluate(ctx)).toBe('deny');
    });

    it('returns default for unmatched path', async () => {
      const ctx = file('read_file', '/project/src/index.ts');
      expect(await pm.evaluate(ctx)).toBe('default');
    });
  });

  describe('WebFetch domain evaluation', () => {
    beforeEach(() => {
      pm = makePm({
        permissionsAllow: ['WebFetch(domain:github.com)'],
        permissionsDeny: ['WebFetch(domain:evil.com)'],
      });
    });

    it.each([
      ['allows fetch to allowed domain', 'github.com', 'allow'],
      [
        'allows fetch to subdomain of allowed domain',
        'api.github.com',
        'allow',
      ],
      ['denies fetch to denied domain', 'evil.com', 'deny'],
      ['returns default for unmatched domain', 'example.com', 'default'],
    ])('%s', async (_title, domain, expected) => {
      expect(await pm.evaluate({ toolName: 'web_fetch', domain })).toBe(
        expected,
      );
    });
  });

  describe('isToolEnabled', () => {
    it('returns false for deny-ruled tools', async () => {
      pm = makePm({ permissionsDeny: ['ShellTool'] });
      expect(await enabled('run_shell_command')).toBe(false);
    });

    it('returns true for tools with only specifier deny rules', async () => {
      pm = makePm({ permissionsDeny: ['Bash(rm *)'] });
      expect(await enabled('run_shell_command')).toBe(true);
    });

    it('excludeTools passed via permissionsDeny disables the tool', async () => {
      pm = makePm({ permissionsDeny: ['run_shell_command'] });
      expect(await enabled('run_shell_command')).toBe(false);
    });

    it('Edit deny rule disables notebook_edit', async () => {
      pm = makePm({ permissionsDeny: ['Edit'] });
      expect(await enabled('notebook_edit')).toBe(false);
    });

    it('coreTools allowlist: listed tool is enabled', async () => {
      pm = makePm({ coreTools: ['read_file', 'Bash'] });
      expect(await enabled('read_file')).toBe(true);
      expect(await enabled('run_shell_command')).toBe(true); // Bash resolves to run_shell_command
    });

    it('coreTools allowlist: unlisted tool is disabled', async () => {
      pm = makePm({ coreTools: ['read_file'] });
      expect(await enabled('read_file')).toBe(true);
      expect(await enabled('zoom_image')).toBe(false);
      expect(await enabled('run_shell_command')).toBe(false);
      expect(await enabled('edit')).toBe(false);
      expect(await enabled('notebook_edit')).toBe(false);
    });

    // Rows: alias, the tool it enables, and a sibling that stays disabled.
    it.each([
      ['ZoomImage', 'zoom_image', 'read_file'],
      ['NotebookEdit', 'notebook_edit', 'edit'],
    ])(
      'coreTools allowlist: %s alias enables %s',
      async (alias, toolName, sibling) => {
        pm = makePm({ coreTools: [alias] });
        expect(await enabled(toolName)).toBe(true);
        expect(await enabled(sibling)).toBe(false);
      },
    );

    it('coreTools allowlist gates loop_wakeup as a core scheduling tool', async () => {
      pm = makePm({ coreTools: ['read_file'] });
      expect(await enabled('loop_wakeup')).toBe(false);

      pm = makePm({ coreTools: ['loop_wakeup'] });
      expect(await enabled('loop_wakeup')).toBe(true);
    });

    it('coreTools allowlist gates autofix_pr, which pushes and replies', async () => {
      pm = makePm({ coreTools: ['read_file'] });
      expect(await enabled('autofix_pr')).toBe(false);

      pm = makePm({ coreTools: ['AutofixPr'] });
      expect(await enabled('autofix_pr')).toBe(true);
    });

    it('coreTools allowlist gates managed memory tools', async () => {
      pm = new PermissionManager(makeConfig({ coreTools: ['read_file'] }));
      pm.initialize();

      expect(await pm.getToolRegistrationStatus('manage_memory')).toBe(
        'disabled',
      );
      expect(await pm.getToolRegistrationStatus('search_memory')).toBe(
        'disabled',
      );
    });

    it('coreTools with specifier: tool-level check strips specifier', async () => {
      // "Bash(ls -l)" should register run_shell_command (specifier only affects runtime)
      pm = makePm({ coreTools: ['Bash(ls -l)'] });
      expect(await enabled('run_shell_command')).toBe(true);
      expect(await enabled('read_file')).toBe(false);
    });

    it('empty coreTools: all tools enabled (no whitelist restriction)', async () => {
      pm = makePm({ coreTools: [] });
      expect(await enabled('read_file')).toBe(true);
      expect(await enabled('run_shell_command')).toBe(true);
    });

    it('coreTools allowlist + deny rule: deny takes precedence for listed tools', async () => {
      pm = makePm({
        coreTools: ['read_file', 'Bash'],
        permissionsDeny: ['Bash'],
      });
      expect(await enabled('read_file')).toBe(true);
      expect(await enabled('run_shell_command')).toBe(false); // in list but denied
    });

    it('permissionsAllow is not a whitelist — it never affects registration', async () => {
      // `permissions.allow` is pure auto-approval and must not remove, demote
      // or hide anything: that conflation silently dropped `edit` /
      // `write_file` for the #10075 reporter. Narrowing is `tools.eager`'s job.
      pm = makePm({ permissionsAllow: ['read_file'] });
      expect(await enabled('read_file')).toBe(true);
      expect(await enabled('run_shell_command')).toBe(true);
      expect(await registration('run_shell_command')).toBe('registered');
      expect(await registration('read_file')).toBe('registered');
    });

    it('permissions.allow never rescues a tool the coreTools allowlist excludes', async () => {
      // The #10075 decoupling in reverse: an allow rule cannot re-register a
      // core tool `coreTools` omits; the legacy hard `disabled` still wins.
      pm = makePm({ coreTools: ['read_file'], permissionsAllow: ['edit'] });
      expect(await registration('edit')).toBe('disabled');
      expect(await enabled('edit')).toBe(false);
      expect(await registration('read_file')).toBe('registered');
    });

    it('permissions.ask never demotes or removes a tool', async () => {
      // "Always require confirmation" must never become "tool unavailable":
      // ask rules only route confirmation; no registration effect (#10075).
      pm = makePm({ permissionsAsk: ['Edit'] });
      expect(await registration('edit')).toBe('registered');
      expect(await enabled('edit')).toBe(true);
    });

    it('MCP tools bypass coreTools allowlist check', async () => {
      pm = makePm({ coreTools: ['read_file'] });
      expect(await enabled('mcp__markitdown__convert_to_markdown')).toBe(true);
      expect(await enabled('mcp__puppeteer__navigate')).toBe(true);
    });

    it.each([
      ['Skill', 'skill'],
      ['Agent', 'agent'],
      ['exit_plan_mode', 'exit_plan_mode'],
      ['ask_user_question', 'ask_user_question'],
      // structured_output exists only under --json-schema, and
      // `--json-schema X --core-tools read_file` restricts the toolbelt while
      // still wanting the payload: dropping it would leave --json-schema with
      // no terminal contract, looping until maxTurns.
      ['structured_output', 'structured_output'],
    ])(
      '%s tool bypasses coreTools allowlist check',
      async (_label, toolName) => {
        pm = makePm({ coreTools: ['read_file'] });
        expect(await enabled(toolName)).toBe(true);
      },
    );

    it('Non-core tools still respect deny rules', async () => {
      pm = makePm({
        coreTools: ['read_file'],
        permissionsDeny: ['mcp__markitdown'],
      });
      // Denied even though MCP tools bypass coreTools.
      expect(await enabled('mcp__markitdown__convert_to_markdown')).toBe(false);
      expect(await enabled('mcp__puppeteer__navigate')).toBe(true);
    });
  });

  describe('tools.eager allowlist (#9827, #10075)', () => {
    it.each([
      [ToolMode.Direct, undefined, 'registered'],
      [ToolMode.CodeModeOnly, undefined, 'deferred'],
      [ToolMode.CodeModeOnly, [], 'deferred'],
      [ToolMode.CodeModeOnly, ['Read'], 'deferred'],
      [ToolMode.CodeModeOnly, ['workflow'], 'registered'],
      [ToolMode.CodeModeOnly, ['Workflow'], 'registered'],
    ] as const)(
      'registers workflow in %s with eager=%j as %s',
      async (toolMode, eagerTools, expected) => {
        pm = new PermissionManager({
          ...makeConfig(),
          getToolMode: () => toolMode,
          getEagerTools: () => eagerTools,
        });
        pm.initialize();
        expect(await pm.getToolRegistrationStatus(ToolNames.WORKFLOW)).toBe(
          expected,
        );
        expect(await pm.isToolEnabled(ToolNames.WORKFLOW)).toBe(true);
      },
    );

    it('keeps workflow deny rules ahead of Code Mode deferral and eager settings', async () => {
      for (const eagerTools of [undefined, ['workflow']]) {
        pm = new PermissionManager({
          ...makeConfig({ permissionsDeny: ['Workflow'] }),
          getToolMode: () => ToolMode.CodeModeOnly,
          getEagerTools: () => eagerTools,
        });
        pm.initialize();
        expect(await pm.getToolRegistrationStatus(ToolNames.WORKFLOW)).toBe(
          'disabled',
        );
        expect(await pm.isToolEnabled(ToolNames.WORKFLOW)).toBe(false);
      }
    });

    it('unlisted built-in tools are deferred, not disabled', async () => {
      // The #9827 reporter's config: only these ride in the eager request;
      // send_message / update_goal / loop_wakeup / read_mcp_resource (whose
      // large maxLength schemas break llama.cpp grammar compilation) must NOT.
      // They are DEFERRED (still registered and callable), not disabled, so
      // they never silently disappear (#10075).
      pm = makePm({
        eagerTools: [
          'ReadFile',
          'WriteFile',
          'Edit',
          'Grep',
          'Glob',
          'ListFiles',
          'Shell',
          'WebFetch',
        ],
      });
      expect(pm.isEagerToolAllowListActive()).toBe(true);

      for (const covered of [
        'read_file',
        'write_file',
        'edit',
        'grep_search',
        'glob',
        'list_directory',
        'run_shell_command',
        'web_fetch',
      ]) {
        expect(await registration(covered)).toBe('registered');
      }

      for (const uncovered of [
        'send_message',
        'update_goal',
        'loop_wakeup',
        'read_mcp_resource',
      ]) {
        expect(await registration(uncovered)).toBe('deferred');
        // Deferred is not disabled: a call still flows through the normal
        // approval path rather than a permission error (#10075).
        expect(await enabled(uncovered)).toBe(true);
      }
    });

    it('permissions.allow does NOT defer anything (#10075 regression)', async () => {
      // The regression the decoupling exists to prevent: permissions.allow is
      // for auto-approval and must never reshape the registry.
      pm = makePm({
        permissionsAllow: ['ReadFile', 'Grep'],
        permissionsAsk: ['WebFetch'],
      });
      expect(pm.isEagerToolAllowListActive()).toBe(false);
      for (const name of [
        'read_file',
        'edit',
        'write_file',
        'send_message',
        'update_goal',
      ]) {
        expect(await registration(name)).toBe('registered');
      }
    });

    it('session-granted allow rules never change registration (#10075)', async () => {
      pm = makePm({ eagerTools: ['ReadFile'] });
      expect(await registration('edit')).toBe('deferred');
      pm.addSessionAllowRule('Edit');
      // The grant auto-approves, but registration is a startup decision
      // driven solely by tools.eager.
      expect(await registration('edit')).toBe('deferred');
      expect(await enabled('edit')).toBe(true);
    });

    it('an absent eager list leaves the allowlist inactive', async () => {
      // Only `undefined` means "no restriction" — see the empty-array case
      // below for the deliberate asymmetry.
      pm = makePm({ permissionsAllow: [] });
      expect(pm.isEagerToolAllowListActive()).toBe(false);
      expect(await registration('send_message')).toBe('registered');
    });

    it('specifier entries still cover their tool', async () => {
      // The eager gate is tool-level, not invocation-level, so a stray
      // specifier is stripped rather than making the entry match nothing.
      pm = makePm({ eagerTools: ['Bash(npm test)'] });
      expect(await registration('run_shell_command')).toBe('registered');
    });

    it('meta-category entries cover their tool families', async () => {
      pm = makePm({ eagerTools: ['Read'] });
      for (const name of ['read_file', 'grep_search', 'glob']) {
        expect(await registration(name)).toBe('registered');
      }
      expect(await registration('write_file')).toBe('deferred');
    });

    it('display-name entries resolve through aliases', async () => {
      pm = makePm({ eagerTools: ['SendMessage', 'UpdateGoal'] });
      expect(await registration('send_message')).toBe('registered');
      expect(await registration('update_goal')).toBe('registered');
      expect(await registration('loop_wakeup')).toBe('deferred');
    });

    it('an explicitly empty list is active and defers everything', async () => {
      // `[]` is an active allowlist naming nothing (unlike `tools.core`, whose
      // empty list reads as unset): the gentler answer for constrained-decoding
      // backends, as the eager request carries almost no schemas while every
      // tool stays registered and reachable via ToolSearch.
      pm = makePm({ eagerTools: [] });
      expect(pm.isEagerToolAllowListActive()).toBe(true);
      for (const name of ['read_file', 'edit', 'send_message']) {
        expect(await registration(name)).toBe('deferred');
        expect(await enabled(name)).toBe(true);
      }
      // Exempt families still ride eagerly, so the session stays usable.
      expect(await registration('tool_search')).toBe('registered');
    });

    it('tolerates non-string entries instead of crashing initialize()', async () => {
      // Settings load does no element-type validation (the schema says only
      // `type: 'array'`): a stray number/null is skipped, not a crash.
      pm = new PermissionManager(
        makeConfig({
          eagerTools: [null, 42, 'ReadFile'] as unknown as string[],
        }),
      );
      expect(() => pm.initialize()).not.toThrow();
      expect(pm.isEagerToolAllowListActive()).toBe(true);
      expect(await registration('read_file')).toBe('registered');
      expect(await registration('send_message')).toBe('deferred');
    });

    it('tolerates Object.prototype-keyed entries without crashing (#10400)', async () => {
      // Object.prototype-named entries used to read the inherited value via
      // the plain-object alias table, a non-string toolName that crashed
      // initialize() with `rule.toolName.startsWith is not a function` (CLI
      // startup crash). Like any unknown name they must resolve to themselves,
      // match no registered tool and never abort initialization (#10400).
      pm = new PermissionManager(
        makeConfig({ eagerTools: ['constructor', ...PROTO_KEYS, 'ReadFile'] }),
      );
      expect(() => pm.initialize()).not.toThrow();
      expect(pm.isEagerToolAllowListActive()).toBe(true);
      // The valid entry works; the prototype keys disturb nothing else.
      expect(await registration('read_file')).toBe('registered');
      expect(await registration('send_message')).toBe('deferred');
      // The lookup itself must survive a prototype-keyed tool name too.
      await expect(registration('constructor')).resolves.toBeDefined();
    });

    it('malformed entries drop out but still leave the list active', async () => {
      // Deferring more than intended is recoverable (ToolSearch still
      // reaches every tool); silently ignoring a configured list would
      // resend exactly the schemas the user asked to keep out (#9827).
      pm = makePm({ eagerTools: ['', '   ', 'Bash(unbalanced'] });
      expect(pm.isEagerToolAllowListActive()).toBe(true);
      expect(await registration('send_message')).toBe('deferred');
      expect(await enabled('send_message')).toBe(true);
    });

    it('logs the entries it dropped so a typo is not silent', async () => {
      // A misspelt entry defers the whole toolset: recoverable, but it must
      // not be invisible (silent reshaping is what #10075 reported). Pin the
      // console channel: the debug log file is off in default runs, where
      // this warning matters most.
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      pm = makePm({ eagerTools: ['ReadFile', '', 'Bash(unbalanced'] });
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('tools.eager: ignoring 2 unusable entries'),
      );
      // The valid entry survives — dropping is per-entry, not all-or-nothing.
      expect(await registration('read_file')).toBe('registered');
      warnSpy.mockRestore();
    });

    it('stays quiet when every entry parses', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      pm = makePm({ eagerTools: ['ReadFile'] });
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('tools.eager'),
      );
      warnSpy.mockRestore();
    });

    it('deny rules still win over eager membership', async () => {
      pm = makePm({ eagerTools: ['ReadFile'], permissionsDeny: ['ReadFile'] });
      expect(await registration('read_file')).toBe('disabled');
      expect(await enabled('read_file')).toBe(false);
    });

    it('deny via display name removes the tool from the registry', async () => {
      pm = makePm({ eagerTools: ['ReadFile'], permissionsDeny: ['Edit'] });
      expect(await registration('edit')).toBe('disabled');
    });

    it('combines with the coreTools allowlist', async () => {
      // coreTools keeps its documented hard-disable; tools.eager only demotes,
      // so a tool coreTools excludes is disabled even if the eager list has it.
      pm = makePm({ eagerTools: ['ReadFile', 'Edit'], coreTools: ['Edit'] });
      expect(await registration('read_file')).toBe('disabled');
      expect(await registration('edit')).toBe('registered');
    });

    describe('exemptions stay eagerly registered', () => {
      const exempt: Array<[string, string]> = [
        ['MCP tools', 'mcp__markitdown__convert_to_markdown'],
        ['structured_output', 'structured_output'],
        ['plan-mode exit_plan_mode', 'exit_plan_mode'],
        ['plan-mode enter_plan_mode', 'enter_plan_mode'],
        ['plan-mode ask_user_question', 'ask_user_question'],
        ['task_stop', 'task_stop'],
        ['tool_search', 'tool_search'],
        // The bridge's other half, exempt since #10410 yet untested: deleting
        // that isExemptFromEagerAllowList arm left the suite green. Both halves
        // are alwaysLoad=true, so the arm guards not the declaration list but
        // the permission-deferred state other readers consult (speculation's
        // boundary check, the workflow-authoring skill's hidden-tool text).
        ['tool_call', 'tool_call'],
      ];

      it.each(exempt)('%s', async (_label, toolName) => {
        pm = makePm({ eagerTools: ['ReadFile'] });
        expect(await registration(toolName)).toBe('registered');
      });

      it('computer_use__* tools are exempt', async () => {
        // The generated cua-driver family has no alias, meta-category or
        // wildcard rule form (its wire names churn every version) and is all
        // shouldDefer=true, so its schemas never enter the eager request.
        pm = makePm({ eagerTools: ['ReadFile'] });
        expect(await registration('computer_use__screenshot')).toBe(
          'registered',
        );
      });

      it.each(exempt)(
        'a whole-tool deny rule still wins over the %s exemption',
        async (_label, toolName) => {
          pm = makePm({
            eagerTools: ['ReadFile'],
            permissionsDeny: [toolName],
          });
          expect(await registration(toolName)).toBe('disabled');
        },
      );
    });
  });

  describe('session rules', () => {
    beforeEach(() => {
      pm = makePm({});
    });

    it('addSessionAllowRule enables auto-approval for that pattern', async () => {
      // Use 'git commit' which is not readonly, so it resolves to 'ask' by default
      expect(await pm.evaluate(sh('git commit'))).toBe('ask');
      pm.addSessionAllowRule('Bash(git *)');
      expect(await pm.evaluate(sh('git commit'))).toBe('allow');
    });

    it('session deny rules override allow rules', async () => {
      pm.addSessionAllowRule('run_shell_command');
      pm.addSessionDenyRule('run_shell_command');
      expect(await pm.evaluate({ toolName: 'run_shell_command' })).toBe('deny');
    });

    it('a trust-gated allow rule is suspended while the folder is untrusted and restored with trust', async () => {
      // A project skill's `allowedTools` are repository-controlled: they
      // auto-approve only while the folder is trusted, re-read per decision,
      // so a mid-session revocation applies at the next call and a later
      // grant restores the rule (the second side of the gate on the way in).
      let trusted = true;
      pm = makePm({ isExplicitlyTrustedFolder: () => trusted });
      const call = sh('git commit');
      pm.addSessionAllowRule('Bash(git *)', { trustGated: true });
      pm.addSessionAllowRule('Bash(npm *)'); // the user's own grant
      expect(await pm.evaluate(call)).toBe('allow');

      trusted = false;
      expect(await pm.evaluate(call)).toBe('ask');
      expect(await pm.evaluate(sh('npm test'))).toBe('allow');
      // The effective-rules listing agrees with the decision.
      expect(pm.listRules().some((r) => r.rule.raw === 'Bash(git *)')).toBe(
        false,
      );

      trusted = true;
      expect(await pm.evaluate(call)).toBe('allow');
    });

    it('an ungated grant of the same raw rule outranks the repo grant — the dedup must not inherit the suspension', async () => {
      // A project skill grants `Bash(git *)` trust-gated, then a user-level
      // skill the same raw: the one deduped entry must carry the WIDER grant,
      // the user's, which no folder trust suspends. A gated re-arrival (skill
      // reload) stays a skip.
      let trusted = true;
      pm = makePm({ isExplicitlyTrustedFolder: () => trusted });
      const call = sh('git commit');
      pm.addSessionAllowRule('Bash(git *)', { trustGated: true });
      pm.addSessionAllowRule('Bash(git *)'); // the user-level skill's grant
      trusted = false;
      expect(await pm.evaluate(call)).toBe('allow');
      // Re-adding the gated rule (a reload cycle) neither duplicates nor
      // re-gates the entry the user now holds.
      pm.addSessionAllowRule('Bash(git *)', { trustGated: true });
      expect(await pm.evaluate(call)).toBe('allow');
      expect(sessionAllowRules(pm)).toHaveLength(1);
    });

    it('a trust-gated rule is withheld when the config reports no trust probe', async () => {
      pm.addSessionAllowRule('Bash(git *)', { trustGated: true });
      expect(await pm.evaluate(sh('git commit'))).toBe('ask');
    });

    it('clearSessionAllowRules drops live and AUTO-stashed session grants', async () => {
      pm.addSessionAllowRule('Bash(git *)');
      pm.stripDangerousRulesForAutoMode();
      pm.addSessionAllowRule('Bash(npm *)');
      expect(pm.getStrippedDangerousRules()?.session).toHaveLength(1);

      pm.clearSessionAllowRules();
      pm.restoreDangerousRules();

      expect(pm.getAllowRawStrings()).toEqual([]);
      expect(await pm.evaluate(sh('npm test'))).not.toBe('allow');
    });

    it('addSessionAllowRule deduplicates identical rules', () => {
      pm.addSessionAllowRule('Bash(git *)');
      pm.addSessionAllowRule('Bash(git *)');
      expect(sessionAllowRules(pm)).toHaveLength(1);
    });

    it('malformed session allow rule is silently ignored', async () => {
      pm.addSessionAllowRule('Bash(git commit');
      // 'git commit' is not readonly, so default is 'ask'.
      // The malformed rule must not act as catch-all allow.
      expect(await pm.evaluate(sh('git commit'))).toBe('ask');
    });

    it('malformed session deny rule is silently ignored', async () => {
      pm.addSessionDenyRule('Bash(rm -rf /)*');
      // Should NOT deny — the malformed rule must not act as catch-all
      expect(await pm.evaluate(sh('git status'))).not.toBe('deny');
    });

    it('tells the operator when a malformed deny rule is dropped', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        pm.addSessionDenyRule('Bash(rm -rf /)*');
        // A deny rule that protects nothing is the dangerous direction: the
        // operator's model says "blocked" while the runtime has no rule.
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]![0]).toContain('deny rule');
        expect(warn.mock.calls[0]![0]).toContain('Bash(rm -rf /)*');
      } finally {
        warn.mockRestore();
      }
    });

    it('tells the operator when a malformed ask rule is dropped', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        pm.addSessionAskRule('Bash(git commit');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]![0]).toContain('ask rule');
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('allowedTools via permissionsAllow', () => {
    it('allow rule auto-approves matching tools/commands', async () => {
      pm = makePm({ permissionsAllow: ['ReadFileTool', 'Bash(git *)'] });
      expect(await pm.evaluate({ toolName: 'read_file' })).toBe('allow');
      expect(await pm.evaluate(sh('git status'))).toBe('allow');
    });
  });

  describe('listRules', () => {
    it('returns all rules with type and scope', async () => {
      pm = makePm({
        permissionsAllow: ['ReadFileTool'],
        permissionsDeny: ['ShellTool'],
      });
      pm.addSessionAllowRule('Bash(git *)');

      const rules = pm.listRules();
      expect(rules.length).toBe(3);
      const sessionAllow = rules.find(
        (r) => r.scope === 'session' && r.type === 'allow',
      );
      expect(sessionAllow?.rule.toolName).toBe('run_shell_command');
    });

    it('excludes malformed rules from listing', async () => {
      pm = makePm({
        permissionsAllow: ['ReadFileTool'],
        permissionsDeny: ['Bash(rm -rf /)*'],
      });

      const rules = pm.listRules();
      expect(rules.length).toBe(1);
      expect(rules[0]!.rule.toolName).toBe('read_file');
    });
  });

  describe('hasMatchingAskRule', () => {
    const addThenCommit = sh('git add file && git commit -m "msg"');

    it('returns false when shell ask comes only from default permission fallback', async () => {
      pm = makePm({ permissionsAllow: ['Bash(git add *)'] });
      expect(pm.hasMatchingAskRule(addThenCommit)).toBe(false);
    });

    it('returns true when an explicit ask rule matches a shell sub-command', async () => {
      pm = makePm({ permissionsAsk: ['Bash(git commit *)'] });
      expect(pm.hasMatchingAskRule(addThenCommit)).toBe(true);
    });

    it('matches an ask rule through a symlinked path', () =>
      withTempRoot((root) => {
        const { link } = linkDir(root);
        pm = makePm({
          permissionsAsk: ['Edit(/protected/**)'],
          projectRoot: root,
          cwd: root,
        });
        const ctx = { toolName: 'edit', filePath: path.join(link, 'file.txt') };
        expect(pm.hasMatchingAskRule(ctx)).toBe(true);
      }));
  });
});

// ─── getRuleDisplayName ──────────────────────────────────────────────────────

describe('getRuleDisplayName', () => {
  it('maps read tools to "Read" meta-category', async () => {
    expect(getRuleDisplayName('read_file')).toBe('Read');
    expect(getRuleDisplayName('zoom_image')).toBe('Read');
    expect(getRuleDisplayName('grep_search')).toBe('Read');
    expect(getRuleDisplayName('glob')).toBe('Read');
    expect(getRuleDisplayName('list_directory')).toBe('Read');
  });

  it('maps edit tools to "Edit" meta-category', async () => {
    expect(getRuleDisplayName('edit')).toBe('Edit');
    expect(getRuleDisplayName('write_file')).toBe('Edit');
    expect(getRuleDisplayName('notebook_edit')).toBe('Edit');
  });

  it('maps shell to "Bash"', async () => {
    expect(getRuleDisplayName('run_shell_command')).toBe('Bash');
  });

  it('maps web_fetch to "WebFetch"', async () => {
    expect(getRuleDisplayName('web_fetch')).toBe('WebFetch');
  });

  it('maps agent to "Agent" and skill to "Skill"', async () => {
    expect(getRuleDisplayName('agent')).toBe('Agent');
    expect(getRuleDisplayName('skill')).toBe('Skill');
  });

  it('returns the canonical name for unknown tools (e.g. MCP)', async () => {
    expect(getRuleDisplayName('mcp__server__tool')).toBe('mcp__server__tool');
  });
});

// ─── buildPermissionRules ────────────────────────────────────────────────────

describe('buildPermissionRules', () => {
  const build = buildPermissionRules;

  describe('path-based tools (Read/Edit)', () => {
    // File-targeted tools: the path's dirname, plus a /** glob.
    it.each([
      ['Read', 'read_file', '/Users/alice/.secrets', 'Read(//Users/alice/**)'],
      [
        'Read',
        'zoom_image',
        '/Users/alice/chart.png',
        'Read(//Users/alice/**)',
      ],
      ['Edit', 'edit', '/external/file.ts', 'Edit(//external/**)'],
      ['Edit', 'write_file', '/tmp/output.txt', 'Edit(//tmp/**)'],
      ['Edit', 'notebook_edit', '/tmp/analysis.ipynb', 'Edit(//tmp/**)'],
    ])(
      'generates %s rule scoped to parent directory for %s',
      async (_category, toolName, filePath, rule) => {
        expect(build({ toolName, filePath })).toEqual([rule]);
      },
    );

    // Directory-targeted tools: the path as-is, plus a /** glob.
    it.each([
      ['grep_search', '/external/dir', 'Read(//external/dir/**)'],
      ['glob', '/tmp/data', 'Read(//tmp/data/**)'],
      ['list_directory', '/home/user/docs', 'Read(//home/user/docs/**)'],
    ])(
      'generates Read rule with directory as-is for %s',
      async (toolName, filePath, rule) => {
        expect(build({ toolName, filePath })).toEqual([rule]);
      },
    );

    it('falls back to bare display name when no filePath', async () => {
      expect(build({ toolName: 'read_file' })).toEqual(['Read']);
    });

    // A Windows dirPath carries no leading separator, so without the full `//`
    // prefix "Always Allow" persisted `Read(D:\proj\docs/**)` — a rule that
    // could never match again, re-prompting for the same directory (#17802).
    it.each([
      [
        'read_file',
        'D:/Workspace/proj/docs/guide.md',
        'Read(//D:/Workspace/proj/docs/**)',
      ],
      [
        'glob',
        'D:\\Workspace\\proj\\docs',
        'Read(//D:/Workspace/proj/docs/**)',
      ],
    ])(
      'writes a `//` rule for the Windows path %s',
      (toolName, filePath, rule) => {
        expect(build({ toolName, filePath })).toEqual([rule]);
      },
    );
  });

  describe('generated rules round-trip through parseRule and matchesRule', () => {
    it('Read rule for external file covers the containing directory', async () => {
      const rules = build({
        toolName: 'read_file',
        filePath: '/Users/alice/.secrets',
      });
      expect(rules).toHaveLength(1);
      expect(rules[0]).toBe('Read(//Users/alice/**)');

      const parsed = parseRule(rules[0]!);
      expect(parsed.toolName).toBe('read_file');
      expect(parsed.specifier).toBe('//Users/alice/**');
      expect(parsed.specifierKind).toBe('path');

      const reads = (filePath: string) =>
        matchesPath(parsed, 'read_file', filePath, {
          projectRoot: '/some/project',
          cwd: '/some/project',
        });
      // Matches the original file, other files in the same directory, and
      // nothing in a different directory.
      expect(reads('/Users/alice/.secrets')).toBe(true);
      expect(reads('/Users/alice/.other')).toBe(true);
      expect(reads('/Users/bob/.secrets')).toBe(false);
    });

    it('Read rule also matches other read-family tools on the same path', async () => {
      const rules = build({
        toolName: 'grep_search',
        filePath: '/external/dir',
      });
      const parsed = parseRule(rules[0]!);
      const matches = (toolName: string, filePath: string) =>
        matchesPath(parsed, toolName, filePath, {
          projectRoot: '/p',
          cwd: '/p',
        });
      // Matches grep_search inside the dir, and read_file (Read meta-category)
      expect(matches('grep_search', '/external/dir/file.txt')).toBe(true);
      expect(matches('read_file', '/external/dir/other.ts')).toBe(true);
    });
  });

  describe('domain-based tools', () => {
    it('generates WebFetch rule with domain specifier', async () => {
      expect(build({ toolName: 'web_fetch', domain: 'example.com' })).toEqual([
        'WebFetch(example.com)',
      ]);
    });

    it('falls back to bare display name when no domain', async () => {
      expect(build({ toolName: 'web_fetch' })).toEqual(['WebFetch']);
    });
  });

  describe('command-based tools', () => {
    it('generates Bash rule with command specifier', async () => {
      expect(build(sh('git status'))).toEqual(['Bash(git status)']);
    });

    it('falls back to bare display name when no command', async () => {
      expect(build({ toolName: 'run_shell_command' })).toEqual(['Bash']);
    });

    it('generates Monitor rule with command specifier', async () => {
      expect(build(mon('tail -f /var/log/app.log'))).toEqual([
        'Monitor(tail -f /var/log/app.log)',
      ]);
    });

    it('falls back to bare Monitor display name when no command', async () => {
      expect(build({ toolName: 'monitor' })).toEqual(['Monitor']);
    });
  });

  describe('literal-specifier tools', () => {
    it('generates Skill rule with specifier', async () => {
      expect(build({ toolName: 'skill', specifier: 'Explore' })).toEqual([
        'Skill(Explore)',
      ]);
    });

    it('generates Agent rule with specifier', async () => {
      expect(build({ toolName: 'agent', specifier: 'research' })).toEqual([
        'Agent(research)',
      ]);
    });

    it('falls back to bare display name when no specifier', async () => {
      expect(build({ toolName: 'skill' })).toEqual(['Skill']);
    });
  });

  describe('unknown / MCP tools', () => {
    it('uses the canonical name as display for MCP tools', async () => {
      const toolName = 'mcp__puppeteer__navigate';
      expect(build({ toolName })).toEqual([toolName]);
    });
  });

  describe('with toolParams (stable param serialization)', () => {
    const agentRules = (params: Record<string, unknown>, specifier?: string) =>
      build(agentCtx(params, specifier));

    it('serializes stable params (model, subagent_type) for Agent', async () => {
      const rules = agentRules(
        { subagent_type: 'coder', model: 'opus', prompt: 'Fix the bug' },
        'coder',
      );
      // prompt is not serialized (not in stableParamKeys); subagent_type is
      // skipped because it matches specifier
      expect(rules).toEqual(['Agent(coder,model:opus)']);
    });

    it('does not serialize volatile params like prompt or query', async () => {
      const rules = agentRules({
        model: 'sonnet',
        prompt: 'Some long prompt that should not be persisted',
      });
      expect(rules).toEqual(['Agent(model:sonnet)']);
      expect(rules[0]).not.toContain('prompt');
    });

    it('does not serialize sensitive params (no secret leakage)', async () => {
      const rules = agentRules({
        model: 'opus',
        api_key: 'sk-secret-123',
        token: 'bearer-xyz',
      });
      // api_key and token are not in stableParamKeys, so not serialized
      expect(rules).toEqual(['Agent(model:opus)']);
      expect(rules[0]).not.toContain('secret');
      expect(rules[0]).not.toContain('bearer');
    });

    it('generates bare MCP tool name without specifier or params', async () => {
      const rules = build({
        toolName: 'mcp__chrome__navigate',
        toolParams: { server_name: 'chrome', url: 'https://example.com' },
      });
      // MCP tools get bare name — specifier rejection in matchesRule
      // would make any specifier-carrying rule a dead entry
      expect(rules).toEqual(['mcp__chrome__navigate']);
    });

    it('round-trips Agent rule with stable params through parseRule', async () => {
      const rules = agentRules(
        { subagent_type: 'coder', model: 'opus' },
        'coder',
      );
      expect(rules).toEqual(['Agent(coder,model:opus)']);

      const parsed = parseRule(rules[0]!);
      expect(parsed.toolName).toBe('agent');
      expect(parsed.specifier).toBe('coder');
      expect(parsed.toolParamMatchers).toEqual([paramMatcher('model', 'opus')]);
    });

    it('handles number values in toolParams', async () => {
      const rules = agentRules({ model: 'opus', count: 42 });
      // count is not in stableParamKeys, so not serialized
      expect(rules).toEqual(['Agent(model:opus)']);
    });
  });
});

// ─── buildHumanReadableRuleLabel ─────────────────────────────────────────────

describe('buildHumanReadableRuleLabel', () => {
  const label = (...rules: string[]) => buildHumanReadableRuleLabel(rules);

  it('returns empty string for empty rules array', () => {
    expect(buildHumanReadableRuleLabel([])).toBe('');
  });

  it.each([
    ['Read', 'read files'],
    ['Bash', 'run commands'],
    ['Monitor', 'monitor commands'],
  ])('converts bare %s rule to "%s"', (rule, expected) => {
    expect(label(rule)).toBe(expected);
  });

  // Rows: display name and specifier kind (the title), then rule and label.
  it.each([
    [
      'Read',
      'absolute path',
      'Read(//Users/mochi/.qwen/**)',
      'read files in /Users/mochi/.qwen/',
    ],
    ['Read', 'relative path', 'Read(/src/**)', 'read files in /src/'],
    ['Edit', 'path', 'Edit(//tmp/**)', 'edit files in /tmp/'],
    ['Bash', 'command', 'Bash(git *)', "run 'git *' commands"],
    [
      'Monitor',
      'command',
      'Monitor(tail -f *)',
      "monitor 'tail -f *' commands",
    ],
    ['WebFetch', 'domain', 'WebFetch(github.com)', 'fetch from github.com'],
    ['Skill', 'literal', 'Skill(Explore)', 'use skill "Explore"'],
    ['Agent', 'literal', 'Agent(research)', 'use agent "research"'],
  ])('converts %s with %s specifier', (_name, _kind, rule, expected) => {
    expect(label(rule)).toBe(expected);
  });

  it('joins multiple rules with commas', () => {
    expect(label('Read(//Users/alice/**)', 'Bash(npm *)')).toBe(
      "read files in /Users/alice/, run 'npm *' commands",
    );
  });

  it('handles unknown display names gracefully', () => {
    expect(label('mcp__server__tool')).toBe('mcp__server__tool');
  });

  it('handles unknown display name with specifier', () => {
    expect(label('UnknownCategory(someValue)')).toBe(
      'unknowncategory "someValue"',
    );
  });

  it('cleans path with /* suffix', () => {
    expect(label('Read(//home/user/docs/*)')).toBe(
      'read files in /home/user/docs/',
    );
  });

  it.each<[string, PermissionCheckContext, string]>([
    [
      'file tool',
      { toolName: 'read_file', filePath: '/Users/alice/.secrets' },
      'read files in /Users/alice/',
    ],
    ['shell command', sh('git status'), "run 'git status' commands"],
    [
      'web fetch',
      { toolName: 'web_fetch', domain: 'example.com' },
      'fetch from example.com',
    ],
  ])('round-trips from buildPermissionRules for %s', (_kind, ctx, expected) => {
    const rules = buildPermissionRules(ctx);
    expect(buildHumanReadableRuleLabel(rules)).toBe(expected);
  });
});

describe('PermissionManager.removePersistentRule', () => {
  it.each(['allow', 'ask', 'deny'] as const)(
    'removes a persistent %s rule from subsequent permission decisions',
    async (type) => {
      const pm = makePm();
      pm.addPersistentRule('Agent(review)', type);
      pm.addPersistentRule('Agent(deploy)', type);
      expect(await pm.evaluate(agentCtx({}, 'review'))).toBe(type);

      expect(pm.removePersistentRule('Agent(review)', type)).toBe(true);
      expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('default');
      expect(await pm.evaluate(agentCtx({}, 'deploy'))).toBe(type);
      expect(pm.removePersistentRule('Agent(review)', type)).toBe(false);
      expect(await pm.evaluate(agentCtx({}, 'deploy'))).toBe(type);
    },
  );

  it('preserves other persistent rule types and matching session rules', async () => {
    const raw = 'Agent(review)';
    const pm = makePm({
      permissionsAllow: [raw],
      permissionsAsk: [raw],
      permissionsDeny: [raw],
    });
    pm.addSessionAllowRule(raw);
    expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('deny');

    expect(pm.removePersistentRule(raw, 'deny')).toBe(true);
    expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('ask');
    expect(pm.removePersistentRule(raw, 'ask')).toBe(true);
    expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('allow');
    expect(pm.removePersistentRule(raw, 'allow')).toBe(true);
    expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('allow');
    expect(pm.listRules()).toEqual([
      { rule: parseRule(raw), type: 'allow', scope: 'session' },
    ]);
  });

  it('leaves rules active when the raw string or rule type does not match', async () => {
    const pm = makePm({ permissionsAllow: ['Agent(review)'] });

    expect(pm.removePersistentRule('agent(review)', 'allow')).toBe(false);
    expect(pm.removePersistentRule('Agent(review)', 'deny')).toBe(false);
    expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('allow');
  });

  it('requires the exact stored raw, so a padded argument does not match', async () => {
    // Deliberate contract pin: `parseRule` stores the trimmed raw while this
    // method compares the caller's argument with `===`, so a padded argument
    // is a no-op even though `addPersistentRule` accepts it. Pinned here so
    // the asymmetry is a written-down choice rather than an accident.
    const pm = makePm({ permissionsAllow: ['Agent(review)'] });

    expect(pm.removePersistentRule(' Agent(review) ', 'allow')).toBe(false);
    expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('allow');

    expect(pm.removePersistentRule('Agent(review)', 'allow')).toBe(true);
    expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('default');
  });

  it('removes only the first of two identical raw rules', async () => {
    // Seeding through config bypasses `addPersistentRule`'s raw dedupe: cli
    // `config.ts` concatenates `permissions.allow` with the deprecated
    // `tools.allowed`, so one raw can arrive twice.
    const pm = makePm({
      permissionsAllow: ['Agent(review)', 'Agent(review)'],
    });
    expect(pm.listRules().filter((r) => r.type === 'allow')).toHaveLength(2);

    expect(pm.removePersistentRule('Agent(review)', 'allow')).toBe(true);
    // The surviving copy still auto-approves.
    expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('allow');
    expect(pm.listRules().filter((r) => r.type === 'allow')).toHaveLength(1);

    expect(pm.removePersistentRule('Agent(review)', 'allow')).toBe(true);
    expect(await pm.evaluate(agentCtx({}, 'review'))).toBe('default');
  });

  it('cannot reach a rule AUTO mode has stashed, until it is restored', async () => {
    // Deliberate contract pin: `initialize()` strips the wildcard into
    // `strippedAllowRules.persistent`, which this method does not scan, so it
    // reports false while the grant is still live after `restoreDangerousRules`.
    const pm = makePm({
      approvalMode: 'auto',
      permissionsAllow: ['Bash(python:*)'],
    });
    expect(
      pm.getStrippedDangerousRules()?.persistent.map((r) => r.raw),
    ).toEqual(['Bash(python:*)']);
    expect(await pm.evaluate(sh('python foo.py'))).toBe('ask');

    expect(pm.removePersistentRule('Bash(python:*)', 'allow')).toBe(false);
    expect(
      pm.getStrippedDangerousRules()?.persistent.map((r) => r.raw),
    ).toEqual(['Bash(python:*)']);

    pm.restoreDangerousRules();
    expect(await pm.evaluate(sh('python foo.py'))).toBe('allow');
  });
});

// ─── PermissionManager.findMatchingDenyRule ──────────────────────────────────

describe('PermissionManager.findMatchingDenyRule', () => {
  it('returns the raw deny rule string when context matches', () => {
    const pm = makePm({ permissionsDeny: ['Bash(rm *)'] });
    expect(pm.findMatchingDenyRule(sh('rm -rf /tmp/foo'))).toBe('Bash(rm *)');
  });

  it('returns undefined when no deny rule matches', () => {
    const pm = makePm({ permissionsDeny: ['Bash(rm *)'] });
    expect(pm.findMatchingDenyRule(sh('git status'))).toBeUndefined();
  });

  it('matches session deny rules', () => {
    const pm = makePm();
    pm.addSessionDenyRule('Read(//secret/**)');
    const ctx = { toolName: 'read_file', filePath: '/secret/key.pem' };
    expect(pm.findMatchingDenyRule(ctx)).toBe('Read(//secret/**)');
  });

  it('returns undefined for non-denied tool', () => {
    const pm = makePm({ permissionsDeny: ['ShellTool'] });
    expect(pm.findMatchingDenyRule({ toolName: 'read_file' })).toBeUndefined();
  });

  it('matches bare tool deny rule', () => {
    const pm = makePm({ permissionsDeny: ['ShellTool'] });
    // rule.raw preserves the original rule string as written in config
    expect(pm.findMatchingDenyRule(sh('echo hello'))).toBe('ShellTool');
  });

  it('matches a deny rule through a symlinked path', () =>
    withTempRoot((root) => {
      const { link } = linkDir(root);
      const pm = makePm({
        permissionsDeny: ['Edit(/protected/**)'],
        projectRoot: root,
        cwd: root,
      });
      const ctx = { toolName: 'edit', filePath: path.join(link, 'file.txt') };
      expect(pm.findMatchingDenyRule(ctx)).toBe('Edit(/protected/**)');
    }));

  it('cites the deny rule for a compound command segment', () => {
    const pm = makePm({ permissionsDeny: ['Bash(npm view *)'] });
    // evaluate() splits the compound command and denies on the `npm view`
    // segment, so findMatchingDenyRule must cite that same rule (issue #11405).
    expect(pm.findMatchingDenyRule(sh('cd /tmp && npm view foo'))).toBe(
      'Bash(npm view *)',
    );
  });

  it('cites the deny rule when a shell command is denied via a virtual file op', () => {
    const pm = makePm({ permissionsDeny: ['Read(//**/node_modules/**)'] });
    // A `cat` of a node_modules file is denied through the shell virtual-op
    // pass (Read rule), not a Bash rule. findMatchingDenyRule must cite it.
    const ctx = sh('cat /app/node_modules/lodash/index.js');
    expect(pm.findMatchingDenyRule(ctx)).toBe('Read(//**/node_modules/**)');
  });
});

// ─── AUTO mode dangerous-rule stash ────────────────────────────────────

describe('PermissionManager — strip/restore for AUTO mode', () => {
  it('strips Bash interpreter wildcards and stashes them', () => {
    const pm = makePm({
      permissionsAllow: ['Bash(python:*)', 'Bash(git status)'],
    });

    const stash = pm.stripDangerousRulesForAutoMode();
    expect(stash.persistent).toHaveLength(1);
    expect(stash.persistent[0].raw).toBe('Bash(python:*)');

    // The safe rule remains: git status still auto-allowed.
    return expect(pm.evaluate(sh('git status'))).resolves.toBe('allow');
  });

  it('strips bare tool-level Bash allow', async () => {
    const pm = makePm({ permissionsAllow: ['Bash'] });
    // Before strip: any Bash command is auto-allowed.
    expect(await pm.evaluate(sh('rm -rf /'))).toBe('allow');

    pm.stripDangerousRulesForAutoMode();

    // After strip: Bash falls through to default (which AST analysis turns
    // into ask for non-readonly commands).
    expect(await pm.evaluate(sh('rm -rf /'))).not.toBe('allow');
  });

  it('strips Agent / Skill any-allow rules', () => {
    const pm = makePm({
      permissionsAllow: ['Agent(coder)', 'Skill(pdf)', 'ReadFileTool'],
    });

    const stash = pm.stripDangerousRulesForAutoMode();
    expect(stash.persistent).toHaveLength(2);
    expect(stash.persistent.map((r) => r.toolName).sort()).toEqual(
      ['agent', 'skill'].sort(),
    );
    // Safe Read rule untouched.
    expect(pm.getAllowRawStrings()).toEqual(['ReadFileTool']);
  });

  it('is idempotent — second strip returns the same stash without re-removal', () => {
    const pm = makePm({ permissionsAllow: ['Bash(python:*)'] });

    const first = pm.stripDangerousRulesForAutoMode();
    const second = pm.stripDangerousRulesForAutoMode();
    expect(first).toBe(second);
    expect(pm.getAllowRawStrings()).toEqual([]);
  });

  it('restoreDangerousRules reattaches stripped rules to their original scope', async () => {
    const pm = makePm({ permissionsAllow: ['Bash(python:*)'] });

    pm.stripDangerousRulesForAutoMode();
    expect(pm.getAllowRawStrings()).toEqual([]);

    pm.restoreDangerousRules();
    expect(pm.getAllowRawStrings()).toEqual(['Bash(python:*)']);

    // And the rule works again: python anything is auto-allowed.
    expect(await pm.evaluate(sh('python foo.py'))).toBe('allow');
  });

  it('never strips deny rules — user intent for deny is honored', () => {
    const pm = makePm({
      permissionsDeny: ['Bash', 'Agent'],
      permissionsAllow: ['Bash(git log)'],
    });

    pm.stripDangerousRulesForAutoMode();
    // Bash deny still applies — no allow rule can override it after strip.
    return expect(pm.evaluate(sh('git log'))).resolves.toBe('deny');
  });

  it('auto-strips on initialize when approvalMode is "auto"', () => {
    const pm = makePm({
      permissionsAllow: ['Bash(python:*)'],
      approvalMode: 'auto',
    });
    expect(pm.getAllowRawStrings()).toEqual([]);
    expect(pm.getStrippedDangerousRules()?.persistent).toHaveLength(1);
  });

  it('does NOT auto-strip when approvalMode is the default', () => {
    const pm = makePm({ permissionsAllow: ['Bash(python:*)'] });
    expect(pm.getAllowRawStrings()).toEqual(['Bash(python:*)']);
    expect(pm.getStrippedDangerousRules()).toBeUndefined();
  });
});

// ─── Compound shell + cd + wrapper → virtual-op rule matching ───────────────
// Regression coverage for compound shell writes reaching protected paths
// through `cd` and shell wrappers.

describe('PermissionManager — compound shell write attribution', () => {
  /** A manager rooted at `/repo` (cwd and project root) with `rules`. */
  const repoPm = (rules: PmOpts) =>
    makePm({ ...rules, cwd: '/repo', projectRoot: '/repo' });
  const denySettings = {
    permissionsDeny: ['WriteFileTool(.qwen/settings.json)'],
  };
  const opsIn = (command: string) =>
    extractShellOperationsAcrossCommand(command, '/project');
  const writeTo = (filePath: string) => [
    { virtualTool: 'write_file', filePath },
  ];

  it('deny rule matches a write after `cd` into a subdir', async () => {
    const ctx = sh("cd .qwen && echo '{}' > settings.json", '/repo');
    expect(await repoPm(denySettings).evaluate(ctx)).toBe('deny');
  });

  // B1: a `|` inside the redirect operator is a filename character. Before the
  // syntax mask included `|`, `>"|/../".qwen/settings.json` was read as the `>|`
  // clobber and the reported target lost its leading `|`, so `|/../X`
  // normalised to `X` and this deny never matched while the same write was
  // denied on base.
  it('deny rule matches a write hidden behind a quoted clobber operator', async () => {
    const ctx = sh('echo \'{}\' >"|/../".qwen/settings.json', '/repo');
    expect(await repoPm(denySettings).evaluate(ctx)).toBe('deny');
  });

  // The same filename rule with the other spellings: a single-quoted or escaped
  // `|`, and a quoted word ending in `>` running straight into the redirect
  // (`'>'>"|/../"…`), where the operator match must use the masked spelling so
  // a literal `|` cannot be read as the clobber.
  it.each<[title: string, command: string]>([
    ['single-quoted', "echo '{}' >'|/../'.qwen/settings.json"],
    ['escaped', "echo '{}' >\\|/../.qwen/settings.json"],
    ['quoted word before', "echo '{}' '>'>\"|/../\".qwen/settings.json"],
  ])(
    'a %s pipe is not a clobber: the protected write is denied',
    async (_title, command) => {
      const pm = repoPm({ permissionsAllow: ['Bash(*)'], ...denySettings });
      expect(await pm.evaluate(sh(command, '/repo'))).toBe('deny');
    },
  );

  it('deny rule matches a redirect on the `cd` segment itself', async () => {
    const ctx = sh('cd .qwen > .qwen/settings.json', '/repo');
    expect(await repoPm(denySettings).evaluate(ctx)).toBe('deny');
  });

  it('deny rule matches a write through a `bash -lc` wrapper after `cd`', async () => {
    const ctx = sh("cd .qwen && bash -lc 'echo {} > settings.json'", '/repo');
    expect(await repoPm(denySettings).evaluate(ctx)).toBe('deny');
  });

  it('ask rule matches a write through nested shell wrappers', async () => {
    const pm = repoPm({ permissionsAsk: ['WriteFileTool(.mcp.json)'] });
    const ctx = sh('bash -lc "sh -c \'echo hi > .mcp.json\'"', '/repo');
    expect(await pm.evaluate(ctx)).toBe('ask');
  });

  it('allow rule on the same shell command does NOT downgrade a virtual-op deny', async () => {
    // The Bash allow rule covers the literal command, but the cross-command
    // virtual-op pass surfaces the write target, whose deny rule escalates
    // the verdict: allow + virtual-op deny → deny ("deny > ask > allow").
    const pm = repoPm({ permissionsAllow: ['Bash(*)'], ...denySettings });
    const ctx = sh("cd .qwen && bash -lc 'echo {} > settings.json'", '/repo');
    expect(await pm.evaluate(ctx)).toBe('deny');
  });

  // #15600: `>&file` writes `file`, so it must hit that file's deny rule, while
  // fd duplication (`2>&1`, `>&2`) writes nothing and must not be denied.
  it.each<[command: string, expected: 'allow' | 'deny']>([
    ['printf TXT > protected.txt', 'deny'],
    ['printf TXT &>protected.txt', 'deny'],
    ['printf TXT >&protected.txt', 'deny'],
    ['printf TXT 1>&protected.txt', 'deny'],
    ['df -hT / 2>&1', 'allow'],
    ['df -hT / >&2', 'allow'],
    ['printf TXT > other.txt', 'allow'],
    // `>|` is the clobber override: the same write as `>`. The `|` used to
    // split it into two segments, neither of which carried the write, so
    // `Bash(*)` allowed a protected-path write with no rule seeing it.
    ['printf TXT >| protected.txt', 'deny'],
    ['printf TXT >|protected.txt', 'deny'],
    ['printf TXT 1>| protected.txt', 'deny'],
    ['printf TXT 2>|protected.txt', 'deny'],
    ['printf TXT >| other.txt', 'allow'],
    ['printf "TXT >| protected.txt"', 'allow'],
    // A quoted or escaped `|` ends the word, so the `>` glued to it is a real
    // redirect. bash writes the file, and the analysis has to report the same
    // write or the deny below never fires.
    ['echo hi "|">protected.txt', 'deny'],
    ["echo hi '|'>protected.txt", 'deny'],
    ['echo hi \\|>protected.txt', 'deny'],
    ['echo hi "|" >protected.txt', 'deny'],
    ['echo hi >"|"', 'allow'],
  ])('Bash(*) allow + file deny: %s → %s', async (command, expected) => {
    const pm = repoPm({
      permissionsAllow: ['Bash(*)'],
      permissionsDeny: ['WriteFileTool(protected.txt)'],
    });
    expect(await pm.evaluate(sh(command, '/repo'))).toBe(expected);
  });

  // A quoted or escaped `&` is part of the file name (`>"&1"` writes `&1`),
  // so it must stay a write that the deny rule sees.
  it.each<[command: string, deny: string, expected: 'allow' | 'deny']>([
    ['printf TXT >"&1"', 'Edit', 'deny'],
    ["printf TXT >'&1'", 'Edit', 'deny'],
    ['printf TXT >\\&1', 'Edit', 'deny'],
    ['printf TXT 2>"&1"', 'Edit', 'deny'],
    ['printf TXT >"&"', 'Edit', 'deny'],
    ['df -hT / 2>&1', 'Edit', 'allow'],
    ['printf TXT >"&protected.txt"', 'WriteFileTool(&protected.txt)', 'deny'],
    ['printf TXT >\\&protected.txt', 'WriteFileTool(&protected.txt)', 'deny'],
    ['printf TXT >&protected.txt', 'WriteFileTool(&protected.txt)', 'allow'],
    // A quoted `-` after `>&` is a file name; an unquoted one closes the
    // descriptor and the rest of the word is an argument (`rm` removes it).
    ['printf TXT >&"-x"', 'Edit', 'deny'],
    ['printf TXT >&\\-x', 'Edit', 'deny'],
    ['printf TXT >&-x', 'Edit', 'deny'],
    ['rm >&-notes.txt', 'Edit', 'deny'],
    ['rm >&-notes.txt', 'Edit(notes.txt)', 'deny'],
    ['rm 2>&-notes.txt', 'Edit(notes.txt)', 'deny'],
    ['cat <&-notes.txt', 'Read', 'deny'],
    ['cat <&-notes.txt', 'Read(notes.txt)', 'deny'],
    // The command decides what the rest of the word is, so the whole word
    // stays a file operation: these stay denied under a bare deny.
    ['tee >&-2', 'Edit', 'deny'],
    ['tee >&-$HOME/.bashrc', 'Edit', 'deny'],
    ['cat <&-2', 'Read', 'deny'],
    ['my-tool >&-notes.txt', 'Edit', 'deny'],
    ['rm -- >&--x', 'Edit', 'deny'],
    ['df -hT / >&/dev/null', 'Edit', 'allow'],
    // A chain of closes: the last word is still an argument.
    ['rm >&->&-notes.txt', 'Edit(notes.txt)', 'deny'],
    ['rm >&->&-notes.txt', 'Edit', 'deny'],
    // A quoted or escaped `)` is part of the file name.
    ['printf TXT >"notes)"', 'WriteFileTool(notes))', 'deny'],
    ['printf TXT >notes\\)', 'WriteFileTool(notes))', 'deny'],
    ['printf TXT >&"y)"', 'WriteFileTool(y))', 'deny'],
  ])(
    'Bash(*) allow, %s with %s denied → %s',
    async (command, deny, expected) => {
      const pm = repoPm({
        permissionsAllow: ['Bash(*)'],
        permissionsDeny: [deny],
      });
      expect(await pm.evaluate(sh(command, '/repo'))).toBe(expected);
    },
  );

  // A long chain of closes in one word must still get a verdict, not a
  // stack overflow out of the permission check.
  it('Bash(*) allow, a long >&- chain with Edit(notes.txt) denied → deny', async () => {
    const pm = repoPm({
      permissionsAllow: ['Bash(*)'],
      permissionsDeny: ['Edit(notes.txt)'],
    });
    const command = `rm ${'>&-'.repeat(20000)}notes.txt`;
    expect(await pm.evaluate(sh(command, '/repo'))).toBe('deny');
  });

  // #11865: a redirect target of non-separator characters (one NBSP here) is a
  // real filename to bash and must survive into the virtual op; deleting it
  // with `String.prototype.trim` dropped the write from a `deny` verdict.
  it('attributes a write whose whole target is an invisible character', () => {
    expect(opsIn('echo x >\r& echo y')).toEqual(writeTo('/project/\r'));
    expect(opsIn('echo x >\u00a0& echo y')).toEqual(writeTo('/project/\u00a0'));
  });

  it('does not invent a read op when an invisible target is followed by a word', () => {
    // `cat >\u00a0` takes no argument, so a deleted target left the bare `>`
    // in the positional args and `looksLikePath('>')` turned the real write
    // into a spurious `read_file '/project/>'`.
    expect(opsIn('cat >\u00a0& echo hi')).toEqual(writeTo('/project/\u00a0'));
  });

  // Same defect on the `\n` spelling: the CR of a CRLF pair is dropped with the
  // line ending, but a CR that *is* the whole redirect target took the write
  // with it and left the bare `>` for `looksLikePath('>')` to invent a
  // `read_file` of the matchable `/project/>`, firing `Read(//project/**)`.
  it('attributes a CR redirect target across a newline instead of inventing a read', () => {
    expect(opsIn('echo x >\r\necho y')).toEqual(writeTo('/project/\r'));
    expect(opsIn('cat >\r\necho hi')).toEqual(writeTo('/project/\r'));
  });

  // The verdict, not the op: bash keeps each target character in the word, so
  // the write lands in the denied tree; the `\r` rows were `allow` until the
  // path matcher stopped handing line terminators to picomatch (#11865).
  it.each([
    ['\\r (whole target)', 'echo x >\r& echo y'],
    ['\\r (visible prefix)', 'echo x >out\r& echo y'],
    ['\\v', 'echo x >\v& echo y'],
    ['\\f', 'echo x >\f& echo y'],
    ['\\u00a0', 'echo x >\u00a0& echo y'],
  ])(
    'denies an invisible write inside a denied directory: %s',
    async (_label, command) => {
      const pm = makePm({
        permissionsAllow: ['Bash(echo *)'],
        permissionsDeny: ['Edit(//project/**)', 'Write(//project/**)'],
      });
      expect(await pm.evaluate(sh(command, '/project'))).toBe('deny');
    },
  );

  it('ordinary writes after `cd` into project subdirs stay unmatched by self-mod rules', () => {
    const ctx = sh("cd src && bash -lc 'echo ok > generated.txt'", '/repo');
    expect(repoPm(denySettings).hasRelevantRules(ctx)).toBe(false);
  });

  it('does not treat canonical-only allow matches as relevant', () =>
    withTempRoot((root) => {
      const { link } = linkDir(root, { 'file.txt': 'allowed' }, 'allowed');
      const file = path.join(link, 'file.txt');
      const pm = makePm({
        permissionsAllow: ['Edit(/allowed/**)'],
        cwd: root,
        projectRoot: root,
      });
      const edit = { toolName: 'edit', filePath: file };
      expect(pm.hasRelevantRules(edit)).toBe(false);
      const write = sh(`echo allowed > ${file}`, root);
      expect(pm.hasRelevantRules(write)).toBe(false);
    }));

  it('hasRelevantRules sees protected writes after sibling shell-wrapper segments', () => {
    const command = "bash -lc 'echo ok' && echo hi > .qwen/settings.json";
    const ctx = sh(command, '/repo');
    expect(repoPm(denySettings).hasRelevantRules(ctx)).toBe(true);
  });

  it('hasRelevantRules sees protected writes after `cd` before compound recursion', () => {
    const pm = repoPm({ permissionsDeny: ['Write(.qwen/settings.json)'] });
    const ctx = sh("cd .qwen && bash -lc 'echo {} > settings.json'", '/repo');
    expect(pm.hasRelevantRules(ctx)).toBe(true);
  });

  it('hasMatchingAskRule sees writes after `cd` into a subdir', () => {
    const pm = repoPm({
      permissionsAsk: ['WriteFileTool(.qwen/settings.json)'],
    });
    const ctx = sh("cd .qwen && bash -lc 'echo {} > settings.json'", '/repo');
    expect(pm.hasMatchingAskRule(ctx)).toBe(true);
  });

  it('escalates dynamic-cd writes when path-specific deny rules may apply', async () => {
    const pm = repoPm({ permissionsAllow: ['Bash(*)'], ...denySettings });
    const ctx = sh('cd "$TARGET" && echo hi > ../settings.json', '/repo');
    expect(pm.hasRelevantRules(ctx)).toBe(true);
    expect(await pm.evaluate(ctx)).toBe('ask');
  });

  it('preserves wildcard deny rules for dynamic-cd writes', async () => {
    const pm = repoPm({
      permissionsAllow: ['Bash(*)'],
      permissionsDeny: ['WriteFileTool(*)'],
    });
    const ctx = sh('cd "$TARGET" && echo hi > settings.json', '/repo');
    expect(await pm.evaluate(ctx)).toBe('deny');
  });
});

// ─── PermissionManager integration tests with toolParams ─────────────────────

describe('PermissionManager — toolParams end-to-end', () => {
  it('evaluate respects allow rule with param matcher', async () => {
    const pm = makePm({ permissionsAllow: ['Agent(coder,model:opus)'] });
    const ctx = agentCtx({ subagent_type: 'coder', model: 'opus' }, 'coder');
    expect(await pm.evaluate(ctx)).toBe('allow');
  });

  it('evaluate denies when param matcher does not match', async () => {
    const pm = makePm({ permissionsAllow: ['Agent(coder,model:opus)'] });
    const ctx = agentCtx({ subagent_type: 'coder', model: 'sonnet' }, 'coder');
    expect(await pm.evaluate(ctx)).not.toBe('allow');
  });

  it('findMatchingDenyRule matches deny rule with param matcher', () => {
    const pm = makePm({ permissionsDeny: ['Agent(model:restricted)'] });
    const ctx = agentCtx({ model: 'restricted' });
    expect(pm.findMatchingDenyRule(ctx)).toBe('Agent(model:restricted)');
  });

  it('findMatchingDenyRule returns undefined when param does not match', () => {
    const pm = makePm({ permissionsDeny: ['Agent(model:restricted)'] });
    const ctx = agentCtx({ model: 'opus' });
    expect(pm.findMatchingDenyRule(ctx)).toBeUndefined();
  });

  it('hasRelevantRules returns true when param matcher rule exists', () => {
    const pm = makePm({ permissionsAsk: ['Agent(model:opus)'] });
    expect(pm.hasRelevantRules(agentCtx({ model: 'opus' }))).toBe(true);
  });

  it('hasMatchingAskRule returns true when param matcher ask rule matches', () => {
    const pm = makePm({ permissionsAsk: ['Agent(model:opus)'] });
    expect(pm.hasMatchingAskRule(agentCtx({ model: 'opus' }))).toBe(true);
  });

  it('case-insensitive param matching: deny rule blocks different casing', async () => {
    const pm = makePm({ permissionsDeny: ['Agent(model:Sonnet)'] });
    expect(await pm.evaluate(agentCtx({ model: 'sonnet' }))).toBe('deny');
  });
});

// ─── evaluateParamMatchers type guard tests ──────────────────────────────────

describe('matchesRule — param matcher type guards', () => {
  it.each([
    ['rejects boolean param values', 'model:*', { model: true }, false],
    ['rejects null param values', 'model:*', { model: null }, false],
    ['rejects undefined param values', 'model:*', { model: undefined }, false],
    [
      'rejects object param values',
      'model:*',
      { model: { nested: 'opus' } },
      false,
    ],
    [
      'accepts number param values via coercion',
      'count:42',
      { count: 42 },
      true,
    ],
  ])('%s', (_title, matcher, toolParams, expected) => {
    expect(matchesAgent(parseRule(`Agent(${matcher})`), toolParams)).toBe(
      expected,
    );
  });
});
