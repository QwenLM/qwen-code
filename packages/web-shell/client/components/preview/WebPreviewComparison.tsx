/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { useState } from 'react';
import { useI18n } from '../../i18n';
import { Button } from '../ui/button';
import { comparisonMessages } from './comparison-messages';

export type Side = 'before' | 'after';
export type Comparison = Partial<
  Record<Side, { src: string; width: number; height: number }>
>;

export function WebPreviewComparison({
  images,
  clear,
  initialSlider = false,
}: {
  images: Comparison;
  clear: (side: Side) => void;
  initialSlider?: boolean;
}) {
  const copy = comparisonMessages[useI18n().language];
  const [slider, setSlider] = useState(initialSlider);
  const [split, setSplit] = useState(50);
  const { before, after } = images;
  if (!before && !after) return null;
  const equal =
    before &&
    after &&
    before.width === after.width &&
    before.height === after.height;
  const overlay = equal && slider;
  return (
    <section className="grid gap-2 border-t pt-3" aria-label={copy.scope}>
      <p className="text-muted-foreground">{copy.scope}</p>
      <div className="grid grid-cols-2 gap-2" dir="ltr">
        {(['before', 'after'] as const).map((side) => {
          const image = images[side];
          return (
            <div key={side} className="grid content-start gap-1">
              <div className="flex flex-wrap items-center gap-1">
                <strong>{copy[side]}</strong>
                {image && (
                  <>
                    <span className="text-xs tabular-nums">
                      {image.width} × {image.height}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`${copy.clear} ${copy[side]}`}
                      onClick={() => {
                        setSlider(false);
                        clear(side);
                      }}
                    >
                      {copy.clear}
                    </Button>
                  </>
                )}
              </div>
              {image && !overlay && (
                <img
                  className="max-h-[32dvh] w-full object-contain"
                  src={image.src}
                  alt={copy[side]}
                />
              )}
            </div>
          );
        })}
      </div>
      {before &&
        after &&
        (equal ? (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={slider}
              onChange={(event) => setSlider(event.target.checked)}
            />
            {copy.slider}
          </label>
        ) : (
          <p role="status">{copy.mismatch}</p>
        ))}
      {overlay && (
        <div dir="ltr" className="grid gap-1">
          <div
            className="relative mx-auto w-full overflow-hidden"
            style={{ maxWidth: `${(38 * before.width) / before.height}dvh` }}
          >
            <img
              src={after.src}
              alt={copy.after}
              className="block w-full bg-background"
            />
            <img
              src={before.src}
              alt={copy.before}
              className="absolute inset-0 w-full bg-background"
              style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}
            />
            <span
              className="absolute inset-y-0 w-0.5 bg-white ring-1 ring-black"
              style={{ left: `${split}%` }}
            />
          </div>
          <input
            type="range"
            aria-label={copy.position}
            value={split}
            onChange={(event) => setSplit(event.target.valueAsNumber)}
            className="h-8 w-full"
          />
        </div>
      )}
    </section>
  );
}
