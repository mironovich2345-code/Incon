import type { Reply } from '../bot/engine.js';
import type { Profile } from '../store.js';
import { hypothesis, relevance, relevanceText } from './relevance.js';
import type { PostRow } from './service.js';

const fmt = (n: number) => n.toLocaleString('ru-RU');
export const MOCK_NOTE = '🧪 Тестовый режим: данные синтетические, это не реальные ролики.';

export function virality(p: PostRow): string | null {
  if (p.views == null || !p.subscribers) return null;
  return `×${(p.views / p.subscribers).toFixed(1)} от числа подписчиков аккаунта (${fmt(p.subscribers)})`;
}
export function viewsPerDay(p: PostRow, now: number): string | null {
  if (p.views == null || !p.taken_at) return null;
  const days = Math.max(1, (now - Date.parse(p.taken_at)) / 86_400_000);
  return `≈${fmt(Math.round(p.views / days))} просмотров в сутки в среднем`;
}

export function cardText(profile: Profile, p: PostRow, index: number, total: number, now: number, opts: { withRelevance?: boolean } = {}): string {
  const lines: string[] = [];
  lines.push(`${index}/${total} · ${p.account ? '@' + p.account : 'аккаунт не указан'}`);
  lines.push(`Тема: ${p.caption ? p.caption.replace(/\s+/g, ' ').slice(0, 140) : 'не указана'}`);
  const stats: string[] = [];
  if (p.taken_at) stats.push(`📅 ${new Date(p.taken_at).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow' })}`);
  if (p.views != null) stats.push(`👁 ${fmt(p.views)}`);
  if (p.likes != null) stats.push(`❤ ${fmt(p.likes)}`);
  if (p.comments != null) stats.push(`💬 ${fmt(p.comments)}`);
  lines.push(stats.length ? stats.join(' · ') : 'Показатели недоступны');
  // Приоритет — показатель поставщика (viral_coef); иначе собственный расчёт по просмотрам и числу подписчиков; иначе честное «нет данных».
  const v = virality(p);
  if (p.viral_coef != null) lines.push(`⚡ Виральность (по данным Trendsee): ${Number(p.viral_coef).toFixed(1)}${p.subscribers ? ` · подписчиков у автора: ${fmt(p.subscribers)}` : ''}`);
  else lines.push(v ? `⚡ Виральность: ${v}` : '⚡ Виральность: нет данных (нужны просмотры и число подписчиков)');
  if (p.transcript) lines.push(`🗣 Из расшифровки (фрагмент): «${p.transcript.replace(/\s+/g, ' ').slice(0, 160)}»`);
  const vpd = viewsPerDay(p, now);
  if (vpd) lines.push(`📈 ${vpd}`);
  lines.push(p.url ? `🔗 ${p.url}` : '🔗 Ссылка на оригинал недоступна в данных провайдера');
  if (opts.withRelevance !== false) {
    const rel = relevance(profile, p.caption ?? '', p.views);
    lines.push('', `Почему подходит вам: ${relevanceText(profile, rel.matched)}`, hypothesis(p.caption));
  }
  return lines.join('\n');
}

export function cardReply(profile: Profile, p: PostRow, i: number, total: number, now: number, opts: { withRelevance?: boolean } = {}): Reply {
  return { text: cardText(profile, p, i, total, now, opts), buttons: [[{ text: '✍️ Создать сценарий на основе ролика', data: `reel|mk:${p.id}` }]] };
}
