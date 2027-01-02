/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useLayoutEffect, useRef, useState } from 'react';
import { MonitorIcon, SmartphoneIcon, ChevronDownIcon } from 'lucide-react';
import { useI18n } from '../../i18n';
import { viewportLabels } from '../../i18n/web-preview-viewport';
import { Button } from '../ui/button';
import { Input } from '../ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '../ui/popover';
import {
  MIN_DIMENSION,
  MAX_DIMENSION,
  type FixedViewport,
  type WebPreviewState,
} from './web-preview';

const mobile = { width: 390, height: 844, zoom: 'fit' } as const;
const presets = [
  [375, 667],
  [430, 932],
  [768, 1024],
  [1280, 720],
  [1440, 900],
] as const;

export function useWebPreviewViewport(
  viewport: WebPreviewState['viewport'],
  active: boolean,
) {
  const ref = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!active || !node) return;
    const measure = () =>
      setBounds({ width: node.clientWidth, height: node.clientHeight });
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [active]);
  const fixed: FixedViewport | undefined =
    viewport === 'desktop'
      ? undefined
      : viewport === 'mobile'
        ? mobile
        : viewport;
  const { width, height } = fixed ?? bounds;
  const scale = !fixed
    ? 1
    : fixed.zoom === 'fit'
      ? Math.min(1, bounds.width / width, bounds.height / height)
      : fixed.zoom / 100;
  return {
    ref,
    fixed,
    label:
      active && width && height
        ? `${width} × ${height} · ${Math.round(scale * 100)}%`
        : '',
    footprint: fixed
      ? { width: width * scale, height: height * scale }
      : undefined,
    style: fixed
      ? { width, height, transform: `scale(${scale})` }
      : { width: '100%' },
  };
}

export function WebPreviewViewport({
  fixed,
  label,
  onChange,
}: {
  fixed?: FixedViewport;
  label: string;
  onChange: (value: WebPreviewState['viewport']) => void;
}) {
  const { language, t } = useI18n();
  const text = viewportLabels[language];
  const zoom = fixed?.zoom ?? 'fit';
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-label={text.viewport}
          aria-description={label}
          title={text.viewport}
        >
          <bdi dir="ltr" className="tabular-nums">
            {label || text.viewport}
          </bdi>
          <ChevronDownIcon />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={text.viewport}
        collisionPadding={8}
        className="max-w-[calc(100vw-1rem)] max-h-[var(--radix-popover-content-available-height)] overflow-auto"
      >
        <div className="flex flex-wrap gap-1">
          {(['desktop', 'mobile'] as const).map((mode) => {
            const selected =
              mode === 'desktop'
                ? !fixed
                : fixed?.width === mobile.width &&
                  fixed.height === mobile.height;
            return (
              <Button
                key={mode}
                type="button"
                variant={selected ? 'secondary' : 'ghost'}
                size="sm"
                aria-pressed={selected}
                className="max-w-full h-auto whitespace-normal py-1.5"
                onClick={() => {
                  if (!selected) {
                    onChange(
                      mode === 'mobile' && fixed ? { ...mobile, zoom } : mode,
                    );
                  }
                  setOpen(false);
                }}
              >
                {mode === 'desktop' ? <MonitorIcon /> : <SmartphoneIcon />}
                {t(`webPreview.${mode}`)}
              </Button>
            );
          })}
        </div>
        <div className="grid grid-cols-3 gap-1">
          {presets.map(([width, height]) => (
            <Button
              key={width}
              size="sm"
              variant="outline"
              aria-pressed={fixed?.width === width && fixed.height === height}
              onClick={() => onChange({ width, height, zoom })}
            >
              {width} px
            </Button>
          ))}
        </div>
        <form
          className="flex items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const width = Number(
              new FormData(event.currentTarget).get('width'),
            );
            onChange({ width, height: fixed?.height ?? 900, zoom });
          }}
        >
          <label className="min-w-0 flex-1">
            {text.width}
            <Input
              key={fixed?.width}
              name="width"
              type="number"
              required
              min={MIN_DIMENSION}
              max={MAX_DIMENSION}
              placeholder={`${MIN_DIMENSION}–${MAX_DIMENSION}`}
              defaultValue={fixed?.width}
            />
          </label>
          <Button type="submit" size="sm">
            {text.apply}
          </Button>
        </form>
        <fieldset disabled={!fixed} className="flex flex-wrap gap-1">
          <legend>{text.zoom}</legend>
          {(['fit', 50, 75, 100] as const).map((value) => (
            <Button
              key={value}
              size="sm"
              variant={zoom === value ? 'secondary' : 'outline'}
              aria-pressed={zoom === value}
              onClick={() => fixed && onChange({ ...fixed, zoom: value })}
            >
              {value === 'fit' ? text.fit : `${value}%`}
            </Button>
          ))}
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              fixed &&
              onChange({ width: fixed.height, height: fixed.width, zoom })
            }
          >
            {text.rotate}
          </Button>
        </fieldset>
      </PopoverContent>
    </Popover>
  );
}
