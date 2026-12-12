import { invokeDesktop } from '../utils/externalOpen';

/**
 * The only catalogs the desktop shell persists outside the page. The Web Shell
 * is served from an ephemeral loopback origin, so localStorage written by one
 * launch is unreachable on the next; these keys instead travel through the
 * shell's `shell_state_*` commands. Keep this list in sync with
 * `SHELL_STATE_KEYS` in packages/desktop/src-tauri/src/desktop_state.rs.
 */
export const REMOTE_CONNECTIONS_KEY = 'qwen-remote-connections';
export const WORKSPACE_HOSTS_KEY = 'qwen-workspace-hosts';
export const SHELL_STATE_KEYS = [
  REMOTE_CONNECTIONS_KEY,
  WORKSPACE_HOSTS_KEY,
] as const;

export type ShellStateKey = (typeof SHELL_STATE_KEYS)[number];

const SHELL_NONCE_STORAGE_KEY = 'qwen-shell-nonce';

interface Catalog {
  value: string | null;
  writable: boolean;
  pending?: Promise<void>;
}

const catalogs = new Map<ShellStateKey, Catalog>();
let hydration: Promise<void> | undefined;
let shellNonce: string | undefined;

/**
 * The per-launch value Rust appends beside `token=` in the boot fragment. The
 * `shell_state_*` commands require it because Tauri reports the top-level
 * document's URL: a cross-origin frame inside the Web Shell clears the origin
 * check on Windows, so the nonce is the only piece left. It is removed from the
 * URL as soon as it is read: a sandboxed `srcdoc` frame inherits this
 * document's base URL — fragment included — and could otherwise read it. Session
 * storage keeps it across an in-app reload that drops the fragment; memory keeps
 * every call in this document on the same value.
 */
function readShellNonce(): string {
  if (shellNonce !== undefined) return shellNonce;
  try {
    const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const fromHash = params.get('shell');
    if (fromHash) {
      shellNonce = fromHash;
      stripShellParam(params);
      try {
        window.sessionStorage.setItem(SHELL_NONCE_STORAGE_KEY, fromHash);
      } catch {
        // This document's own memory is enough.
      }
      return shellNonce;
    }
    shellNonce = window.sessionStorage.getItem(SHELL_NONCE_STORAGE_KEY) ?? '';
  } catch {
    shellNonce = '';
  }
  return shellNonce;
}

/** Rewrites the fragment without `shell=`, keeping the rest of it intact. */
function stripShellParam(params: URLSearchParams): void {
  params.delete('shell');
  const rest = params.toString();
  try {
    window.history.replaceState(
      window.history.state,
      '',
      `${window.location.pathname}${window.location.search}${rest ? `#${rest}` : ''}`,
    );
  } catch {
    // The nonce is already captured; a URL this document cannot rewrite must
    // not cost it the session.
  }
}

function readLocal(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

// Older builds stored the local daemon alongside remote hosts. Its port
// changes at every launch, so omit it during one-time migration.
function migratedValue(key: ShellStateKey, value: string): string | null {
  if (key !== WORKSPACE_HOSTS_KEY) return value;
  try {
    const hosts: unknown = JSON.parse(value);
    if (!Array.isArray(hosts)) return null;
    if (hosts.length === 0) return value;
    const kept = hosts.filter(
      (host) =>
        !(
          host !== null &&
          typeof host === 'object' &&
          (host as { origin?: unknown }).origin === window.location.origin
        ),
    );
    return kept.length > 0 ? JSON.stringify(kept) : null;
  } catch {
    return null;
  }
}

export function readShellState(key: ShellStateKey): string | null {
  if (!invokeDesktop()) return readLocal(key);
  return catalogs.get(key)?.value ?? null;
}

async function retryOnce<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    return operation();
  }
}

export function writeShellState(key: ShellStateKey, value: string): void {
  const invoke = invokeDesktop();
  if (!invoke) {
    try {
      window.localStorage.setItem(key, value);
    } catch {
      // Storage can be unavailable in a browser.
    }
    return;
  }

  const catalog = catalogs.get(key);
  if (!catalog) return;
  catalog.value = value;
  // A partial snapshot must never replace a catalog we couldn't read.
  if (!catalog.writable) return;

  // Serialize writes per key. A retry must finish before the next snapshot.
  const save = async () => {
    try {
      await retryOnce(() =>
        invoke('shell_state_write', { key, value, nonce: readShellNonce() }),
      );
    } catch {
      console.warn('Desktop catalog changes are only in memory:', key);
    }
  };
  catalog.pending = catalog.pending ? catalog.pending.then(save) : save();
}

export function hydrateShellState(): Promise<void> {
  const invoke = invokeDesktop();
  if (!invoke) return Promise.resolve();
  hydration ??= Promise.all(
    SHELL_STATE_KEYS.map(async (key) => {
      let native: unknown;
      try {
        native = await retryOnce(() =>
          invoke('shell_state_read', { key, nonce: readShellNonce() }),
        );
        if (native !== null && typeof native !== 'string')
          throw Error('Invalid catalog response');
      } catch {
        catalogs.set(key, { value: null, writable: false });
        console.warn(
          'Desktop catalog unavailable. Changes are session-only:',
          key,
        );
        return;
      }

      // Only a confirmed missing key permits migration. A reused port can
      // still hold a stale copy from a previous launch.
      const local = readLocal(key);
      const legacy =
        native === null && local !== null ? migratedValue(key, local) : null;
      const catalog: Catalog = {
        value: native ?? legacy,
        writable: true,
      };
      catalogs.set(key, catalog);
      if (local === null) return;
      try {
        if (legacy !== null) {
          await retryOnce(() =>
            invoke('shell_state_write', {
              key,
              value: legacy,
              nonce: readShellNonce(),
            }),
          );
        }
        window.localStorage.removeItem(key);
      } catch {
        // Keep legacy data for the next migration attempt.
      }
    }),
  ).then(() => undefined);
  return hydration;
}
