/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Model the launchers written by npm cmd-shim and pnpm on Windows.
export function npmLauncher(entry: string): string {
  return [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\' +
      entry +
      '" %*',
    '',
  ].join('\r\n');
}

// cmd-shim 9 (npm 12) moves PATHEXT to the invocation line.
export function npm12Launcher(entry: string): string {
  return npmLauncher(entry)
    .replace('  SET PATHEXT=%PATHEXT:;.JS;=;%\r\n', '')
    .replace('"%_prog%"', 'set PATHEXT=%PATHEXT:;.JS;=;% & "%_prog%"');
}

// Older cmd-shim starts the local environment inside the fallback branch.
export function legacyNpmLauncher(entry: string): string {
  return [
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\' + entry + '" %*',
    ') ELSE (',
    '  @SETLOCAL',
    '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    '  node  "%~dp0\\' + entry + '" %*',
    ')',
    '',
  ].join('\r\n');
}

// npm 6.14.18 uses cmd-shim 3.0.3. It calls :find_dp0 below the entry.
export function npm6Launcher(entry: string): string {
  return [
    '@ECHO off',
    'SETLOCAL',
    'CALL :find_dp0',
    '',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%',
    ')',
    '',
    '"%_prog%"  "%dp0%\\' + entry + '" %*',
    'ENDLOCAL',
    'EXIT /b %errorlevel%',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    '',
  ].join('\r\n');
}

export function pnpmLauncher(entry: string): string {
  return [
    '@SETLOCAL',
    '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\' + entry + '" %*',
    ') ELSE (',
    '  @SET PATHEXT=%PATHEXT:;.JS;=;%',
    '  node  "%~dp0\\' + entry + '" %*',
    ')',
    '',
  ].join('\r\n');
}

// An isolated pnpm install can prepend the project's hoisted module paths.
export function projectPnpmLauncher(entry: string, paths: string): string {
  return pnpmLauncher(entry).replace(
    '@SETLOCAL',
    [
      '@SETLOCAL',
      '@IF NOT DEFINED NODE_PATH (',
      '  @SET "NODE_PATH=' + paths + '"',
      ') ELSE (',
      '  @SET "NODE_PATH=' + paths + ';%NODE_PATH%"',
      ')',
    ].join('\r\n'),
  );
}
