// Pure helpers shared by the Markdoc schema, the Astro renderers and the browser island.
// Keep this file free of imports so it stays safe to bundle for the client.

export const HERO_DEFAULT_INTERVAL = 6;
export const HERO_MIN_INTERVAL = 3;
export const HERO_MAX_INTERVAL = 30;

const cycleEffects = ['fade', 'slide', 'zoom', 'wipe'] as const;
const effects = [...cycleEffects, 'blinds', 'tiles'] as const;
export type HeroEffect = typeof effects[number];

export type DateWindow = { startDate?: string; endDate?: string };

export function clampInterval(seconds: unknown): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds)) return HERO_DEFAULT_INTERVAL;
  return Math.min(HERO_MAX_INTERVAL, Math.max(HERO_MIN_INTERVAL, seconds));
}

/** True for real calendar dates written as YYYY-MM-DD. */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** Calendar date in the local time zone (the visitor's, when run in the browser). */
export function toLocalIsoDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Both ends are inclusive. Missing or malformed bounds are ignored. */
export function isWithinDateWindow({ startDate, endDate }: DateWindow, today: string): boolean {
  if (startDate && isValidIsoDate(startDate) && today < startDate) return false;
  if (endDate && isValidIsoDate(endDate) && today > endDate) return false;
  return true;
}

export function getEligibleSlideIndexes(slides: DateWindow[], today: string): number[] {
  return slides.flatMap((slide, index) => isWithinDateWindow(slide, today) ? [index] : []);
}

/** Next position in a list of `length` items, or null when there is nowhere to go. */
export function stepPosition(position: number, delta: number, length: number, loop: boolean): number | null {
  if (length < 2) return null;
  const target = position + delta;
  if (loop) return ((target % length) + length) % length;
  return target >= 0 && target < length ? target : null;
}

/**
 * Effect used when a slide enters. A slide override beats the carousel setting.
 * `cycleStep` counts previous cycled changes. Reduced motion always yields a fade.
 */
export function resolveTransition(
  slideTransition: string | undefined,
  carouselTransition: string | undefined,
  cycleStep: number,
  reducedMotion: boolean,
): HeroEffect {
  if (reducedMotion) return 'fade';
  const requested = slideTransition && slideTransition !== 'inherit' ? slideTransition : carouselTransition;
  if (requested === 'cycle') return cycleEffects[cycleStep % cycleEffects.length];
  return effects.find((effect) => effect === requested) ?? 'fade';
}

export function isHexColor(value: string): boolean {
  return /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value);
}

/** Allows web, mail, phone, anchor and relative links; rejects script-like schemes, protocol-relative URLs and backslashes. */
export function isSafeHref(href: string): boolean {
  const normalized = href.replace(/[\u0000-\u0020]/g, '');
  if (normalized.startsWith('//') || normalized.startsWith('\\')) return false;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(normalized)?.[1];
  return !scheme || ['http', 'https', 'mailto', 'tel'].includes(scheme.toLowerCase());
}
