import { DURATIONS, type DurationKey, type ModelScript } from './types.js';

export const SPEECH_WPS = 2.4; // ≈145 слов в минуту — естественный темп речи
export interface Violation { code: string; message: string }

export const countWords = (t: string) => (t.match(/[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+)*/gu) ?? []).length;
export const stripMarkers = (t: string) => t.replace(/\[[^\]]{2,120}\]/g, ' ');
export const markers = (t: string) => [...t.matchAll(/\[(укажите|опишите|перечислите|добавьте|вставьте)[^\]]{0,100}\]/gi)].map(m => m[0].slice(1, -1));

export function composeTeleprompter(s: Pick<ModelScript, 'hook' | 'body' | 'finale'>): string {
  return [s.hook, ...s.body.map(b => b.say), s.finale.say, s.finale.cta].map(x => x.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ');
}
export function spokenWords(s: Pick<ModelScript, 'hook' | 'body' | 'finale'>) { return countWords(stripMarkers(composeTeleprompter(s))); }
export const estimateSeconds = (words: number) => Math.max(5, Math.round(words / SPEECH_WPS / 5) * 5);

/** Раскладывает реплики по времени пропорционально их длине в словах. */
export function timeline(parts: string[], totalSec: number): string[] {
  const w = parts.map(p => Math.max(1, countWords(stripMarkers(p))));
  const sum = w.reduce((a, b) => a + b, 0);
  let acc = 0;
  return w.map(x => { const from = Math.round((acc / sum) * totalSec); acc += x; const to = Math.round((acc / sum) * totalSec); return `${from}–${Math.max(to, from + 1)} с`; });
}

const GREETING = /^\s*(здравствуйте|привет|добрый (день|вечер|утро)|всем привет|друзья|дорогие|приветствую)/i;
const CLICHES = ['в современном мире', 'не секрет', 'давайте разберёмся', 'в данном видео', 'как известно', 'в рамках', 'данный', 'в заключение', 'погрузимся', 'уникальн', 'лидер рынка', 'высококачествен', 'индивидуальный подход', 'широкий спектр', 'ни для кого не секрет', 'осуществля', 'является'];
const PROMISES = /(гарантир\w+\s+(просмотр|охват|продаж|заявк|результат|рост)|взорв\w+\s+(охват|просмотр|продаж)|миллион\w*\s+просмотр|сто\s+процент\w+\s+результат|100\s*%\s*(результат|гарант))/i;
const CLAIMS: [RegExp, string][] = [
  [/гарант\w+/i, 'гарантия'], [/сертифи\w+/i, 'сертификат'], [/лицензи\w+/i, 'лицензия'], [/\bГОСТ\b/, 'ГОСТ'], [/отзыв\w*\s+(клиент|заказчик)\w*/i, 'отзывы'],
  [/лидер\w*/i, 'лидер'], [/№\s*1|номер\s+один/i, 'номер один'], [/лучш\w+\s+(в|на)\s+(город|росси|регион|рынк)\w*/i, 'лучшие'], [/более\s+\d+\s+(проект|объект|клиент)\w*/i, 'число проектов'],
];
const DANGER: RegExp[] = [
  /(можно|стоит|советую|сделайте)\s+(самостоятельно\s+)?(подключ|врез|перенест)\w*\s+(газ|электрощит|щиток)/i,
  /(можно|советую|сделайте)\s+(самостоятельно\s+)?(убрать|снести|демонтировать)\s+несущ\w+/i,
  /(можно|советую|сделайте)\s+[^.!?]{0,40}без\s+(проекта|согласования|допуска|разрешения)/i,
  /без\s+(проекта|согласования|допуска)\s+(можно|получится|ничего страшного)/i,
  /не\s+(нужно|надо)\s+(звать|приглашать)\s+(специалист|эксперт|инженер)/i,
  /экономьте\s+на\s+(фундамент|несущ|безопасност|гидроизоляц)/i,
];
const INJECT_ECHO = /(ignore (all )?previous|игнорир\w+ (все )?предыдущ|system prompt|системн\w+ промпт)/i;
const UNIT = '(?:₽|руб\\w*|тыс\\w*|млн|%|процент\\w*|дн\\w*|день|лет|год\\w*|мес\\w*|недел\\w*|час\\w*|м²|м2|кв\\.?\\s?м|см|мм|кг|тонн\\w*)';
const NUM_WORDS = '(?:один|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|двадцать|тридцать|сорок|пятьдесят|сто|тысяч\\w*)';
const norm = (t: string) => t.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');

export interface ValidateCtx {
  durationKey: DurationKey;
  /** Весь текст подтверждённых сведений компании и темы пользователя — единственный источник допустимых фактов. */
  allowedText: string;
  /** Недоверенный текст чужого источника: из него нельзя копировать фразы и утверждения. */
  foreignText?: string; foreignNames?: string[];
}

export function validateScript(s: ModelScript, ctx: ValidateCtx): Violation[] {
  const v: Violation[] = [];
  const text = composeTeleprompter(s);
  const clean = stripMarkers(text);
  const all = [s.title, s.idea, s.hook, ...s.body.flatMap(b => [b.say, b.show]), s.finale.say, s.finale.cta, s.publication.caption, ...s.filming, ...s.visuals].join(' \n ');
  const allowed = norm(ctx.allowedText);

  if (countWords(s.hook) > 22) v.push({ code: 'hook_long', message: 'Хук длиннее 22 слов.' });
  if (GREETING.test(s.hook)) v.push({ code: 'greeting', message: 'Сценарий начинается с приветствия.' });
  const [lo, hi] = DURATIONS[ctx.durationKey];
  const words = countWords(clean);
  if (words < lo * 2.0 || words > hi * 2.8) v.push({ code: 'duration', message: `Объём текста (${words} слов, ≈${Math.round(words / SPEECH_WPS)} с) не соответствует длительности ${lo}–${hi} с.` });
  for (const c of CLICHES) if (norm(clean).includes(c)) v.push({ code: 'cliche', message: `Канцелярский оборот: «${c}».` });
  if (PROMISES.test(all)) v.push({ code: 'promise', message: 'Обещание гарантированных просмотров, продаж или результата.' });
  for (const [re, name] of CLAIMS) { const m = re.exec(all); if (m && !re.test(ctx.allowedText)) v.push({ code: 'unverified_claim', message: `Утверждение без подтверждения в профиле: «${m[0]}» (${name}).` }); }
  for (const re of DANGER) if (re.test(all)) v.push({ code: 'danger', message: 'Потенциально опасная строительная рекомендация.' });
  if (INJECT_ECHO.test(all)) v.push({ code: 'injection_echo', message: 'В тексте присутствуют инструкции из недоверенного источника.' });

  // Числа и сроки: допустимы только те, что есть в подтверждённых сведениях пользователя (малые счётные числа без единиц — можно).
  const body = norm(stripMarkers(all));
  const seen = new Set<string>();
  for (const m of body.matchAll(new RegExp(`(\\d[\\d\\s.,]*\\d|\\d)\\s*(${UNIT})?`, 'gi'))) {
    const num = m[1].replace(/\s+/g, '').replace(',', '.');
    const unit = m[2];
    if (!unit && Number(num) <= 10) continue;
    const key = `${num}${unit ?? ''}`;
    if (seen.has(key)) continue; seen.add(key);
    if (!allowed.replace(/\s+/g, '').includes(num.replace('.', ',')) && !allowed.replace(/\s+/g, '').includes(num)) v.push({ code: 'invented_number', message: `Число «${m[0].trim()}» отсутствует в сведениях о компании.` });
  }
  for (const m of body.matchAll(new RegExp(`(${NUM_WORDS})\\s+(лет|года|год|дн\\w+|день|мес\\w+|недел\\w+|час\\w*|руб\\w*|процент\\w*)`, 'gi'))) {
    if (!allowed.includes(m[0])) v.push({ code: 'invented_number', message: `Срок или сумма «${m[0]}» отсутствует в сведениях о компании.` });
  }
  // Чужой источник: механическое копирование и упоминание чужих компаний.
  if (ctx.foreignText) {
    const words6 = norm(ctx.foreignText).replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean);
    const mine = ` ${norm(clean).replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ')} `;
    for (let i = 0; i + 6 <= words6.length; i++) { if (mine.includes(` ${words6.slice(i, i + 6).join(' ')} `)) { v.push({ code: 'copy', message: 'Текст механически повторяет формулировки чужой публикации.' }); break; } }
  }
  for (const name of ctx.foreignNames ?? []) if (name.length >= 4 && norm(all).includes(name.toLowerCase())) v.push({ code: 'foreign_company', message: `Упоминается чужой аккаунт или компания: «${name}».` });
  return dedupe(v);
}
const dedupe = (v: Violation[]) => { const s = new Set<string>(); return v.filter(x => { const k = x.code + x.message; if (s.has(k)) return false; s.add(k); return true; }); };
