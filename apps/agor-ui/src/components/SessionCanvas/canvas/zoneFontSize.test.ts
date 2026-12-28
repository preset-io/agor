import { ZONE_GRID_HEADER } from '@agor/core/utils/zone-layout';
import { describe, expect, it } from 'vitest';
import {
  clampZoneFontSize,
  effectiveLabelFontSize,
  sanitizeZoneFontSize,
  statusFontSizeFor,
  ZONE_BORDER_WIDTH,
  ZONE_FONT_SIZE_MAX,
  ZONE_FONT_SIZE_MIN,
  ZONE_TITLE_LINE_HEIGHT,
  ZONE_TITLE_STATUS_GAP,
  zoneTitleScale,
} from './zoneFontSize';

describe('sanitizeZoneFontSize', () => {
  it('passes through in-range values', () => {
    expect(sanitizeZoneFontSize(20)).toBe(20);
  });
  it('clamps to [MIN, MAX]', () => {
    expect(sanitizeZoneFontSize(2)).toBe(ZONE_FONT_SIZE_MIN);
    expect(sanitizeZoneFontSize(1_000_000)).toBe(ZONE_FONT_SIZE_MAX);
    expect(sanitizeZoneFontSize(-50)).toBe(ZONE_FONT_SIZE_MIN);
  });
  it('returns undefined for unusable values', () => {
    expect(sanitizeZoneFontSize(undefined)).toBeUndefined();
    expect(sanitizeZoneFontSize(Number.NaN)).toBeUndefined();
    expect(sanitizeZoneFontSize(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(sanitizeZoneFontSize('24' as unknown)).toBeUndefined();
  });
});

describe('effectiveLabelFontSize', () => {
  it('uses the sanitized persisted value when valid', () => {
    expect(effectiveLabelFontSize(20, 14)).toBe(20);
  });
  it('clamps an out-of-range persisted value rather than rendering it raw', () => {
    expect(effectiveLabelFontSize(1_000_000, 14)).toBe(ZONE_FONT_SIZE_MAX);
  });
  it('falls back to the theme default when unset or invalid', () => {
    expect(effectiveLabelFontSize(undefined, 14)).toBe(14);
    expect(effectiveLabelFontSize(Number.NaN, 14)).toBe(14);
  });
});

describe('statusFontSizeFor', () => {
  it('falls back to the theme status default when no custom size is set', () => {
    expect(statusFontSizeFor(undefined, 14, 12)).toBe(12);
  });
  it('scales from the (sanitized) label size preserving the label→status ratio', () => {
    // 24 * (12 / 14) ≈ 20.57 → 21
    expect(statusFontSizeFor(24, 14, 12)).toBe(21);
  });
  it('clamps to 1px when the scaled value would round to 0', () => {
    // sanitize(10) = 10; 10 * (1 / 1000) = 0.01 → Math.round → 0; Math.max(1, 0)
    // = 1. Without the clamp this would be 0 — so toBe(1) actually exercises it.
    expect(statusFontSizeFor(10, 1000, 1)).toBe(1);
  });
});

describe('clampZoneFontSize', () => {
  it('steps within range', () => {
    expect(clampZoneFontSize(20, 2)).toBe(22);
    expect(clampZoneFontSize(20, -2)).toBe(18);
  });
  it('clamps at MAX', () => {
    expect(clampZoneFontSize(ZONE_FONT_SIZE_MAX, 2)).toBe(ZONE_FONT_SIZE_MAX);
  });
  it('clamps at MIN', () => {
    expect(clampZoneFontSize(ZONE_FONT_SIZE_MIN, -2)).toBe(ZONE_FONT_SIZE_MIN);
  });
});

describe('zoneTitleScale', () => {
  const PADDING = 16;
  const ZOOMS = [1.5, 1, 0.75, 0.5, 0.35, 0.25, 0.15, 0.1];
  // Bottom of the title block in canvas units, measured from the zone's top edge.
  const titleBottom = (zoom: number, labelFontSize: number, statusFontSize?: number) => {
    const scale = zoneTitleScale({ zoom, labelFontSize, statusFontSize, paddingTop: PADDING });
    const block =
      labelFontSize * ZONE_TITLE_LINE_HEIGHT +
      (statusFontSize === undefined
        ? 0
        : ZONE_TITLE_STATUS_GAP + statusFontSize * ZONE_TITLE_LINE_HEIGHT);
    return ZONE_BORDER_WIDTH + PADDING + block * scale;
  };

  it('keeps the constant on-screen size (1 / zoom) at and above the natural size', () => {
    for (const zoom of [1.5, 1]) {
      expect(zoneTitleScale({ zoom, labelFontSize: 14, paddingTop: PADDING })).toBeCloseTo(
        1 / zoom
      );
    }
  });

  it('keeps the constant on-screen size while the title still fits the header', () => {
    expect(zoneTitleScale({ zoom: 0.5, labelFontSize: 14, paddingTop: PADDING })).toBeCloseTo(2);
  });

  it('never lets the title reach the first card row at any zoom (label only)', () => {
    for (const zoom of ZOOMS) {
      expect(titleBottom(zoom, 14)).toBeLessThanOrEqual(ZONE_GRID_HEADER);
    }
  });

  it('never lets the title reach the first card row at any zoom (label and status)', () => {
    for (const zoom of ZOOMS) {
      expect(titleBottom(zoom, 14, 12)).toBeLessThanOrEqual(ZONE_GRID_HEADER);
    }
  });

  it('covers a larger custom font size that still fits the header at its natural size', () => {
    for (const zoom of ZOOMS) {
      expect(titleBottom(zoom, 20, 12)).toBeLessThanOrEqual(ZONE_GRID_HEADER);
    }
  });

  it('never grows a title that already exceeds the header past its natural size', () => {
    const natural = titleBottom(1, 24, 21);
    for (const zoom of ZOOMS) {
      expect(titleBottom(zoom, 24, 21)).toBeLessThanOrEqual(natural);
    }
  });

  it('does not shrink below the natural size even when the title is already tall', () => {
    expect(
      zoneTitleScale({ zoom: 1, labelFontSize: ZONE_FONT_SIZE_MAX, paddingTop: PADDING })
    ).toBe(1);
    expect(
      zoneTitleScale({ zoom: 0.25, labelFontSize: ZONE_FONT_SIZE_MAX, paddingTop: PADDING })
    ).toBe(1);
  });
});
