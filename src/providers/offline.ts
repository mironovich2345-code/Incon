import { nicheAssumptions } from '../niches.js';
import type { LlmProvider, PageData, RawItem } from '../site/types.js';

/**
 * Тестовый/офлайн-провайдер: без сети и платных вызовов. Извлекает сведения из структуры страниц
 * (заголовки, списки, описание) и добавляет предположения по нише. Это не ИИ и в продукте не выдаётся за ИИ.
 */
export class OfflineProvider implements LlmProvider {
  readonly name = 'offline';
  estimateMicro() { return 0; }
  async analyzeSite(input: { company: string; niche: string; subniche: string; pages: PageData[] }) {
    const items: RawItem[] = [];
    const home = input.pages[0];
    if (home?.description) items.push({ category: 'positioning', text: home.description, claim: 'fact', evidenceUrl: home.url, quote: home.description });
    else if (home?.headings[0]) items.push({ category: 'positioning', text: home.headings[0], claim: 'fact', evidenceUrl: home.url, quote: home.headings[0] });
    for (const page of input.pages) {
      const hint = `${page.url} ${page.title}`.toLowerCase();
      const isAdv = /преимущ|почему|why|advant/.test(hint);
      const isProd = /продукц|product|каталог|catalog/.test(hint);
      const isSvc = /услуг|service|работ|проект|portfolio/.test(hint);
      for (const text of page.items.filter(t => t.length <= 100).slice(0, 8)) {
        if (isAdv) items.push({ category: 'advantages', text, claim: 'fact', evidenceUrl: page.url, quote: text });
        else if (isProd) items.push({ category: 'products', text, claim: 'fact', evidenceUrl: page.url, quote: text });
        else if (isSvc) items.push({ category: 'services', text, claim: 'fact', evidenceUrl: page.url, quote: text });
      }
      if (isSvc || isProd) for (const text of page.headings.slice(1, 6)) {
        items.push({ category: isProd ? 'products' : 'services', text, claim: 'fact', evidenceUrl: page.url, quote: text });
      }
    }
    for (const a of nicheAssumptions(input.niche, input.subniche)) items.push({ ...a, claim: 'assumption' });
    return { items, costMicro: 0, units: 0 };
  }
}
