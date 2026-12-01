import type { Button, Reply } from '../bot/engine.js';
import { FORMATS, GOALS, SOURCE_LABELS, STYLES, type ScriptDoc } from './types.js';
import { timeline } from './validate.js';

const b = (act: string, id: number, text: string, arg?: string): Button => ({ text, data: `scr|${act}:${id}${arg ? ':' + arg : ''}` });
const clip = (s: string, n = 3900) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const FORMULA_STATUS = { preliminary: 'предварительная формула, не авторская методология', draft: 'черновик формулы', approved: 'утверждённая формула', archived: 'архивная формула' } as const;
export const TEST_NOTE = '🧪 Тестовый режим: сценарий собран по шаблонам, а не языковой моделью. Качество реальной модели он не показывает.';

export function actionButtons(id: number): Button[][] {
  return [
    [b('var', id, '🔁 Другой вариант'), b('hook', id, '🎣 Усилить хук')],
    [b('simp', id, '🗣 Сделать проще'), b('sell', id, '💰 Более продающий')],
    [b('dur', id, '⏱ Изменить длительность'), b('pub', id, '📝 Описание публикации')],
    [b('copy', id, '📋 Скопировать текст'), b('save', id, '💾 Сохранить')],
    [b('rate', id, '⭐ Оценить'), b('vers', id, '🕘 Версии')],
    [b('rv', id, '🧪 Отзыв продюсера')],
    [b('menu', id, '🏠 В меню')],
  ];
}

export function sourceLine(d: ScriptDoc): string {
  const s = d.source;
  if (s.kind === 'idea') return 'Основано на: ваша тема (без внешних источников)';
  if (s.kind === 'manual') return `Основано на: вручную предоставленн${s.level === 'transcript' ? 'ая транскрипция' : 'ое описание'} ролика${s.url ? ` (${s.url})` : ''}. Видео мы не скачивали и не просматривали; формулировки источника не копируются.`;
  const who = s.account ? `@${s.account}: ` : '';
  const link = s.url ? `\nСсылка на источник вдохновения: ${s.url}` : '\nСсылка на оригинал недоступна в данных провайдера';
  const note = s.level === 'transcript' || s.level === 'video' ? '' : ' Мы не утверждаем, что ролик просмотрен или разобран по структуре.';
  return `Основано на: ${who}${SOURCE_LABELS[s.level]}.${note}${link}`;
}

export const READINESS: Record<ScriptDoc['readiness'], string> = {
  ready: '✅ Технические проверки пройдены. Редакторская оценка (естественность, хук, оригинальность) ещё не выполнена — прочитайте вслух перед съёмкой.',
  incomplete: '⚠️ ЧЕРНОВИК: не заполнены данные, без которых сценарий нельзя снимать (см. ниже). Мы не выдумываем факты за вас.',
  needs_fixes: '⚠️ Есть замечания автопроверки — исправьте их перед съёмкой (см. ниже).',
};
export function overview(d: ScriptDoc, o: { synthetic: boolean; version: number; free?: boolean; reused?: boolean }): string {
  return clip([
    `✍️ ${d.title}`, `Версия ${o.version}${d.edited ? ' (исправлена вручную)' : ''}`, READINESS[d.readiness ?? 'ready'],
    `Идея: ${d.idea}`,
    `Цель: ${GOALS[d.goal]} · Аудитория: ${d.audience}`,
    `Длительность: ≈${d.durationSec} с (${d.words} слов; выбрано ${d.durationKey.replace('-', '–')} с)`,
    `Формула: «${d.formulaTitle}» — ${FORMULA_STATUS[d.formulaStatus]}`,
    sourceLine(d),
    o.free ? '🎁 Первый сценарий — бесплатно.' : '',
    o.reused ? 'Это уже созданный ранее сценарий — повторная генерация не выполнялась и ничего не списано.' : '',
    o.synthetic ? TEST_NOTE : '',
  ].filter(Boolean).join('\n'));
}

export function scriptBody(d: ScriptDoc): string {
  const parts = [d.hook, ...d.body.map(x => x.say), `${d.finale.say} ${d.finale.cta}`];
  const t = timeline(parts, d.durationSec);
  const lines: string[] = ['🎬 Сценарий'];
  lines.push(`${t[0]} · ХУК`, d.hook);
  d.body.forEach((x, i) => { lines.push('', `${t[i + 1]} · ${i + 1}`, x.say, x.show ? `🎥 ${x.show}` : ''); });
  lines.push('', `${t[t.length - 1]} · ФИНАЛ И CTA`, d.finale.say, `👉 ${d.finale.cta}`);
  return clip(lines.filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n'));
}

export function tips(d: ScriptDoc): string {
  const lines: string[] = ['🎥 Рекомендации по съёмке', ...d.filming.map(x => `• ${x}`)];
  if (d.visuals.length) lines.push('', 'Визуальные вставки', ...d.visuals.map(x => `• ${x}`));
  if (d.missingFacts.length) lines.push('', '✋ Добавьте свои данные перед съёмкой (мы их не выдумываем):', ...d.missingFacts.map(x => `• ${x}`));
  if (d.warnings.filter(w => !/^Не заполнено/.test(w)).length) lines.push('', '⚠️ Автопроверка заметила, проверьте перед съёмкой:', ...d.warnings.filter(w => !/^Не заполнено/.test(w)).map(x => `• ${x}`));
  return clip(lines.join('\n'));
}

export function fullReplies(d: ScriptDoc, id: number, o: { synthetic: boolean; version: number; free?: boolean; reused?: boolean }): Reply[] {
  return [{ text: overview(d, o) }, { text: scriptBody(d) }, { text: tips(d), buttons: actionButtons(id) }];
}
export const publication = (d: ScriptDoc) => clip(`📝 Описание публикации\n${d.publication.caption}\n\n${d.publication.hashtags.join(' ')}`);
export const teleprompter = (d: ScriptDoc) => clip(d.teleprompter);
