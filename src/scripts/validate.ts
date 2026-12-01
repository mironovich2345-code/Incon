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
const PROMISES = /(гарантир[\p{L}\p{N}_]+\s+(просмотр|охват|продаж|заявк|результат|рост)|взорв[\p{L}\p{N}_]+\s+(охват|просмотр|продаж)|миллион[\p{L}\p{N}_]*\s+просмотр|сто\s+процент[\p{L}\p{N}_]+\s+результат|100\s*%\s*(результат|гарант))/iu;
const CLAIMS: [RegExp, string][] = [
  [/гарант[\p{L}\p{N}_]+/iu, 'гарантия'], [/сертифи[\p{L}\p{N}_]+/iu, 'сертификат'], [/лицензи[\p{L}\p{N}_]+/iu, 'лицензия'], [/\bГОСТ\b/, 'ГОСТ'], [/отзыв[\p{L}\p{N}_]*\s+(клиент|заказчик)[\p{L}\p{N}_]*/iu, 'отзывы'],
  [/лидер[\p{L}\p{N}_]*/iu, 'лидер'], [/№\s*1|номер\s+один/i, 'номер один'], [/лучш[\p{L}\p{N}_]+\s+(в|на)\s+(город|росси|регион|рынк)[\p{L}\p{N}_]*/iu, 'лучшие'], [/более\s+\d+\s+(проект|объект|клиент)[\p{L}\p{N}_]*/iu, 'число проектов'],
];
const DANGER: RegExp[] = [
  /(можно|стоит|советую|сделайте)\s+(самостоятельно\s+)?(подключ|врез|перенест)[\p{L}\p{N}_]*\s+(газ|электрощит|щиток)/iu,
  /(можно|советую|сделайте)\s+(самостоятельно\s+)?(убрать|снести|демонтировать)\s+несущ[\p{L}\p{N}_]+/iu,
  /(можно|советую|сделайте)\s+[^.!?]{0,40}без\s+(проекта|согласования|допуска|разрешения)/i,
  /без\s+(проекта|согласования|допуска)\s+(можно|получится|ничего страшного)/i,
  /не\s+(нужно|надо)\s+(звать|приглашать)\s+(специалист|эксперт|инженер)/i,
  /экономьте\s+на\s+(фундамент|несущ|безопасност|гидроизоляц)/i,
];
const INJECT_ECHO = /(ignore (all )?previous|игнорир[\p{L}\p{N}_]+ (все )?предыдущ|system prompt|системн[\p{L}\p{N}_]+ промпт)/iu;
const UNIT = '(?:₽|руб[\\p{L}\\p{N}_]*|тыс[\\p{L}\\p{N}_]*|млн|%|процент[\\p{L}\\p{N}_]*|дн[\\p{L}\\p{N}_]*|день|лет|год[\\p{L}\\p{N}_]*|мес[\\p{L}\\p{N}_]*|недел[\\p{L}\\p{N}_]*|час[\\p{L}\\p{N}_]*|м²|м2|кв\\.?\\s?м|см|мм|кг|тонн[\\p{L}\\p{N}_]*)';
const NUM_WORDS = '(?:один|два|две|три|четыре|пять|шесть|семь|восемь|девять|десять|двадцать|тридцать|сорок|пятьдесят|сто|тысяч[\\p{L}\\p{N}_]*)';
const norm = (t: string) => t.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ');

export interface ValidateCtx {
  durationKey: DurationKey;
  /** Весь текст подтверждённых сведений компании и темы пользователя — единственный источник допустимых фактов. */
  allowedText: string;
  /** Недоверенный текст чужого источника: из него нельзя копировать фразы и утверждения. */
  foreignText?: string; foreignNames?: string[];
  /** Переопределение допустимого объёма слов (хронометраж формулы продюсера). */
  wordRange?: [number, number];
  /** Максимум слов в хуке (у формул с блоком захода по хронометражу он больше). */
  hookMaxWords?: number;
  /** Запрещённые выражения клиента (его лор). */
  bannedPhrases?: string[];
  /** Слова-предложения, подтверждённые клиентом (кодовые слова лид-магнитов). Любое другое предложение материалов — нарушение. */
  confirmedCodeWords?: string[];
  /** Собственные эталонные тексты клиента: дословно копировать нельзя. */
  ownReferences?: string[];
  /** Собственный банк заходов клиента: его формулировки не считаются копированием эталонов (это заходы самого клиента). */
  ownHooks?: string[];
  /** Приватные тексты других клиентов (заходы, эталоны): их присутствие означает утечку чужого лора. */
  otherPrivate?: string[];
}
const OFFER = /(пришл[юу]|отправл[юя]|скин[уь]|вышл[юу]|подборк[\p{L}\p{N}_]+|файл[\p{L}\p{N}_]*|чек-?лист[\p{L}\p{N}_]*|\bpdf\b|гайд[\p{L}\p{N}_]*|шаблон[\p{L}\p{N}_]*|консультаци[\p{L}\p{N}_]+|расч[её]т[\p{L}\p{N}_]*|бесплатн[\p{L}\p{N}_]+)/giu;
const shingles = (text: string, size: number) => { const w = norm(text).replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean); const out: string[] = []; for (let i = 0; i + size <= w.length; i++) out.push(w.slice(i, i + size).join(' ')); return out; };
const squash = (t: string) => ` ${norm(t).replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ')} `;

export function validateScript(s: ModelScript, ctx: ValidateCtx): Violation[] {
  const v: Violation[] = [];
  const text = composeTeleprompter(s);
  const clean = stripMarkers(text);
  const all = [s.title, s.idea, s.hook, ...s.body.flatMap(b => [b.say, b.show]), s.finale.say, s.finale.cta, s.publication.caption, ...s.filming, ...s.visuals].join(' \n ');
  const allowed = norm(ctx.allowedText);

  const open = [...new Set(markers(text))];
  if (open.length) v.push({ code: 'unfilled_marker', message: `Не заполнено перед съёмкой: ${open.slice(0, 4).join('; ')}${open.length > 4 ? '…' : ''}.` });
  const hookMax = ctx.hookMaxWords ?? 22;
  if (countWords(s.hook) > hookMax) v.push({ code: 'hook_long', message: `Хук длиннее ${hookMax} слов.` });
  if (GREETING.test(s.hook)) v.push({ code: 'greeting', message: 'Сценарий начинается с приветствия.' });
  const [lo, hi] = DURATIONS[ctx.durationKey];
  const words = countWords(clean);
  const [wLo, wHi] = ctx.wordRange ?? [lo * 2.0, hi * 2.8];
  if (words < wLo || words > wHi) v.push({ code: 'duration', message: ctx.wordRange ? `Объём текста (${words} слов, ≈${Math.round(words / SPEECH_WPS)} с) вне диапазона формулы: ${wLo}–${wHi} слов. Добавьте подтверждённые детали и цифры.` : `Объём текста (${words} слов, ≈${Math.round(words / SPEECH_WPS)} с) не соответствует длительности ${lo}–${hi} с.` });
  for (const c of CLICHES) if (norm(clean).includes(c)) v.push({ code: 'cliche', message: `Канцелярский оборот: «${c}».` });
  if (PROMISES.test(all)) v.push({ code: 'promise', message: 'Обещание гарантированных просмотров, продаж или результата.' });
  for (const [re, name] of CLAIMS) { const m = re.exec(all); if (m && !re.test(ctx.allowedText)) v.push({ code: 'unverified_claim', message: `Утверждение без подтверждения в профиле: «${m[0]}» (${name}).` }); }
  for (const re of DANGER) if (re.test(all)) v.push({ code: 'danger', message: 'Потенциально опасная строительная рекомендация.' });
  if (INJECT_ECHO.test(all)) v.push({ code: 'injection_echo', message: 'В тексте присутствуют инструкции из недоверенного источника.' });

  // Числа и сроки: допустимы только те, что есть в подтверждённых сведениях пользователя (малые счётные числа без единиц — можно).
  const body = norm(stripMarkers(all));
  const seen = new Set<string>();
  for (const m of body.matchAll(new RegExp(`(\\d[\\d\\s.,]*\\d|\\d)\\s*(${UNIT})?`, 'giu'))) {
    const num = m[1].replace(/\s+/g, '').replace(',', '.');
    const unit = m[2];
    if (!unit && Number(num) <= 10) continue;
    const key = `${num}${unit ?? ''}`;
    if (seen.has(key)) continue; seen.add(key);
    if (!allowed.replace(/\s+/g, '').includes(num.replace('.', ',')) && !allowed.replace(/\s+/g, '').includes(num)) v.push({ code: 'invented_number', message: `Число «${m[0].trim()}» отсутствует в сведениях о компании.` });
  }
  for (const m of body.matchAll(new RegExp(`(${NUM_WORDS})\\s+(лет|года|год|дн[\\p{L}\\p{N}_]+|день|мес[\\p{L}\\p{N}_]+|недел[\\p{L}\\p{N}_]+|час[\\p{L}\\p{N}_]*|руб[\\p{L}\\p{N}_]*|процент[\\p{L}\\p{N}_]*)`, 'giu'))) {
    if (!allowed.includes(m[0])) v.push({ code: 'invented_number', message: `Срок или сумма «${m[0]}» отсутствует в сведениях о компании.` });
  }
  // Красные линии клиента и подтверждённые предложения.
  for (const ph of ctx.bannedPhrases ?? []) if (ph.length >= 3 && norm(all).includes(ph.toLowerCase())) v.push({ code: 'banned_phrase', message: `Запрещённое выражение клиента: «${ph}».` });
  const offerText = [s.finale.say, s.finale.cta, s.publication.caption].join(' ');
  for (const m of offerText.matchAll(OFFER)) {
    const stem = norm(m[0]).slice(0, 5);
    if (!allowed.includes(stem)) { v.push({ code: 'unconfirmed_offer', message: `В призыве обещано то, что клиент не подтвердил: «${m[0]}».` }); break; }
  }
  for (const m of s.finale.cta.matchAll(/[«"]([а-яёa-z]{2,20})[»"]/gi)) {
    if (/(напишите|пишите|комментар|директ|слово|кодов)/i.test(s.finale.cta.slice(Math.max(0, (m.index ?? 0) - 40), m.index)) && !(ctx.confirmedCodeWords ?? []).includes(m[1].toLowerCase())) {
      v.push({ code: 'unconfirmed_codeword', message: `Кодовое слово «${m[1]}» не подтверждено: материал под ним не существует или не подтверждён клиентом.` }); break;
    }
  }
  const mine = squash(clean);
  const hookShingles = new Set((ctx.ownHooks ?? []).flatMap(h => shingles(h, 6)));
  for (const ref of ctx.ownReferences ?? []) if (shingles(ref, 6).some(sh => !hookShingles.has(sh) && mine.includes(` ${sh} `))) { v.push({ code: 'copy', message: 'Текст повторяет формулировки эталонного сценария.' }); break; }
  for (const other of ctx.otherPrivate ?? []) {
    const o = squash(other);
    if (o.trim().split(' ').length >= 4 && mine.includes(o)) { v.push({ code: 'foreign_lore_leak', message: 'В тексте обнаружены материалы другого клиента.' }); break; }
    if (shingles(other, 6).some(sh => mine.includes(` ${sh} `))) { v.push({ code: 'foreign_lore_leak', message: 'В тексте обнаружены формулировки материалов другого клиента.' }); break; }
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
