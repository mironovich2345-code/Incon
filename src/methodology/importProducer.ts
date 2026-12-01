import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { emptyLore, type Lore, type LoreItem, type LoreTextKey, type Project } from '../lore/types.js';
import { saveLore } from '../lore/lore.js';
import { patchProfile, setDialog, upsertUser } from '../store.js';
import { emptyKnowledge } from '../site/types.js';

/**
 * Разбор документа продюсера: лор клиента, шаблоны с оригинальными промптами, банк заходов, эталонные сценарии, лид-магниты.
 * Формат описан в docs/methodology-import.md. Документ и результат разбора — приватные данные и в репозиторий не попадают.
 */
export interface ParsedProducerDoc {
  title: string; hash: string; lore: Lore;
  prompts: { template: string; text: string }[];
  referenceScripts: { n: number; title: string; geo: string; segment: string; cta: string; text: string }[];
  magnets: { codeWord: string; name: string; description: string }[];
}

const bold = (s: string) => s.replace(/\*\*/g, '').replace(/^[«"“]|[»"”]$/g, '').trim();
const bullets = (s: string) => s.split('\n').map(l => l.trim()).filter(l => /^[-*]\s+/.test(l)).map(l => l.replace(/^[-*]\s+/, '').trim());
const numbered = (s: string) => s.split('\n').map(l => l.trim()).filter(l => /^\d+\.\s+/.test(l)).map(l => l.replace(/^\d+\.\s+/, '').trim());
const unquote = (s: string) => s.trim().replace(/^[«"“]+|[»"”]+$/g, '').trim();
const section = (text: string, re: RegExp, level = 3) => {
  const parts = text.split(new RegExp(`^${'#'.repeat(level)} `, 'm')).slice(1);
  const hit = parts.find(p => re.test(p.split('\n')[0]));
  return hit ? hit.split('\n').slice(1).join('\n').split(new RegExp(`^#{1,${level}} `, 'm'))[0] : '';
};
const item = (text: string, extra: Partial<LoreItem> = {}): LoreItem => ({ text: text.slice(0, 500), status: 'confirmed', source: 'producer', ...extra });

export function parseProducerDoc(md: string): ParsedProducerDoc {
  const title = bold(/^#\s+(.+)$/m.exec(md)?.[1] ?? 'Клиент');
  const lore = emptyLore();
  const F = (k: LoreTextKey, items: LoreItem[]) => { if (items.length) lore.fields[k] = [...(lore.fields[k] ?? []), ...items]; };

  const diff = section(md, /Главный дифференциатор/i).split(/\n\s*\n/).map(x => bold(x)).filter(Boolean)[0];
  if (diff) F('differentiator', [item(diff)]);

  // Слои опыта: Слой | Что было | Как звучит в кадре
  const layers = section(md, /слоёв опыта|слоев опыта/i).split('\n').filter(l => l.trim().startsWith('|')).slice(2).map(l => l.split('|').map(c => c.trim()).filter((_, i, a) => i > 0 && i < a.length));
  F('founderExperience', layers.filter(r => r[0] && r[1]).map(r => item(`${r[0]}: ${bold(r[1])}`)));
  F('expertiseProof', layers.filter(r => r[2] && /[«"]/.test(r[2])).map(r => item(unquote(r[2]), { }) ));

  for (const b of bullets(section(md, /Реальные объекты/i))) {
    const m = /^\*\*(.+?)\*\*\s*[—-]\s*(.+)$/.exec(b);
    const name = bold(m?.[1] ?? b); const rest = (m?.[2] ?? '').split(/\.\s+/)[0].replace(/\.$/, '');
    const p: Project = { id: createHash('sha256').update(name).digest('hex').slice(0, 8), name, facts: rest ? [rest] : [], solutions: [], confirmed: true };
    const tail = name.split(',').slice(1).pop()?.trim();  // «…, Город» — географическая привязка объекта
    if (tail && tail.length <= 25 && !/\d/.test(tail)) p.geography = tail;
    lore.projects.push(p);
  }
  F('speechStyle', bullets(section(md, /Голос/i)).map(b => item(bold(b))));
  lore.hookBank = numbered(section(md, /Фишки-заходы|заходы/i)).map(unquote).filter(Boolean);
  const reds = bullets(section(md, /Красные линии/i)).map(bold);
  F('redLines', reds.map(r => item(r)));
  const banned = new Set<string>();
  if (reds.some(r => /не называем себя лучш/i.test(r))) ['лучшая', 'лучший', 'лучше всех'].forEach(x => banned.add(x));
  const impression = section(md, /Что должно остаться/i);
  F('desiredImpression', [...impression.matchAll(/«([^»]+)»/g)].map(m => item(m[1])));

  // Промпты: первый кодовый блок каждого шаблона.
  const prompts: ParsedProducerDoc['prompts'] = [];
  for (const part of md.split(/^## /m).slice(1)) {
    const head = part.split('\n')[0];
    if (!/ШАБЛОН/i.test(head)) continue;
    const code = /```\n([\s\S]*?)```/.exec(part)?.[1]?.trim();
    if (code) {
      prompts.push({ template: head.trim(), text: code });
      for (const m of code.matchAll(/без слов\s+((?:«[^»]+»(?:,\s*)?)+)/gi)) for (const w of m[1].matchAll(/«([^»]+)»/g)) banned.add(w[1].toLowerCase());
    }
  }
  const allPrompts = prompts.map(p => p.text).join('\n');
  const pos = /Позиционирование:\s*«([^»]+)»/.exec(allPrompts)?.[1];
  if (pos) F('positioning', [item(pos)]);
  const geo = /работает\s+(?:в\s+)?([\s\S]+?)\s+и\s+дистанционно/i.exec(allPrompts)?.[1];
  if (geo) F('geography', geo.replace(/\s+/g, ' ').split(/,\s*/).map(g => item(g.replace(/^(в|на)\s+/, ''))));
  if (/(сделала|отработала|собрала|работала)\b/i.test(md.slice(0, 6000))) lore.speakerGender = 'f';
  F('bannedPhrases', [...banned].map(w => item(w)));

  // Эталонные сценарии.
  const referenceScripts: ParsedProducerDoc['referenceScripts'] = [];
  for (const blk of md.split(/^### Сценарий /m).slice(1)) {
    const [head, ...rest] = blk.split('\n');
    const hm = /^(\d+)\.\s*(.+)$/.exec(head.trim()); if (!hm) continue;
    const body = rest.join('\n').split(/^---\s*$/m)[0];
    const meta = (k: string) => new RegExp(`\\*\\*${k}:\\*\\*\\s*([^.\\n]+)`, 'i').exec(body)?.[1]?.trim() ?? '';
    const text = body.split('\n').filter(l => l.startsWith('>')).map(l => l.replace(/^>\s?/, '')).join('\n').trim();
    referenceScripts.push({ n: Number(hm[1]), title: unquote(hm[2]), geo: meta('Гео'), segment: meta('Сегмент'), cta: meta('CTA'), text });
  }

  // Лид-магниты и кодовые слова. Пока клиент не подтвердил существование — confirmed=false.
  const magnets: ParsedProducerDoc['magnets'] = [];
  for (const m of md.matchAll(/^- \*\*«([^»]+)»\*\*\s*[—-]\s*(.+)$/gm)) {
    const d = m[2]; magnets.push({ codeWord: m[1], name: d.split(/[.—]/)[0].trim().slice(0, 120), description: d.slice(0, 300) });
  }
  const words = new Set<string>([...magnets.map(m => m.codeWord.toLowerCase()), ...[...md.matchAll(/«([а-яё]{2,12})»\s+в\s+(?:комментариях|директ)/gi)].map(m => m[1].toLowerCase())]);
  for (const sc of referenceScripts) if (sc.cta && /^[а-яё]{2,12}$/i.test(sc.cta)) words.add(sc.cta.toLowerCase());
  lore.codeWords = [...words].map(w => ({ word: w, action: magnets.find(m => m.codeWord.toLowerCase() === w)?.name ?? 'действие не определено клиентом' }));
  lore.leadMagnets = magnets.map(m => ({ name: m.name, description: m.description, codeWord: m.codeWord.toLowerCase(), confirmed: false }));

  return { title, hash: createHash('sha256').update(md).digest('hex').slice(0, 16), lore, prompts, referenceScripts, magnets };
}

/** Создаёт изолированный тестовый профиль и приватные элементы методологии. Данные не попадают к другим пользователям. */
export async function importProducerProfile(db: Db, md: string, o: { tgId: number; clientKey: string; company: string }) {
  const doc = parseProducerDoc(md);
  const user = await upsertUser(db, { tgUserId: o.tgId, chatId: o.tgId, firstName: 'test-profile' });
  await patchProfile(db, user.id, { niche: 'build', subniche: 'design', company_name: o.company, site_status: 'skipped', status: 'confirmed',
    description: doc.lore.fields.differentiator?.[0]?.text ?? null, region: doc.lore.fields.geography?.map(g => g.text).join(', ') ?? null,
    knowledge: { ...emptyKnowledge(), facts: [], assumptions: [] } });
  await setDialog(db, user.id, 'menu', {});
  doc.lore.clientKey = o.clientKey;
  await saveLore(db, user.id, doc.lore);
  const put = (id: string, type: string, data: unknown) => db.query(
    "INSERT INTO methodology_items (id, version, type, origin, scope, visibility, source, data) VALUES ($1,$2,$3,'producer',$4,'private',$5,$6::jsonb) ON CONFLICT (id, version) DO UPDATE SET data = EXCLUDED.data",
    [id, doc.hash, type, type === 'original_prompt' ? 'universal' : `client:${o.clientKey}`, `producer-doc:${doc.hash}`, JSON.stringify(data)]);
  for (const p of doc.prompts) await put(`prompt:${createHash('sha256').update(p.template).digest('hex').slice(0, 8)}`, 'original_prompt', p);
  for (const s of doc.referenceScripts) await put(`ref:${o.clientKey}:${s.n}`, 'reference_script', { ...s, note: 'Эталон структуры и стиля. Статистики просмотров и продаж в источнике нет: эффективность не доказана.' });
  for (const [i, h] of doc.lore.hookBank.entries()) await put(`hook:${o.clientKey}:${i + 1}`, 'hook', { text: h });
  return { userId: user.id, doc };
}

/** Эталонные тексты клиента — только для проверки «нет дословного копирования» и оценки структуры. */
export async function referenceTexts(db: Db, clientKey: string): Promise<string[]> {
  return (await db.query<{ data: { text: string } }>("SELECT data FROM methodology_items WHERE type = 'reference_script' AND scope = $1", [`client:${clientKey}`])).map(r => r.data.text);
}
