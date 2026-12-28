/**
 * Pure helpers for the zone label/status font size.
 *
 * Kept framework-free so the clamp/scale math can be unit-tested without
 * rendering the node. `fontSize` is a user/MCP-writable field, so every read
 * goes through `sanitizeZoneFontSize` to defend against bad data (negative,
 * non-finite, absurdly large) before it reaches the DOM.
 */

import { ZONE_GRID_HEADER } from '@agor/core/utils/zone-layout';

/** Zone label font-size bounds and stepper increment (px). */
export const ZONE_FONT_SIZE_MIN = 10;
export const ZONE_FONT_SIZE_MAX = 48;
export const ZONE_FONT_SIZE_STEP = 2;

/**
 * Sanitize a persisted zone `fontSize` on read.
 *
 * Returns `undefined` when the value is unusable (not a finite number) so the
 * caller can fall back to the theme default; otherwise clamps into
 * [MIN, MAX].
 */
export function sanitizeZoneFontSize(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return Math.min(ZONE_FONT_SIZE_MAX, Math.max(ZONE_FONT_SIZE_MIN, value));
}

/**
 * Effective label font size: the sanitized persisted value, or the theme
 * default when unset/invalid.
 */
export function effectiveLabelFontSize(fontSize: number | undefined, themeDefault: number): number {
  return sanitizeZoneFontSize(fontSize) ?? themeDefault;
}

/**
 * Status font size: scaled down from the (sanitized) label size when a custom
 * size is set, preserving the theme's label→status ratio. Never below 1px.
 * Falls back to the theme small default when no custom size is set.
 */
export function statusFontSizeFor(
  fontSize: number | undefined,
  themeLabelDefault: number,
  themeStatusDefault: number
): number {
  const sanitized = sanitizeZoneFontSize(fontSize);
  if (sanitized === undefined) return themeStatusDefault;
  return Math.max(1, Math.round(sanitized * (themeStatusDefault / themeLabelDefault)));
}

/**
 * Next font size after a stepper click, clamped to [MIN, MAX].
 */
export function clampZoneFontSize(current: number, delta: number): number {
  return Math.max(ZONE_FONT_SIZE_MIN, Math.min(ZONE_FONT_SIZE_MAX, current + delta));
}

/** Line height of the zone label and status, in em. Set explicitly so the fit below is exact. */
export const ZONE_TITLE_LINE_HEIGHT = 1.5;
/** Gap between the label and the status line, in screen px. */
export const ZONE_TITLE_STATUS_GAP = 8;
/** Zone border width (px) above the title. */
export const ZONE_BORDER_WIDTH = 2;
/** Breathing room kept between the title block and the first card row (canvas px). */
export const ZONE_TITLE_BOTTOM_CLEARANCE = 4;

export interface ZoneTitleScaleInputs {
  zoom: number;
  labelFontSize: number;
  /** Status font size when the zone shows a status line. */
  statusFontSize?: number;
  /** Zone padding (px) above the title; the border width is added here. */
  paddingTop: number;
}

/**
 * Scale for the zone label and status so they keep a constant on-screen size
 * (1 / zoom) without growing past the header band that arranged zones keep
 * clear above their first row of cards (ZONE_GRID_HEADER, in canvas units).
 *
 * Zoomed out, 1 / zoom grows the title in canvas units until it reaches the
 * cards. The scale stops growing once the title block fills the band, so the
 * title shrinks on screen instead of being covered. It never goes below the
 * natural size (zoom >= 1 is unchanged) and never changes where cards sit.
 */
export function zoneTitleScale({
  zoom,
  labelFontSize,
  statusFontSize,
  paddingTop,
}: ZoneTitleScaleInputs): number {
  const inverse = 1 / zoom;
  if (!(inverse > 1)) return inverse;
  const naturalHeight =
    labelFontSize * ZONE_TITLE_LINE_HEIGHT +
    (statusFontSize === undefined
      ? 0
      : ZONE_TITLE_STATUS_GAP + statusFontSize * ZONE_TITLE_LINE_HEIGHT);
  const available = ZONE_GRID_HEADER - ZONE_BORDER_WIDTH - paddingTop - ZONE_TITLE_BOTTOM_CLEARANCE;
  return Math.min(inverse, Math.max(1, available / naturalHeight));
}
