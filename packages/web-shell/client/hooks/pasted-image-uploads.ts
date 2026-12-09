import type {
  DaemonSessionAttachmentReference,
  DaemonSessionClient,
} from '@qwen-code/sdk/daemon';
import {
  useCallback,
  useSyncExternalStore,
  type MutableRefObject,
} from 'react';
import type { PromptImage } from '../adapters/promptTypes.js';
import type { DaemonSessionActions } from '../daemon/session/types.js';

export interface PreparedPastedImage {
  session: DaemonSessionClient;
  reference: DaemonSessionAttachmentReference;
}

export type PreparePastedImage = (
  image: PromptImage,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
) => Promise<PreparedPastedImage | undefined>;

export function usePreparePastedImage(
  actions: Pick<DaemonSessionActions, 'preparePastedImage'>,
  connection: MutableRefObject<{ sessionId?: string }>,
  ensureSession: MutableRefObject<() => Promise<string>>,
) {
  return useCallback<PreparePastedImage>(
    async (image, signal, onProgress) => {
      const sessionId =
        connection.current.sessionId ?? (await ensureSession.current());
      signal.throwIfAborted();
      return await actions.preparePastedImage?.(image, {
        sessionId,
        signal,
        onProgress,
      });
    },
    [actions, connection, ensureSession],
  );
}

type PastedImageUpload =
  | { status: 'uploading'; progress: number }
  | { status: 'done'; attachment: PreparedPastedImage }
  | { status: 'error' };

const uploads = new WeakMap<
  object,
  {
    controller: AbortController;
    upload: PastedImageUpload;
    submitted?: boolean;
  }
>();
const listeners = new Set<() => void>();
let version = 0;

function notify() {
  version++;
  for (const listener of listeners) listener();
}

export function subscribePastedImageUploads(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPastedImageUploadVersion() {
  return version;
}

export function usePastedImageUploadUpdates() {
  useSyncExternalStore(
    subscribePastedImageUploads,
    getPastedImageUploadVersion,
    getPastedImageUploadVersion,
  );
}

export function getPastedImageUpload(image: PromptImage) {
  return uploads.get(image)?.upload;
}

export function pastedImageUploadsBlockSubmit(images: readonly PromptImage[]) {
  return images.some((image) => {
    const upload = getPastedImageUpload(image);
    return upload !== undefined && upload.status !== 'done';
  });
}

function release({ session, reference }: PreparedPastedImage) {
  void session.removeAttachment(reference.attachmentId).catch(() => undefined);
}

export function startPastedImageUpload(
  image: PromptImage,
  prepare: PreparePastedImage,
) {
  const controller = new AbortController();
  const entry: { controller: AbortController; upload: PastedImageUpload } = {
    controller,
    upload: { status: 'uploading', progress: 0 },
  };
  uploads.set(image, entry);
  notify();
  const { signal } = controller;
  void prepare(image, signal, (progress) => {
    if (signal.aborted) return;
    entry.upload = { status: 'uploading', progress };
    notify();
  }).then(
    (attachment) => {
      if (signal.aborted) {
        if (attachment) release(attachment);
        return;
      }
      if (attachment) entry.upload = { status: 'done', attachment };
      else uploads.delete(image);
      notify();
    },
    () => {
      if (signal.aborted) return;
      entry.upload = { status: 'error' };
      notify();
    },
  );
}

export function startPastedImageUploads(
  images: readonly PromptImage[],
  prepare: PreparePastedImage | undefined,
) {
  if (!prepare) return;
  for (const image of images) startPastedImageUpload(image, prepare);
}

function releasePastedImageUpload(image: object) {
  const entry = uploads.get(image);
  if (!entry) return;
  uploads.delete(image);
  entry.controller.abort();
  if (entry.upload.status === 'done') release(entry.upload.attachment);
  notify();
}

export function discardPastedImage(image: object) {
  if (!uploads.get(image)?.submitted) releasePastedImageUpload(image);
}

export function discardSubmittedPastedImages(
  images: readonly PromptImage[] = [],
) {
  for (const image of images) {
    if (uploads.get(image)?.submitted) releasePastedImageUpload(image);
  }
}

export function markPastedImagesSubmitted(
  images: readonly PromptImage[] = [],
  submitted = true,
) {
  for (const image of images) {
    const entry = uploads.get(image);
    if (entry) entry.submitted = submitted;
  }
}

export function takePastedImageAttachment(
  image: object,
  session: DaemonSessionClient,
): DaemonSessionAttachmentReference | undefined {
  const entry = uploads.get(image);
  if (entry?.upload.status !== 'done') return undefined;
  const { attachment } = entry.upload;
  if (attachment.session !== session) {
    if (entry.submitted) {
      uploads.delete(image);
      release(attachment);
      notify();
    }
    return undefined;
  }
  uploads.delete(image);
  notify();
  return attachment.reference;
}
