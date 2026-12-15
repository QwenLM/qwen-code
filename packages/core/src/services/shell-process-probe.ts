/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import {
  normalizeProcessState,
  queryPosixProcessTable,
  sampleProcessTreeRssBytes,
  sanitizeProcessCommand,
  type ProcessNodeSample,
} from '../utils/process-resources.js';
import { stripDisplayControlChars } from '../utils/terminalSafe.js';

export {
  MAX_CHILD_COMMAND_CHARS,
  normalizeProcessState,
  parsePosixCpuTimeMs,
  parsePosixPsOutput,
  sanitizeProcessCommand,
  type ProcessNodeSample,
} from '../utils/process-resources.js';

const LINUX_USER_HZ = 100;
export const PROC_READ_CONCURRENCY = 64;
export const PROC_FULL_SCAN_PID_LIMIT = 2_000;
export const PROC_SAMPLE_TIMEOUT_MS = 2_000;

export const MAX_CHILD_PROCESS_SUMMARIES = 5;
export const MAX_REDIRECTION_TARGET_CHARS = 200;

export interface ShellChildProcessSummary {
  pid: number;
  command: string;
  state?: string;
}

export interface ShellProcessHealthSnapshot {
  memoryBytes?: number;
  processState?: string;
  cpuTimeMs?: number;
  childProcesses?: ShellChildProcessSummary[];
  childProcessCount?: number;
}

const STATE_ACTIVITY_RANK: Readonly<Record<string, number>> = {
  R: 5,
  D: 4,
  S: 3,
  T: 2,
  Z: 1,
};

export function parseLinuxProcStat(statText: string): {
  pid: number;
  ppid: number;
  comm: string;
  state?: string;
  cpuTimeMs?: number;
} | null {
  const openParen = statText.indexOf('(');
  const closeParen = statText.lastIndexOf(')');
  if (openParen <= 0 || closeParen <= openParen) return null;

  const pid = Number(statText.slice(0, openParen).trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;

  const comm = statText.slice(openParen + 1, closeParen);
  const fields = statText
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/);
  if (fields.length < 13) return null;

  const state = normalizeProcessState(fields[0]);
  const ppid = Number(fields[1]);
  if (!Number.isInteger(ppid) || ppid < 0) return null;

  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  const cpuTimeMs =
    Number.isFinite(utime) && Number.isFinite(stime) && utime >= 0 && stime >= 0
      ? Math.round(((utime + stime) * 1000) / LINUX_USER_HZ)
      : undefined;

  return {
    pid,
    ppid,
    comm,
    ...(state !== undefined ? { state } : {}),
    ...(cpuTimeMs !== undefined ? { cpuTimeMs } : {}),
  };
}

export function parseLinuxVmRssBytes(statusText: string): number | undefined {
  const match = /^VmRSS:\s*(\d+)\s*kB$/m.exec(statusText);
  if (!match) return undefined;
  const kb = Number(match[1]);
  return Number.isFinite(kb) && kb >= 0 ? kb * 1024 : undefined;
}

export function summarizeProcessTreeHealth(
  nodes: readonly ProcessNodeSample[],
  rootPid: number,
): ShellProcessHealthSnapshot | undefined {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return undefined;

  const byPid = new Map<number, ProcessNodeSample>();
  const childrenByPid = new Map<number, number[]>();
  for (const node of nodes) {
    byPid.set(node.pid, node);
    const list = childrenByPid.get(node.ppid);
    if (list) list.push(node.pid);
    else childrenByPid.set(node.ppid, [node.pid]);
  }
  if (!byPid.has(rootPid)) return undefined;

  const visited = new Set<number>();
  const tree: Array<{ node: ProcessNodeSample; depth: number }> = [];
  const queue: Array<{ pid: number; depth: number }> = [
    { pid: rootPid, depth: 0 },
  ];

  while (queue.length > 0) {
    const { pid, depth } = queue.shift()!;
    if (visited.has(pid)) continue;
    visited.add(pid);
    const node = byPid.get(pid);
    if (!node) continue;
    tree.push({ node, depth });
    const children = childrenByPid.get(pid);
    if (children) {
      for (const childPid of children) {
        if (!visited.has(childPid)) {
          queue.push({ pid: childPid, depth: depth + 1 });
        }
      }
    }
  }

  let totalMemoryBytes = 0;
  let hasMemory = false;
  let totalCpuTimeMs = 0;
  let hasCpu = false;

  for (const { node } of tree) {
    if (node.memoryBytes !== undefined && Number.isFinite(node.memoryBytes)) {
      totalMemoryBytes += node.memoryBytes;
      hasMemory = true;
    }
    if (node.cpuTimeMs !== undefined && Number.isFinite(node.cpuTimeMs)) {
      totalCpuTimeMs += node.cpuTimeMs;
      hasCpu = true;
    }
  }

  const descendants = tree.filter(({ depth }) => depth > 0);
  const pickActiveState = (
    candidates: ReadonlyArray<{ node: ProcessNodeSample; depth: number }>,
  ): string | undefined => {
    let best: string | undefined;
    let bestRank = -1;
    for (const { node } of candidates) {
      if (!node.state) continue;
      const rank = STATE_ACTIVITY_RANK[node.state] ?? 0;
      if (rank > bestRank) {
        bestRank = rank;
        best = node.state;
      }
    }
    return best;
  };

  const processState = pickActiveState(descendants) ?? pickActiveState(tree);

  const childProcesses = descendants
    .slice()
    .sort((a, b) => {
      const rankA = a.node.state ? (STATE_ACTIVITY_RANK[a.node.state] ?? 0) : 0;
      const rankB = b.node.state ? (STATE_ACTIVITY_RANK[b.node.state] ?? 0) : 0;
      if (rankA !== rankB) return rankB - rankA;
      if (a.depth !== b.depth) return b.depth - a.depth;
      return a.node.pid - b.node.pid;
    })
    .slice(0, MAX_CHILD_PROCESS_SUMMARIES)
    .map(
      ({ node }): ShellChildProcessSummary => ({
        pid: node.pid,
        command: sanitizeProcessCommand(node.command || `pid ${node.pid}`),
        ...(node.state !== undefined ? { state: node.state } : {}),
      }),
    );

  return {
    ...(hasMemory ? { memoryBytes: totalMemoryBytes } : {}),
    ...(processState !== undefined ? { processState } : {}),
    ...(hasCpu ? { cpuTimeMs: Math.round(totalCpuTimeMs) } : {}),
    ...(childProcesses.length > 0
      ? {
          childProcesses,
          childProcessCount: descendants.length,
        }
      : {}),
  };
}

async function readLinuxProcNodeDetails(
  pid: number,
  preParsedStat?: {
    pid: number;
    ppid: number;
    comm: string;
    state?: string;
    cpuTimeMs?: number;
  },
): Promise<ProcessNodeSample | null> {
  let stat = preParsedStat;
  if (!stat) {
    try {
      const statText = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
      stat = parseLinuxProcStat(statText) ?? undefined;
    } catch {
      return null;
    }
  }
  if (!stat) return null;
  let memoryBytes: number | undefined;
  let command = stat.comm;
  try {
    const statusText = await fs.readFile(`/proc/${pid}/status`, 'utf8');
    memoryBytes = parseLinuxVmRssBytes(statusText);
  } catch {
    // Best effort.
  }
  try {
    const cmdlineBuf = await fs.readFile(`/proc/${pid}/cmdline`);
    if (cmdlineBuf.length > 0) {
      const joined = cmdlineBuf
        .toString('utf8')
        .split('\0')
        .filter(Boolean)
        .join(' ');
      if (joined.trim()) command = joined;
    }
  } catch {
    // Fall back to stat.comm.
  }
  return {
    pid: stat.pid,
    ppid: stat.ppid,
    ...(memoryBytes !== undefined ? { memoryBytes } : {}),
    ...(stat.state !== undefined ? { state: stat.state } : {}),
    ...(stat.cpuTimeMs !== undefined ? { cpuTimeMs: stat.cpuTimeMs } : {}),
    command,
  };
}

/**
 * Walks only the process subtree rooted at `rootPid` using Linux
 * `/proc/<pid>/task/<tid>/children` when enabled by the kernel
 * (`CONFIG_PROC_CHILDREN`). Returns:
 * - `Set<number>` of subtree PIDs when the children files are available,
 * - `'exited'` when `/proc/<rootPid>/task` is ENOENT (process already exited),
 * - `null` when the kernel does not expose `children` files (caller should
 *   fall back to scanning `/proc` or POSIX `ps`).
 */
async function collectLinuxProcSubtreePids(
  rootPid: number,
  deadlineMs: number,
): Promise<Set<number> | 'exited' | null> {
  let rootTids: string[];
  try {
    rootTids = await fs.readdir(`/proc/${rootPid}/task`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'exited';
    }
    throw error;
  }

  const visited = new Set<number>([rootPid]);
  const queue: Array<{ pid: number; tids?: string[] }> = [
    { pid: rootPid, tids: rootTids },
  ];
  let sawReadableChildrenFile = false;

  while (queue.length > 0) {
    if (Date.now() >= deadlineMs) {
      throw new Error('/proc subtree walk timed out');
    }
    const current = queue.shift()!;
    let tids = current.tids;
    if (!tids) {
      try {
        tids = await fs.readdir(`/proc/${current.pid}/task`);
      } catch {
        continue;
      }
    }
    const numericTids = tids.filter((tid) => /^\d+$/.test(tid));
    for (let i = 0; i < numericTids.length; i += PROC_READ_CONCURRENCY) {
      if (Date.now() >= deadlineMs) {
        throw new Error('/proc subtree walk timed out');
      }
      const tidBatch = numericTids.slice(i, i + PROC_READ_CONCURRENCY);
      const childLists = await Promise.all(
        tidBatch.map(async (tid) => {
          try {
            const text = await fs.readFile(
              `/proc/${current.pid}/task/${tid}/children`,
              'utf8',
            );
            sawReadableChildrenFile = true;
            return text
              .trim()
              .split(/\s+/)
              .filter((tok) => /^\d+$/.test(tok))
              .map(Number);
          } catch {
            return null;
          }
        }),
      );
      for (const children of childLists) {
        if (!children) continue;
        for (const childPid of children) {
          if (!visited.has(childPid)) {
            visited.add(childPid);
            queue.push({ pid: childPid });
          }
        }
      }
    }
    if (current.pid === rootPid && !sawReadableChildrenFile) {
      return null;
    }
  }

  return visited;
}

async function sampleLinuxProcTree(
  rootPid: number,
): Promise<ShellProcessHealthSnapshot | undefined> {
  const deadlineMs = Date.now() + PROC_SAMPLE_TIMEOUT_MS;
  const subtree = await collectLinuxProcSubtreePids(rootPid, deadlineMs);
  if (subtree === 'exited') return undefined;

  if (subtree !== null) {
    const treePidList = Array.from(subtree);
    const samples: ProcessNodeSample[] = [];
    for (let i = 0; i < treePidList.length; i += PROC_READ_CONCURRENCY) {
      if (Date.now() >= deadlineMs) {
        throw new Error('/proc subtree detail read timed out');
      }
      const batch = treePidList.slice(i, i + PROC_READ_CONCURRENCY);
      const batchSamples = await Promise.all(
        batch.map((pid) => readLinuxProcNodeDetails(pid)),
      );
      for (const sample of batchSamples) {
        if (sample) samples.push(sample);
      }
    }
    return summarizeProcessTreeHealth(samples, rootPid);
  }

  const entries = await fs.readdir('/proc');
  const pids: number[] = [];
  for (const name of entries) {
    if (/^\d+$/.test(name)) {
      pids.push(Number(name));
    }
  }
  if (!pids.includes(rootPid)) return undefined;
  if (pids.length > PROC_FULL_SCAN_PID_LIMIT) {
    // Large shared hosts without CONFIG_PROC_CHILDREN would spend seconds
    // reading tens of thousands of /proc/<pid>/stat files; let the caller
    // fall back to a single bounded POSIX `ps` pass.
    throw new Error('/proc table exceeds full-scan threshold');
  }

  const statNodes = new Map<
    number,
    {
      pid: number;
      ppid: number;
      comm: string;
      state?: string;
      cpuTimeMs?: number;
    }
  >();
  const childrenByPid = new Map<number, number[]>();

  for (let i = 0; i < pids.length; i += PROC_READ_CONCURRENCY) {
    if (Date.now() >= deadlineMs) {
      throw new Error('/proc scan timed out');
    }
    const batch = pids.slice(i, i + PROC_READ_CONCURRENCY);
    await Promise.all(
      batch.map(async (pid) => {
        try {
          const statText = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
          const parsed = parseLinuxProcStat(statText);
          if (!parsed) return;
          statNodes.set(parsed.pid, parsed);
          const list = childrenByPid.get(parsed.ppid);
          if (list) list.push(parsed.pid);
          else childrenByPid.set(parsed.ppid, [parsed.pid]);
        } catch {
          // Process exited or permission denied; skip safely.
        }
      }),
    );
  }

  if (!statNodes.has(rootPid)) return undefined;

  const treePids = new Set<number>();
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (treePids.has(pid)) continue;
    treePids.add(pid);
    const children = childrenByPid.get(pid);
    if (children) {
      for (const childPid of children) {
        if (!treePids.has(childPid)) stack.push(childPid);
      }
    }
  }

  const treePidList = Array.from(treePids);
  const samples: ProcessNodeSample[] = [];
  for (let i = 0; i < treePidList.length; i += PROC_READ_CONCURRENCY) {
    if (Date.now() >= deadlineMs) {
      throw new Error('/proc detail read timed out');
    }
    const batch = treePidList.slice(i, i + PROC_READ_CONCURRENCY);
    const batchSamples = await Promise.all(
      batch.map((pid) => readLinuxProcNodeDetails(pid, statNodes.get(pid))),
    );
    for (const sample of batchSamples) {
      if (sample) samples.push(sample);
    }
  }

  return summarizeProcessTreeHealth(samples, rootPid);
}

async function samplePosixPsTree(
  rootPid: number,
): Promise<ShellProcessHealthSnapshot | undefined> {
  const rows = await queryPosixProcessTable();
  return summarizeProcessTreeHealth(rows, rootPid);
}

/**
 * Samples process-tree health for a running background shell without blocking
 * the event loop. Uses `/proc` on Linux with POSIX `ps` fallback, `ps` on
 * macOS/other POSIX, and RSS-only degradation on Windows. Never throws.
 */
export async function sampleShellProcessHealth(
  rootPid: number,
): Promise<ShellProcessHealthSnapshot | undefined> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return undefined;
  try {
    if (process.platform === 'linux') {
      try {
        return await sampleLinuxProcTree(rootPid);
      } catch {
        // Fall back to POSIX `ps` only when `/proc` cannot be read.
        return await samplePosixPsTree(rootPid);
      }
    }
    if (process.platform === 'win32') {
      const memoryBytes = await sampleProcessTreeRssBytes(rootPid);
      return memoryBytes !== undefined ? { memoryBytes } : undefined;
    }
    return await samplePosixPsTree(rootPid);
  } catch {
    return undefined;
  }
}

interface ShellToken {
  kind: 'word' | 'op';
  raw: string;
  value: string;
}

function tokenizeShell(input: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  const n = input.length;

  const isSpace = (ch: string) => ch === ' ' || ch === '\t' || ch === '\r';

  while (i < n) {
    while (i < n && isSpace(input[i]!)) i++;
    if (i >= n) break;

    const ch = input[i]!;
    if (ch === '#') {
      while (i < n && input[i] !== '\n') i++;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      tokens.push({ kind: 'op', raw: ch, value: ch });
      i++;
      continue;
    }
    // Skip `(( ... ))` arithmetic expressions so `>` comparisons inside are
    // never mistaken for stdout redirections.
    if (ch === '(' && input[i + 1] === '(') {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (input[i] === '(' && input[i + 1] === '(') {
          depth++;
          i += 2;
          continue;
        }
        if (input[i] === ')' && input[i + 1] === ')') {
          depth--;
          i += 2;
          continue;
        }
        i++;
      }
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'op', raw: ch, value: ch });
      i++;
      continue;
    }
    if (ch === '&' && input[i + 1] === '&') {
      tokens.push({ kind: 'op', raw: '&&', value: '&&' });
      i += 2;
      continue;
    }
    if (ch === '|' && input[i + 1] === '|') {
      tokens.push({ kind: 'op', raw: '||', value: '||' });
      i += 2;
      continue;
    }
    if (ch === '|') {
      tokens.push({ kind: 'op', raw: '|', value: '|' });
      i++;
      continue;
    }
    if (ch === '&' && input[i + 1] !== '>') {
      tokens.push({ kind: 'op', raw: '&', value: '&' });
      i++;
      continue;
    }

    // Check redirection operators: &>>, &>, >>, >|, >&, >
    if (ch === '&' && input[i + 1] === '>') {
      const op = input[i + 2] === '>' ? '&>>' : '&>';
      tokens.push({ kind: 'op', raw: op, value: op });
      i += op.length;
      continue;
    }
    if (ch === '>') {
      const next = input[i + 1];
      const op =
        next === '>' ? '>>' : next === '|' ? '>|' : next === '&' ? '>&' : '>';
      tokens.push({ kind: 'op', raw: op, value: op });
      i += op.length;
      continue;
    }

    // Parse word (supporting single/double quotes, backslash escapes, and
    // opaque `$(...)` / `` `...` `` command substitutions whose inner
    // redirections do not redirect the outer command's stdout).
    const start = i;
    let value = '';
    while (i < n) {
      const c = input[i]!;
      if (
        isSpace(c) ||
        c === '\n' ||
        c === ';' ||
        c === '|' ||
        c === '(' ||
        c === ')'
      ) {
        break;
      }
      if (c === '&') break;
      if (c === '$' && input[i + 1] === '(') {
        const subStart = i;
        i += 2;
        let depth = 1;
        while (i < n && depth > 0) {
          const sc = input[i]!;
          if (sc === '\\' && i + 1 < n) {
            i += 2;
            continue;
          }
          if (sc === "'") {
            i++;
            while (i < n && input[i] !== "'") i++;
            if (i < n) i++;
            continue;
          }
          if (sc === '"') {
            i++;
            while (i < n && input[i] !== '"') {
              if (input[i] === '\\' && i + 1 < n) {
                i += 2;
                continue;
              }
              i++;
            }
            if (i < n) i++;
            continue;
          }
          if (sc === '(') depth++;
          else if (sc === ')') depth--;
          i++;
        }
        value += input.slice(subStart, i);
        continue;
      }
      if (c === '`') {
        const subStart = i;
        i++;
        while (i < n && input[i] !== '`') {
          if (input[i] === '\\' && i + 1 < n) {
            i += 2;
            continue;
          }
          i++;
        }
        if (i < n && input[i] === '`') i++;
        value += input.slice(subStart, i);
        continue;
      }
      if (c === '>') {
        // Standalone numeric fd prefix like `1>` or `2>&` splits before `>`.
        if (/^\d+$/.test(input.slice(start, i))) {
          const next = input[i + 1];
          const op =
            next === '>'
              ? '>>'
              : next === '|'
                ? '>|'
                : next === '&'
                  ? '>&'
                  : '>';
          const raw = `${input.slice(start, i)}${op}`;
          tokens.push({ kind: 'op', raw, value: raw });
          i += op.length;
          value = '';
          break;
        }
        break;
      }
      if (c === "'") {
        i++;
        while (i < n && input[i] !== "'") {
          value += input[i]!;
          i++;
        }
        if (i < n && input[i] === "'") i++;
        continue;
      }
      if (c === '"') {
        i++;
        while (i < n && input[i] !== '"') {
          if (input[i] === '\\' && i + 1 < n) {
            const escaped = input[i + 1]!;
            if (
              escaped === '"' ||
              escaped === '\\' ||
              escaped === '$' ||
              escaped === '`'
            ) {
              value += escaped;
              i += 2;
              continue;
            }
          }
          value += input[i]!;
          i++;
        }
        if (i < n && input[i] === '"') i++;
        continue;
      }
      if (c === '\\' && i + 1 < n) {
        value += input[i + 1]!;
        i += 2;
        continue;
      }
      value += c;
      i++;
    }
    if (
      value.length > 0 ||
      (i > start && tokens[tokens.length - 1]?.raw !== input.slice(start, i))
    ) {
      const raw = input.slice(start, i);
      if (raw && !/^\d+>(?:>|\||&)?$/.test(raw)) {
        tokens.push({ kind: 'word', raw, value });
      }
    }
  }
  return tokens;
}

const STDOUT_REDIR_OPS = new Set([
  '>',
  '>>',
  '>|',
  '>&',
  '1>',
  '1>>',
  '1>|',
  '&>',
  '&>>',
]);

function stripHeredocBodies(command: string): string {
  const lines = command.split(/\r?\n/);
  const kept: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    kept.push(line);
    const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
    const re = /(?<!<)<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([^\s;|&<>()]+))/g;
    let match: RegExpExecArray | null;
    while ((match = re.exec(line)) !== null) {
      const delimiter = match[2] ?? match[3] ?? match[4];
      if (delimiter) {
        heredocs.push({ delimiter, stripTabs: match[1] === '-' });
      }
    }
    i++;
    for (const hd of heredocs) {
      while (i < lines.length) {
        const candidate = hd.stripTabs
          ? lines[i]!.replace(/^\t+/, '')
          : lines[i]!;
        i++;
        if (candidate === hd.delimiter) break;
      }
    }
  }
  return kept.join('\n');
}

function stripTestExpressions(tokens: readonly ShellToken[]): ShellToken[] {
  const out: ShellToken[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'word') {
      out.push(tok);
      continue;
    }
    const close =
      tok.value === '[['
        ? ']]'
        : tok.value === '['
          ? ']'
          : tok.value === '((' || tok.value.startsWith('((')
            ? '))'
            : null;
    if (!close) {
      out.push(tok);
      continue;
    }
    let end = -1;
    for (let j = i + 1; j < tokens.length; j++) {
      const candidate = tokens[j]!;
      if (
        candidate.kind === 'word' &&
        (candidate.value === close || candidate.value.endsWith(close))
      ) {
        end = j;
        break;
      }
    }
    if (end > i) {
      i = end;
      continue;
    }
    out.push(tok);
  }
  return out;
}

function unwrapShellDashC(tokens: readonly ShellToken[]): string | undefined {
  let idx = 0;
  // Skip leading env / VAR=VAL assignments
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok.kind !== 'word') return undefined;
    if (tok.value === 'env') {
      idx++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok.value)) {
      idx++;
      continue;
    }
    break;
  }
  const shellTok = tokens[idx];
  if (!shellTok || shellTok.kind !== 'word') return undefined;
  const base = shellTok.value.split('/').pop() ?? shellTok.value;
  if (
    base !== 'bash' &&
    base !== 'sh' &&
    base !== 'zsh' &&
    base !== 'dash' &&
    base !== 'ksh'
  ) {
    return undefined;
  }
  idx++;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok.kind !== 'word') return undefined;
    if (tok.value === '--') return undefined;
    if (/^-[a-zA-Z]*c$/.test(tok.value)) {
      const script = tokens[idx + 1];
      return script?.kind === 'word' && script.value.trim().length > 0
        ? script.value
        : undefined;
    }
    if (tok.value.startsWith('-')) {
      idx++;
      continue;
    }
    return undefined;
  }
  return undefined;
}

function extractSegmentStdoutRedir(
  tokens: readonly ShellToken[],
): string | undefined {
  let target: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== 'op' || !STDOUT_REDIR_OPS.has(tok.value)) continue;
    const next = tokens[i + 1];
    if (!next || next.kind !== 'word') continue;
    if (
      tok.value === '>&' &&
      (/^\d+$/.test(next.value) || next.value === '-')
    ) {
      continue;
    }
    // Ignore fd duplication such as `>&2` or `1>&2` or `>&-`.
    if (next.value.startsWith('&')) continue;
    target = next.value;
    i++;
  }
  return target;
}

function splitTopLevelLists(tokens: readonly ShellToken[]): ShellToken[][] {
  const segments: ShellToken[][] = [];
  let current: ShellToken[] = [];
  for (const tok of tokens) {
    if (
      tok.kind === 'op' &&
      (tok.value === ';' ||
        tok.value === '&&' ||
        tok.value === '||' ||
        tok.value === '\n' ||
        tok.value === '&')
    ) {
      if (current.length > 0) {
        segments.push(current);
        current = [];
      }
      continue;
    }
    current.push(tok);
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

function lastPipelineStage(tokens: readonly ShellToken[]): ShellToken[] {
  let stage: ShellToken[] = [];
  for (const tok of tokens) {
    if (tok.kind === 'op' && tok.value === '|') {
      stage = [];
      continue;
    }
    stage.push(tok);
  }
  return stage;
}

export function sanitizeRedirectionTarget(
  raw: string,
  maxChars = MAX_REDIRECTION_TARGET_CHARS,
): string {
  const cleaned = stripDisplayControlChars(raw);
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join('')}…`;
}

/**
 * Pure static heuristic hint that detects a stdout redirection target in a
 * shell command (e.g. `> /tmp/watch.log`, `>> out.log`, `1> file`, `&> file`,
 * or wrapped inside `bash -c "... > /tmp/watch.log 2>&1"`).
 *
 * This is intentionally a hint, not a shell parser or a guarantee: callers
 * must not use it to suppress independent liveness signals. Security boundary:
 * it ONLY inspects the command string and NEVER touches or reads disk paths.
 */
export function detectShellOutputRedirectionTarget(
  command: string,
  depth = 0,
): string | undefined {
  if (!command || depth > 2) return undefined;
  const tokens = stripTestExpressions(
    tokenizeShell(stripHeredocBodies(command)),
  );
  if (tokens.length === 0) return undefined;

  const segments = splitTopLevelLists(tokens);
  if (segments.length === 0) return undefined;

  let directTarget: string | undefined;
  for (const segment of segments) {
    const target = extractSegmentStdoutRedir(lastPipelineStage(segment));
    if (target) directTarget = target;
  }
  if (directTarget) {
    const cleaned = sanitizeRedirectionTarget(directTarget);
    return cleaned || undefined;
  }

  // Unwrap `bash -c "..."` / `sh -c '...'` wrappers when the outer command
  // itself did not redirect stdout.
  for (let i = segments.length - 1; i >= 0; i--) {
    const nested = unwrapShellDashC(lastPipelineStage(segments[i]!));
    if (nested) {
      const innerTarget = detectShellOutputRedirectionTarget(nested, depth + 1);
      if (innerTarget) return innerTarget;
    }
  }

  return undefined;
}
