import { createHash } from 'node:crypto';
import { composeTeleprompter, countWords, markers, stripMarkers } from './validate.js';
import { DURATIONS, FORMATS, GOALS, PROMPT_VERSION, type CompanyContext, type GenerateInput, type ModelScript, type RefineInput, type ScriptProvider } from './types.js';

const h = (s: string) => createHash('sha256').update(s).digest().readUInt32BE(0);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const low = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** «Хочу рассказать, почему нельзя экономить на фундаменте» → «нельзя экономить на фундаменте». */
export function topicPhrase(raw: string): string {
  let t = raw.replace(/\s+/g, ' ').trim().replace(/[.!?…]+$/, '');
  t = t.replace(/^(хочу|хотел бы|хотим|нужно|надо|давай(те)?)\s+(рассказать|показать|снять видео|сделать видео|объяснить|разобрать)\s*(про|о|об|о том,?|о том что|почему|как)?\s*/i, '');
  t = t.replace(/^(расскажу|покажу|объясню|разберу)\s*(про|о|об|о том,?)?\s*/i, '').replace(/^почему\s+/i, '');
  return (t || raw).slice(0, 80).trim();
}

const CTA: Record<keyof typeof GOALS, string[]> = {
  reach: ['Отправьте это видео тому, кто сейчас выбирает «{service}».'],
  subscribers: ['Подпишитесь, чтобы не пропустить следующие разборы.'],
  trust: ['Задавайте вопросы в комментариях, отвечу на самые частые.'],
  leads: ['Напишите нам в личные сообщения, подскажем по вашему объекту.'],
  sales: ['Оставьте заявку, и мы рассчитаем ваш вариант.'],
};
const FILMING: Record<keyof typeof FORMATS, string[]> = {
  talking: ['Снимайте по пояс, камера на уровне глаз, свет от окна спереди.', 'Говорите в объектив, текст на телесуфлёре или памятке рядом с камерой.'],
  demo: ['Идите по объекту и показывайте детали крупным планом.', 'Комментируйте голосом то, что видно в кадре, не перегружая терминами.'],
  review: ['Покажите изделие в руках и крупно, затем общий план.', 'Сравните с привычным предметом для масштаба.'],
  interview: ['Два человека в кадре: вопрос от коллеги, ответ эксперта.', 'Вопросы должны быть короткими и звучать так, как спрашивают клиенты.'],
  compare: ['Положите варианты рядом в одном кадре.', 'Показывайте различия по одному, пока говорите о каждом.'],
};
const ELAB = [
  'Это важно для тех, кто ищет «{service}» и хочет решить всё спокойно, без спешки.',
  'Мы в «{company}» работаем в теме «{service}», поэтому знаем, с чем сталкиваются заказчики.',
  'Особенно это актуально для аудитории: {audience}.',
  'Не принимайте решение под давлением. Лучше сравнить несколько вариантов.',
  'Задавайте уточняющие вопросы. Хороший специалист не будет от них уходить.',
  'Фиксируйте договорённости письменно, это защищает обе стороны.',
  'Если что-то непонятно, переспросите. Это нормально.',
  'Каждый заказ отличается от другого, поэтому готовых ответов на все случаи не бывает.',
  'Подготовьте исходные данные заранее, так разговор будет конкретнее.',
  'Проверяйте не только цену, но и то, что в неё входит.',
  'Если вы из региона «{region}», учитывайте местные условия: они тоже влияют на решение.',
];

function fill(t: string, c: CompanyContext, topic: string) {
  const service = (c.services[0] ?? c.subniche).replace(/[.!?]+$/, '');
  return t.replaceAll('{topic}', topic).replaceAll('{service}', low(service)).replaceAll('{company}', c.company).replaceAll('{audience}', low(c.audience.replace(/[.!?]+$/, ''))).replaceAll('{region}', c.region ?? '');
}
const tags = (c: CompanyContext) => {
  const w = c.subniche.toLowerCase().replace(/[^\p{L}\s]/gu, '').split(/\s+/).filter(x => x.length > 3).slice(0, 2);
  return [...new Set([`#${w.join('')}`, ...(c.region ? [`#${c.region.toLowerCase().replace(/[^\p{L}]/gu, '').slice(0, 20)}`] : []), c.niche === 'prod' ? '#производство' : '#строительство'])].filter(x => x.length > 2).slice(0, 4);
};
const simplify = (s: string) => s.split(/(?<=[.!?])\s+/).map(x => { const parts = x.split(/[,;—]\s*/); return parts[0].split(' ').length >= 5 && parts.length > 1 ? parts[0].replace(/[,;]$/, '') + '.' : x; }).join(' ');

/**
 * Тестовый провайдер без сети и расходов: собирает сценарий из шаблонов формулы и сведений профиля.
 * Это НЕ результат языковой модели и не оценивает её качество; в продукте такие сценарии помечаются как тестовые.
 */
export class OfflineScriptProvider implements ScriptProvider {
  readonly name = 'offline'; readonly model = 'offline-templates'; readonly promptVersion = PROMPT_VERSION; readonly synthetic = true;
  estimateMicro() { return 0; }

  async generate(input: GenerateInput) {
    const { company: c, settings: s, formula: f, variant } = input;
    const topic = topicPhrase(input.topic);
    const fillT = (t: string) => fill(t, c, topic);
    const hooks = f.hooks;
    let hook = fillT(hooks[(variant + (s.style === 'provocative' ? 1 : 0)) % hooks.length]);
    if (s.style === 'provocative') hook = `Только не обижайтесь. ${hook}`;
    const [lo, hi] = DURATIONS[s.duration];
    const target = ((lo + hi) / 2) * 2.4;
    const ctaText = fillT(CTA[s.goal][variant % CTA[s.goal].length]);
    const finaleSay = fillT(f.finale[variant % f.finale.length]) + (s.style === 'selling' ? ' Если тема актуальна, давайте обсудим ваш объект.' : '');
    const beats = f.beats.map(b => ({ b, sentences: b.say.map(fillT) }));
    const wc = (arr: string[]) => countWords(stripMarkers(arr.join(' ')));
    const fixed = wc([hook, finaleSay, ctaText]);
    // 1. Берём блоки по порядку, пока не достигнем целевого объёма (для коротких видео последние блоки отбрасываются).
    const chosen: { b: (typeof beats)[number]['b']; sentences: string[] }[] = [];
    let words = fixed;
    for (const x of beats) {
      const w = wc(x.sentences);
      if (chosen.length && words + w > hi * 2.6) break;
      chosen.push({ b: x.b, sentences: [...x.sentences] }); words += w;
    }
    // 2. Если текста мало для выбранной длительности — добавляем нейтральные пояснения без фактов.
    const extra: string[] = [];
    const pool = [...ELAB.filter(e => c.region || !e.includes('{region}')), ...(s.style === 'educational' ? ['Запомните главное по теме «{topic}»: сначала задача, потом решение.'] : [])];
    const start = h(`${topic}|${variant}`) % Math.max(1, pool.length);
    for (let i = 0; words < target && i < pool.length; i++) { const e = fillT(pool[(start + i) % pool.length]); extra.push(e); words += wc([e]); }
    const body = chosen.map(x => ({ say: x.sentences.join(' '), show: `Показать: ${low(x.b.guide)}.` }));
    if (extra.length) body.push({ say: extra.join(' '), show: 'Показать: общий план или вернуться в кадр говорящего.' });
    const script: ModelScript = {
      title: `${f.title}: ${topic}`.slice(0, 118), idea: `Раскрыть тему «${topic}» по формуле «${f.title}»: ${low(f.mechanic.split('.')[0])}.`.slice(0, 390),
      audience: c.audience.slice(0, 190), hook, body, finale: { say: finaleSay, cta: ctaText },
      filming: [...FILMING[s.format], 'Начните с первой фразы сразу, без приветствия и представления.'],
      visuals: chosen.slice(0, 4).map(x => `Вставка: ${low(x.b.guide)}.`),
      publication: { caption: `${f.title}: ${topic}. ${ctaText}`.slice(0, 900), hashtags: tags(c) },
      missingFacts: [],
    };
    script.missingFacts = [...new Set(markers(composeTeleprompter(script)))].slice(0, 8);
    return { script, costMicro: 0, units: 0 };
  }

  async refine(input: RefineInput) {
    const { doc, kind, company: c, formula: f } = input;
    const topic = topicPhrase(doc.idea.match(/«([^»]+)»/)?.[1] ?? doc.title);
    if (kind === 'hook') {
      const alts = f.hooks.map(x => fill(x, c, topic));
      let hook = alts.find(x => x !== doc.hook) ?? doc.hook;
      if (alts.length < 2 || hook === doc.hook) hook = `Важно знать до начала. ${hook}`;
      return { patch: { hook }, costMicro: 0, units: 0 };
    }
    if (kind === 'simpler') {
      return { patch: { body: doc.body.map(b => ({ ...b, say: simplify(b.say) })), finale: { say: simplify(doc.finale.say), cta: doc.finale.cta } }, costMicro: 0, units: 0 };
    }
    const sell = fill('Оставьте заявку, и мы рассчитаем ваш вариант.', c, topic);
    return { patch: { finale: { say: `${doc.finale.say.replace(/\s*Если тема актуальна[^.]*\./, '')} Если тема актуальна, давайте обсудим ваш объект.`.trim(), cta: sell } }, costMicro: 0, units: 0 };
  }
}
