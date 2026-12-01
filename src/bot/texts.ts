import { CATEGORIES, CATEGORY_TITLES, type Knowledge } from '../site/types.js';
import { findNiche, subTitle } from '../niches.js';
import type { Profile } from '../store.js';

export const GOALS: Record<string, string> = {
  leads: 'Заявки и обращения', brand: 'Узнаваемость бренда', hire: 'Найм сотрудников', sales: 'Продажа продукции',
};

const host = (url: string) => { try { const u = new URL(url); return u.hostname.replace(/^www\./, '') + (u.pathname === '/' ? '' : u.pathname); } catch { return url; } };

export function knowledgeText(k: Knowledge): string {
  const lines: string[] = [];
  const facts = CATEGORIES.map(c => ({ c, items: k.facts.filter(f => f.category === c) })).filter(g => g.items.length);
  lines.push('✅ Подтверждено источниками');
  if (!facts.length) lines.push('Пока нет подтверждённых сведений.');
  for (const g of facts) {
    lines.push(`${CATEGORY_TITLES[g.c]}:`);
    for (const f of g.items.slice(0, 5)) lines.push(`• ${f.text} (${f.source === 'user' ? 'со слов владельца' : host(f.source)})`);
  }
  if (k.assumptions.length) {
    lines.push('', '💡 Предположения ИИ — не подтверждены, проверьте');
    for (const c of CATEGORIES) {
      const items = k.assumptions.filter(a => a.category === c).slice(0, 4);
      if (!items.length) continue;
      lines.push(`${CATEGORY_TITLES[c]}:`);
      for (const a of items) lines.push(`• ${a.text}`);
    }
  }
  return lines.join('\n');
}

export function profileText(p: Profile): string {
  const niche = findNiche(p.niche ?? undefined)?.title.replace(/^\S+\s/, '') ?? '—';
  const sub = p.subniche?.startsWith('custom:') ? p.subniche.slice(7) : subTitle(p.niche ?? undefined, p.subniche ?? undefined) ?? '—';
  const head = [
    '📋 Профиль компании',
    `Ниша: ${niche} · ${sub}`,
    `Компания: ${p.company_name ?? '—'}`,
    `Сайт: ${p.website ?? 'нет'}`,
    `Регион: ${p.region ?? 'не указан'}`,
    `Цели контента: ${p.goals ?? 'не указаны'}`,
    `Конкуренты: ${p.competitors.length ? p.competitors.join(', ') : 'не указаны'}`,
    '',
  ].join('\n');
  const text = head + knowledgeText(p.knowledge);
  return text.length > 3800 ? text.slice(0, 3790) + '…' : text;
}
