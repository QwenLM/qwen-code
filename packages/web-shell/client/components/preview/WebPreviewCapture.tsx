/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from 'react';
import { CameraIcon, XIcon } from 'lucide-react';
import type { PromptImage } from '../../adapters/promptTypes';
import { useI18n } from '../../i18n';
import { MAX_IMAGE_ATTACHMENT_DATA_BYTES } from '../../utils/imageIngestion';
import { Button } from '../ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DialogTrigger,
} from '../ui/dialog';
import { Input } from '../ui/input';
import { comparisonMessages } from './comparison-messages';
import {
  WebPreviewComparison,
  type Comparison,
  type Side,
} from './WebPreviewComparison';

type Draft = {
  blocked?: boolean;
  sessionKey: string | undefined;
  attach: (image: PromptImage) => boolean;
};
export const PreviewDraftContext = createContext<Draft | undefined>(undefined);

type RegionTrack = MediaStreamTrack & {
  cropTo(target: unknown): Promise<void>;
};
const platform = globalThis as typeof globalThis & {
  CropTarget?: { fromElement(element: Element): Promise<unknown> };
  ImageCapture?: new (track: MediaStreamTrack) => {
    grabFrame(): Promise<ImageBitmap>;
  };
};

export async function capturePreviewFrame(
  frame: HTMLIFrameElement,
  signal: AbortSignal,
) {
  const { CropTarget, ImageCapture } = platform;
  if (!CropTarget || !ImageCapture) throw new Error();
  const options = { video: true, audio: false, preferCurrentTab: true };
  const stream = await navigator.mediaDevices.getDisplayMedia(options);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    signal.throwIfAborted();
    const track = stream.getVideoTracks()[0] as RegionTrack | undefined;
    if (track?.getSettings().displaySurface !== 'browser' || !track.cropTo)
      throw new Error();
    let cancelled = false;
    const cancellation = new Promise<never>((_, reject) => {
      cancel = () => {
        cancelled = true;
        reject(new Error());
      };
      timer = setTimeout(cancel, 5000);
      signal.addEventListener('abort', cancel);
      track.addEventListener('ended', cancel);
    });
    // A tab selection is not proof of self-capture. Never sample before cropTo succeeds.
    const target = await Promise.race([
      CropTarget.fromElement(frame),
      cancellation,
    ]);
    await Promise.race([track.cropTo(target), cancellation]);
    if (cancelled) throw new Error();
    const frameReady = new ImageCapture(track).grabFrame().then((bitmap) => {
      if (cancelled) bitmap.close();
      return bitmap;
    });
    return await Promise.race([frameReady, cancellation]);
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
    for (const track of stream.getTracks()) {
      if (cancel) track.removeEventListener('ended', cancel);
      track.stop();
    }
  }
}

type Frame = RefObject<HTMLIFrameElement | null>;
export function WebPreviewCapture({
  frame,
  active = true,
}: {
  frame: Frame;
  active?: boolean;
}) {
  const draft = useContext(PreviewDraftContext);
  return draft ? (
    <Capture
      key={draft.sessionKey}
      draft={draft}
      frame={frame}
      active={active && !draft.blocked}
    />
  ) : null;
}

function Capture({
  draft,
  frame,
  active,
}: {
  draft: Draft;
  frame: Frame;
  active: boolean;
}) {
  const [images, setImages] = useState<Comparison>({});
  return active ? (
    <CaptureDialog
      draft={draft}
      frame={frame}
      images={images}
      setImages={setImages}
    />
  ) : null;
}

function CaptureDialog({
  draft,
  frame,
  images,
  setImages,
}: {
  draft: Draft;
  frame: Frame;
  images: Comparison;
  setImages: (images: Comparison) => void;
}) {
  const { t } = useI18n();
  const file = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController | undefined>(undefined);
  const bitmap = useRef<ImageBitmap | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [image, setImage] = useState<ImageBitmap>();
  function release() {
    pending.current?.abort();
    bitmap.current?.close();
    bitmap.current = undefined;
  }
  useLayoutEffect(() => release, []);
  function close() {
    release();
    setOpen(false);
    setBusy(false);
    setImage(undefined);
    setFailed(false);
  }
  async function load(source: File | HTMLIFrameElement) {
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      const result =
        source instanceof File
          ? await createImageBitmap(source)
          : await capturePreviewFrame(source, controller.signal);
      if (controller.signal.aborted) return result.close();
      if (result.width * result.height > 32_000_000) {
        result.close();
        throw new Error();
      }
      bitmap.current = result;
      setImage(result);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof DOMException && error.name === 'NotAllowedError')
        return close();
      setFailed(true);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  if (busy)
    return (
      <Button
        type="button"
        size="icon"
        variant="outline"
        onClick={close}
        aria-label={t('common.cancel')}
        title={t('common.cancel')}
      >
        <XIcon />
      </Button>
    );
  return (
    <Dialog
      open={open}
      onOpenChange={(value) => (value ? setOpen(true) : close())}
    >
      <DialogTrigger asChild>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label={t('previewCapture.title')}
          title={t('previewCapture.title')}
        >
          <CameraIcon />
        </Button>
      </DialogTrigger>
      <DialogContent
        className="sm:max-w-3xl"
        onKeyDown={(event) => event.stopPropagation()}
      >
        <DialogTitle>{t('previewCapture.title')}</DialogTitle>
        {image ? (
          <Editor
            image={image}
            images={images}
            compare={(side, snapshot) => {
              setImages({ ...images, [side]: snapshot });
              release();
              setImage(undefined);
              setFailed(false);
            }}
            save={(value) => {
              if (draft.attach(value)) close();
              else setFailed(true);
            }}
          />
        ) : (
          <>
            <DialogDescription>{t('previewCapture.crop')}</DialogDescription>
            {platform.CropTarget &&
              platform.ImageCapture &&
              typeof navigator.mediaDevices?.getDisplayMedia === 'function' && (
                <Button
                  onClick={() => frame.current && void load(frame.current)}
                >
                  {t('previewCapture.tab')}
                </Button>
              )}
            <Button variant="outline" onClick={() => file.current?.click()}>
              {t('previewCapture.file')}
            </Button>
            <input
              hidden
              ref={file}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              onChange={(event) => {
                const selected = event.target.files?.[0];
                if (
                  selected &&
                  ['image/png', 'image/jpeg', 'image/webp'].includes(
                    selected.type,
                  )
                )
                  void load(selected);
                else if (selected) setFailed(true);
              }}
            />
            <WebPreviewComparison
              images={images}
              clear={(side) => setImages({ ...images, [side]: undefined })}
            />
          </>
        )}
        {failed && <p role="alert">{t('previewCapture.failed')}</p>}
        <Button variant="outline" onClick={close}>
          {t('common.cancel')}
        </Button>
      </DialogContent>
    </Dialog>
  );
}

const empty = { x: 0, y: 0, w: 0, h: 0 };
type Rect = typeof empty;
function Editor({
  image,
  images,
  compare,
  save,
}: {
  image: ImageBitmap;
  images: Comparison;
  compare: (side: Side, snapshot: NonNullable<Comparison[Side]>) => void;
  save: (value: PromptImage) => void;
}) {
  const { t, language } = useI18n();
  const copy = comparisonMessages[language];
  const canvas = useRef<HTMLCanvasElement>(null);
  const start = useRef<{ x: number; y: number } | undefined>(undefined);
  const [crop, setCrop] = useState<Rect>();
  const [boxes, setBoxes] = useState<Rect[]>([]);
  const [rect, setRect] = useState(empty);
  const [failed, setFailed] = useState(false);
  const width = crop?.w ?? image.width;
  const height = crop?.h ?? image.height;
  const valid =
    rect.w > 0 &&
    rect.h > 0 &&
    rect.x + rect.w <= width &&
    rect.y + rect.h <= height;
  const lineWidth = Math.max(2, Math.round(width / 300));
  const drawBase = useCallback(
    (ctx: CanvasRenderingContext2D) => {
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(
        image,
        crop?.x ?? 0,
        crop?.y ?? 0,
        width,
        height,
        0,
        0,
        width,
        height,
      );
      ctx.lineWidth = lineWidth;
      ctx.strokeStyle = '#ef2222';
      for (const box of boxes) ctx.strokeRect(box.x, box.y, box.w, box.h);
    },
    [image, crop, width, height, boxes, lineWidth],
  );
  useLayoutEffect(() => {
    const ctx = canvas.current!.getContext('2d');
    if (!ctx) return setFailed(true);
    drawBase(ctx);
  }, [drawBase]);
  function point(event: PointerEvent<HTMLCanvasElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: Math.round(
        width *
          Math.min(
            1,
            Math.max(0, (event.clientX - bounds.left) / bounds.width),
          ),
      ),
      y: Math.round(
        height *
          Math.min(
            1,
            Math.max(0, (event.clientY - bounds.top) / bounds.height),
          ),
      ),
    };
  }
  function move(event: PointerEvent<HTMLCanvasElement>) {
    if (
      !start.current ||
      !event.currentTarget.hasPointerCapture(event.pointerId)
    )
      return;
    const { x, y } = point(event);
    const a = start.current;
    setRect({
      x: Math.min(x, a.x),
      y: Math.min(y, a.y),
      w: Math.abs(x - a.x),
      h: Math.abs(y - a.y),
    });
  }
  function confirm(side?: Side) {
    try {
      const target = canvas.current!;
      const ctx = valid ? target.getContext('2d') : null;
      let src: string;
      try {
        ctx?.strokeRect(rect.x, rect.y, rect.w, rect.h);
        src = target.toDataURL('image/png');
      } finally {
        if (ctx) drawBase(ctx);
      }
      const data = src.split(',')[1];
      if (!data || data.length * 0.75 > MAX_IMAGE_ATTACHMENT_DATA_BYTES)
        throw new Error();
      if (side) compare(side, { src, width, height });
      else save({ data, media_type: 'image/png' });
    } catch {
      setFailed(true);
    }
  }
  return (
    <>
      <DialogDescription>
        {t(crop ? 'previewCapture.mark' : 'previewCapture.crop')}
      </DialogDescription>
      <div className="relative mx-auto w-fit max-w-full">
        <canvas
          ref={canvas}
          width={width}
          height={height}
          className="block max-h-[48dvh] max-w-full touch-none cursor-crosshair"
          aria-label={t('previewCapture.title')}
          onPointerDown={(event) => {
            if (!event.isPrimary || event.button !== 0) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            start.current = point(event);
            setRect(empty);
          }}
          onPointerMove={move}
          onPointerUp={move}
          onLostPointerCapture={() => {
            start.current = undefined;
          }}
        />
        {valid && (
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 size-full"
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="none"
          >
            {!crop && (
              <path
                fill="black"
                fillOpacity={0.5}
                fillRule="evenodd"
                d={`M0 0H${width}V${height}H0Z M${rect.x} ${rect.y}h${rect.w}v${rect.h}h-${rect.w}Z`}
              />
            )}
            <rect
              x={rect.x}
              y={rect.y}
              width={rect.w}
              height={rect.h}
              fill="none"
              stroke="#ef2222"
              strokeWidth={lineWidth}
            />
          </svg>
        )}
      </div>
      <div className="grid grid-cols-4 gap-2" dir="ltr">
        {(['x', 'y', 'w', 'h'] as const).map((key) => (
          <label key={key}>
            {key.toUpperCase()}
            <Input
              type="number"
              min={0}
              value={rect[key] || ''}
              placeholder="0"
              onChange={(event) =>
                setRect({
                  ...rect,
                  [key]: Math.max(0, Math.floor(Number(event.target.value))),
                })
              }
            />
          </label>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          onClick={() => {
            setCrop(undefined);
            setBoxes([]);
            setRect(empty);
            setFailed(false);
          }}
        >
          {t('previewCapture.reset')}
        </Button>
        <Button
          variant={crop ? 'outline' : 'default'}
          disabled={!valid}
          onClick={() => {
            if (crop) setBoxes([...boxes, rect]);
            else setCrop(rect);
            setRect(empty);
          }}
        >
          {t(crop ? 'previewCapture.box' : 'previewCapture.apply')}
        </Button>
        {crop && (
          <>
            <Button onClick={() => confirm()}>
              {t('previewCapture.save')}
            </Button>
            <Button variant="outline" onClick={() => confirm('before')}>
              {images.before ? copy.replaceBefore : copy.setBefore}
            </Button>
            <Button variant="outline" onClick={() => confirm('after')}>
              {images.after ? copy.replaceAfter : copy.setAfter}
            </Button>
          </>
        )}
      </div>
      {failed && <p role="alert">{t('previewCapture.failed')}</p>}
    </>
  );
}
