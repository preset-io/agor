import polish from './pl.json';

export type Language = 'en' | 'pl';
export const languageKey = 'agor.ui.language';

export function resolveLanguage(
  saved: string | null,
  browser: string,
  siteDefault?: string
): Language {
  if (saved === 'en' || saved === 'pl') return saved;
  if (siteDefault === 'en' || siteDefault === 'pl') return siteDefault;
  return /^pl(?:-|$)/i.test(browser) ? 'pl' : 'en';
}

function initialLanguage(): Language {
  let saved: string | null = null;
  try {
    saved = window.localStorage.getItem(languageKey);
  } catch {
    // Storage may be disabled or this module may run outside a browser.
  }
  return resolveLanguage(
    saved,
    globalThis.navigator?.language ?? 'en',
    import.meta.env.VITE_UI_DEFAULT_LANGUAGE
  );
}

// Static menu and form descriptors are created at module load. Switch the entire
// UI together on reload, including labels outside the React component tree.
export const uiLanguage = initialLanguage();
export const uiLocale = uiLanguage === 'pl' ? 'pl-PL' : 'en-US';
const sessionCost = new Intl.NumberFormat(uiLocale, {
  style: 'currency',
  currency: 'USD',
  currencyDisplay: uiLanguage === 'pl' ? 'code' : 'symbol',
  minimumFractionDigits: 4,
  maximumFractionDigits: 4,
  useGrouping: false,
});
export const formatSessionCost = (amount: number) => sessionCost.format(amount);

// Keep the existing toFixed rounding and trailing zeros for sizes and durations.
export function uiFixed(value: number, digits: 1 | 2, language: Language = uiLanguage) {
  const fixed = value.toFixed(digits);
  return language === 'pl' ? fixed.replace('.', ',') : fixed;
}

const translations: Record<string, string> = polish;

export function formatMessage(language: Language, source: string, ...values: unknown[]): string {
  const pattern =
    language === 'pl' && Object.hasOwn(translations, source) ? translations[source] : source;
  if (!values.length) return pattern;
  return pattern.replace(/\{(\d+)\}/g, (token, n) =>
    Number(n) < values.length ? String(values[Number(n)]) : token
  );
}

export function uiText(source: keyof typeof polish, ...values: unknown[]): string {
  return formatMessage(uiLanguage, source, ...values);
}

// English singular/plural, then Polish one/few/many/other. Some entries
// include the predicate because it also changes with the number in Polish.
const counts = {
  member: ['member', 'members', 'członek', 'członkowie', 'członków', 'członka'],
  'more task': [
    'more task',
    'more tasks',
    'kolejne zadanie',
    'kolejne zadania',
    'kolejnych zadań',
    'kolejnego zadania',
  ],
  'linked session': ['session is', 'sessions are', 'sesja', 'sesje', 'sesji', 'sesji'],
  token: ['token', 'tokens', 'token', 'tokeny', 'tokenów', 'tokenu'],
  comment: ['comment', 'comments', 'komentarz', 'komentarze', 'komentarzy', 'komentarza'],
  permission: [
    'permission request',
    'permission requests',
    'prośba o zgodę',
    'prośby o zgodę',
    'próśb o zgodę',
    'prośby o zgodę',
  ],
  failed: ['failed', 'failed', 'błąd', 'błędy', 'błędów', 'błędu'],
  finished: [
    'finished',
    'finished',
    'zakończone zadanie',
    'zakończone zadania',
    'zakończonych zadań',
    'zakończonego zadania',
  ],
  server: ['server', 'servers', 'serwer', 'serwery', 'serwerów', 'serwera'],
  'tool call': [
    'tool call',
    'tool calls',
    'wywołanie narzędzia',
    'wywołania narzędzi',
    'wywołań narzędzi',
    'wywołania narzędzia',
  ],
  session: ['session', 'sessions', 'sesja', 'sesje', 'sesji', 'sesji'],
  'hidden child session': [
    'hidden child session',
    'hidden child sessions',
    'ukryta podsesja',
    'ukryte podsesje',
    'ukrytych podsesji',
    'ukrytej podsesji',
  ],
  'MCP server': [
    'MCP server',
    'MCP servers',
    'serwer MCP',
    'serwery MCP',
    'serwerów MCP',
    'serwera MCP',
  ],
  'MCP server needing attention': [
    'MCP server needs attention',
    'MCP servers need attention',
    'serwer MCP wymaga uwagi',
    'serwery MCP wymagają uwagi',
    'serwerów MCP wymaga uwagi',
    'serwera MCP wymaga uwagi',
  ],
  'attached MCP server': [
    'MCP server attached',
    'MCP servers attached',
    'dołączony serwer MCP',
    'dołączone serwery MCP',
    'dołączonych serwerów MCP',
    'dołączonego serwera MCP',
  ],
  'env var': [
    'env var',
    'env vars',
    'zmienna środowiskowa',
    'zmienne środowiskowe',
    'zmiennych środowiskowych',
    'zmiennej środowiskowej',
  ],
  variable: ['variable', 'variables', 'zmienna', 'zmienne', 'zmiennych', 'zmiennej'],
  field: ['field', 'fields', 'pole', 'pola', 'pól', 'pola'],
  file: ['file', 'files', 'plik', 'pliki', 'plików', 'pliku'],
  channel: ['channel', 'channels', 'kanał', 'kanały', 'kanałów', 'kanału'],
  year: ['year', 'years', 'rok', 'lata', 'lat', 'roku'],
  day: ['day', 'days', 'dzień', 'dni', 'dni', 'dnia'],
  hour: ['hour', 'hours', 'godzina', 'godziny', 'godzin', 'godziny'],
  minute: ['minute', 'minutes', 'minuta', 'minuty', 'minut', 'minuty'],
  second: ['second', 'seconds', 'sekunda', 'sekundy', 'sekund', 'sekundy'],
} as const;

export function relativeDays(
  days: number,
  waiting = false,
  language: Language = uiLanguage
): string {
  if (language === 'pl') {
    if (waiting) return days === 1 ? 'czeka od 1 dnia' : `czeka od ${days} dni`;
    return `${uiCount('day', days, language)} temu`;
  }
  return waiting ? `waiting ${days}d` : `${days}d ago`;
}

export function relativeYears(
  years: number,
  waiting = false,
  language: Language = uiLanguage
): string {
  if (language === 'pl') {
    if (waiting) return years === 1 ? 'czeka od roku' : `czeka od ${years} lat`;
    return years === 1 ? 'rok temu' : `${uiCount('year', years, language)} temu`;
  }
  return waiting ? `waiting ${years}y` : `${years}y ago`;
}

const polishRules = new Intl.PluralRules('pl');
export function uiCount(key: keyof typeof counts, count: number, language: Language = uiLanguage) {
  const [singular, plural, one, few, many, other] = counts[key];
  if (language === 'en') {
    const number = key === 'token' ? count.toLocaleString('en-US') : count;
    return `${number} ${count === 1 ? singular : plural}`;
  }
  const form = polishRules.select(count);
  const label = form === 'one' ? one : form === 'few' ? few : form === 'many' ? many : other;
  return `${count.toLocaleString('pl-PL')} ${label}`;
}

export function failedUploadsMessage(count: number) {
  const files = uiCount('file', count);
  if (uiLanguage === 'en') {
    return `${files} failed or cannot be uploaded. Remove failed files before sending.`;
  }
  if (count === 1) return 'Nie udało się przesłać pliku. Usuń go przed wysłaniem wiadomości.';
  const verb =
    polishRules.select(count) === 'few' ? 'nie zostały przesłane' : 'nie zostało przesłanych';
  return `${files} ${verb}. Usuń je przed wysłaniem wiadomości.`;
}
