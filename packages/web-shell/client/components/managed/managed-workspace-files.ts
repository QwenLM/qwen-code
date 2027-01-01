import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { composeSignals } from '../../utils/compose-signals';
import { randomUUID } from '../../utils/random-uuid';
import {
  WORKSPACE_FILE_EDIT_MAX_BYTES,
  WorkspaceFileConflict,
  WorkspaceFileReadError,
  type WorkspaceFileEdit,
} from '../artifacts/workspace-file-edit';
import type { ManagedAgentProvider } from './managed-agent-provider';

const MAX_EDIT_BYTES = WORKSPACE_FILE_EDIT_MAX_BYTES;
const HASH_MISMATCH = 'ssh_runtime_file_hash_mismatch';
const CHANGED = 'ssh_runtime_file_changed';
const SCOPE_CHANGED = 'workspace_file_scope_changed';
const SAVE_CONFLICTS = new Set([HASH_MISMATCH, CHANGED, SCOPE_CHANGED]);
const READ_INVALID = new Set([
  'ssh_runtime_file_unsupported_content',
  'workspace_file_unsupported_content',
]);
const READ_TOO_LARGE = new Set([
  'ssh_runtime_file_too_large',
  'workspace_file_too_large',
]);

interface PendingManagedSave {
  uploadId: string;
  scopeRevision: string;
  expectedHash: string;
  hash: string;
  text: string;
  bytes: number;
}

const MAX_PENDING_SAVES = 16;
const pendingSaves = new Map<string, PendingManagedSave>();

function pendingScopePrefix(
  sessionId: string,
  clientId: string,
  draftKey: string,
) {
  return `${JSON.stringify([sessionId, clientId, draftKey])}\0`;
}

function getPendingSave(key: string) {
  const value = pendingSaves.get(key);
  if (value) {
    pendingSaves.delete(key);
    pendingSaves.set(key, value);
  }
  return value;
}

function setPendingSave(key: string, value: PendingManagedSave) {
  pendingSaves.delete(key);
  pendingSaves.set(key, value);
  while (pendingSaves.size > MAX_PENDING_SAVES) {
    const oldest = pendingSaves.keys().next().value;
    if (oldest === undefined) break;
    pendingSaves.delete(oldest);
  }
}

function clearPendingScope(prefix: string) {
  for (const key of pendingSaves.keys()) {
    if (key.startsWith(prefix)) pendingSaves.delete(key);
  }
}

function prunePendingScope(prefix: string, scopeRevision: string) {
  for (const [key, pending] of pendingSaves) {
    if (key.startsWith(prefix) && pending.scopeRevision !== scopeRevision)
      pendingSaves.delete(key);
  }
}

function errorStatus(error: unknown) {
  if (!error || typeof error !== 'object' || !('status' in error))
    return undefined;
  return typeof error.status === 'number' ? error.status : undefined;
}

function errorCode(error: unknown) {
  if (!error || typeof error !== 'object' || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

export function createManagedWorkspaceFiles(
  api: NonNullable<ManagedAgentProvider['workspaceFiles']>,
  sessionId: string,
  clientId: string,
  signal: AbortSignal,
  setEditable: (editable: boolean) => void,
  message: (kind: 'load' | 'save') => string,
  draftKey = `managed:${sessionId}:${clientId}`,
  onReady?: (scopeRevision: string) => void,
  readOnly = false,
) {
  const options = { clientId, signal };
  let revision: string | undefined;
  let fullRead = false;
  let editable = false;
  let latestQuery = 0;
  // A retry of an unconfirmed save polls its receipt, even after a draft edit
  // or a responsive-layout remount of this panel.
  const pendingPrefix = pendingScopePrefix(sessionId, clientId, draftKey);
  const pendingKey = (path: string) => `${pendingPrefix}${path}`;
  const actions = {
    async listDirectory(
      path: string,
      page?: { cursor?: string; signal?: AbortSignal },
    ) {
      const combined = page?.signal
        ? composeSignals([signal, page.signal])
        : signal;
      combined.throwIfAborted();
      const directory = path || '.';
      const request = ++latestQuery;
      try {
        let result;
        try {
          result = await api.query(
            {
              sessionId,
              directory,
              query: '',
              ...(revision && { expectedScopeRevision: revision }),
              ...(page?.cursor && { cursor: page.cursor }),
            },
            { clientId, signal: combined },
          );
        } catch (error) {
          combined.throwIfAborted();
          const scopeChanged =
            request === latestQuery &&
            directory === '.' &&
            !page?.cursor &&
            revision !== undefined &&
            error &&
            typeof error === 'object' &&
            'status' in error &&
            'code' in error &&
            error.status === 409 &&
            error.code === 'workspace_file_scope_changed';
          if (!scopeChanged) throw error;
          revision = undefined;
          clearPendingScope(pendingPrefix);
          result = await api.query(
            { sessionId, directory, query: '' },
            { clientId, signal: combined },
          );
        }
        combined.throwIfAborted();
        if (
          !result.scopeRevision ||
          (revision && revision !== result.scopeRevision) ||
          (!revision && request !== latestQuery) ||
          result.directory !== directory ||
          result.entries.some(
            ({ name }) =>
              !name || name === '.' || name === '..' || /[/\\]/.test(name),
          )
        )
          throw new Error();
        revision = result.scopeRevision;
        prunePendingScope(pendingPrefix, revision);
        if (request === latestQuery) {
          fullRead = !readOnly && result.maxEditBytes === MAX_EDIT_BYTES;
          editable = fullRead && typeof api.save === 'function';
          setEditable(editable);
          onReady?.(revision);
        }
        return {
          entries: result.entries.map(({ name, kind }) => ({
            name,
            kind,
            ignored: false,
          })),
          truncated: result.truncated,
          nextCursor: result.nextCursor,
        };
      } catch {
        combined.throwIfAborted();
        throw new Error(message('load'));
      }
    },
  };

  async function refreshScope(requestSignal: AbortSignal = signal) {
    const request = ++latestQuery;
    const result = await api.query(
      { sessionId, directory: '.', query: '' },
      { clientId, signal: requestSignal },
    );
    requestSignal.throwIfAborted();
    if (
      request === latestQuery &&
      result.scopeRevision &&
      result.directory === '.'
    ) {
      revision = result.scopeRevision;
      prunePendingScope(pendingPrefix, revision);
      onReady?.(revision);
      return revision;
    }
    throw new Error();
  }

  async function scopeConflict(): Promise<never> {
    try {
      await refreshScope();
    } catch {
      signal.throwIfAborted();
    }
    throw new WorkspaceFileConflict();
  }

  async function readSnapshot(
    path: string,
    readSignal: AbortSignal,
    useEditor: boolean,
    retried = false,
  ) {
    const combined = composeSignals([signal, readSignal]);
    combined.throwIfAborted();
    if (!revision) throw new Error(message('load'));
    try {
      const file = await api.read(
        {
          sessionId,
          path,
          ...(useEditor && { editor: true }),
          expectedScopeRevision: revision,
        },
        { clientId, signal: combined },
      );
      combined.throwIfAborted();
      const bytes = new TextEncoder().encode(file.text);
      if (
        file.scopeRevision !== revision ||
        file.path !== path ||
        file.byteLength !== bytes.length ||
        bytesToHex(sha256(bytes)) !== file.sha256
      )
        throw new Error();
      if (readOnly && (!bytes.length || bytes.length > 24 * 1024))
        throw new Error();
      if (bytes.length > MAX_EDIT_BYTES) {
        if (useEditor) throw new WorkspaceFileReadError('tooLarge');
        throw new Error();
      }
      if (file.text.includes('\0')) {
        if (useEditor) throw new WorkspaceFileReadError('invalid');
        throw new Error();
      }
      return { text: file.text, hash: file.sha256, scopeRevision: revision };
    } catch (error) {
      combined.throwIfAborted();
      if (error instanceof WorkspaceFileReadError) throw error;
      const code = errorCode(error);
      if (code === SCOPE_CHANGED && !retried) {
        try {
          await refreshScope(combined);
        } catch {
          combined.throwIfAborted();
          throw new Error(message('load'));
        }
        combined.throwIfAborted();
        return readSnapshot(path, readSignal, useEditor, true);
      }
      if (useEditor) {
        if (code && READ_INVALID.has(code))
          throw new WorkspaceFileReadError('invalid');
        if (code && READ_TOO_LARGE.has(code))
          throw new WorkspaceFileReadError('tooLarge');
      }
      throw new Error(message('load'));
    }
  }

  const preview: WorkspaceFileEdit['read'] = (path, readSignal) =>
    readSnapshot(path, readSignal, fullRead);

  const edit: WorkspaceFileEdit = {
    draftKey,
    read: (path, readSignal) => readSnapshot(path, readSignal, true),
    async save(path, snapshot, text) {
      signal.throwIfAborted();
      const bytes = new TextEncoder().encode(text);
      if (
        !editable ||
        !api.save ||
        !snapshot.scopeRevision ||
        bytes.length > MAX_EDIT_BYTES ||
        text.includes('\0')
      )
        throw new Error(message('save'));
      if (snapshot.scopeRevision !== revision)
        throw new WorkspaceFileConflict();
      const saveApi = api.save;
      const queryUpload = api.queryUpload;
      const hash = bytesToHex(sha256(bytes));
      const key = pendingKey(path);
      const previous = getPendingSave(key);
      const uploadId = previous?.uploadId ?? randomUUID();
      let result;
      if (!previous) {
        if (typeof queryUpload === 'function') {
          setPendingSave(key, {
            uploadId,
            scopeRevision: snapshot.scopeRevision,
            expectedHash: snapshot.hash,
            hash,
            text,
            bytes: bytes.length,
          });
        }
        try {
          result = await saveApi(
            {
              sessionId,
              path,
              expectedScopeRevision: snapshot.scopeRevision,
              expectedSha256: snapshot.hash,
              uploadId,
              text,
            },
            options,
          );
        } catch (error) {
          signal.throwIfAborted();
          const status = errorStatus(error);
          const code = errorCode(error);
          if (status === 409 && code && SAVE_CONFLICTS.has(code)) {
            pendingSaves.delete(key);
            if (code === SCOPE_CHANGED) return await scopeConflict();
            throw new WorkspaceFileConflict();
          }
          if (status !== undefined && status < 500) {
            pendingSaves.delete(key);
            throw new Error(message('save'));
          }
          if (typeof queryUpload !== 'function') {
            pendingSaves.delete(key);
            throw new Error(message('save'));
          }
        }
      }
      if (!result) {
        let status;
        if (typeof queryUpload === 'function') {
          try {
            status = await queryUpload(uploadId, options);
          } catch (error) {
            signal.throwIfAborted();
            const statusCode = errorStatus(error);
            const code = errorCode(error);
            if (statusCode === 409 && code && SAVE_CONFLICTS.has(code)) {
              pendingSaves.delete(key);
              if (code === SCOPE_CHANGED) return await scopeConflict();
              throw new WorkspaceFileConflict();
            }
            if (
              statusCode === 403 ||
              statusCode === 404 ||
              statusCode === 409
            ) {
              pendingSaves.delete(key);
            }
          }
        }
        signal.throwIfAborted();
        if (
          !status ||
          status.uploadId !== uploadId ||
          status.path !== path ||
          status.sha256 !== (previous?.hash ?? hash) ||
          status.state === 'pending'
        )
          throw new Error(message('save'));
        if (
          status.state === 'failed' &&
          status.code &&
          SAVE_CONFLICTS.has(status.code)
        ) {
          pendingSaves.delete(key);
          if (status.code === SCOPE_CHANGED) return await scopeConflict();
          throw new WorkspaceFileConflict();
        }
        if (status.scopeRevision !== revision) throw new Error(message('save'));
        pendingSaves.delete(key);
        if (previous && previous.expectedHash !== snapshot.hash)
          throw new Error(message('save'));
        if (status.state !== 'completed') throw new Error(message('save'));
        if (previous && previous.hash !== hash) {
          if (status.sizeBytes !== previous.bytes)
            throw new Error(message('save'));
          return {
            superseded: { hash: previous.hash, text: previous.text },
          };
        }
        result = status;
      }
      signal.throwIfAborted();
      if (
        result.uploadId !== uploadId ||
        result.scopeRevision !== revision ||
        result.path !== path ||
        result.sizeBytes !== bytes.length ||
        result.sha256 !== hash
      ) {
        pendingSaves.delete(key);
        throw new Error(message('save'));
      }
      pendingSaves.delete(key);
      return { hash: result.sha256 };
    },
  };
  return { api, sessionId, clientId, actions, preview, edit };
}
