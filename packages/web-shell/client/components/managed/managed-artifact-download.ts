import { triggerBlobDownload } from '../artifacts/artifact-download-utils';
import type {
  ManagedArtifact,
  ManagedArtifactSave,
} from './managed-tool-result-types';

/**
 * Maximum artifact size saved via in-memory Blob fallback when the browser
 * does not expose `showSaveFilePicker` and the host does not supply a
 * streaming `saveArtifact` sink.
 */
export const MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES = 16 * 1024 * 1024;

interface FilePickerHost {
  showSaveFilePicker(options: {
    suggestedName: string;
  }): Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;
}

export interface BrowserArtifactSaveCapability {
  save: ManagedArtifactSave;
  maxBytes?: number;
}

function managedArtifactFilename(artifact: ManagedArtifact): string {
  const role = artifact.stream_role.replace(/[^\w-]/g, '_') || 'output';
  const id = artifact.id.replace(/[^\w-]/g, '_') || 'artifact';
  return `${role}-${id}.log`;
}

export function resolveBrowserArtifactSave():
  | BrowserArtifactSaveCapability
  | undefined {
  if (typeof window === 'undefined') {
    return undefined;
  }
  if (
    'showSaveFilePicker' in window &&
    typeof window.showSaveFilePicker === 'function'
  ) {
    return {
      save: async (artifact, { signal, openStream }) => {
        const file = await (
          window as unknown as FilePickerHost
        ).showSaveFilePicker({
          suggestedName: managedArtifactFilename(artifact),
        });
        signal?.throwIfAborted();
        const writable = await file.createWritable();
        let stream: ReadableStream<Uint8Array>;
        try {
          stream = await openStream();
        } catch (error) {
          await writable.abort(error).catch(() => undefined);
          throw error;
        }
        await stream.pipeTo(writable, { signal });
      },
    };
  }
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return undefined;
  }
  return {
    maxBytes: MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES,
    save: async (artifact, { signal, openStream }) => {
      signal?.throwIfAborted();
      if (
        !Number.isSafeInteger(artifact.byte_length) ||
        artifact.byte_length < 0
      ) {
        throw new Error('Artifact byte identity is invalid');
      }
      if (artifact.byte_length > MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES) {
        throw new Error(
          `Artifact exceeds the ${MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES} byte browser download limit`,
        );
      }
      const stream = await openStream();
      const reader = stream.getReader();
      const chunks: Array<Uint8Array<ArrayBuffer>> = [];
      let received = 0;
      const onAbort = () => {
        void reader.cancel(signal?.reason).catch(() => undefined);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      try {
        while (true) {
          signal?.throwIfAborted();
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          received += value.byteLength;
          if (
            received > MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES ||
            received > artifact.byte_length
          ) {
            throw new Error(
              'Artifact download exceeds its browser download limit',
            );
          }
          chunks.push(
            value.buffer instanceof ArrayBuffer &&
              value.byteOffset === 0 &&
              value.byteLength === value.buffer.byteLength
              ? (value as Uint8Array<ArrayBuffer>)
              : value.slice(),
          );
        }
        signal?.throwIfAborted();
        if (received !== artifact.byte_length) {
          throw new Error('Artifact download is incomplete');
        }
      } catch (error) {
        await reader.cancel(error).catch(() => undefined);
        signal?.throwIfAborted();
        throw error;
      } finally {
        signal?.removeEventListener('abort', onAbort);
        reader.releaseLock();
      }
      triggerBlobDownload(
        new Blob(chunks, { type: 'application/octet-stream' }),
        managedArtifactFilename(artifact),
      );
    },
  };
}

export function browserArtifactSave(): ManagedArtifactSave | undefined {
  return resolveBrowserArtifactSave()?.save;
}
