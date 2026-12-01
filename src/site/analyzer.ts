import { load } from 'cheerio';
import robotsParser from 'robots-parser';
import { FetchBlockedError, type SafeFetcher, parsePublicUrl } from './safeFetch.js';
import { neutralizeInjection, normalize } from './sanitize.js';
import { CATEGORIES, type Assumption, type Fact, type Knowledge, type LlmProvider, type PageData, type RawItem } from './types.js';

export const MAX_PAGES = 6;
const AGENT = 'RS01ContentBot';
const LINK_HINTS = /(услуг|service|продукц|product|каталог|catalog|о-?компани|about|о-?нас|преимуществ|why|почему|цен[ыа]|price|проект|portfolio|работ|контакт|contact|производств)/i;
const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|svg|zip|rar|docx?|xlsx?|pptx?|mp4|mp3|avi|css|js)$/i;

export class SiteUnavailableError extends Error {
  constructor(message: string, readonly code: string) { super(message); this.name = 'SiteUnavailableError'; }
}

export interface SiteAnalysis {
  knowledge: Knowledge;
  pagesRead: number;
  warnings: string[];
  injectionsRemoved: number;
  costMicro: number;
  units: number;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export function extractPage(html: string, url: string): { page: PageData; removed: number } {
  const $ = load(html);
  $('script,style,noscript,svg,iframe,template,object,embed,[hidden],[aria-hidden="true"]').remove();
  $('[style]').each((_, el) => { if (/display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0/i.test($(el).attr('style') ?? '')) $(el).remove(); });
  let removed = 0;
  const clean = (value: string, max: number) => {
    const r = neutralizeInjection(value);
    removed += r.removed;
    return clip(r.text, max);
  };
  const title = clean($('title').first().text(), 200);
  const description = clean($('meta[name="description"]').attr('content') ?? $('meta[property="og:description"]').attr('content') ?? '', 300);
  const headings = $('h1,h2,h3').toArray().map(el => clean($(el).text(), 140)).filter(t => t.length >= 3).slice(0, 30);
  const items = $('li').toArray().map(el => clean($(el).text(), 160)).filter(t => t.length >= 4).slice(0, 60);
  $('header,footer,nav').remove();
  const text = clean(($('main').length ? $('main') : $('body')).text(), 8000);
  return { page: { url, title, description, headings, items, text }, removed };
}

export function pickLinks(html: string, base: URL, limit: number): URL[] {
  const $ = load(html);
  const host = (u: URL) => u.hostname.replace(/^www\./i, '').toLowerCase();
  const seen = new Map<string, { url: URL; score: number }>();
  $('a[href]').each((_, el) => {
    try {
      const url = new URL($(el).attr('href')!, base);
      if (!/^https?:$/.test(url.protocol) || host(url) !== host(base) || url.search || SKIP_EXT.test(url.pathname)) return;
      url.hash = '';
      if (url.pathname === '/' || url.pathname === base.pathname) return;
      const hits = (`${decodeURIComponent(url.pathname)} ${$(el).text()}`.match(new RegExp(LINK_HINTS, 'gi')) ?? []).length;
      if (!hits) return;
      const prev = seen.get(url.pathname);
      if (!prev || prev.score < hits) seen.set(url.pathname, { url, score: hits });
    } catch { /* некорректная ссылка */ }
  });
  return [...seen.values()].sort((a, b) => b.score - a.score).slice(0, limit).map(v => v.url);
}

export function pageCorpus(page: PageData) {
  return normalize([page.title, page.description, ...page.headings, ...page.items, page.text].join(' \n '));
}

/** Факт принимается только если цитата реально присутствует на указанной странице. Остальное — предположение. */
export function classify(items: RawItem[], pages: PageData[], now = new Date()): { facts: Fact[]; assumptions: Assumption[] } {
  const corpora = new Map(pages.map(p => [p.url, pageCorpus(p)]));
  const facts: Fact[] = [];
  const assumptions: Assumption[] = [];
  const seen = new Set<string>();
  const perCategory: Record<string, number> = {};
  for (const item of items) {
    if (!CATEGORIES.includes(item.category)) continue;
    const text = clip(item.text.replace(/\s+/g, ' ').trim(), 200);
    const key = `${item.category}:${normalize(text)}`;
    if (text.length < 3 || seen.has(key) || (perCategory[item.category] ?? 0) >= 8) continue;
    seen.add(key);
    perCategory[item.category] = (perCategory[item.category] ?? 0) + 1;
    const corpus = item.evidenceUrl ? corpora.get(item.evidenceUrl) : undefined;
    const quoteOk = Boolean(corpus && item.quote && normalize(item.quote).length >= 8 && corpus.includes(normalize(item.quote)));
    const mustBeAssumption = item.category === 'audience' || item.category === 'topics';
    if (item.claim === 'fact' && quoteOk && !mustBeAssumption) facts.push({ category: item.category, text, source: item.evidenceUrl! });
    else assumptions.push({ category: item.category, text, basis: clip(item.basis ?? (item.claim === 'fact' ? 'не найдено подтверждение на сайте' : 'вывод ИИ'), 160) });
  }
  void now;
  return { facts, assumptions };
}

export class SiteAnalyzer {
  constructor(private readonly fetcher: SafeFetcher, private readonly llm: LlmProvider, private readonly now: () => Date = () => new Date()) {}

  get providerName() { return this.llm.name; }
  /** Верхняя оценка стоимости одного анализа (шесть крупных страниц) для резервирования бюджета. */
  estimateMicro() {
    const page = { url: '', title: '', description: '', headings: [], items: [], text: 'x'.repeat(4000) };
    return this.llm.estimateMicro(Array.from({ length: MAX_PAGES }, () => page));
  }

  async fetchPages(rawUrl: string, maxPages = MAX_PAGES) {
    const limit = Math.max(1, Math.min(maxPages, MAX_PAGES));
    const start = parsePublicUrl(rawUrl);
    const pages: PageData[] = [];
    const sources: { url: string; fetchedAt: string }[] = [];
    const warnings: string[] = [];
    let removed = 0;

    let robots: ReturnType<typeof robotsParser> | undefined;
    try {
      const r = await this.fetcher.get(new URL('/robots.txt', start).href);
      robots = robotsParser(new URL('/robots.txt', start).href, r.body);
    } catch { /* robots недоступен — считаем обход разрешённым, это сайт самого пользователя */ }
    const allowed = (url: string) => robots?.isAllowed(url, AGENT) !== false;

    let home;
    try { home = await this.fetcher.get(start.href); } catch (error) {
      if (error instanceof FetchBlockedError) throw new SiteUnavailableError(error.message, error.code);
      throw error;
    }
    if (!allowed(home.url)) throw new SiteUnavailableError('Сайт запрещает автоматическое чтение (robots.txt).', 'robots');
    const first = extractPage(home.body, home.url);
    removed += first.removed;
    pages.push(first.page);
    sources.push({ url: home.url, fetchedAt: this.now().toISOString() });

    for (const link of pickLinks(home.body, new URL(home.url), limit - 1)) {
      if (pages.length >= limit) break;
      if (!allowed(link.href)) { warnings.push(`${link.pathname}: закрыто в robots.txt`); continue; }
      try {
        const r = await this.fetcher.get(link.href);
        const p = extractPage(r.body, r.url);
        removed += p.removed;
        pages.push(p.page);
        sources.push({ url: r.url, fetchedAt: this.now().toISOString() });
      } catch (error) {
        warnings.push(`${link.pathname}: ${error instanceof FetchBlockedError ? error.message : 'ошибка загрузки'}`);
      }
    }
    return { pages, sources, warnings, removed };
  }

  async analyze(input: { rawUrl: string; company: string; niche: string; subniche: string }): Promise<SiteAnalysis> {
    const { pages, sources, warnings, removed } = await this.fetchPages(input.rawUrl);
    const out = await this.llm.analyzeSite({ company: input.company, niche: input.niche, subniche: input.subniche, pages });
    const { facts, assumptions } = classify(out.items, pages, this.now());
    return { knowledge: { facts, assumptions, sources }, pagesRead: pages.length, warnings, injectionsRemoved: removed, costMicro: out.costMicro, units: out.units };
  }
}
