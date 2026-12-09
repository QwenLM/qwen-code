/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import { win32 } from 'node:path';

// The Windows mapping lookup also has to avoid temporary compiler files.
const queryVolumeMappings = String.raw`
$ErrorActionPreference = 'Stop'
$assemblyName = [System.Reflection.AssemblyName]::new('QwenVolumeMappings')
$assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly(
    $assemblyName, [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
$module = $assembly.DefineDynamicModule('QwenVolumeMappings')
$type = $module.DefineType('QwenVolumeMappings', [System.Reflection.TypeAttributes]::Public)
$entryPoint = 'QueryDosDeviceW'
$method = $type.DefinePInvokeMethod(
    $entryPoint, 'kernel32.dll',
    [System.Reflection.MethodAttributes]'Public, Static, PinvokeImpl',
    [System.Reflection.CallingConventions]::Standard,
    [uint32], [type[]]@([string], [System.Text.StringBuilder], [int]),
    [System.Runtime.InteropServices.CallingConvention]::Winapi,
    [System.Runtime.InteropServices.CharSet]::Unicode)
$method.SetImplementationFlags($method.GetMethodImplementationFlags() -bor
    [System.Reflection.MethodImplAttributes]::PreserveSig)
$query = $type.CreateType().GetMethod($entryPoint)

foreach ($letter in [char[]]'ABCDEFGHIJKLMNOPQRSTUVWXYZ') {
    $name = "$($letter):"
    $target = [System.Text.StringBuilder]::new(4096)
    $length = $query.Invoke($null, [object[]]@($name, $target, $target.Capacity))
    if ($length -ne 0 -and
        $target.ToString() -match '^\\Device\\(?:HarddiskVolume|CdRom|Floppy)[0-9]+$') {
        $name
    }
}`;

function readLocalVolumes(): ReadonlySet<string> {
  const systemRoot = process.env['SystemRoot'];
  if (!systemRoot || !/^[A-Za-z]:[\\/]/.test(systemRoot)) return new Set();

  const systemDirectory = win32.join(systemRoot, 'System32');
  const powershellDirectory = win32.join(
    systemDirectory,
    'WindowsPowerShell',
    'v1.0',
  );
  try {
    const output = execFileSync(
      win32.join(powershellDirectory, 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', queryVolumeMappings],
      {
        cwd: systemDirectory,
        env: {
          SystemRoot: systemRoot,
          WINDIR: systemRoot,
          PATH: systemDirectory,
          PSModulePath: win32.join(powershellDirectory, 'Modules'),
        },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
        timeout: 2000,
        maxBuffer: 16 * 1024,
      },
    );
    const drives = output.trim().split(/\r?\n/);
    return drives.every((drive) => /^[A-Z]:$/.test(drive))
      ? new Set(drives)
      : new Set();
  } catch {
    return new Set();
  }
}

let localVolumes: ReadonlySet<string> | undefined;

export function isKnownLocalWindowsVolume(root: string): boolean {
  const drive = /^(?:\\\\\?\\)?([A-Za-z]:)[\\/]$/.exec(root)?.[1];
  if (!drive) return false;

  if (!localVolumes) {
    localVolumes = readLocalVolumes();
    // Share the lookup across synchronous checks, never across an awaited hook.
    queueMicrotask(() => {
      localVolumes = undefined;
    });
  }
  return localVolumes.has(drive.toUpperCase());
}
