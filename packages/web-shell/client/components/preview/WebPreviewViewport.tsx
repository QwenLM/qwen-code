/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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

const presets = [
  [375, 667],
  [390, 844],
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
  const fixed: FixedViewport | undefined =
    viewport === 'desktop'
      ? undefined
      : viewport === 'mobile'
        ? { width: 390, height: 844, zoom: 'fit' }
        : viewport;
  const needsBounds = !fixed || fixed.zoom === 'fit';
  useLayoutEffect(() => {
    const node = ref.current;
    if (!active || !node || !needsBounds) return;
    const measure = () => {
      const width = node.clientWidth;
      const height = node.clientHeight;
      setBounds((prev) =>
        prev.width === width && prev.height === height
          ? prev
          : { width, height },
      );
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, needsBounds]);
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
  const [draftWidth, setDraftWidth] = useState(
    fixed?.width === undefined ? '' : String(fixed.width),
  );
  const [popoverOpen, setPopoverOpen] = useState(false);
  useEffect(() => {
    setDraftWidth(fixed?.width === undefined ? '' : String(fixed.width));
  }, [fixed?.width, fixed?.height, fixed?.zoom]);
  return (
    <>
      {(['desktop', 'mobile'] as const).map((mode) => {
        const selected =
          mode === 'desktop'
            ? !fixed
            : fixed?.width === 390 && fixed.height === 844 && zoom === 'fit';
        return (
          <Button
            key={mode}
            type="button"
            variant={selected ? 'secondary' : 'ghost'}
            size="icon"
            aria-pressed={selected}
            title={t(`webPreview.${mode}`)}
            aria-label={t(`webPreview.${mode}`)}
            onClick={() => {
              setDraftWidth(mode === 'desktop' ? '' : '390');
              onChange(mode);
            }}
          >
            {mode === 'desktop' ? <MonitorIcon /> : <SmartphoneIcon />}
          </Button>
        );
      })}
      <Popover
        open={popoverOpen}
        onOpenChange={(open) => {
          setPopoverOpen(open);
          if (open) {
            setDraftWidth(
              fixed?.width === undefined ? '' : String(fixed.width),
            );
          }
        }}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={label ? `${text.viewport}: ${label}` : text.viewport}
            aria-description={label}
            title={text.viewport}
          >
            {/* A digit change must not wrap the toolbar and resize the measured frame. */}
            <bdi
              dir="ltr"
              className={
                label ? 'min-w-[18ch] text-center tabular-nums' : undefined
              }
            >
              {label || text.viewport}
            </bdi>
            <ChevronDownIcon />
          </Button>
        </PopoverTrigger>
        {/* Unmount on close so a closing Radix layer cannot consume the next Escape. */}
        {popoverOpen && (
          <PopoverContent
            aria-label={text.viewport}
            collisionPadding={8}
            className="max-w-[calc(100vw-1rem)] max-h-[var(--radix-popover-content-available-height)] overflow-auto"
          >
            <div className="grid grid-cols-3 gap-1">
              {presets.map(([width, height]) => {
                const selected =
                  fixed?.width === width && fixed.height === height;
                return (
                  <Button
                    key={width}
                    size="sm"
                    variant={selected ? 'secondary' : 'outline'}
                    aria-pressed={selected}
                    onClick={() => {
                      setDraftWidth(String(width));
                      onChange({ width, height, zoom });
                    }}
                  >
                    {width} px
                  </Button>
                );
              })}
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
                  name="width"
                  type="number"
                  required
                  min={MIN_DIMENSION}
                  max={MAX_DIMENSION}
                  placeholder={`${MIN_DIMENSION}–${MAX_DIMENSION}`}
                  value={draftWidth}
                  onChange={(event) => setDraftWidth(event.target.value)}
                />
              </label>
              <Button type="submit" size="sm">
                {text.apply}
              </Button>
            </form>
            <div className="flex flex-wrap gap-1">
              <fieldset disabled={!fixed} className="flex flex-wrap gap-1">
                <legend>{text.zoom}</legend>
                {(['fit', 50, 75, 100] as const).map((value) => (
                  <Button
                    key={value}
                    size="sm"
                    variant={fixed && zoom === value ? 'secondary' : 'outline'}
                    aria-pressed={!!fixed && zoom === value}
                    onClick={() => {
                      if (!fixed) return;
                      setDraftWidth(String(fixed.width));
                      onChange({ ...fixed, zoom: value });
                    }}
                  >
                    {value === 'fit' ? text.fit : `${value}%`}
                  </Button>
                ))}
              </fieldset>
              <Button
                variant="ghost"
                size="sm"
                disabled={!fixed}
                onClick={() => {
                  if (!fixed) return;
                  setDraftWidth(String(fixed.height));
                  onChange({ width: fixed.height, height: fixed.width, zoom });
                }}
              >
                {text.rotate}
              </Button>
            </div>
          </PopoverContent>
        )}
      </Popover>
    </>
  );
}
