// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  browserArtifactSave,
  MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES,
  resolveBrowserArtifactSave,
} from './managed-artifact-download';
import { artifact } from './managed-tool-result.test-fixtures';

const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'createObjectURL',
);
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  'revokeObjectURL',
);

afterEach(() => {
  Reflect.deleteProperty(window, 'showSaveFilePicker');
  if (originalCreateObjectURL) {
    Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'createObjectURL');
  }
  if (originalRevokeObjectURL) {
    Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
  } else {
    Reflect.deleteProperty(URL, 'revokeObjectURL');
  }
  vi.restoreAllMocks();
});

describe('browser artifact saving', () => {
  it('opens the picker in the click turn before requesting any authenticated bytes', async () => {
    const write = vi.fn();
    const close = vi.fn();
    const openStream = vi.fn(
      async () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2]));
            controller.close();
          },
        }),
    );
    let choose: (file: {
      createWritable: () => Promise<WritableStream<Uint8Array>>;
    }) => void = () => undefined;
    const picker = vi.fn(
      () =>
        new Promise<{
          createWritable: () => Promise<WritableStream<Uint8Array>>;
        }>((resolve) => {
          choose = resolve;
        }),
    );
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: picker,
    });
    const saving = browserArtifactSave()!(artifact, { openStream });
    expect(picker).toHaveBeenCalledOnce();
    expect(openStream).not.toHaveBeenCalled();
    choose({
      createWritable: async () => new WritableStream({ write, close }),
    });
    await saving;
    expect(openStream).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledWith(
      new Uint8Array([1, 2]),
      expect.anything(),
    );
    expect(close).toHaveBeenCalledOnce();
  });

  it('aborts the selected file when opening the authenticated stream fails', async () => {
    const abort = vi.fn();
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: async () => ({
        createWritable: async () => new WritableStream({ abort }),
      }),
    });
    const failure = new Error('authorization revoked');
    await expect(
      browserArtifactSave()!(artifact, {
        openStream: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    expect(abort).toHaveBeenCalledWith(failure);
  });
  it('aborts the file and source when cancellation arrives after the first chunk', async () => {
    const controller = new AbortController();
    const abort = vi.fn();
    const cancel = vi.fn();
    const close = vi.fn();
    const write = vi.fn(() => controller.abort());
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: async () => ({
        createWritable: async () => new WritableStream({ write, close, abort }),
      }),
    });
    await expect(
      browserArtifactSave()!(artifact, {
        signal: controller.signal,
        openStream: async () =>
          new ReadableStream({
            start(source) {
              source.enqueue(new Uint8Array([1]));
            },
            cancel,
          }),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(write).toHaveBeenCalledOnce();
    expect(abort).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
  });

  it('creates no file when already cancelled before the picker returns', async () => {
    const controller = new AbortController();
    controller.abort();
    const createWritable = vi.fn(async () => new WritableStream());
    const openStream = vi.fn(async () => new ReadableStream());
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: async () => ({ createWritable }),
    });
    await expect(
      browserArtifactSave()!(artifact, {
        signal: controller.signal,
        openStream,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(createWritable).not.toHaveBeenCalled();
    expect(openStream).not.toHaveBeenCalled();
  });

  it('falls back to a bounded Blob download when showSaveFilePicker is unavailable', async () => {
    const createdBlobs: Blob[] = [];
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn((blob: Blob) => {
        createdBlobs.push(blob);
        return 'blob:managed-artifact';
      }),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const downloads: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });

    const capability = resolveBrowserArtifactSave();
    expect(capability?.maxBytes).toBe(MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES);

    const openStream = vi.fn(
      async () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('he'));
            controller.enqueue(new TextEncoder().encode('llo'));
            controller.close();
          },
        }),
    );

    await capability!.save(artifact, { openStream });

    expect(openStream).toHaveBeenCalledOnce();
    expect(downloads).toEqual(['stdout-artifact-1.log']);
    expect(createdBlobs).toHaveLength(1);
    expect(createdBlobs[0]?.type).toBe('application/octet-stream');
    const savedText = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ''));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(createdBlobs[0]!);
    });
    expect(savedText).toBe('hello');

    // Zero-byte outputs also download cleanly as an empty .log file.
    await capability!.save(
      { ...artifact, id: 'empty-1', byte_length: 0 },
      {
        openStream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
      },
    );
    expect(downloads).toEqual(['stdout-artifact-1.log', 'stdout-empty-1.log']);
    expect(createdBlobs[1]?.size).toBe(0);
    anchorClick.mockRestore();
  });

  it('refuses oversized artifacts in Blob fallback before opening any stream', async () => {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const openStream = vi.fn(async () => new ReadableStream<Uint8Array>());
    const capability = resolveBrowserArtifactSave();
    await expect(
      capability!.save(
        {
          ...artifact,
          byte_length: MAX_MANAGED_BROWSER_BLOB_DOWNLOAD_BYTES + 1,
        },
        { openStream },
      ),
    ).rejects.toThrow('limit');
    expect(openStream).not.toHaveBeenCalled();
  });

  it('rejects overlong and truncated streams without triggering a Blob download', async () => {
    const createObjectURL = vi.fn(() => 'blob:never');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectURL,
    });
    const cancel = vi.fn();
    const capability = resolveBrowserArtifactSave()!;

    await expect(
      capability.save(artifact, {
        openStream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(artifact.byte_length + 1));
            },
            cancel,
          }),
      }),
    ).rejects.toThrow('limit');
    expect(cancel).toHaveBeenCalledOnce();
    expect(createObjectURL).not.toHaveBeenCalled();

    await expect(
      capability.save(artifact, {
        openStream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(artifact.byte_length - 1));
              controller.close();
            },
          }),
      }),
    ).rejects.toThrow('incomplete');
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('aborts an in-flight Blob fallback stream without triggering a download', async () => {
    const createObjectURL = vi.fn(() => 'blob:never');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: createObjectURL,
    });
    const controller = new AbortController();
    const cancel = vi.fn();
    const capability = resolveBrowserArtifactSave()!;

    await expect(
      capability.save(artifact, {
        signal: controller.signal,
        openStream: async () =>
          new ReadableStream<Uint8Array>({
            start(source) {
              source.enqueue(new Uint8Array([1]));
              queueMicrotask(() => controller.abort());
            },
            cancel,
          }),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('omits maxBytes when showSaveFilePicker is present', () => {
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: vi.fn(),
    });
    const capability = resolveBrowserArtifactSave();
    expect(capability).toBeDefined();
    expect(capability?.maxBytes).toBeUndefined();
  });

  it('sanitizes unsafe id and stream_role characters in both picker and Blob fallback filenames', async () => {
    const unsafeArtifact = {
      ...artifact,
      id: '../art 1:bad/path',
      stream_role: 'std/out' as typeof artifact.stream_role,
    };

    const showSaveFilePicker = vi.fn().mockResolvedValue({
      createWritable: async () => new WritableStream<Uint8Array>(),
    });
    Object.defineProperty(window, 'showSaveFilePicker', {
      configurable: true,
      value: showSaveFilePicker,
    });
    await resolveBrowserArtifactSave()!.save(unsafeArtifact, {
      openStream: async () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('hello'));
            controller.close();
          },
        }),
    });
    expect(showSaveFilePicker).toHaveBeenCalledWith({
      suggestedName: 'std_out-___art_1_bad_path.log',
    });

    Reflect.deleteProperty(window, 'showSaveFilePicker');
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:sanitized'),
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const downloads: string[] = [];
    const anchorClick = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });
    try {
      await resolveBrowserArtifactSave()!.save(unsafeArtifact, {
        openStream: async () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('hello'));
              controller.close();
            },
          }),
      });
      expect(downloads).toEqual(['std_out-___art_1_bad_path.log']);
    } finally {
      anchorClick.mockRestore();
    }
  });

  it('rejects negative and non-integer byte_length before opening any stream in Blob fallback', async () => {
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(),
    });
    const openStream = vi.fn(
      async () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
    );
    const capability = resolveBrowserArtifactSave()!;

    for (const invalidLength of [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      await expect(
        capability.save(
          { ...artifact, byte_length: invalidLength },
          { openStream },
        ),
      ).rejects.toThrow('Artifact byte identity is invalid');
    }
    expect(openStream).not.toHaveBeenCalled();
  });
});
