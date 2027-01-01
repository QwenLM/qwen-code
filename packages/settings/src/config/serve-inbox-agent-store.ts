/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { dirname } from 'node:path';
import lockfile from 'proper-lockfile';
import { parseJsoncObject, updateJsoncContent } from '../utils/jsonc-editor.js';
import { getUserSettingsPath } from './settings.js';
import {
  DEFAULT_INBOX_AGENT_SETTINGS,
  inboxAgentSettingsSchema,
  type InboxAgentSettings,
} from './serve-inbox-agent-schema.js';

function readContent(path: string) {
  const stat = fs.lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return '{}';
  if (!stat.isFile()) throw new Error('Expected a regular settings file');
  return fs.readFileSync(path, 'utf8');
}

function parseSettings(content: string) {
  const serve = parseJsoncObject(content)['serve'];
  if (
    serve !== undefined &&
    (!serve || typeof serve !== 'object' || Array.isArray(serve))
  ) {
    throw new Error('Invalid serve settings');
  }
  return inboxAgentSettingsSchema.parse(
    serve && 'inboxAgent' in serve
      ? serve.inboxAgent
      : DEFAULT_INBOX_AGENT_SETTINGS,
  );
}

let cachedRead:
  | {
      path: string;
      content: string;
      settings: InboxAgentSettings;
    }
  | undefined;

export function readUserInboxAgentSettings(): InboxAgentSettings {
  const path = getUserSettingsPath();
  const content = readContent(path);
  if (cachedRead?.path === path && cachedRead.content === content) {
    return structuredClone(cachedRead.settings);
  }
  const settings = parseSettings(content);
  cachedRead = { path, content, settings };
  return structuredClone(settings);
}

export function replaceUserInboxAgentSettings(
  settings: InboxAgentSettings,
  checkCurrent: (current: InboxAgentSettings) => void,
): void {
  const inboxAgent = inboxAgentSettingsSchema.parse(settings);
  const path = getUserSettingsPath();
  fs.mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const release = lockfile.lockSync(path, { realpath: false });
  try {
    const content = readContent(path);
    checkCurrent(parseSettings(content));
    const updated = updateJsoncContent(
      content,
      { serve: { inboxAgent } },
      false,
      ['serve', 'inboxAgent'],
    );
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, updated, { flag: 'wx', mode: 0o600, flush: true });
      if (readContent(path) !== content)
        throw new Error('Settings changed during write');
      fs.renameSync(temp, path);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  } finally {
    release();
  }
}
