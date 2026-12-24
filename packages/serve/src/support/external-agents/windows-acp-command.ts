/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile, stat } from 'node:fs/promises';
import { win32 } from 'node:path';
import { getJsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';

const EXECUTABLE = /\.(exe|com)$/i;
const LAUNCHER = /\.(cmd|bat)$/i;

function windowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env)
    .sort()
    .find((key) => key.toUpperCase() === name);
  return key ? env[key] : undefined;
}

async function fileInfo(path: string) {
  try {
    const info = await stat(path);
    return info.isFile() ? info : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    return undefined;
  }
}

// Recognize the Node invocations emitted by npm and pnpm. Never interpret
// batch commands or interpolate arguments into the launcher text.
function nodeEntryPoint(source: string): string | undefined {
  const lines = source
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => line.trim());
  const last = lines.at(-1) ?? '';
  const npm = /(?:^|& )"%_prog%"\s+"%dp0%\\([^"%]+)" %\*$/i.exec(last);
  if (
    npm &&
    lines.includes('SET "_prog=node"') &&
    lines.includes('SET "_prog=%dp0%\\node.exe"')
  ) {
    return npm[1];
  }

  // Both branches must run the same script, with or without a local node.exe.
  const pnpm = /^node\s+("%~dp0\\([^"%]+)" %\*)$/i.exec(lines.at(-2) ?? '');
  if (
    pnpm &&
    last === ')' &&
    lines.some(
      (line) => /^"%~dp0\\node\.exe"\s+(.+)$/i.exec(line)?.[1] === pnpm[1],
    )
  ) {
    return pnpm[2];
  }
  return undefined;
}

export async function resolveWindowsAcpCommand(
  spec: { command: string; args?: string[] },
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ command: string; args?: string[] }> {
  const { command, args } = spec;
  if (/^[a-z]:(?![\\/])/i.test(command)) {
    throw new Error(
      'A drive-relative ACP path is ambiguous. Use an absolute path or a path relative to the workspace.',
    );
  }
  // A bare name must never pick up an executable from the workspace
  // implicitly. A path like .\bin\agent explicitly opts into that directory.
  const paths = /[\\/]/.test(command)
    ? [win32.resolve(cwd, command)]
    : (windowsEnv(env, 'PATH')?.match(/"[^"]*"|[^;]+/g) ?? [])
        .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
        .filter(win32.isAbsolute)
        .map((dir) => win32.resolve(cwd, dir, command));
  const extensions =
    EXECUTABLE.test(command) || LAUNCHER.test(command)
      ? ['']
      : (windowsEnv(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter((ext) => /^\.(exe|com|cmd|bat)$/i.test(ext));

  for (const path of paths) {
    for (const ext of extensions) {
      const file = path + ext;
      const info = await fileInfo(file);
      if (!info) continue;
      if (EXECUTABLE.test(file)) return { command: file, args };

      // Bound the read even when the first matching .cmd is not a shim.
      const entry =
        info.size <= 64 * 1024
          ? nodeEntryPoint(await readFile(file, 'utf8'))
          : undefined;
      if (
        entry &&
        !win32.isAbsolute(entry) &&
        !entry.includes(':') &&
        /\.[cm]?js$/i.test(entry)
      ) {
        const script = win32.resolve(win32.dirname(file), entry);
        if (await fileInfo(script)) {
          return {
            command: getJsInterpreterCommand(import.meta.url).command,
            args: [script, ...(args ?? [])],
          };
        }
      }
      throw new Error(
        'Unsupported Windows ACP launcher "' +
          file +
          '". Set executor.command to node.exe and put the JavaScript entry point first in executor.args.',
      );
    }
  }
  throw new Error('Windows ACP command not found: ' + command);
}
