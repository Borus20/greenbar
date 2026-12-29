import { ar } from './texts/ar.ts';
import { de } from './texts/de.ts';
import { en, type Dict } from './texts/en.ts';
import { es } from './texts/es.ts';
import { fr } from './texts/fr.ts';
import { hi } from './texts/hi.ts';
import { id } from './texts/id.ts';
import { it } from './texts/it.ts';
import { ja } from './texts/ja.ts';
import { ko } from './texts/ko.ts';
import { pt } from './texts/pt.ts';
import { ru } from './texts/ru.ts';
import { tr } from './texts/tr.ts';
import { zh } from './texts/zh.ts';

export const LANGS = { en, es, pt, fr, de, it, ru, tr, zh, ja, ko, hi, id, ar };
export type Lang = keyof typeof LANGS;
export const NAMES: Record<Lang, string> = {
  en: 'English',
  es: 'Español',
  pt: 'Português',
  fr: 'Français',
  de: 'Deutsch',
  it: 'Italiano',
  ru: 'Русский',
  tr: 'Türkçe',
  zh: '中文',
  ja: '日本語',
  ko: '한국어',
  hi: 'हिन्दी',
  id: 'Bahasa Indonesia',
  ar: 'العربية',
};

let cur: Lang = 'en';

export function initLang(): void {
  let s = '';
  try {
    s = localStorage.getItem('greenbar-lang') ?? '';
  } catch {
    /* private mode */
  }
  cur = ([s, ...navigator.languages.map((l) => l.slice(0, 2))].find((l) => l in LANGS) as Lang) ?? 'en';
  document.documentElement.lang = cur;
  document.documentElement.dir = cur === 'ar' ? 'rtl' : 'ltr';
}

export function setLang(l: Lang): void {
  cur = l;
  document.documentElement.lang = l;
  document.documentElement.dir = l === 'ar' ? 'rtl' : 'ltr';
  try {
    localStorage.setItem('greenbar-lang', l);
  } catch {
    /* private mode */
  }
}

export const lang = (): Lang => cur;

/** The reader's own variant of the language, for example en-GB, where there is one; digits as in the table. */
const locale = (): string => `${navigator.languages.find((l) => l.split('-')[0] === cur) ?? cur}-u-nu-latn`;

/** Whether spreadsheets on this computer expect commas in numbers and semicolons between fields. */
export const decimalComma = (): boolean => (1.5).toLocaleString(navigator.language).includes(',');

export const L = (): Dict => LANGS[cur];
export const fill = (s: string, p: Record<string, string | number>): string =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => String(p[k] ?? ''));
export const num = (n: number, digits = 2): string =>
  new Intl.NumberFormat(locale(), { maximumFractionDigits: digits }).format(n);

/** Enough figures to tell values apart, never a tail of noise. */
export const short = (n: number): string => {
  const a = Math.abs(n);
  return a >= 1e6
    ? new Intl.NumberFormat(locale(), {
        notation: 'compact',
        maximumFractionDigits: a >= 1e8 ? 0 : 1,
      }).format(n)
    : num(n, a >= 1000 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : 4);
};

export const day = (sec: number, time = false): string =>
  new Intl.DateTimeFormat(locale(), {
    timeZone: 'UTC',
    dateStyle: 'medium',
    ...(time ? { timeStyle: 'short' as const } : {}),
  }).format(sec * 1000);
