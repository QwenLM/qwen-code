/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { sampleProcessTreeRssBytes } from '../utils/process-resources.js';
import { stripDisplayControlChars } from '../utils/terminalSafe.js';

const PROBE_TIMEOUT_MS = 2_000;
const PROBE_MAX_BUFFER = 4 * 1024 * 1024;
const PS_RSS_UNIT_BYTES = 1024;
const LINUX_USER_HZ = 100;
const PROC_READ_CONCURRENCY = 64;

export const MAX_CHILD_PROCESS_SUMMARIES = 5;
export const MAX_CHILD_COMMAND_CHARS = 160;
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
}

export interface ProcessNodeSample {
  pid: number;
  ppid: number;
  memoryBytes?: number;
  state?: string;
  cpuTimeMs?: number;
  command?: string;
}

const STATE_ACTIVITY_RANK: Readonly<Record<string, number>> = {
  R: 5,
  D: 4,
  S: 3,
  T: 2,
  Z: 1,
};

export function normalizeProcessState(
  raw: string | undefined,
): string | undefined {
  if (!raw) return undefined;
  const ch = raw.trim().charAt(0).toUpperCase();
  switch (ch) {
    case 'R':
      return 'R';
    case 'S':
    case 'I':
      return 'S';
    case 'D':
    case 'U':
      return 'D';
    case 'T':
      return 'T';
    case 'Z':
      return 'Z';
    default:
      return undefined;
  }
}

export function sanitizeProcessCommand(
  raw: string,
  maxChars = MAX_CHILD_COMMAND_CHARS,
): string {
  const cleaned = stripDisplayControlChars(raw).replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  return `${chars
    .slice(0, Math.max(0, maxChars - 1))
    .join('')
    .trimEnd()}…`;
}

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

export function parsePosixCpuTimeMs(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  let days = 0;
  let rest = trimmed;
  const dashIdx = rest.indexOf('-');
  if (dashIdx >= 0) {
    days = Number(rest.slice(0, dashIdx));
    if (!Number.isFinite(days) || days < 0) return undefined;
    rest = rest.slice(dashIdx + 1);
  }

  const parts = rest.split(':');
  if (parts.length !== 2 && parts.length !== 3) return undefined;

  let hours = 0;
  let minutes = 0;
  let seconds = 0;
  if (parts.length === 3) {
    hours = Number(parts[0]);
    minutes = Number(parts[1]);
    seconds = Number(parts[2]);
  } else {
    minutes = Number(parts[0]);
    seconds = Number(parts[1]);
  }
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    hours < 0 ||
    minutes < 0 ||
    seconds < 0
  ) {
    return undefined;
  }
  return Math.round(
    ((days * 24 + hours) * 3600 + minutes * 60 + seconds) * 1000,
  );
}

export function parsePosixPsOutput(output: string): ProcessNodeSample[] {
  const rows: ProcessNodeSample[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(
      line,
    );
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    const rssKb = Number(match[3]);
    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      !Number.isInteger(ppid) ||
      ppid < 0
    ) {
      continue;
    }
    const state = normalizeProcessState(match[4]);
    const cpuTimeMs = parsePosixCpuTimeMs(match[5]!);
    const command = sanitizeProcessCommand(match[6] ?? '');
    rows.push({
      pid,
      ppid,
      ...(Number.isFinite(rssKb) && rssKb >= 0
        ? { memoryBytes: rssKb * PS_RSS_UNIT_BYTES }
        : {}),
      ...(state !== undefined ? { state } : {}),
      ...(cpuTimeMs !== undefined ? { cpuTimeMs } : {}),
      ...(command ? { command } : {}),
    });
  }
  return rows;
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
    ...(childProcesses.length > 0 ? { childProcesses } : {}),
  };
}

function runCommand(file: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: PROBE_TIMEOUT_MS,
        maxBuffer: PROBE_MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

async function sampleLinuxProcTree(
  rootPid: number,
): Promise<ShellProcessHealthSnapshot | undefined> {
  const entries = await fs.readdir('/proc');
  const pids: number[] = [];
  for (const name of entries) {
    if (/^\d+$/.test(name)) {
      pids.push(Number(name));
    }
  }
  if (!pids.includes(rootPid)) return undefined;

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

  const samples: ProcessNodeSample[] = [];
  await Promise.all(
    Array.from(treePids).map(async (pid) => {
      const stat = statNodes.get(pid);
      if (!stat) return;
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
      samples.push({
        pid: stat.pid,
        ppid: stat.ppid,
        ...(memoryBytes !== undefined ? { memoryBytes } : {}),
        ...(stat.state !== undefined ? { state: stat.state } : {}),
        ...(stat.cpuTimeMs !== undefined ? { cpuTimeMs: stat.cpuTimeMs } : {}),
        command,
      });
    }),
  );

  return summarizeProcessTreeHealth(samples, rootPid);
}

async function samplePosixPsTree(
  rootPid: number,
): Promise<ShellProcessHealthSnapshot | undefined> {
  const stdout = await runCommand('ps', [
    '-axo',
    'pid=,ppid=,rss=,state=,cputime=,args=',
  ]);
  return summarizeProcessTreeHealth(parsePosixPsOutput(stdout), rootPid);
}

/**
 * Samples process-tree health for a running background shell without blocking
 * the event loop. Uses `/proc` on Linux with POSIX `ps` fallback, `ps` on
 * macOS/other POSIX, and safe RSS degradation on Windows. Never throws.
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

    // Check redirection operators: &>>, &>, >>, >|, >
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

    // Parse word (supporting single/double quotes and backslash escapes)
    const start = i;
    let value = '';
    while (i < n) {
      const c = input[i]!;
      if (isSpace(c) || c === '\n' || c === ';' || c === '|') break;
      if (c === '&') break;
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
  '1>',
  '1>>',
  '1>|',
  '&>',
  '&>>',
]);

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
    if (!next) continue;
    // Ignore fd duplication such as `>&2` or `1>&2` or `>&-`.
    if (next.kind === 'op' && next.value === '&') continue;
    if (next.kind === 'word') {
      if (next.value.startsWith('&')) continue;
      target = next.value;
      i++;
    }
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

/**
 * Pure static heuristic that detects whether a shell command redirects stdout
 * to a file target (e.g. `> /tmp/watch.log`, `>> out.log`, `1> file`,
 * `&> file`, or wrapped inside `bash -c "... > /tmp/watch.log 2>&1"`).
 *
 * Security boundary: this function ONLY inspects the command string and NEVER
 * touches or reads any path on disk.
 */
export function detectShellOutputRedirectionTarget(
  command: string,
  depth = 0,
): string | undefined {
  if (!command || depth > 2) return undefined;
  const tokens = tokenizeShell(command);
  if (tokens.length === 0) return undefined;

  const segments = splitTopLevelLists(tokens);
  if (segments.length === 0) return undefined;

  const lastSegment = segments[segments.length - 1]!;
  const lastStage = lastPipelineStage(lastSegment);
  const directTarget = extractSegmentStdoutRedir(lastStage);
  if (directTarget) {
    const cleaned = sanitizeProcessCommand(
      directTarget,
      MAX_REDIRECTION_TARGET_CHARS,
    );
    return cleaned || undefined;
  }

  // Unwrap `bash -c "..."` / `sh -c '...'` on the active stage when the
  // outer wrapper itself did not redirect stdout.
  const nested = unwrapShellDashC(lastStage);
  if (nested) {
    const innerTarget = detectShellOutputRedirectionTarget(nested, depth + 1);
    if (innerTarget) return innerTarget;
  }

  // Also check earlier `exec > /path` directives that redirect the whole script.
  for (let i = segments.length - 2; i >= 0; i--) {
    const seg = segments[i]!;
    if (seg[0]?.kind === 'word' && seg[0].value === 'exec') {
      const execTarget = extractSegmentStdoutRedir(seg);
      if (execTarget) {
        const cleaned = sanitizeProcessCommand(
          execTarget,
          MAX_REDIRECTION_TARGET_CHARS,
        );
        return cleaned || undefined;
      }
    }
  }

  return undefined;
}
