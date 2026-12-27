/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type Parser from 'web-tree-sitter';
import {
  commandRunsGhPrCreate,
  upsertSessionPrs,
} from '../services/session-pr-service.js';
import type { SessionService } from '../services/sessionService.js';
import { createDebugLogger } from '../utils/debugLogger.js';
import {
  fetchCurrentBranchPullRequest,
  fetchPullRequestsForHead,
  matchesPrHeadSpec,
  repoKeyFromWebUrl,
  type AttributionRepoKeys,
  type BranchPullRequestSnapshot,
  type HeadPullRequestsSnapshot,
} from '../utils/github-prs.js';
import { parseShellCommand } from '../utils/shellAstParser.js';

const debugLogger = createDebugLogger('SHELL');

type ShellSyntaxNode = Parser.SyntaxNode;

const GH_PR_CREATE_FAST_RE =
  /\bgh(?:\.exe|\.cmd|\.bat)?\s+pr\s+(?:create|new)\b/;

/** Synchronous fast-path check so ordinary commands avoid any async tick. */
export function mayRunGhPrCreate(command: string): boolean {
  return GH_PR_CREATE_FAST_RE.test(command);
}

/**
 * `gh pr create` flags (other than `--head`/`-H` and `--repo`/`-R`) whose
 * next argument is a value, so a value like `--title "-Hfoo"` is never
 * misread as a `--head` or `--repo` flag.
 */
const GH_PR_CREATE_VALUE_FLAGS = new Set([
  '--title',
  '-t',
  '--body',
  '-b',
  '--body-file',
  '-F',
  '--base',
  '-B',
  '--assignee',
  '-a',
  '--label',
  '-l',
  '--milestone',
  '-m',
  '--project',
  '-p',
  '--reviewer',
  '-r',
  '--template',
  '-T',
  '--recover',
]);

/**
 * Explicit attribution target of one `gh pr create` invocation in a shell
 * command. `*Unresolved` records a flag whose value carried an expansion and
 * could not be statically decoded (fail closed).
 */
export interface GhPrCreateInvocation {
  head?: string;
  headUnresolved?: boolean;
  repo?: string;
  repoUnresolved?: boolean;
}

/** Key of a pre-run head snapshot: repo + raw `--head` value. */
function ghPrCreateHeadKey(head: string, repo?: string): string {
  return `${repo ?? ''}\u0000${head}`;
}

/**
 * Whether the command output carries `url` as a complete PR URL (`.../pull/12`
 * must not match inside `.../pull/123`). Checking the URL boundary keeps a
 * different PR's longer URL in the output from vouching for a shorter id.
 */
function outputContainsCreatedPrUrl(output: string, url: string): boolean {
  let from = 0;
  for (;;) {
    const index = output.indexOf(url, from);
    if (index === -1) return false;
    if (!/[0-9]/.test(output.charAt(index + url.length))) return true;
    from = index + 1;
  }
}

function programBasename(token: string): string {
  const slash = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return slash === -1 ? token : token.slice(slash + 1);
}

function decodeLiteralShellValue(
  node: ShellSyntaxNode | undefined,
): string | undefined {
  if (!node) return undefined;
  if (node.type === 'word') {
    const text = node.text;
    if (!text.includes('\\')) return text;
    let decoded = '';
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\\') {
        i++;
        if (i >= text.length) return undefined;
        decoded += text[i];
      } else {
        decoded += text[i];
      }
    }
    return decoded;
  }
  if (node.type === 'raw_string') return node.text.slice(1, -1);
  if (node.type === 'ansi_c_string') {
    const inner = node.text.slice(2, -1);
    return inner.includes('\\') ? undefined : inner;
  }
  if (node.type === 'string') {
    if (node.namedChildren.some((c) => c.type !== 'string_content')) {
      return undefined;
    }
    return node.namedChildren.map((c) => c.text).join('');
  }
  if (node.type === 'concatenation') {
    const parts = node.namedChildren.map(decodeLiteralShellValue);
    if (parts.some((p) => p === undefined)) return undefined;
    return parts.join('');
  }
  return undefined;
}

function buildCreateCandidateText(node: ShellSyntaxNode): string {
  const parts: string[] = [];
  for (const child of node.namedChildren) {
    if (child.type === 'command_name') {
      parts.push(/[;&|`$\n'"]|\s/.test(child.text) ? 'X' : child.text);
      continue;
    }
    if (child.type === 'variable_assignment') {
      const name = child.namedChildren.find((c) => c.type === 'variable_name');
      parts.push(name ? `${name.text}=X` : 'X');
      continue;
    }
    parts.push(/[;&|`$\n]/.test(child.text) ? 'X' : child.text);
  }
  return parts.join(' ');
}

function collectInvokedFunctionNames(node: ShellSyntaxNode): Set<string> {
  const callsBy = new Map<string, Set<string>>();
  const stack: Array<{ n: ShellSyntaxNode; enclosing: string }> = [
    { n: node, enclosing: '' },
  ];
  while (stack.length > 0) {
    const { n, enclosing } = stack.pop()!;
    if (n.type === 'function_definition') {
      const name = n.childForFieldName('name')?.text ?? '';
      for (const c of n.namedChildren) stack.push({ n: c, enclosing: name });
      continue;
    }
    if (n.type === 'command') {
      const nameNode = n.childForFieldName('name');
      const valueNode = nameNode?.namedChildren[0] ?? nameNode;
      const decoded = decodeLiteralShellValue(valueNode ?? undefined);
      if (decoded !== undefined) {
        const program = programBasename(decoded);
        let calls = callsBy.get(enclosing);
        if (!calls) {
          calls = new Set();
          callsBy.set(enclosing, calls);
        }
        calls.add(program);
      }
    }
    for (const c of n.namedChildren) stack.push({ n: c, enclosing });
  }
  const invoked = new Set<string>();
  const queue: string[] = [...(callsBy.get('') ?? [])];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (invoked.has(name)) continue;
    invoked.add(name);
    for (const called of callsBy.get(name) ?? []) queue.push(called);
  }
  return invoked;
}

function findGhCreateArgsStart(args: readonly ShellSyntaxNode[]): number {
  for (let i = 0; i + 1 < args.length; i++) {
    const cur = decodeLiteralShellValue(args[i]);
    const next = decodeLiteralShellValue(args[i + 1]);
    if (cur === 'pr' && (next === 'create' || next === 'new')) {
      return i + 2;
    }
  }
  return 0;
}

function readNamedFlag(
  args: readonly ShellSyntaxNode[],
  index: number,
  longName: string,
  shortName: string,
): { matched: boolean; value: string | undefined; nextIndex: number } {
  const child = args[index]!;
  const raw = child.text;
  if (raw === longName || raw === shortName) {
    const next = args[index + 1];
    return {
      matched: true,
      value: next === undefined ? undefined : decodeLiteralShellValue(next),
      nextIndex: index + 1,
    };
  }
  const decoded = decodeLiteralShellValue(child);
  if (raw.startsWith(`${longName}=`)) {
    return {
      matched: true,
      value: decoded?.slice(longName.length + 1),
      nextIndex: index,
    };
  }
  if (raw.startsWith(`${shortName}=`)) {
    return {
      matched: true,
      value: decoded?.slice(shortName.length + 1),
      nextIndex: index,
    };
  }
  if (raw.startsWith(shortName) && raw.length > shortName.length) {
    return {
      matched: true,
      value: decoded?.slice(shortName.length),
      nextIndex: index,
    };
  }
  return { matched: false, value: undefined, nextIndex: index };
}

function extractGhPrCreateInvocationFlags(
  node: ShellSyntaxNode,
): GhPrCreateInvocation {
  const invocation: GhPrCreateInvocation = {};
  const args = node.namedChildren.filter(
    (c) => c.type !== 'command_name' && c.type !== 'variable_assignment',
  );
  const start = findGhCreateArgsStart(args);
  for (let i = start; i < args.length; i++) {
    const raw = args[i]!.text;
    if (raw === '--') break;
    if (GH_PR_CREATE_VALUE_FLAGS.has(raw)) {
      i++;
      continue;
    }
    const head = readNamedFlag(args, i, '--head', '-H');
    if (head.matched) {
      if (head.value === undefined || head.value === '') {
        invocation.headUnresolved = true;
      } else {
        invocation.head = head.value;
        delete invocation.headUnresolved;
      }
      i = head.nextIndex;
      continue;
    }
    const repo = readNamedFlag(args, i, '--repo', '-R');
    if (repo.matched) {
      if (repo.value === undefined || repo.value === '') {
        invocation.repoUnresolved = true;
      } else {
        invocation.repo = repo.value;
        delete invocation.repoUnresolved;
      }
      i = repo.nextIndex;
    }
  }
  return invocation;
}

/**
 * Extracts every executable `gh pr create` invocation in `command`, including
 * creates nested inside command substitutions (`PR_URL=$(gh pr create …)`) or
 * control-flow bodies. Dormant function definitions are skipped.
 */
export async function extractGhPrCreateInvocations(
  command: string,
): Promise<GhPrCreateInvocation[]> {
  if (!GH_PR_CREATE_FAST_RE.test(command)) return [];
  let tree: Parser.Tree;
  try {
    tree = await parseShellCommand(command);
  } catch {
    return commandRunsGhPrCreate(command) ? [{}] : [];
  }
  try {
    const root = tree.rootNode;
    if (root.hasError) {
      return commandRunsGhPrCreate(command) ? [{}] : [];
    }
    const invoked = collectInvokedFunctionNames(root);
    const invocations: GhPrCreateInvocation[] = [];
    const stack: ShellSyntaxNode[] = [root];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current.type === 'function_definition') {
        const name = current.childForFieldName('name')?.text;
        if (name && !invoked.has(name)) continue;
      }
      if (
        current.type === 'command' &&
        commandRunsGhPrCreate(buildCreateCandidateText(current))
      ) {
        invocations.push(extractGhPrCreateInvocationFlags(current));
      }
      for (let i = current.namedChildren.length - 1; i >= 0; i--) {
        stack.push(current.namedChildren[i]!);
      }
    }
    if (invocations.length === 0 && commandRunsGhPrCreate(command)) {
      return [{}];
    }
    return invocations;
  } finally {
    tree.delete();
  }
}

/** Snapshots pre-run PR lists for every statically resolved `--head` target. */
export async function snapshotGhPrCreateHeads(
  cwd: string,
  invocations: readonly GhPrCreateInvocation[],
  env?: Readonly<Record<string, string | undefined>>,
): Promise<Map<string, HeadPullRequestsSnapshot>> {
  const targets = new Map<string, { head: string; repo?: string }>();
  for (const invocation of invocations) {
    if (
      invocation.head !== undefined &&
      !invocation.headUnresolved &&
      !invocation.repoUnresolved
    ) {
      targets.set(ghPrCreateHeadKey(invocation.head, invocation.repo), {
        head: invocation.head,
        ...(invocation.repo !== undefined ? { repo: invocation.repo } : {}),
      });
    }
  }
  const snapshots = new Map<string, HeadPullRequestsSnapshot>();
  await Promise.all(
    [...targets].map(async ([key, target]) => {
      snapshots.set(
        key,
        await fetchPullRequestsForHead(cwd, target.head, target.repo, env),
      );
    }),
  );
  return snapshots;
}

export interface CreatedSessionPr {
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  headRefName?: string;
}

export interface BindGhPrCreateOutcomesParams {
  output: string;
  cwd: string;
  sessionId: string;
  sessionService?: SessionService;
  onPrCreated?: (pr: CreatedSessionPr) => Promise<void> | void;
  preRunPrSnapshot: BranchPullRequestSnapshot | undefined;
  preRunBranch: string | undefined;
  preRunRepoKeys: AttributionRepoKeys | undefined;
  ghCreateEnv: Readonly<Record<string, string | undefined>> | undefined;
  invocations: readonly GhPrCreateInvocation[];
  preRunHeadSnapshots: ReadonlyMap<string, HeadPullRequestsSnapshot>;
}

async function persistCreatedSessionPr(
  sessionId: string,
  sessionService: SessionService | undefined,
  onPrCreated: ((pr: CreatedSessionPr) => Promise<void> | void) | undefined,
  created: {
    number: number;
    url: string;
    state: 'open' | 'merged' | 'closed';
    headRefName?: string;
  },
): Promise<void> {
  const createdPr: CreatedSessionPr = {
    number: created.number,
    url: created.url,
    state: created.state,
    ...(created.headRefName ? { headRefName: created.headRefName } : {}),
  };
  if (onPrCreated) {
    await onPrCreated(createdPr);
  }
  if (!sessionService) {
    return;
  }
  // Re-resolve the session's archive location immediately before the locked
  // mutation: an archive transition landing during the gh round-trip must
  // not strand the binding on a resurrected active sidecar.
  let archiveState: 'active' | 'archived' = 'active';
  try {
    if ((await sessionService.getSessionLocation(sessionId)) === 'archived') {
      archiveState = 'archived';
    }
  } catch {
    // Best-effort binding — keep the default active location.
  }
  const prPath = sessionService.getPrSessionPathForArchiveState(
    sessionId,
    archiveState,
  );
  const applied = await upsertSessionPrs(prPath, [
    {
      number: createdPr.number,
      url: createdPr.url,
      state: createdPr.state,
      source: 'create',
    },
  ]);
  if (!applied.added.includes(created.number)) {
    debugLogger.debug('gh pr create not bound: already bound', {
      number: created.number,
    });
    return;
  }
  const emittedPr = {
    number: createdPr.number,
    url: createdPr.url,
    state: createdPr.state,
  };
  sessionService.emitSessionPrBound(sessionId, emittedPr);
}

async function bindBranchGhPrCreate(
  params: BindGhPrCreateOutcomesParams,
): Promise<void> {
  const {
    output,
    cwd,
    sessionId,
    sessionService,
    onPrCreated,
    preRunPrSnapshot,
    preRunBranch,
    preRunRepoKeys,
    ghCreateEnv,
  } = params;
  if (preRunPrSnapshot?.status === 'error') {
    debugLogger.debug(
      'gh pr create not bound: pre-run PR snapshot unavailable',
    );
    return;
  }
  const created = await fetchCurrentBranchPullRequest(cwd, ghCreateEnv);
  if (created.status !== 'pr' || created.state !== 'open') {
    debugLogger.debug('gh pr create not bound: post-run gh resolution', {
      status: created.status,
      ...(created.status === 'pr' ? { state: created.state } : {}),
    });
    return;
  }
  if (
    preRunPrSnapshot?.status === 'pr' &&
    created.number === preRunPrSnapshot.number
  ) {
    debugLogger.debug(
      'gh pr create not bound: PR already existed before the run',
      { number: created.number },
    );
    return;
  }
  const createdRepoKey = repoKeyFromWebUrl(created.url);
  if (
    createdRepoKey === undefined ||
    preRunRepoKeys === undefined ||
    (createdRepoKey !== preRunRepoKeys.resolved &&
      createdRepoKey !== preRunRepoKeys.parent)
  ) {
    debugLogger.debug('gh pr create not bound: repo identity mismatch', {
      created: createdRepoKey ?? 'unknown',
      expected: preRunRepoKeys?.resolved ?? 'unknown',
      parent: preRunRepoKeys?.parent ?? 'unknown',
    });
    return;
  }
  if (preRunBranch === undefined || created.headRefName !== preRunBranch) {
    debugLogger.debug('gh pr create not bound: branch mismatch', {
      created: created.headRefName ?? 'unknown',
      expected: preRunBranch ?? 'unknown',
    });
    return;
  }
  if (!outputContainsCreatedPrUrl(output, created.url)) {
    debugLogger.debug(
      'gh pr create not bound: URL absent from the command output',
    );
    return;
  }
  await persistCreatedSessionPr(
    sessionId,
    sessionService,
    onPrCreated,
    created,
  );
}

async function bindHeadGhPrCreate(
  params: BindGhPrCreateOutcomesParams,
): Promise<void> {
  const {
    output,
    cwd,
    sessionId,
    sessionService,
    onPrCreated,
    preRunRepoKeys,
    ghCreateEnv,
    invocations,
    preRunHeadSnapshots,
  } = params;
  const seenKeys = new Set<string>();
  for (const invocation of invocations) {
    const head = invocation.head;
    if (head === undefined) continue;
    if (invocation.headUnresolved || invocation.repoUnresolved) {
      debugLogger.debug('gh pr create not bound: unresolvable target', {
        head,
        repo: invocation.repo ?? 'unknown',
      });
      continue;
    }
    const key = ghPrCreateHeadKey(head, invocation.repo);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const pre = preRunHeadSnapshots.get(key);
    if (pre === undefined || pre.status === 'error') {
      debugLogger.debug(
        'gh pr create not bound: pre-run PR snapshot unavailable',
      );
      continue;
    }
    const post = await fetchPullRequestsForHead(
      cwd,
      head,
      invocation.repo,
      ghCreateEnv,
    );
    if (post.status !== 'ok') {
      debugLogger.debug('gh pr create not bound: post-run gh resolution', {
        status: 'error',
      });
      continue;
    }
    if (post.prs.length === 0) {
      debugLogger.debug('gh pr create not bound: post-run gh resolution', {
        status: 'none',
      });
      continue;
    }
    for (const created of post.prs) {
      if (created.state !== 'open') {
        debugLogger.debug('gh pr create not bound: post-run gh resolution', {
          status: 'pr',
          state: created.state,
        });
        continue;
      }
      if (!matchesPrHeadSpec(created, head)) {
        debugLogger.debug('gh pr create not bound: branch mismatch', {
          created: created.headRefName ?? 'unknown',
          expected: head,
        });
        continue;
      }
      if (
        pre.prs.some(
          (existing) =>
            existing.number === created.number || existing.url === created.url,
        )
      ) {
        debugLogger.debug(
          'gh pr create not bound: PR already existed before the run',
          { number: created.number },
        );
        continue;
      }
      const createdRepoKey = repoKeyFromWebUrl(created.url);
      if (
        createdRepoKey === undefined ||
        preRunRepoKeys === undefined ||
        (createdRepoKey !== preRunRepoKeys.resolved &&
          createdRepoKey !== preRunRepoKeys.parent)
      ) {
        debugLogger.debug('gh pr create not bound: repo identity mismatch', {
          created: createdRepoKey ?? 'unknown',
          expected: preRunRepoKeys?.resolved ?? 'unknown',
          parent: preRunRepoKeys?.parent ?? 'unknown',
        });
        continue;
      }
      if (!outputContainsCreatedPrUrl(output, created.url)) {
        debugLogger.debug(
          'gh pr create not bound: URL absent from the command output',
        );
        continue;
      }
      await persistCreatedSessionPr(
        sessionId,
        sessionService,
        onPrCreated,
        created,
      );
    }
  }
}

/**
 * Attributes every PR created by `invocations` after a successful shell run
 * and persists newly created bindings for the session.
 */
export async function bindGhPrCreateOutcomes(
  params: BindGhPrCreateOutcomesParams,
): Promise<void> {
  if (params.invocations.length === 0) return;
  const hasHeadless = params.invocations.some(
    (invocation) => invocation.head === undefined,
  );
  if (hasHeadless) {
    await bindBranchGhPrCreate(params);
  }
  if (params.invocations.some((invocation) => invocation.head !== undefined)) {
    await bindHeadGhPrCreate(params);
  }
}
