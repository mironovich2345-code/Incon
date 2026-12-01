import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.js';

/** Экспорт обезличенных результатов тестирования: без Telegram ID, названий компаний, ссылок и контактов. Комментарии и тексты — только по явным флагам и после очистки. */
const scrub = (t: string, company?: string | null) => {
  let s = t.replace(/https?:\/\/\S+/gi, '[ссылка]').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[почта]').replace(/(?:\+?\d[\d\s()-]{8,}\d)/g, '[телефон]').replace(/@[A-Za-z0-9_.]{3,}/g, '[аккаунт]');
  if (company && company.length >= 3) s = s.split(new RegExp(company.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')).join('[компания]');
  return s;
};
export async function exportPilot(db: Db, o: { includeComments?: boolean; includeTexts?: boolean; salt?: string } = {}) {
  const salt = o.salt ?? randomBytes(8).toString('hex'); // случайная соль: выгрузки нельзя сопоставить между собой
  const h = (kind: string, id: number | string) => createHash('sha256').update(`${salt}:${kind}:${id}`).digest('hex').slice(0, 10);
  const rows = await db.query<any>(
    `SELECT s.id::int AS script_id, s.kind, v.n AS version, v.kind AS version_kind, v.model, v.prompt_version, v.synthetic, v.cost_micro::float8 AS cost_micro, v.latency_ms, v.tokens,
            v.content, p.niche, p.subniche, p.company_name, r.reviewer_user_id::int AS reviewer, r.rating, r.comment, r.good_parts, r.bad_parts,
            (SELECT e.scores FROM script_evaluations e WHERE e.script_id = s.id AND e.version = v.n AND e.evaluator = 'auto') AS auto_eval
     FROM scripts s JOIN script_versions v ON v.script_id = s.id JOIN profiles p ON p.user_id = s.user_id
     LEFT JOIN script_reviews r ON r.script_id = s.id AND r.version = v.n ORDER BY s.id, v.n`);
  const items = rows.map(r => ({
    script: h('script', r.script_id), version: r.version, versionKind: r.version_kind, mode: r.kind, niche: r.niche, subniche: String(r.subniche ?? '').startsWith('custom:') ? 'custom' : r.subniche,
    formula: r.content.formulaId, formulaVersion: r.content.formulaVersion, formulaStatus: r.content.formulaStatus, model: r.model, promptVersion: r.prompt_version, synthetic: r.synthetic,
    costUsd: +(r.cost_micro / 1e6).toFixed(6), latencyMs: r.latency_ms, tokens: r.tokens, words: r.content.words, durationSec: r.content.durationSec, readiness: r.content.readiness, edited: Boolean(r.content.edited),
    technical: r.auto_eval?.technical ? { pass: r.auto_eval.technical.pass, failed: Object.entries(r.auto_eval.technical.checks).filter(([, v]: any) => !v.pass).map(([k]) => k) } : null,
    editorialFlags: r.auto_eval?.editorial?.flags?.length ?? null,
    review: r.reviewer ? { reviewer: h('user', r.reviewer), rating: r.rating, goodParts: r.good_parts, badParts: r.bad_parts, ...(o.includeComments && r.comment ? { comment: scrub(r.comment, r.company_name) } : {}) } : null,
    ...(o.includeTexts ? { text: scrub(r.content.teleprompter, r.company_name) } : {}),
  }));
  const rated = items.filter(i => i.review?.rating);
  return { generatedAt: new Date().toISOString(), note: 'Обезличено: без Telegram ID и названий компаний. Автоматического обучения на этих данных нет.', counts: { versions: items.length, reviewed: rated.length },
    avgRating: rated.length ? +(rated.reduce((a, i) => a + i.review!.rating!, 0) / rated.length).toFixed(2) : null, items };
}
