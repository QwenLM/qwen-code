import { describe, expect, it, vi } from 'vitest';
import type { DaemonSessionClient } from '@qwen-code/sdk/daemon';
import {
  discardPastedImage,
  discardSubmittedPastedImages,
  getPastedImageUpload,
  markPastedImagesSubmitted,
  pastedImageUploadsBlockSubmit,
  startPastedImageUpload,
  subscribePastedImageUploads,
  takePastedImageAttachment,
  type PreparePastedImage,
  type PreparedPastedImage,
} from './pasted-image-uploads';

function makeUpload() {
  const image = { data: 'AA==', media_type: 'image/png' };
  const removeAttachment = vi.fn(async () => true);
  const session = { removeAttachment } as DaemonSessionClient;
  const attachment: PreparedPastedImage = {
    session,
    reference: {
      type: 'image',
      attachmentId: 'pasted.png',
      mimeType: 'image/png',
      size: 1,
    },
  };
  const pending = Promise.withResolvers<PreparedPastedImage>();
  const prepare = vi.fn<PreparePastedImage>(() => pending.promise);
  return { image, removeAttachment, session, attachment, pending, prepare };
}

describe('pasted image uploads', () => {
  it('blocks submission during upload and after failure until the image is removed', async () => {
    const { image, pending, prepare } = makeUpload();
    const listener = vi.fn();
    const unsubscribe = subscribePastedImageUploads(listener);
    startPastedImageUpload(image, prepare);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(pastedImageUploadsBlockSubmit([image])).toBe(true);

    unsubscribe();
    pending.reject(new Error('upload failed'));
    await pending.promise.catch(() => undefined);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getPastedImageUpload(image)).toEqual({ status: 'error' });
    expect(pastedImageUploadsBlockSubmit([image])).toBe(true);

    discardPastedImage(image);
    expect(pastedImageUploadsBlockSubmit([image])).toBe(false);
  });

  it('aborts a removed image and releases an upload that completes after removal', async () => {
    const { image, prepare, pending, attachment, removeAttachment } =
      makeUpload();
    startPastedImageUpload(image, prepare);
    const signal = prepare.mock.calls[0]![1];

    discardPastedImage(image);
    expect(signal.aborted).toBe(true);
    expect(pastedImageUploadsBlockSubmit([image])).toBe(false);

    pending.resolve(attachment);
    await pending.promise;
    expect(removeAttachment).toHaveBeenCalledExactlyOnceWith('pasted.png');
    expect(getPastedImageUpload(image)).toBeUndefined();
  });

  it('keeps a completed upload after submission until the submission is discarded', async () => {
    const { image, prepare, pending, attachment, removeAttachment } =
      makeUpload();
    startPastedImageUpload(image, prepare);
    const signal = prepare.mock.calls[0]![1];
    pending.resolve(attachment);
    await pending.promise;
    expect(pastedImageUploadsBlockSubmit([image])).toBe(false);

    discardSubmittedPastedImages([image]);
    markPastedImagesSubmitted([image]);
    discardPastedImage(image);
    expect(signal.aborted).toBe(false);
    expect(removeAttachment).not.toHaveBeenCalled();

    discardSubmittedPastedImages([image]);
    expect(signal.aborted).toBe(true);
    expect(removeAttachment).toHaveBeenCalledExactlyOnceWith('pasted.png');
    expect(getPastedImageUpload(image)).toBeUndefined();
  });

  it('takes a prepared reference only once for its original session', async () => {
    const { image, prepare, pending, attachment, session, removeAttachment } =
      makeUpload();
    startPastedImageUpload(image, prepare);
    pending.resolve(attachment);
    await pending.promise;

    expect(takePastedImageAttachment(image, session)).toBe(
      attachment.reference,
    );
    expect(takePastedImageAttachment(image, session)).toBeUndefined();
    expect(removeAttachment).not.toHaveBeenCalled();
  });

  it('releases a submitted reference when a different session takes over', async () => {
    const { image, prepare, pending, attachment, session, removeAttachment } =
      makeUpload();
    const otherSession = makeUpload().session;
    startPastedImageUpload(image, prepare);
    pending.resolve(attachment);
    await pending.promise;

    expect(takePastedImageAttachment(image, otherSession)).toBeUndefined();
    expect(removeAttachment).not.toHaveBeenCalled();

    markPastedImagesSubmitted([image]);
    expect(takePastedImageAttachment(image, otherSession)).toBeUndefined();
    expect(removeAttachment).toHaveBeenCalledExactlyOnceWith('pasted.png');
    expect(takePastedImageAttachment(image, session)).toBeUndefined();
  });
});
