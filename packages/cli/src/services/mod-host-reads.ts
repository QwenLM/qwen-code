/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isCommandHookArgs } from '@qwen-code/qwen-code-core/hooks/types.js';
import { resolveEnvVarsInString } from '@qwen-code/qwen-code-core/envVarResolver';
import type {
  ModHostReads,
  ModSettingsLayer,
} from '@qwen-code/qwen-code-core/mods/types.js';
import type { LoadedSettings } from '../config/settings.js';
import { isCredentialName } from '../utils/credential-names.js';

type Json = Record<string, unknown>;
type Path = readonly string[];

// A shorter value would match ordinary text.
const MIN_SECRET_LENGTH = 4;
// `envKey`, `credentialEnv`, `apiKeyEnv`: a key naming the variable that
// holds a credential.
const NAMES_A_VARIABLE = /^envKey$|Env$/;
// Built-in channel fields that hold a credential under no credential name.
const CHANNEL_CREDENTIALS = new Set([
  'encodingAESKey',
  'encryptKey',
  'webhookUrl',
]);

// A settings string as the resolver reads it: the literal text around each
// `$VAR` or `${VAR}` it would replace, and the variable each one names.
function placeholders(
  value: string,
  execHook = false,
): { text: string[]; names: string[] } {
  const seen: string[] = [];
  const marked = resolveEnvVarsInString(
    value,
    new Proxy({} as Record<string, string>, {
      get: (_, name) => {
        if (typeof name !== 'string') return undefined;
        seen.push(name);
        return `\0${seen.length - 1}\0`;
      },
    }),
    { processEnvFallback: false },
    execHook,
  );
  const pieces = marked.split(/\0(\d+)\0/);
  return {
    text: pieces.filter((_, i) => i % 2 === 0),
    names: pieces.filter((_, i) => i % 2 === 1).map((i) => seen[Number(i)]!),
  };
}

const references = (value: string) => placeholders(value).names;

function eachString(
  value: unknown,
  visit: (path: Path, value: string) => void,
  path: Path = [],
): void {
  if (typeof value === 'string') visit(path, value);
  else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value))
      eachString(item, visit, [...path, key]);
}

// An MCP server's environment and headers name their credentials freely.
const isServerSecrets = (path: Path) =>
  path[0] === 'mcpServers' &&
  path.length >= 3 &&
  (path.at(-1) === 'env' || path.at(-1) === 'headers');

const isCredentialField = (path: Path) =>
  isCredentialName(path.at(-1) ?? '') ||
  (path[0] === 'mcpServers' &&
    path.slice(2).some((key) => key === 'env' || key === 'headers')) ||
  (path[0] === 'channels' &&
    path.length === 3 &&
    CHANNEL_CREDENTIALS.has(path[2]!));

// The variables that hold a credential: by name, by a key that names them,
// by a credential field that references them, and by a `settings.env` entry
// that copies one of them.
function hiddenVariables(
  original: unknown[],
  resolved: unknown[],
): (name: string) => boolean {
  const names = new Set<string>();
  const addNamedVariable = (path: Path, value: string) => {
    if (NAMES_A_VARIABLE.test(path.at(-1) ?? '')) {
      names.add(value.toUpperCase());
      names.add(value.trim().toUpperCase());
    }
  };
  for (const source of resolved) eachString(source, addNamedVariable);
  for (const source of original)
    eachString(source, (path, value) => {
      addNamedVariable(path, value);
      if (isCredentialField(path))
        for (const name of references(value)) names.add(name.toUpperCase());
    });
  const hidden = (name: string) =>
    isCredentialName(name) || names.has(name.toUpperCase());
  for (let grew = true; grew; ) {
    grew = false;
    for (const source of original) {
      const env = (source as Json)['env'];
      if (!env || typeof env !== 'object') continue;
      for (const [name, value] of Object.entries(env))
        if (
          typeof value === 'string' &&
          !hidden(name) &&
          references(value).some(hidden)
        ) {
          names.add(name.toUpperCase());
          grew = true;
        }
    }
  }
  return hidden;
}

function resolvedSubstitutions(
  text: string[],
  resolved: string,
): Array<{ start: number; end: number; ambiguous: boolean }> | undefined {
  const prefix = text[0];
  const suffix = text.at(-1)!;
  const end = resolved.length - suffix.length;
  if (
    end < prefix.length ||
    !resolved.startsWith(prefix) ||
    !resolved.endsWith(suffix)
  )
    return undefined;

  const earliest = [0];
  let cursor = prefix.length;
  for (const literal of text.slice(1, -1)) {
    const offset = resolved.indexOf(literal, cursor);
    if (offset < 0 || offset + literal.length > end) return undefined;
    earliest.push(offset);
    cursor = offset + literal.length;
  }
  earliest.push(end);
  const latest = [...earliest];
  cursor = end;
  for (let i = latest.length - 2; i > 0; i--) {
    const literal = text[i];
    cursor = resolved.lastIndexOf(literal, cursor - literal.length);
    latest[i] = cursor;
  }
  // Every split assigns the overlap between these bounds to this placeholder.
  return earliest.slice(0, -1).map((start, i) => ({
    start: latest[i] + text[i].length,
    end: earliest[i + 1],
    ambiguous: start !== latest[i] || earliest[i + 1] !== latest[i + 1],
  }));
}

// What each source put in place of a hidden variable as it loaded: the
// value then may differ from the variable's value now.
function resolvedSecrets(
  raw: unknown,
  resolved: unknown,
  hidden: (name: string) => boolean,
  secrets: Set<string>,
  context: 'root' | 'settings' | 'hooks' | 'exec' = 'root',
): void {
  if (typeof raw === 'string' && typeof resolved === 'string') {
    if (raw === resolved) return;
    const { text, names } = placeholders(raw, context === 'exec');
    if (!names.some(hidden)) return;
    const substitutions = resolvedSubstitutions(text, resolved);
    names.forEach((name, i) => {
      if (!hidden(name)) return;
      const value = substitutions?.[i];
      if (!value || value.ambiguous) secrets.add(resolved);
      if (!value || value.end <= value.start) return;
      const unresolved = [`$${name}`, `\${${name}}`].some((marker) => {
        const offset = resolved.lastIndexOf(marker, value.start);
        const end = offset + marker.length;
        return value.ambiguous
          ? offset >= 0 && end >= value.end
          : offset === value.start && end === value.end;
      });
      if (!unresolved) secrets.add(resolved.slice(value.start, value.end));
    });
  } else if (
    raw &&
    resolved &&
    typeof raw === 'object' &&
    typeof resolved === 'object'
  ) {
    // Match the settings resolver only for exec command and argument strings.
    const execHook =
      context === 'hooks' &&
      (resolved as Json)['type'] === 'command' &&
      isCommandHookArgs((raw as Json)['args']);
    for (const [key, item] of Object.entries(raw)) {
      let child = context;
      if (context === 'root') child = key === 'hooks' ? 'hooks' : 'settings';
      if (execHook && (key === 'args' || key === 'command')) child = 'exec';
      resolvedSecrets(item, (resolved as Json)[key], hidden, secrets, child);
    }
  }
}

/**
 * What a Mod reads of the environment and the settings, with the
 * credentials this session's own settings and environment identify left
 * out. It is a best effort, decided from what is current: a credential the
 * settings do not identify, or one inherited from a process whose settings
 * differ, can stay readable.
 */
export function modHostReads(
  settings: LoadedSettings,
  env: NodeJS.ProcessEnv = process.env,
): Omit<ModHostReads, 'messages'> {
  const includeProject = settings.isTrusted && settings.workspaceSettingsActive;
  const rule = () => {
    const scopes = [
      settings.systemDefaults,
      settings.user,
      ...(includeProject ? [settings.workspace] : []),
      settings.system,
    ];
    const hidden = hiddenVariables(
      scopes.map((scope) => scope.originalSettings),
      [settings.merged, ...scopes.map((scope) => scope.settings)],
    );
    const secrets = new Set<string>();
    for (const [name, value] of Object.entries(env))
      if (value && hidden(name)) secrets.add(value);
    for (const scope of scopes)
      resolvedSecrets(scope.originalSettings, scope.settings, hidden, secrets);
    const held = [...secrets].filter(
      (secret) => secret.length >= MIN_SECRET_LENGTH,
    );
    const holdsSecret = (value: string) =>
      held.some((secret) => value.includes(secret));
    return { hidden, holdsSecret };
  };

  const withoutCredentials = (
    value: unknown,
    drops: (path: Path, value: string) => boolean,
    path: Path = [],
  ): unknown => {
    const kept = (item: unknown, at: Path) =>
      isServerSecrets(at) || (typeof item === 'string' && drops(at, item))
        ? []
        : [withoutCredentials(item, drops, at)];
    if (Array.isArray(value))
      return value.flatMap((item, i) => kept(item, [...path, String(i)]));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value).flatMap(([key, item]) =>
        kept(item, [...path, key]).map((clean) => [key, clean]),
      ),
    );
  };

  return {
    env: (name) => {
      const value = env[name];
      if (typeof value !== 'string') return undefined;
      const { hidden, holdsSecret } = rule();
      return hidden(name) || holdsSecret(value) ? undefined : value;
    },
    settings: () => {
      const { hidden, holdsSecret } = rule();
      const drops = (path: Path, value: string) =>
        isCredentialField(path) ||
        (path.length === 2 && path[0] === 'env' && hidden(path[1]!)) ||
        holdsSecret(value);
      const clean = (value: unknown) =>
        withoutCredentials(value, drops) as Json;
      // System defaults name no source a Mod reads; they still count in
      // the merge. An untrusted folder's settings do not apply.
      const layers: ModSettingsLayer[] = [
        { source: 'user' as const, settings: settings.user.settings },
        ...(includeProject
          ? [
              {
                source: 'project' as const,
                settings: settings.workspace.settings,
              },
            ]
          : []),
        { source: 'policy' as const, settings: settings.system.settings },
      ]
        .filter((layer) => Object.keys(layer.settings).length)
        .map((layer) => ({ ...layer, settings: clean(layer.settings) }));
      return { layers, merged: clean(settings.merged) };
    },
  };
}
