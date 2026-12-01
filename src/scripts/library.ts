import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { PRELIMINARY_FORMULAS } from './formulas.js';
import { formulaSchema, type Format, type Formula, type Goal } from './types.js';

/** Загружает предварительные формулы в таблицу (идемпотентно). Утверждённые авторские формулы не затрагиваются. */
export async function syncPreliminary(db: Db) {
  for (const f of PRELIMINARY_FORMULAS) {
    await db.query('INSERT INTO script_formulas (id, version, status, source, data) VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (id, version) DO NOTHING',
      [f.id, f.version, f.status, f.source, JSON.stringify(f)]);
  }
}

const cmp = (a: string, b: string) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

/** Активные формулы: для каждого id — наивысшая утверждённая версия, иначе предварительная. Черновики и архив не используются. */
export async function loadActive(db: Db): Promise<Formula[]> {
  const rows = await db.query<{ id: string; version: string; status: Formula['status']; data: Formula }>("SELECT id, version, status, data FROM script_formulas WHERE status IN ('approved','preliminary')");
  const best = new Map<string, (typeof rows)[number]>();
  for (const r of rows) {
    const cur = best.get(r.id);
    const rank = (x: typeof r) => (x.status === 'approved' ? 1 : 0);
    if (!cur || rank(r) > rank(cur) || (rank(r) === rank(cur) && cmp(r.version, cur.version) > 0)) best.set(r.id, r);
  }
  return [...best.values()].map(r => ({ ...r.data, status: r.status }));
}
export async function getFormula(db: Db, id: string, version: string): Promise<Formula | null> {
  const [r] = await db.query<{ data: Formula; status: Formula['status'] }>('SELECT data, status FROM script_formulas WHERE id = $1 AND version = $2', [id, version]);
  return r ? { ...r.data, status: r.status } : null;
}

const h = (s: string) => createHash('sha256').update(s).digest().readUInt32BE(0);
export interface SelectInput { topic: string; text?: string; niche: 'build' | 'prod'; goal: Goal; format: Format; exclude?: string[]; variant?: number; hasProject?: boolean; pointsCount?: number }
export const MIN_POINTS = 3;
/** Формула применима, только если у клиента есть данные, которые она требует: подтверждённый проект и/или список решений от самого клиента. */
export const eligible = (f: Formula, i: Pick<SelectInput, 'hasProject' | 'pointsCount'>) => (f.requires ?? []).every(r => (r === 'project' ? Boolean(i.hasProject) : (i.pointsCount ?? 0) >= MIN_POINTS));

/** Выбор одной формулы под тему, нишу, цель и формат. В запрос уходит только она. */
export function selectFormula(formulas: Formula[], i: SelectInput): { formula: Formula; score: number; why: string[] } {
  const text = `${i.topic} ${i.text ?? ''}`.toLowerCase().replace(/ё/g, 'е');
  const topical = (f: Formula) => f.triggers.some(t => text.includes(t.toLowerCase().replace(/ё/g, 'е')));
  const pool = formulas.filter(f => !(i.exclude ?? []).includes(f.id) && eligible(f, i) && (!f.requires?.includes('project') || topical(f)));
  const list = pool.length ? pool : formulas;
  if (!list.length) throw new Error('Библиотека формул пуста.');
  const scored = list.map(f => {
    const hits = f.triggers.filter(t => text.includes(t.toLowerCase().replace(/ё/g, 'е')));
    const why: string[] = [];
    let score = hits.length * 4;
    if (hits.length) why.push(`тема: ${hits.slice(0, 3).join(', ')}`);
    if (f.goals.includes(i.goal)) { score += 2; why.push('цель'); }
    if (f.formats.includes(i.format)) { score += 2; why.push('формат'); }
    if (f.niches.includes(i.niche) || f.niches.includes('*')) score += 1;
    if (f.status === 'approved' && hits.length) { score += 3; why.push('утверждённая'); }
    // Приоритет методологии продюсера: подходящая формула продюсера выигрывает у универсальных резервных.
    if ((f.origin === 'producer' || f.assembler) && (hits.length > 0 || (f.requires?.includes('points') && (i.pointsCount ?? 0) >= MIN_POINTS))) { score += 12; why.push('методология продюсера'); }
    return { f, score, why, tie: h(`${f.id}|${i.topic}|${i.variant ?? 0}`) };
  }).sort((a, b) => b.score - a.score || a.tie - b.tie);
  const top = scored[0];
  return { formula: top.f, score: top.score, why: top.why };
}

// ---------------- импорт методологии ----------------
export interface ImportReport { ok: Formula[]; errors: { index: number; id?: string; problems: string[] }[] }

export function parseFormulasJson(text: string): unknown[] {
  const data = JSON.parse(text) as unknown;
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object' && Array.isArray((data as { formulas?: unknown }).formulas)) return (data as { formulas: unknown[] }).formulas;
  if (data && typeof data === 'object') return [data];
  throw new Error('Ожидается объект, массив или {"formulas": [...]}.');
}

const bullets = (s: string) => s.split('\n').map(l => l.trim()).filter(l => /^[-*]\s+/.test(l)).map(l => l.replace(/^[-*]\s+/, '').trim());
/** Markdown: «# Формула: Название», строки «ключ: значение», затем разделы «## …». См. docs/methodology-import.md. */
export function parseFormulasMarkdown(text: string): unknown[] {
  const blocks = text.split(/^# Формула:\s*/m).slice(1);
  return blocks.map(block => {
    const [titleLine, ...rest] = block.split('\n');
    const body = rest.join('\n');
    const head = body.split(/^## /m)[0];
    const meta: Record<string, string> = {};
    for (const line of head.split('\n')) { const m = /^(\w+):\s*(.+)$/.exec(line.trim()); if (m) meta[m[1]] = m[2].trim(); }
    const sections: Record<string, string> = {};
    for (const part of body.split(/^## /m).slice(1)) { const [name, ...r] = part.split('\n'); sections[name.trim().toLowerCase()] = r.join('\n'); }
    const get = (...names: string[]) => { for (const n of names) if (sections[n] !== undefined) return sections[n]; return ''; };
    const beats = (get('блоки').split(/^### /m).slice(1)).map(blk => {
      const [hd, ...r] = blk.split('\n');
      const [label, guide = ''] = hd.split('|').map(s => s.trim());
      return { label, guide, say: bullets(r.join('\n')) };
    });
    return {
      id: meta.id, version: meta.version ?? '1.0.0', title: titleLine.trim(), status: meta.status ?? 'draft', source: meta.source ?? '',
      mechanic: get('механика').trim(), hookPrinciple: get('принцип хука').trim(), retention: bullets(get('удержание')),
      goals: bullets(get('цели')), formats: bullets(get('форматы')), niches: bullets(get('ниши')), triggers: bullets(get('триггеры')),
      hooks: bullets(get('хуки')), beats, finale: bullets(get('завершение')), structure: bullets(get('структура')),
      examples: bullets(get('примеры')), mistakes: bullets(get('ошибки')), ctaRules: get('cta').trim(),
    };
  });
}

export function validateFormulas(items: unknown[], opts: { approve?: boolean } = {}): ImportReport {
  const ok: Formula[] = []; const errors: ImportReport['errors'] = [];
  items.forEach((raw, index) => {
    const obj = { ...(raw as Record<string, unknown>) };
    // Импортированная формула никогда не становится «предварительной»: она либо черновик, либо утверждена оператором.
    obj.status = opts.approve ? 'approved' : obj.status === 'approved' ? 'draft' : obj.status === 'preliminary' ? 'draft' : obj.status ?? 'draft';
    const parsed = formulaSchema.safeParse(obj);
    if (!parsed.success) { errors.push({ index, id: typeof obj.id === 'string' ? obj.id : undefined, problems: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`) }); return; }
    const f = parsed.data as Formula;
    const unsafe = JSON.stringify(f);
    if (/ignore (all )?previous|игнорируй (все )?предыдущ|system prompt|системн[\p{L}\p{N}_]+ промпт/iu.test(unsafe)) { errors.push({ index, id: f.id, problems: ['Текст содержит похожую на инструкцию модели фразу — проверьте файл.'] }); return; }
    ok.push(f);
  });
  return { ok, errors };
}

/** Административный импорт: dry-run по умолчанию; запись и утверждение — только явно; всё пишется в журнал аудита. */
export async function importFormulas(db: Db, items: unknown[], o: { apply: boolean; approve: boolean; actor: string }): Promise<ImportReport & { written: number }> {
  const report = validateFormulas(items, { approve: o.approve });
  let written = 0;
  if (o.apply && !report.errors.length) {
    for (const f of report.ok) {
      const [exists] = await db.query<{ data: Formula; status: string }>('SELECT data, status FROM script_formulas WHERE id = $1 AND version = $2', [f.id, f.version]);
      if (exists && exists.status !== 'draft') { report.errors.push({ index: -1, id: f.id, problems: [`Версия ${f.version} уже существует (${exists.status}); поднимите версию.`] }); continue; }
      await db.query(
        `INSERT INTO script_formulas (id, version, status, source, data) VALUES ($1,$2,$3,$4,$5::jsonb)
         ON CONFLICT (id, version) DO UPDATE SET status = EXCLUDED.status, source = EXCLUDED.source, data = EXCLUDED.data`, [f.id, f.version, f.status, f.source, JSON.stringify(f)]);
      await db.query('INSERT INTO formula_audit (actor, action, formula_id, version, detail) VALUES ($1,$2,$3,$4,$5::jsonb)', [o.actor, o.approve ? 'import_approved' : 'import_draft', f.id, f.version, JSON.stringify({ title: f.title })]);
      written++;
    }
  }
  return { ...report, written };
}
export async function setFormulaStatus(db: Db, id: string, version: string, status: 'approved' | 'archived' | 'draft', actor: string) {
  const rows = await db.query("UPDATE script_formulas SET status = $3, data = jsonb_set(data, '{status}', to_jsonb($3::text)) WHERE id = $1 AND version = $2 AND status <> 'preliminary' RETURNING 1", [id, version, status]);
  if (!rows.length) throw new Error('Формула не найдена или является предварительной (её статус менять нельзя).');
  await db.query('INSERT INTO formula_audit (actor, action, formula_id, version) VALUES ($1,$2,$3,$4)', [actor, `status_${status}`, id, version]);
}
