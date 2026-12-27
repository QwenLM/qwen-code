/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { expect, it } from 'vitest';
import * as metaKeys from '../../packages/acp-protocol/src/child/meta-keys.js';
import * as methods from '../../packages/acp-protocol/src/child/methods.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const PREFIX =
  '(craft|_qwencode|qwen/(control|notify|permissions|providers|session|settings|skills|status))/';
const METHOD_NAME = new RegExp(`^${PREFIX}(.*[^/])$`);

// Copies that have to stay: the channel and live packages are published and
// cannot depend on this private package, the old core does not depend on it,
// and the VS Code extension talks to the child itself.
const COPIES = {
  'packages/channels/base/src/AcpBridge.ts': [
    'craft/drainMidTurnQueue',
    'qwen/control/session/close',
  ],
  'packages/channels/base/src/ChannelAgentBridge.ts': [
    'qwen/control/session/btw',
  ],
  'packages/channels/base/src/ChannelLoopTools.ts': [
    'qwen/control/client_mcp/message',
    'qwen/control/session/mcp/runtime-add',
    'qwen/control/session/mcp/runtime-remove',
  ],
  'packages/core/src/agents/session-agents/contract.ts': [
    'qwen/control/session/external_record',
  ],
  'packages/qwen-live/src/adaptor/acp-adaptor.ts': [
    'craft/drainMidTurnQueue',
    'qwen/control/live/speak-to-user',
    'qwen/control/session/live-conversation',
  ],
  'packages/vscode-ide-companion/src/services/acpConnection.ts': [
    '_qwencode/end_turn',
  ],
};

// Names the daemon never sends or no longer needs. They are not part of the
// contract; see "The 29 names outside the contract" in
// docs/design/2026-12-24-acp-protocol-package.md.
const OUTSIDE_THE_CONTRACT = {
  'packages/cli/src/acp-integration/acpAgent.ts': [
    'qwen/permissions/getSettings',
    'qwen/providers/connect',
    'qwen/providers/list',
    'qwen/session/recordTextElements',
    'qwen/settings/getCore',
    'qwen/settings/getMemory',
    'qwen/settings/getMemoryPaths',
    'qwen/settings/getPath',
    'qwen/settings/removeHook',
    'qwen/settings/removeMcpServer',
    'qwen/settings/setCoreValue',
    'qwen/settings/setExtensionSetting',
    'qwen/settings/setHook',
    'qwen/settings/setMcpServer',
    'qwen/settings/setMemory',
    'qwen/skills/delete',
    'qwen/skills/install',
    'qwen/skills/setEnabled',
  ],
  'packages/cli/src/acp-integration/sandbox-guards.ts': [
    'qwen/settings/getCore',
  ],
  'packages/cli/src/acp-integration/ssh-workspace-guards.ts': [
    'qwen/settings/getCore',
  ],
  'packages/qwen/src/acp/ext/workspace-mcp-control.ts': [
    'qwen/control/workspace/mcp/manage:approve',
  ],
  'packages/vscode-ide-companion/src/services/acpConnection.ts': [
    '_qwencode/slash_command',
  ],
};

function methodNamesIn(file, text) {
  const names = new Set();
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) && METHOD_NAME.test(node.text)) {
      names.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest));
  return [...names].sort();
}

// Every production file that `git grep` matches, with what `find` sees in it.
function scan(grepArgs, paths, find) {
  const files = execFileSync(
    'git',
    ['grep', '-l', ...grepArgs, '--', ...paths],
    { cwd: root, encoding: 'utf8' },
  )
    .split('\n')
    .filter(
      (file) =>
        /\.[cm]?[jt]sx?$/.test(file) &&
        !file.startsWith('packages/acp-protocol/src/') &&
        !/\.(test|spec)\.|\/(__tests__|test|test-fixtures|e2e)\//.test(file),
    );
  return Object.fromEntries(
    files
      .map((file) => [file, find(file, readFileSync(join(root, file), 'utf8'))])
      .filter(([, names]) => names.length > 0),
  );
}

// The private `_meta` keys. Those without the prefix are also ordinary field
// names, which a scan cannot tell apart.
const META_KEYS = Object.values(metaKeys)
  .flatMap((value) =>
    typeof value === 'string' ? [value] : Object.values(value),
  )
  .filter((key) => key.startsWith('qwen'));

function metaKeysIn(file, text) {
  const keys = new Set();
  const visit = (node) => {
    const name = ts.isStringLiteralLike(node)
      ? node
      : ts.isPropertyAccessExpression(node) ||
          ts.isPropertyAssignment(node) ||
          ts.isPropertySignature(node) ||
          ts.isShorthandPropertyAssignment(node)
        ? node.name
        : undefined;
    if (name && META_KEYS.includes(name.text)) keys.add(name.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest));
  return [...keys].sort();
}

it('spells a private method name only in the protocol package', () => {
  const expected = {};
  for (const list of [COPIES, OUTSIDE_THE_CONTRACT]) {
    for (const [file, names] of Object.entries(list)) {
      expected[file] = [...(expected[file] ?? []), ...names].sort();
    }
  }
  // An extra name here belongs in packages/acp-protocol/src/child/methods.ts.
  expect(scan(['-E', `['"\`]${PREFIX}`], ['packages'], methodNamesIn)).toEqual(
    expected,
  );
});

it('keeps the copies equal to the protocol and the other names out of it', () => {
  const defined = Object.values(methods).flatMap((value) =>
    typeof value === 'string' ? [value] : Object.values(value),
  );
  expect(defined).toEqual(expect.arrayContaining(Object.values(COPIES).flat()));
  expect(
    Object.values(OUTSIDE_THE_CONTRACT)
      .flat()
      .filter((name) => defined.includes(name)),
  ).toEqual([]);
});

it('sees every kind of string literal and skips comments and prefixes', () => {
  expect(
    methodNamesIn(
      'probe.ts',
      `// 'craft/inComment'
      call('craft/single'); call("_qwencode/double"); call(\`qwen/notify/a/b\`);
      type A = 'qwen/control/type'; const o = { 'qwen/status/key': 1 };
      m.startsWith('qwen/control/session/'); model('qwen/qwen3-coder');`,
    ),
  ).toEqual([
    '_qwencode/double',
    'craft/single',
    'qwen/control/type',
    'qwen/notify/a/b',
    'qwen/status/key',
  ]);
});

it('spells no private meta key in the daemon or its child', () => {
  // A key found here comes from packages/acp-protocol/src/child/meta-keys.ts.
  expect(
    scan(
      ['-F', ...META_KEYS.flatMap((key) => ['-e', key])],
      ['packages/acp-bridge/src', 'packages/cli/src', 'packages/serve/src'],
      metaKeysIn,
    ),
  ).toEqual({});
});

it('sees a meta key as a literal and as a property name', () => {
  expect(
    metaKeysIn(
      'probe.ts',
      `// 'qwen.daemon.retry'
      meta['qwen.branchPoint']; const a = { qwenTranscript: 1 };
      meta.qwenQuestions; interface B { qwenModelSwitch?: string }
      const qwenStagedWrite = 1; call('qwen.daemon.retryLater');`,
    ),
  ).toEqual([
    'qwen.branchPoint',
    'qwenModelSwitch',
    'qwenQuestions',
    'qwenTranscript',
  ]);
});
