/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { openPathLocally } from './local-path-open.js';

const execute = promisify(execFile);

// Pass the file as argv, never as script source. NSWorkspace orders handlers
// independently of the user's chosen default.
const listHandlers = `
ObjC.import('AppKit')
function png(ws, app) {
  const image = $.NSImage.alloc.initWithSize($.NSMakeSize(16,16))
  image.lockFocus
  ws.iconForFile(app.path).drawInRectFromRectOperationFraction(
    $.NSMakeRect(0,0,16,16), $.NSZeroRect, $.NSCompositingOperationCopy, 1)
  image.unlockFocus
  const bitmap = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation)
  return ObjC.unwrap(bitmap.representationUsingTypeProperties(
    $.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary).base64EncodedStringWithOptions(0))
}
function run(argv) {
  const ws = $.NSWorkspace.sharedWorkspace
  const url = $.NSURL.fileURLWithPath(argv[0])
  const preferred = ws.URLForApplicationToOpenURL(url)
  const apps = ws.URLsForApplicationsToOpenURL(url)
  const result = []
  for (let i = 0; i < apps.count; i++) {
    const app = apps.objectAtIndex(i)
    const id = ObjC.unwrap($.NSBundle.bundleWithURL(app).bundleIdentifier)
    if (!id) continue
    result.push({
      id, path: ObjC.unwrap(app.path),
      name: ObjC.unwrap($.NSFileManager.defaultManager.displayNameAtPath(app.path)),
      isDefault: app.isEqual(preferred),
      icon: argv[1] === 'icons' ? png(ws, app) : undefined
    })
  }
  return JSON.stringify(result)
}`;

interface Application {
  id: string;
  path: string;
  name: string;
  isDefault: boolean;
  icon?: string;
}

export async function localFileApplications(
  file: string,
  icons: boolean,
): Promise<Application[]> {
  if (process.platform !== 'darwin') return [];
  const { stdout } = await execute(
    '/usr/bin/osascript',
    ['-l', 'JavaScript', '-e', listHandlers, file, icons ? 'icons' : 'paths'],
    { timeout: 10000 },
  );
  const handlers: Application[] = JSON.parse(stdout);
  const roots = [
    '/Applications/',
    '/System/Applications/',
    '/System/Library/CoreServices/',
    join(homedir(), 'Applications') + '/',
  ];
  const unique = new Map<string, Application>();
  for (const app of handlers) {
    if (
      roots.some((root) => app.path.startsWith(root)) &&
      (!unique.has(app.id) || app.isDefault)
    ) {
      unique.set(app.id, app);
    }
  }
  return [...unique.values()].sort(
    (a, b) => Number(b.isDefault) - Number(a.isDefault),
  );
}

export async function revealLocalFile(file: string): Promise<void> {
  if (process.platform === 'darwin') {
    await execute('/usr/bin/open', ['-R', file], { timeout: 10000 });
  } else {
    await openPathLocally(dirname(file));
  }
}

export async function openWithApplication(
  file: string,
  application: Application,
): Promise<void> {
  await execute('/usr/bin/open', ['-a', application.path, file], {
    timeout: 10000,
  });
}
