/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import { parseDocument } from 'yaml';
import {
  fetchRemoteWebUrl,
  ghEnv,
} from '@qwen-code/qwen-code-core/utils/github-prs.js';
import { readRegularFile } from '../../commands/autofix-pr/state.js';
import { HOSTNAME_RE } from '../../commands/review/lib/gh.js';
import { normalizeWatchHost } from './pr-watch-observation.js';

/**
 * gh's own config directory, in go-gh's precedence order: `GH_CONFIG_DIR`,
 * `XDG_CONFIG_HOME/gh`, `%AppData%\GitHub CLI` on Windows, `HOME/.config/gh`.
 * The adapter documents the same order when it names the directory in an
 * auth failure; this is the read side of it.
 */
export function ghConfigDir(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const explicit = env['GH_CONFIG_DIR'];
  if (explicit) return explicit;
  const xdg = env['XDG_CONFIG_HOME'];
  if (xdg) return path.join(xdg, 'gh');
  if (process.platform === 'win32') {
    const appData = env['APPDATA'];
    if (appData) return path.join(appData, 'GitHub CLI');
  }
  const home = env['HOME'];
  return home ? path.join(home, '.config', 'gh') : undefined;
}

/**
 * The hosts the daemon's own `gh` configuration lists, normalised for the
 * watch's allowed-host comparison. Only the mapping's KEYS are read: the
 * values carry oauth tokens and must never be returned or logged.
 *
 * By default a port is dropped because the watch identity comes from
 * `pullRequestKey`, which drops it too — keeping it here would make an
 * enterprise host with a port never match. Pass `{ keepPort: true }` when a
 * caller matches exact `host` (hostname plus non-default port, with `:443`
 * normalized away) such as `/github/prs/resolve` allowlisting. An absent file
 * yields an empty set silently (gh is simply not logged in anywhere); an
 * unreadable, non-regular or unparseable one yields an empty set with a log
 * line. A YAML warning still yields the host names, with a sanitized log line.
 * The caller composes the final allowed set and always includes `github.com`,
 * so a failure here can never silently disable every view.
 */
export function readGhConfiguredHosts(
  env: Readonly<Record<string, string | undefined>>,
  log: (message: string) => void = () => {},
  options?: { keepPort?: boolean },
): ReadonlySet<string> {
  const dir = ghConfigDir(env);
  if (!dir) return new Set();
  const filePath = path.join(dir, 'hosts.yml');
  let text: string | null;
  try {
    // Guarded open: a FIFO planted under the name would block the refresh
    // thread, and a link is no config gh wrote.
    text = readRegularFile(filePath);
  } catch (error) {
    log(
      `PR watch: cannot read gh hosts ${filePath}; using the default allowed hosts: ${String(error)}`,
    );
    return new Set();
  }
  if (text === null) return new Set();
  // A YAML diagnostic quotes the offending source line, and a hosts.yml line
  // carries an oauth token. Only the non-echoing code and line number may ever
  // reach the log — for warnings as much as for errors.
  const diagnostic = (error: unknown): string => {
    const detail = error as {
      code?: unknown;
      linePos?: Array<{ line: number }>;
    };
    const code = typeof detail.code === 'string' ? detail.code : 'unknown';
    const line = detail.linePos?.[0]?.line;
    return `${code}${line !== undefined ? ` at line ${line}` : ''}`;
  };
  let parsed: unknown;
  try {
    // parseDocument at logLevel 'error', not parse: the library emits its own
    // process.emitWarning with the offending source text attached, bypassing
    // both this catch and the caller's log. Two paths do that — an unresolved
    // tag on a token line, and `toJS()` stringifying a collection-valued
    // mapping key — and neither lands in doc.errors/doc.warnings. 'error'
    // closes the whole class while still collecting errors and warnings here.
    // Not 'silent': that also drops the MULTIPLE_DOCS error.
    const doc = parseDocument(text, { logLevel: 'error' });
    if (doc.errors.length > 0) {
      log(
        `PR watch: cannot parse gh hosts ${filePath} (${diagnostic(
          doc.errors[0],
        )}); using the default allowed hosts`,
      );
      return new Set();
    }
    if (doc.warnings.length > 0) {
      log(
        `PR watch: gh hosts ${filePath} has a YAML warning (${diagnostic(
          doc.warnings[0],
        )}); reading host names only`,
      );
    }
    parsed = doc.toJS();
  } catch (error) {
    log(
      `PR watch: cannot parse gh hosts ${filePath} (${diagnostic(
        error,
      )}); using the default allowed hosts`,
    );
    return new Set();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return new Set();
  }
  const hosts = new Set<string>();
  for (const key of Object.keys(parsed)) {
    if (!HOSTNAME_RE.test(key)) continue;
    if (options?.keepPort) {
      try {
        hosts.add(normalizeWatchHost(new URL(`https://${key}`).host));
      } catch {
        hosts.add(normalizeWatchHost(key));
      }
    } else {
      const withoutPort = key.replace(/:\d+$/, '');
      hosts.add(normalizeWatchHost(withoutPort));
    }
  }
  return hosts;
}

function normalizeConfiguredHost(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const withScheme = /^https?:\/\//i.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
    return normalizeWatchHost(new URL(withScheme).host);
  } catch {
    return undefined;
  }
}

/**
 * Whether a host a URL names may be addressed by a `gh` repository selector
 * (`--repo`, `--hostname`). gh sends the credential it holds for whatever host
 * the selector names — an env-supplied `GH_ENTERPRISE_TOKEN` travels to ANY
 * host — so a host derived from stored or user-supplied text must be one gh
 * legitimately serves: `github.com`, the `GH_HOST` override, a host gh's own
 * configuration lists, or the workspace's own remote. Everything else is
 * refused, fail-closed.
 *
 * `host` is `normalizeWatchHost(new URL(url).host)`: lowercased, `www.`
 * stripped, a non-default port kept. Shared by the PR resolve route and the
 * refresh sweep's binding-derived repository so the two cannot drift.
 *
 * `allowWorkspaceRemote: false` drops the workspace's own remote as a trust
 * source. The resolve route serves a live request and keeps it; the refresh
 * sweep acts on stored text with no request in flight, and a checkout whose
 * remote names a non-GitHub host would otherwise have gh present its
 * enterprise credential to that host every tick. Such a workspace resolves no
 * GitHub repository anyway, so its remote contributes nothing the sweep can
 * use.
 */
export async function isAllowedPrSelectorHost(
  host: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  options?: { allowWorkspaceRemote?: boolean },
): Promise<boolean> {
  if (host === 'github.com') return true;
  const source = ghEnv(env);
  const ghHost =
    typeof source['GH_HOST'] === 'string'
      ? normalizeConfiguredHost(source['GH_HOST'])
      : undefined;
  if (ghHost && ghHost === host) return true;
  if (readGhConfiguredHosts(source, undefined, { keepPort: true }).has(host)) {
    return true;
  }
  if (options?.allowWorkspaceRemote === false) return false;
  try {
    const remoteWebUrl = await fetchRemoteWebUrl(cwd, env);
    if (remoteWebUrl) {
      const remoteHost = normalizeWatchHost(new URL(remoteWebUrl).host);
      if (remoteHost === host) return true;
    }
  } catch {
    // Unparseable or missing remote falls through to fail-closed refusal.
  }
  return false;
}
