import { relativeDays, relativeYears, uiText } from '../i18n';

/**
 * Time formatting utilities for consistent timestamp display across the app
 */

/**
 * Format a timestamp as human-relative time (e.g., "2h ago")
 */
export function formatRelativeTime(
  timestamp: string | Date,
  context: 'past' | 'waiting' = 'past'
): string {
  const date = typeof timestamp === 'string' ? new Date(timestamp) : timestamp;
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffSec = Math.floor(diffMs / 1000);
  const diffMin = Math.floor(diffSec / 60);
  const diffHour = Math.floor(diffMin / 60);
  const diffDay = Math.floor(diffHour / 24);

  if (diffSec < 60) {
    return context === 'waiting' ? uiText('waiting now') : uiText('just now');
  }
  if (diffMin < 60) {
    return uiText(context === 'waiting' ? 'waiting {0}m' : '{0}m ago', diffMin);
  }
  if (diffHour < 24) {
    return uiText(context === 'waiting' ? 'waiting {0}h' : '{0}h ago', diffHour);
  }
  if (diffDay < 7) {
    return relativeDays(diffDay, context === 'waiting');
  }
  if (diffDay < 30) {
    const weeks = Math.floor(diffDay / 7);
    return uiText(context === 'waiting' ? 'waiting {0}w' : '{0}w ago', weeks);
  }
  if (diffDay < 365) {
    const months = Math.floor(diffDay / 30);
    return uiText(context === 'waiting' ? 'waiting {0}mo' : '{0}mo ago', months);
  }

  const years = Math.floor(diffDay / 365);
  return relativeYears(years, context === 'waiting');
}

/**
 * Optional- and invalid-tolerant wrapper around `formatRelativeTime`. Returns
 * `undefined` when the input is missing or an unparseable date — guards
 * against the bare formatter rendering invalid dates as `NaNy ago`.
 */
export function formatRelativeTimeSafe(
  timestamp: string | Date | undefined | null
): string | undefined {
  if (!timestamp) return undefined;
  const date = typeof timestamp === 'string' ? new Date(timestamp) : timestamp;
  if (Number.isNaN(date.getTime())) return undefined;
  return formatRelativeTime(date);
}

/**
 * Format a timestamp as absolute time in ISO-ish format (local timezone)
 * Format: "2025-01-12 15:45:30"
 */
export function formatAbsoluteTime(timestamp: string | Date): string {
  const date = typeof timestamp === 'string' ? new Date(timestamp) : timestamp;

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');

  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

/**
 * Format a timestamp for tooltips with optional message index
 * @param timestamp - ISO timestamp or Date object
 * @param messageIndex - Optional message index to include in tooltip
 * @returns Formatted string like "2h ago (2025-01-12 15:45:30)" or with message index
 */
export function formatTimestampWithRelative(
  timestamp: string | Date,
  messageIndex?: number
): string {
  const relative = formatRelativeTime(timestamp);
  const absolute = formatAbsoluteTime(timestamp);

  if (messageIndex !== undefined) {
    return uiText('{0}\n{1}\nMessage index: {2}', relative, absolute, messageIndex);
  }

  return `${relative}\n${absolute}`;
}
