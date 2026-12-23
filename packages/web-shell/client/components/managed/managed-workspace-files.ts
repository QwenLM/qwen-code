import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { composeSignals } from '../../utils/compose-signals';
import { randomUUID } from '../../utils/random-uuid';
import {
  WorkspaceFileConflict,
  type WorkspaceFileEdit,
} from '../artifacts/workspace-file-edit';
import type { ManagedAgentProvider } from './managed-agent-provider';

const MAX_EDIT_BYTES = 256 * 1024;
const HASH_MISMATCH = 'ssh_runtime_file_hash_mismatch';

export function createManagedWorkspaceFiles(
  api: NonNullable<ManagedAgentProvider['workspaceFiles']>,
  sessionId: string,
  clientId: string,
  signal: AbortSignal,
  setEditable: (editable: boolean) => void,
  message: (kind: 'load' | 'save') => string,
) {
  const options = { clientId, signal };
  let revision: string | undefined;
  let editable = false;
  let latestQuery = 0;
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
        const result = await api.query(
          {
            sessionId,
            directory,
            query: '',
            ...(revision && { expectedScopeRevision: revision }),
            ...(page?.cursor && { cursor: page.cursor }),
          },
          { clientId, signal: combined },
        );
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
        if (request === latestQuery) {
          editable =
            result.maxEditBytes === MAX_EDIT_BYTES &&
            typeof api.save === 'function';
          setEditable(editable);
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

  // A retry of an unconfirmed save polls its receipt, even after a draft edit.
  const pending = new Map<
    string,
    { uploadId: string; expectedHash: string; hash: string }
  >();
  const edit: WorkspaceFileEdit = {
    async read(path, readSignal) {
      const combined = composeSignals([signal, readSignal]);
      combined.throwIfAborted();
      if (!revision) throw new Error(message('load'));
      try {
        const file = await api.read(
          { sessionId, path, editor: true, expectedScopeRevision: revision },
          { clientId, signal: combined },
        );
        combined.throwIfAborted();
        const bytes = new TextEncoder().encode(file.text);
        if (
          file.scopeRevision !== revision ||
          file.path !== path ||
          file.byteLength !== bytes.length ||
          bytes.length > MAX_EDIT_BYTES ||
          file.text.includes('\0') ||
          bytesToHex(sha256(bytes)) !== file.sha256
        )
          throw new Error();
        return { text: file.text, hash: file.sha256, scopeRevision: revision };
      } catch {
        combined.throwIfAborted();
        throw new Error(message('load'));
      }
    },
    async save(path, snapshot, text) {
      signal.throwIfAborted();
      const bytes = new TextEncoder().encode(text);
      if (
        !editable ||
        !api.save ||
        !snapshot.scopeRevision ||
        snapshot.scopeRevision !== revision ||
        bytes.length > MAX_EDIT_BYTES ||
        text.includes('\0')
      )
        throw new Error(message('save'));
      const hash = bytesToHex(sha256(bytes));
      const previous = pending.get(path);
      const uploadId = previous?.uploadId ?? randomUUID();
      let result;
      if (!previous) {
        try {
          result = await api.save(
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
          if (
            !error ||
            typeof error !== 'object' ||
            !('status' in error) ||
            !('code' in error)
          )
            throw new Error(message('save'));
          if (error.status === 409 && error.code === HASH_MISMATCH)
            throw new WorkspaceFileConflict();
          if (error.status !== 503 || error.code !== 'workspace_upload_pending')
            throw new Error(message('save'));
          pending.set(path, { uploadId, expectedHash: snapshot.hash, hash });
        }
      }
      if (!result) {
        const status = await api
          .queryUpload?.(uploadId, options)
          .catch(() => undefined);
        signal.throwIfAborted();
        if (
          !status ||
          status.uploadId !== uploadId ||
          status.scopeRevision !== revision ||
          status.path !== path ||
          status.sha256 !== (previous?.hash ?? hash) ||
          status.state === 'pending'
        )
          throw new Error(message('save'));
        pending.delete(path);
        if (previous && previous.expectedHash !== snapshot.hash)
          throw new Error(message('save'));
        if (status.state === 'failed' && status.code === HASH_MISMATCH)
          throw new WorkspaceFileConflict();
        if (status.state !== 'completed') throw new Error(message('save'));
        result = status;
      }
      signal.throwIfAborted();
      if (
        result.uploadId !== uploadId ||
        result.scopeRevision !== revision ||
        result.path !== path ||
        result.sizeBytes !== bytes.length ||
        result.sha256 !== hash
      )
        throw new Error(message('save'));
      return { hash: result.sha256 };
    },
  };
  return { api, actions, edit };
}
