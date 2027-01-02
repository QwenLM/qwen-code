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

class PickerDenied extends DOMException {}

export async function capturePreviewFrame(
  frame: HTMLIFrameElement,
  signal: AbortSignal,
  onSample?: () => void,
) {
  const { CropTarget, ImageCapture } = platform;
  if (!CropTarget || !ImageCapture) throw new Error();
  const options = { video: true, audio: false, preferCurrentTab: true };
  const stream = await navigator.mediaDevices
    .getDisplayMedia(options)
    .catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'NotAllowedError')
        throw new PickerDenied(error.message, error.name);
      throw error;
    });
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
    const capture = new ImageCapture(track);
    const sample = () =>
      capture.grabFrame().then((bitmap) => {
        if (cancelled) bitmap.close();
        // Measure with the browser sharing bar still present, before track.stop().
        else onSample?.();
        return bitmap;
      });
    try {
      return await Promise.race([sample(), cancellation]);
    } catch (error) {
      // Chromium sometimes rejects the first post-crop grab with no reason.
      if (error !== undefined || cancelled) throw error;
      return await Promise.race([sample(), cancellation]);
    }
  } finally {
    clearTimeout(timer);
    if (cancel) signal.removeEventListener('abort', cancel);
    for (const track of stream.getTracks()) {
      if (cancel) track.removeEventListener('ended', cancel);
      track.stop();
    }
  }
}

type CaptureProps = {
  frame: RefObject<HTMLIFrameElement | null>;
  active?: boolean;
  geometry?: string;
  viewport?: RefObject<HTMLDivElement | null>;
  revision?: number;
};
type Pair = Comparison & { region?: { crop: Rect; geometry: string } };

function encode(canvas: HTMLCanvasElement) {
  const src = canvas.toDataURL('image/png');
  const data = src.split(',')[1];
  if (!data || data.length * 0.75 > MAX_IMAGE_ATTACHMENT_DATA_BYTES)
    throw new Error();
  return { src, data };
}

export function WebPreviewCapture(props: CaptureProps) {
  const draft = useContext(PreviewDraftContext);
  return draft ? (
    <Capture key={draft.sessionKey} {...props} draft={draft} />
  ) : null;
}

function Capture(props: CaptureProps & { draft: Draft }) {
  const [images, setImages] = useState<Pair>({});
  return (
    <CaptureDialog
      key={props.revision}
      {...props}
      images={images}
      setImages={setImages}
    />
  );
}

function CaptureDialog({
  draft,
  frame,
  geometry,
  viewport,
  active = true,
  images,
  setImages,
}: CaptureProps & {
  draft: Draft;
  images: Pair;
  setImages: (images: Pair) => void;
}) {
  const { t, language } = useI18n();
  const copy = comparisonMessages[language];
  const visible = active && !draft.blocked;
  const [sourceGeometry, setSourceGeometry] = useState<string>();
  const [slider, setSlider] = useState(false);
  const [reselect, setReselect] = useState(false);
  const [crop, setCrop] = useState<Rect>();
  const [boxes, setBoxes] = useState<Rect[]>([]);
  const [rect, setRect] = useState(empty);
  const currentGeometry = useRef(geometry);
  useLayoutEffect(() => {
    currentGeometry.current = geometry;
  }, [geometry]);
  const supported =
    platform.CropTarget &&
    platform.ImageCapture &&
    typeof navigator.mediaDevices?.getDisplayMedia === 'function';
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
  const trigger = useRef<HTMLButtonElement>(null);
  const wasBusy = useRef(false);
  useLayoutEffect(() => {
    if (!visible && busy) close();
    if (wasBusy.current && !busy && !open) trigger.current?.focus();
    wasBusy.current = visible && busy;
  });
  async function load(
    source: File | HTMLIFrameElement,
    region?: Pair['region'],
  ) {
    const measure = () => {
      if (source instanceof File) return undefined;
      const { width, height } = source.getBoundingClientRect();
      return JSON.stringify([
        currentGeometry.current,
        viewport?.current?.scrollLeft,
        viewport?.current?.scrollTop,
        width,
        height,
        window.devicePixelRatio,
      ]);
    };
    const start = measure();
    let sampled: string | undefined;
    setCrop(undefined);
    setBoxes([]);
    setRect(empty);
    setReselect(false);
    setSlider(false);
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setFailed(false);
    try {
      const result =
        source instanceof File
          ? await createImageBitmap(source)
          : await capturePreviewFrame(source, controller.signal, () => {
              sampled = measure();
            });
      if (controller.signal.aborted) return result.close();
      if (result.width * result.height > 32_000_000) {
        result.close();
        throw new Error();
      }
      const signature =
        sampled && source === frame.current
          ? JSON.stringify([start, sampled, result.width, result.height])
          : undefined;
      if (region && signature === region.geometry) {
        const { x, y, w, h } = region.crop;
        if (x + w <= result.width && y + h <= result.height) {
          try {
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext('2d');
            if (!ctx) throw new Error();
            ctx.drawImage(result, x, y, w, h, 0, 0, w, h);
            setImages({
              ...images,
              after: { src: encode(canvas).src, width: w, height: h },
            });
            setSlider(true);
            return;
          } finally {
            result.close();
          }
        }
      }
      setReselect(!!region);
      setSourceGeometry(signature);
      bitmap.current = result;
      setImage(result);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof PickerDenied) return close();
      setFailed(true);
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  if (!visible) return null;
  if (busy)
    return (
      <Button
        autoFocus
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
          ref={trigger}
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
        {image && reselect && !crop && <p role="status">{copy.reselect}</p>}
        {image ? (
          <Editor
            image={image}
            images={images}
            crop={crop}
            setCrop={setCrop}
            boxes={boxes}
            setBoxes={setBoxes}
            rect={rect}
            setRect={setRect}
            compare={(side, snapshot) => {
              const region =
                side === 'after'
                  ? images.region
                  : crop && sourceGeometry
                    ? { crop, geometry: sourceGeometry }
                    : undefined;
              setImages({ ...images, [side]: snapshot, region });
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
            {supported && images.region && (
              <Button
                onClick={() =>
                  frame.current && void load(frame.current, images.region)
                }
              >
                {copy.current}
              </Button>
            )}
            {supported && (
              <Button onClick={() => frame.current && void load(frame.current)}>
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
              initialSlider={slider}
              clear={(side) =>
                setImages(
                  side === 'before'
                    ? { after: images.after }
                    : { ...images, after: undefined },
                )
              }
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
  crop,
  setCrop,
  boxes,
  setBoxes,
  rect,
  setRect,
  compare,
  save,
}: {
  crop?: Rect;
  setCrop: (value?: Rect) => void;
  boxes: Rect[];
  setBoxes: (value: Rect[]) => void;
  rect: Rect;
  setRect: (value: Rect) => void;
  image: ImageBitmap;
  images: Comparison;
  compare: (side: Side, snapshot: NonNullable<Comparison[Side]>) => void;
  save: (value: PromptImage) => void;
}) {
  const { t, language } = useI18n();
  const copy = comparisonMessages[language];
  const canvas = useRef<HTMLCanvasElement>(null);
  const start = useRef<{ x: number; y: number } | undefined>(undefined);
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
      let encoded;
      try {
        ctx?.strokeRect(rect.x, rect.y, rect.w, rect.h);
        encoded = encode(target);
      } finally {
        if (ctx) drawBase(ctx);
      }
      const { src, data } = encoded;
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
              onChange={(event) => {
                const next = {
                  ...rect,
                  [key]: Math.max(0, Math.floor(Number(event.target.value))),
                };
                next.x = Math.min(next.x, width - 1);
                next.y = Math.min(next.y, height - 1);
                next.w = Math.min(next.w, width - next.x);
                next.h = Math.min(next.h, height - next.y);
                setRect(next);
              }}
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
