import { z } from 'zod';
import type { Db } from '../db.js';
import { formulaSchema, type Formula } from '../scripts/types.js';
import { ADAPTED_RULES, DEVELOPER_RULES } from './sample.js';

/**
 * Приватный пакет методологии: формулы и правила продюсера хранятся ТОЛЬКО в PostgreSQL (visibility=private) и загружаются оператором из файла вне Git.
 * В публичном коде нет авторских формул — только эта схема и загрузчик.
 */
export const bundleSchema = z.object({
  version: z.string().max(20), source: z.string().min(3).max(200),
  formulas: z.array(z.unknown()).max(100),
  rules: z.array(z.object({ id: z.string().regex(/^[a-z0-9-]{2,60}$/), origin: z.enum(['producer', 'adapted']), kind: z.enum(['rule', 'eval_rule']).default('rule'), text: z.string().min(3).max(500), derivedFrom: z.string().optional() })).max(200).default([]),
});

export interface BundleReport { formulas: string[]; rules: number; errors: string[] }
export async function loadBundle(db: Db, raw: unknown, o: { apply: boolean; actor: string }): Promise<BundleReport> {
  const parsed = bundleSchema.safeParse(raw);
  if (!parsed.success) return { formulas: [], rules: 0, errors: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`) };
  const b = parsed.data; const errors: string[] = []; const ok: Formula[] = [];
  b.formulas.forEach((f, i) => {
    const r = formulaSchema.safeParse({ ...(f as object), status: 'approved' });
    if (!r.success) errors.push(`formulas[${i}]: ${r.error.issues.map(x => `${x.path.join('.')}: ${x.message}`).join('; ')}`); else ok.push(r.data as Formula);
  });
  if (o.apply && !errors.length) {
    for (const f of ok) {
      await db.query(`INSERT INTO script_formulas (id, version, status, source, data) VALUES ($1,$2,'approved',$3,$4::jsonb)
        ON CONFLICT (id, version) DO UPDATE SET data = EXCLUDED.data, status = 'approved' WHERE script_formulas.status <> 'preliminary'`, [f.id, f.version, f.source, JSON.stringify(f)]);
      await db.query('INSERT INTO formula_audit (actor, action, formula_id, version, detail) VALUES ($1,$2,$3,$4,$5::jsonb)', [o.actor, 'bundle_load', f.id, f.version, JSON.stringify({ source: b.source })]);
    }
    for (const r of b.rules) await db.query(
      "INSERT INTO methodology_items (id, version, type, origin, scope, visibility, source, derived_from, data) VALUES ($1,$2,$3,$4,'universal','private',$5,$6,$7::jsonb) ON CONFLICT (id, version) DO UPDATE SET data = EXCLUDED.data",
      [`rule:${r.id}`, b.version, r.kind, r.origin, b.source, r.derivedFrom ?? null, JSON.stringify(r)]);
  }
  return { formulas: ok.map(f => `${f.id}@${f.version}`), rules: b.rules.length, errors };
}

/** Публичные правила разработчика и адаптации; авторские правила появляются только после загрузки приватного пакета. */
export async function syncMethodology(db: Db) {
  const put = (id: string, origin: string, text: string, derivedFrom?: string) =>
    db.query("INSERT INTO methodology_items (id, version, type, origin, scope, visibility, source, derived_from, data) VALUES ($1,'1.0.0','rule',$2,'universal','public','developer',$3,$4::jsonb) ON CONFLICT (id, version) DO NOTHING", [id, origin, derivedFrom ?? null, JSON.stringify({ text })]);
  for (const r of DEVELOPER_RULES) await put(`rule:dev-${r.id}`, 'developer', r.text);
  for (const r of ADAPTED_RULES) await put(`adapted:${r.id}`, 'adapted', r.text, r.derivedFrom);
}
export const loadUniversalRules = async (db: Db) => ({
  producer: (await db.query<{ data: { text: string } }>("SELECT data FROM methodology_items WHERE type = 'rule' AND origin = 'producer' AND scope = 'universal' ORDER BY id")).map(r => r.data.text),
  adapted: (await db.query<{ data: { text: string } }>("SELECT data FROM methodology_items WHERE type = 'rule' AND origin IN ('adapted','developer') ORDER BY id")).map(r => r.data.text),
});
