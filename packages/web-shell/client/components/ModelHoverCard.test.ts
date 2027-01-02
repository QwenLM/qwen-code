// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  getVisibleHostOverlayRect,
  isMovingTowardCard,
  resolveHoverCardSidePlacement,
} from './ModelHoverCard';

describe('ModelHoverCard geometry helpers', () => {
  it('detects pointer movement inside the safe triangle toward a left or right card', () => {
    const popoverRect = { left: 400, right: 680, top: 200, bottom: 500 };
    const rightCardRect = {
      left: 688,
      right: 992,
      top: 220,
      bottom: 420,
      width: 304,
      height: 200,
    };
    expect(
      isMovingTowardCard(
        { x: 520, y: 260 },
        { x: 580, y: 290 },
        rightCardRect,
        popoverRect,
      ),
    ).toBe(true);
    // Moving steeply below the aiming triangle is treated as moving down the list.
    expect(
      isMovingTowardCard(
        { x: 520, y: 260 },
        { x: 560, y: 310 },
        rightCardRect,
        popoverRect,
      ),
    ).toBe(false);
    // Moving straight down in the list (not horizontally toward card).
    expect(
      isMovingTowardCard(
        { x: 520, y: 260 },
        { x: 520, y: 310 },
        rightCardRect,
        popoverRect,
      ),
    ).toBe(false);

    const leftCardRect = {
      left: 88,
      right: 392,
      top: 220,
      bottom: 420,
      width: 304,
      height: 200,
    };
    expect(
      isMovingTowardCard(
        { x: 520, y: 260 },
        { x: 460, y: 310 },
        leftCardRect,
        popoverRect,
      ),
    ).toBe(true);
    expect(
      isMovingTowardCard(
        { x: 520, y: 260 },
        { x: 540, y: 310 },
        leftCardRect,
        popoverRect,
      ),
    ).toBe(false);

    // Zero-sized rects (like unmocked jsdom) return false.
    expect(
      isMovingTowardCard(
        { x: 520, y: 260 },
        { x: 560, y: 310 },
        { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 },
        popoverRect,
      ),
    ).toBe(false);
  });

  it('finds visible host overlay rects while skipping hidden or zero-sized wrappers', () => {
    const root = document.createElement('div');
    const wrapper = document.createElement('div');
    wrapper.style.display = 'contents';
    const hiddenCard = document.createElement('div');
    hiddenCard.hidden = true;
    hiddenCard.getBoundingClientRect = () => new DOMRect(690, 220, 200, 140);
    const visibleCard = document.createElement('div');
    visibleCard.getBoundingClientRect = () => new DOMRect(690, 220, 200, 140);
    wrapper.append(hiddenCard, visibleCard);
    root.append(wrapper);

    expect(getVisibleHostOverlayRect(root)).toEqual(
      new DOMRect(690, 220, 200, 140),
    );
    visibleCard.hidden = true;
    expect(getVisibleHostOverlayRect(root)).toBeNull();
  });

  it('caps hover card max-width to the chosen side before overlapping the picker', () => {
    // Fits naturally on the right: uses full boundary budget.
    expect(
      resolveHoverCardSidePlacement({
        naturalWidth: 320,
        popoverLeft: 120,
        popoverRight: 480,
        minLeft: 8,
        maxRight: 1272,
        isRtl: false,
      }),
    ).toEqual({
      side: 'right',
      maxWidth: 1264,
      fitsLeft: false,
      fitsRight: true,
    });

    // Neither side fits 380px, right has 300px (>= 160px) vs left 108px:
    // stays right and caps max-width to 300px so it wraps instead of overlapping.
    expect(
      resolveHoverCardSidePlacement({
        naturalWidth: 380,
        popoverLeft: 120,
        popoverRight: 500,
        minLeft: 8,
        maxRight: 804,
        isRtl: false,
      }),
    ).toEqual({
      side: 'right',
      maxWidth: 300,
      fitsLeft: false,
      fitsRight: false,
    });

    // Neither side fits and left has more room (240px > 180px): flips left and caps to 240px.
    expect(
      resolveHoverCardSidePlacement({
        naturalWidth: 340,
        popoverLeft: 252,
        popoverRight: 620,
        minLeft: 8,
        maxRight: 804,
        isRtl: false,
      }),
    ).toEqual({
      side: 'left',
      maxWidth: 240,
      fitsLeft: false,
      fitsRight: false,
    });

    // Both sides are narrower than 160px: does not crush the card into a tiny sliver.
    expect(
      resolveHoverCardSidePlacement({
        naturalWidth: 320,
        popoverLeft: 80,
        popoverRight: 460,
        minLeft: 8,
        maxRight: 520,
        isRtl: false,
      }),
    ).toEqual({
      side: 'left',
      maxWidth: 512,
      fitsLeft: false,
      fitsRight: false,
    });

    // RTL prefers left when left fits.
    expect(
      resolveHoverCardSidePlacement({
        naturalWidth: 320,
        popoverLeft: 500,
        popoverRight: 860,
        minLeft: 8,
        maxRight: 1272,
        isRtl: true,
      }),
    ).toEqual({
      side: 'left',
      maxWidth: 1264,
      fitsLeft: true,
      fitsRight: true,
    });
  });
});
