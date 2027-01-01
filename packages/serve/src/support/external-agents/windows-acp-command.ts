/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFile, stat } from 'node:fs/promises';
import { win32 } from 'node:path';
import { getJsInterpreterCommand } from '@qwen-code/qwen-code-core/utils/runtime-info.js';
import {
  windowsEnv,
  windowsPathDirs,
  windowsPathExtensions,
} from '../../windows-command-path.js';

const EXECUTABLE = /\.(exe|com)$/i;
const LAUNCHER = /\.(cmd|bat)$/i;

const JAVASCRIPT = /\.[cm]?js$/i;

function scriptGuidance(entry: string): string {
  // Standalone installations need not put their interpreter on PATH.
  let interpreter: string;
  try {
    interpreter = `"${getJsInterpreterCommand(import.meta.url).command}"`;
  } catch {
    // A single-file installation may have no interpreter.
    interpreter = 'the absolute path of a JavaScript interpreter';
  }
  return `Set executor.command to ${interpreter} and put ${entry} first in executor.args.`;
}

function unavailableOnPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return (
    code === 'ENOENT' ||
    code === 'ENOTDIR' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'ELOOP' ||
    code === 'EBUSY'
  );
}

async function fileInfo(path: string, searchingPath = false) {
  try {
    const info = await stat(path);
    return info.isFile() ? info : undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    // Only skip inaccessible PATH candidates. An explicit path or a target
    // of the first matching launcher must report its actual error.
    if (searchingPath && unavailableOnPath(error)) return undefined;
    throw error;
  }
}

// The entire scaffold must match. Dropping an environment assignment,
// a flag or an early exit would change the launcher's behavior.
const NPM_NODE = String.raw`SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\node.exe" (
SET "_prog=%dp0%\node.exe"
) ELSE (
SET "_prog=node"
SET PATHEXT=%PATHEXT:;.JS;=;%
)`;

const NPM_SETUP = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
${NPM_NODE}`;

// cmd-shim 9 moved this exact update to the invocation line.
const NPM12_SETUP = NPM_SETUP.replace('\nSET PATHEXT=%PATHEXT:;.JS;=;%', '');

// cmd-shim 3.0.3 (npm 6) puts its subroutine below the invocation.
const NPM6_SETUP = `@ECHO off
${NPM_NODE}`;
const NPM6_END = `ENDLOCAL
EXIT /b %errorlevel%
:find_dp0
SET dp0=%~dp0
EXIT /b`;

interface NodeLauncher {
  entry: string;
  nodePath?: string;
}

function nodeLauncher(source: string): NodeLauncher | undefined {
  if (source.includes('\0')) return undefined;
  const lines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const setup = lines.slice(0, -1).join('\n');
  if (setup === NPM_SETUP || setup === NPM12_SETUP) {
    const invoke =
      /^endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & (set PATHEXT=%PATHEXT:;\.JS;=;% & )?"%_prog%"\s+"%dp0%\\([^"%]+)" %\*$/i.exec(
        lines.at(-1) ?? '',
      );
    if (!invoke || Boolean(invoke[1]) !== (setup === NPM12_SETUP))
      return undefined;
    return { entry: invoke[2] };
  }

  const end = lines.indexOf('ENDLOCAL');
  if (
    end > 0 &&
    lines.slice(0, end - 1).join('\n') === NPM6_SETUP &&
    lines.slice(end).join('\n') === NPM6_END
  ) {
    const match = /^"%_prog%"\s+"%dp0%\\([^"%]+)" %\*$/i.exec(lines[end - 1]);
    return match ? { entry: match[1] } : undefined;
  }

  // pnpm puts SETLOCAL first. Older cmd-shim starts it in the fallback
  // branch instead. Allow one exact directive in either position.
  let nodePath: string | undefined;
  if (lines[0] === '@SETLOCAL') {
    lines.shift();
    if (lines.at(0) === '@IF NOT DEFINED NODE_PATH (') {
      // pnpm prepends the same absolute module paths in both branches.
      // Never interpret variable expansions supplied by a launcher.
      nodePath = /^@SET "NODE_PATH=([^"%\r\n]+)"$/.exec(lines[1] ?? '')?.[1];
      if (
        !nodePath ||
        !nodePath.split(';').every((dir) => win32.isAbsolute(dir)) ||
        lines[2] !== ') ELSE (' ||
        lines[3] !== '@SET "NODE_PATH=' + nodePath + ';%NODE_PATH%"' ||
        lines[4] !== ')'
      )
        return undefined;
      lines.splice(0, 5);
    }
  } else if (lines[3] === '@SETLOCAL') lines.splice(3, 1);
  if (lines[3] === '@SET PATHEXT=%PATHEXT:;.JS;=;%') lines.splice(3, 1);
  if (
    lines.length !== 5 ||
    lines[0] !== '@IF EXIST "%~dp0\\node.exe" (' ||
    lines[2] !== ') ELSE (' ||
    lines[4] !== ')'
  )
    return undefined;
  const local = /^"%~dp0\\node\.exe"\s+("%~dp0\\([^"%]+)" %\*)$/i.exec(
    lines[1],
  );
  const fallback = /^node\s+(.+)$/i.exec(lines[3]);
  return local && local[1] === fallback?.[1]
    ? { entry: local[2], nodePath }
    : undefined;
}

function pnpmEnvironment(
  env: NodeJS.ProcessEnv,
  prefix: string,
): NodeJS.ProcessEnv {
  const inherited = windowsEnv(env, 'NODE_PATH');
  const child = { ...env };
  for (const key of Object.keys(child)) {
    if (key.toUpperCase() === 'NODE_PATH') delete child[key];
  }
  child['NODE_PATH'] = inherited ? prefix + ';' + inherited : prefix;
  return child;
}

export async function resolveWindowsAcpCommand(
  spec: { command: string; args?: string[] },
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ command: string; args?: string[]; env?: NodeJS.ProcessEnv }> {
  const { command, args } = spec;
  if (/^[a-z]:(?![\\/])/i.test(command)) {
    throw new Error(
      'A drive-relative ACP path is ambiguous. Use an absolute path or a path relative to the workspace.',
    );
  }
  // resolve() strips trailing separators and dot segments. Appending
  // PATHEXT afterwards could select an executable beside the directory.
  const { base } = win32.parse(command);
  if (!base || base === '.' || base === '..' || /[\\/]$/.test(command)) {
    throw new Error('Windows ACP command not found: ' + command);
  }
  // A bare name must never pick up an executable from the workspace
  // implicitly. A path like .\bin\agent explicitly opts into that directory.
  const explicit = base !== command;
  const paths = explicit
    ? [win32.resolve(cwd, command)]
    : windowsPathDirs(windowsEnv(env, 'PATH') ?? '')
        .filter(win32.isAbsolute)
        .map((dir) => win32.resolve(cwd, dir, command));
  if (explicit && JAVASCRIPT.test(command) && (await fileInfo(paths[0]))) {
    throw new Error(scriptGuidance(`"${paths[0]}"`));
  }
  const extensions =
    EXECUTABLE.test(command) || LAUNCHER.test(command)
      ? ['']
      : windowsPathExtensions(windowsEnv(env, 'PATHEXT')).filter((ext) =>
          /^\.(?:exe|com|cmd|bat)$/i.test(ext),
        );

  for (const path of paths) {
    for (const ext of extensions) {
      const file = path + ext;
      const info = await fileInfo(file, !explicit);
      if (!info) continue;
      if (EXECUTABLE.test(file)) return { command: file, args };

      // Bound the read even when the first matching .cmd is not a shim.
      let launcher: NodeLauncher | undefined;
      if (info.size <= 64 * 1024) {
        let source: string;
        try {
          source = await readFile(file, 'utf8');
        } catch (error) {
          if (!explicit && unavailableOnPath(error)) continue;
          throw error;
        }
        launcher = nodeLauncher(source);
      }
      const entry = launcher?.entry;
      if (
        entry &&
        !win32.isAbsolute(entry) &&
        !entry.includes(':') &&
        (!win32.extname(entry) || JAVASCRIPT.test(entry))
      ) {
        const script = win32.resolve(win32.dirname(file), entry);
        if (!(await fileInfo(script))) {
          throw new Error(
            `Windows ACP launcher "${file}" points to missing script "${script}".`,
          );
        }
        return {
          command: getJsInterpreterCommand(import.meta.url).command,
          args: [script, ...(args ?? [])],
          ...(launcher?.nodePath
            ? { env: pnpmEnvironment(env, launcher.nodePath) }
            : {}),
        };
      }
      throw new Error(
        `Unsupported Windows ACP launcher "${file}". ` +
          scriptGuidance('the JavaScript entry point'),
      );
    }
  }
  throw new Error('Windows ACP command not found: ' + command);
}
