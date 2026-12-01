import { createHash } from 'node:crypto';
import { composeTeleprompter, countWords, markers, stripMarkers } from './validate.js';
import { usableMagnets } from '../lore/lore.js';
import { DURATIONS, FORMATS, GOALS, PROMPT_VERSION, type CompanyContext, type GenerateInput, type ModelScript, type RefineInput, type ScriptProvider } from './types.js';

const h = (s: string) => createHash('sha256').update(s).digest().readUInt32BE(0);
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const low = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** «Хочу рассказать, почему нельзя экономить на фундаменте» → «нельзя экономить на фундаменте». */
export function topicPhrase(raw: string): string {
  let t = raw.replace(/\s+/g, ' ').trim().replace(/[.!?…]+$/, '');
  t = t.replace(/^(хочу|хотел бы|хотим|нужно|надо|давай(те)?)\s+(рассказать|показать|снять видео|сделать видео|объяснить|разобрать)\s*(про|о|об|о том,?|о том что|почему|как)?\s*/i, '');
  t = t.replace(/^(расскажу|покажу|объясню|разберу)\s*(про|о|об|о том,?)?\s*/i, '');
  t = t.replace(/^[,:;\s—-]+/, '').replace(/^почему\s+/i, '');
  return (t || raw).slice(0, 80).trim();
}

const CTA: Record<keyof typeof GOALS, string[]> = {
  reach: ['Отправьте это видео тому, кто сейчас выбирает «{service}».'],
  subscribers: ['Подпишитесь, чтобы не пропустить следующие разборы.'],
  trust: ['Задавайте вопросы в комментариях.'],
  leads: ['Если тема вам близка, напишите нам в личные сообщения.'],
  sales: ['Если хотите обсудить заказ, оставьте заявку.'],
};
const FILMING: Record<keyof typeof FORMATS, string[]> = {
  talking: ['Снимайте по пояс, камера на уровне глаз, свет от окна спереди.', 'Говорите в объектив, текст на телесуфлёре или памятке рядом с камерой.'],
  demo: ['Идите по объекту и показывайте детали крупным планом.', 'Комментируйте голосом то, что видно в кадре, не перегружая терминами.'],
  review: ['Покажите изделие в руках и крупно, затем общий план.', 'Сравните с привычным предметом для масштаба.'],
  interview: ['Два человека в кадре: вопрос от коллеги, ответ эксперта.', 'Вопросы должны быть короткими и звучать так, как спрашивают клиенты.'],
  compare: ['Положите варианты рядом в одном кадре.', 'Показывайте различия по одному, пока говорите о каждом.'],
};
const SHOW: Record<keyof typeof FORMATS, string> = {
  talking: 'Вы в кадре; при желании короткая вставка по смыслу реплики.', demo: 'Покажите на объекте то, о чём говорите, крупным планом.', review: 'Покажите изделие в руках и крупно.',
  interview: 'Собеседник задаёт вопрос, вы отвечаете.', compare: 'Покажите варианты рядом, по одному различию за раз.',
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
const NUM: Record<number, string> = { 3: 'три', 4: 'четыре', 5: 'пять', 6: 'шесть' };
const stems = (t: string) => t.toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-я0-9]+/).filter(w => w.length >= 4).map(w => w.slice(0, 5));
const sentence = (t: string) => { const x = t.trim().replace(/[.!?…]+$/, ''); return x ? `${cap(x)}.` : ''; };
const MARK = (what: string) => `[укажите ${what}]`;

/** CTA: кодовое слово — только с подтверждённым лид-магнитом; иначе нейтральный призыв без обещания материалов и услуг. */
export function ctaFor(i: GenerateInput, fillT: (t: string) => string): string {
  const m = usableMagnets(i.lore).find(x => x.codeWord);
  if (m) return `Напишите «${m.codeWord}» в комментариях — ${low(m.name)}.`;
  return fillT(CTA[i.settings.goal][i.variant % CTA[i.settings.goal].length]);
}
/** Заход из собственного банка клиента, если он подходит теме; иначе заход формулы. Географический заход — правило конкретного клиента. */
export function pickHook(i: GenerateInput, fillT: (t: string) => string, basis: string): string {
  const want = new Set(stems(basis));
  const scored = i.lore.hookBank.map(h => ({ h, n: stems(h).filter(x => want.has(x)).length })).filter(x => x.n > 0).sort((a, b) => b.n - a.n);
  if (scored.length) return scored[(i.variant) % scored.length].h;
  const hooks = i.formula.hooks;
  return fillT(hooks[(i.variant + (i.settings.style === 'provocative' ? 1 : 0)) % hooks.length]);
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

  private finish(input: GenerateInput, script: ModelScript) {
    script.missingFacts = [...new Set(markers(composeTeleprompter(script)))].slice(0, 8);
    return { script, costMicro: 0, units: 0 };
  }

  /** PRODUCER-001: разбор проекта. Собирается ТОЛЬКО из подтверждённых данных проекта; недостающее — маркеры, а не выдумка. */
  private p001(input: GenerateInput) {
    const { company: c, lore, project: p, formula: f } = input;
    const topic = topicPhrase(input.topic);
    const fillT = (t: string) => fill(t, c, topic);
    const proof = (lore.fields.expertiseProof ?? []).find(x => x.status === 'confirmed')?.text;
    const prefix = p?.geography ? `${p.geography}.` : `Реальный объект по теме «${c.subniche}».`;
    const objection = p?.objection ? `«${p.objection.replace(/[«»]/g, '').replace(/[.!?]+$/, '')}» — так говорят те, кто не видел этот объект вблизи.` : `«${MARK('реплику скептика, которую вы реально слышали')}» — так говорят те, кто не видел этот объект вблизи.`;
    const experience = proof ? `А ${low(proof.replace(/^Я\s/, 'я ')).replace(/^я\s/, 'я ')}.`.replace(/\.\.$/, '.') : `А я ${MARK('факт из вашего опыта по этому объекту')}.`;
    const sols = p?.solutions ?? [];
    const sol = (n: number) => {
      const x = sols[n];
      if (!x) return n === 0 ? `Показываю. ${MARK('первое решение: что делаем')}.` : `${MARK(`${n + 1}-е решение: что делаем и почему`)}.`;
      return [n === 0 ? 'Показываю.' : '', sentence(x.action), x.argument ? sentence(x.argument) : '', x.number ? sentence(x.number) : ''].filter(Boolean).join(' ');
    };
    const result = p?.result ? sentence(p.result) : `Итог: ${MARK('что получилось, с главной цифрой')}.`;
    const cta = ctaFor(input, fillT);
    const hookBase = pickHook(input, fillT, `${input.topic} ${p?.name ?? ''}`);
    const useBank = lore.hookBank.includes(hookBase) && p?.geography;
    const hook = [useBank ? hookBase : prefix, objection, experience].join(' ').replace(/\s+/g, ' ').trim();
    const script: ModelScript = {
      title: `${f.title}: ${p?.name ?? topic}`.slice(0, 118), idea: `Разобрать реальный проект «${p?.name ?? topic}»: возражение, три решения с аргументами и результат.`,
      audience: c.audience.slice(0, 190), hook, body: [0, 1, 2].map(n => ({ say: sol(n), show: n === 0 ? 'Показать схему или объект и ваши действия по слоям синхронно с речью.' : 'Показать, как решение выглядит на объекте.' })),
      finale: { say: result, cta }, filming: ['Экран пополам: сверху схема или объект, снизу вы в кадре.', 'Один проект — одно видео. Говорите в объектив короткими фразами.', 'Начните сразу с первой фразы, без приветствия.'],
      visuals: ['Схема или фото проекта до и после.', 'Крупный план ключевых деталей решения.'], publication: { caption: `${p?.name ?? topic}. ${cta}`.slice(0, 900), hashtags: tags(c) }, missingFacts: [],
    };
    return this.finish(input, script);
  }

  /** PRODUCER-002: список решений «личный мотив → решение». Мотивы и решения — только от клиента. */
  private p002(input: GenerateInput) {
    const { company: c, lore, points = [], formula: f } = input;
    const topic = topicPhrase(input.topic);
    const fillT = (t: string) => fill(t, c, topic);
    const g = (m: string, w: string) => (lore.speakerGender === 'f' ? w : m);
    const pts = points.slice(0, 6);
    const geo = (lore.fields.geography ?? []).find(x => x.status === 'confirmed')?.text;
    const n = NUM[pts.length] ?? String(pts.length);
    const noun = pts.length >= 5 ? 'решений' : 'решения';
    const rest = /^решени[яй]\s+(.+?)(?:,\s*которые.*)?$/i.exec(input.topic.trim())?.[1];
    const about = rest ? rest : `по теме «${topic}»`;
    const bank = pickHook(input, fillT, input.topic);
    const own = g('я бы выбрал', 'я бы выбрала');
    const frame = lore.hookBank.includes(bank) ? bank : geo ? `Если вы в регионе «${geo}» — вот ${n} ${noun} ${about}, которые ${own} себе.` : `Вот ${n} ${noun} ${about}, которые ${own} себе.`;
    const line = (pt: { motive: string; decision: string }) => {
      const motive = pt.motive.trim().replace(/^я\s+/i, '').replace(/[.,!]+$/, '');
      const decision = pt.decision.trim().replace(/^(поэтому\s+)?я бы\s+/i, '').replace(/\s+бы(?=\s|$)/i, '').replace(/[.!?]+$/, '');
      return motive ? `Я ${motive}, поэтому я бы ${decision}.` : `${cap(decision)}.`;
    };
    const cta = ctaFor(input, fillT);
    const half = Math.ceil(pts.length / 2);
    const body = [pts.slice(0, half), pts.slice(half)].filter(x => x.length).map(x => ({ say: x.map(line).join(' '), show: 'Перебивка: реальные объекты, детали, фрагменты чертежей.' }));
    const script: ModelScript = {
      title: `${f.title}: ${topic}`.slice(0, 118), idea: `Список из ${n} решений по теме «${topic}» по механике «личный мотив → решение».`, audience: c.audience.slice(0, 190), hook: frame,
      body: body.length ? body : [{ say: MARK('решения в формате «мотив → решение»'), show: '' }], finale: { say: lore.speakerGender ? `Вот что ${g('я выбрал бы', 'я выбрала бы')} для себя.` : 'Вот мой личный список.', cta },
      filming: ['Снимайте пачкой в один съёмочный день, один образ и фон.', 'Говорите в объектив, перебивки — реальные объекты и детали.'], visuals: ['Реальные объекты', 'Фрагменты чертежей или деталей'],
      publication: { caption: `${f.title}: ${topic}. ${cta}`.slice(0, 900), hashtags: tags(c) }, missingFacts: [],
    };
    return this.finish(input, script);
  }

  async generate(input: GenerateInput) {
    if (input.formula.id === 'producer-001') return this.p001(input);
    if (input.formula.id === 'producer-002') return this.p002(input);
    const { company: c, settings: s, formula: f, variant } = input;
    const topic = topicPhrase(input.topic);
    const fillT = (t: string) => fill(t, c, topic);
    let hook = pickHook(input, fillT, input.topic);
    if (s.style === 'provocative') hook = `Только не обижайтесь. ${hook}`;
    const [lo, hi] = DURATIONS[s.duration];
    const ctaText = ctaFor(input, fillT);
    // Призыв ровно один (в cta); завершающая реплика — нейтральный итог без второго призыва.
    const finaleSay = fillT('Вот и всё по теме «{topic}».') + (s.style === 'selling' ? ' Если тема актуальна, давайте обсудим ваш объект.' : '');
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
    const need = lo * 2.0 * 1.15;
    for (let i = 0; words < need && i < pool.length; i++) { const e = fillT(pool[(start + i) % pool.length]); extra.push(e); words += wc([e]); }
    const body = chosen.map(x => ({ say: x.sentences.join(' '), show: SHOW[s.format] }));
    if (extra.length) body.push({ say: extra.join(' '), show: 'Общий план или возвращение в кадр.' });
    const script: ModelScript = {
      title: `${f.title}: ${topic}`.slice(0, 118), idea: `Раскрыть тему «${topic}» по формуле «${f.title}»: ${low(f.mechanic.split('.')[0])}.`.slice(0, 390),
      audience: c.audience.slice(0, 190), hook, body, finale: { say: finaleSay, cta: ctaText },
      filming: [...FILMING[s.format], 'Начните с первой фразы сразу, без приветствия и представления.'],
      visuals: chosen.slice(0, 3).map((_, n) => `Вставка к реплике ${n + 1}: фото, схема или деталь по теме.`),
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
    const sell = fill('Если хотите обсудить заказ, оставьте заявку.', c, topic);
    return { patch: { finale: { say: `${doc.finale.say.replace(/\s*Если тема актуальна[^.]*\./, '')} Если тема актуальна, давайте обсудим ваш объект.`.trim(), cta: sell } }, costMicro: 0, units: 0 };
  }
}
