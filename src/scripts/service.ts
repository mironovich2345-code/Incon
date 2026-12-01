import { createHash } from 'node:crypto';
import type { Db } from '../db.js';
import { LimitError, getLimits, reserve } from '../costs.js';
import { logError } from '../log.js';
import { nicheAssumptions, subTitle } from '../niches.js';
import { neutralizeInjection } from '../site/sanitize.js';
import { getProfile, type Profile, type User } from '../store.js';
import { ProviderError } from '../providers/openai.js';
import { getLore, loreAllowedText, preliminaryLore, confirmed } from '../lore/lore.js';
import type { Lore, Project } from '../lore/types.js';
import { loadUniversalRules } from '../methodology/bundle.js';
import { referenceTexts } from '../methodology/importProducer.js';
import { parseIdea } from './points.js';
import { EDITORIAL, evaluateDoc, type EditorialCriterion, type Evaluation } from './evaluate.js';
import { getFormula, loadActive, selectFormula } from './library.js';
import { topicPhrase } from './offline.js';
import { NoTranscripts, type TranscriptProvider } from './transcripts.js';
import {
  DEFAULT_SETTINGS, DURATIONS, FORMATS, GOALS, STYLES,
  type CompanyContext, type DurationKey, type Format, type Formula, type Goal, type ModelScript, type RefineKind, type ScriptDoc, type ScriptProvider,
  type GenerateInput, type Point, type ScriptSettings, type SourceLevel, type SourceMaterial, type Style,
} from './types.js';
import { composeTeleprompter, estimateSeconds, markers, spokenWords, validateScript, type Violation } from './validate.js';

export type GenRequest = ({ kind: 'trend' | 'competitor'; postId: number } | { kind: 'idea'; idea: string } | { kind: 'manual'; text: string; level: 'description' | 'transcript'; url?: string }) & { extra?: string; skipQuestions?: boolean };
export type GenResult =
  | { kind: 'ok'; scriptId: number; version: number; doc: ScriptDoc; synthetic: boolean; reused?: boolean; free?: boolean }
  | { kind: 'needs_info'; questions: string[]; message: string }
  | { kind: 'limit' | 'busy' | 'unavailable' | 'error' | 'input'; message: string };
export type RefineArg = { kind: RefineKind } | { kind: 'duration'; duration: DurationKey } | { kind: 'variant' };

const GOAL_FROM_TEXT: [RegExp, Goal][] = [[/заявк|обращен/i, 'leads'], [/узнаваем|охват/i, 'reach'], [/найм|сотрудник/i, 'trust'], [/продаж|продукц/i, 'sales'], [/подписчик/i, 'subscribers']];
const sha = (...p: unknown[]) => createHash('sha256').update(JSON.stringify(p)).digest('hex').slice(0, 40);
const STALE_JOB = "interval '3 minutes'";
export const RATING_REASONS: Record<string, string> = { good: 'Хороший сценарий', template: 'Слишком шаблонный', mismatch: 'Не подходит компании', long: 'Слишком длинный', weakhook: 'Слабый хук', other: 'Другая причина' };

export interface ScriptServiceOpts { globalDailyCapMicro: number; now?: () => number; transcripts?: TranscriptProvider; maxRepairs?: number }

export class ScriptService {
  private readonly transcripts: TranscriptProvider;
  constructor(private readonly db: Db, readonly provider: ScriptProvider | null, private readonly o: ScriptServiceOpts, private readonly syntheticAllowed = true) {
    this.transcripts = o.transcripts ?? new NoTranscripts();
  }

  available(): { ok: true } | { ok: false; reason: string } {
    if (!this.provider) return { ok: false, reason: 'Генерация сценариев пока не подключена.' };
    if (this.provider.synthetic && !this.syntheticAllowed) return { ok: false, reason: 'Генерация сценариев пока не подключена: тестовый режим недоступен в рабочей среде.' };
    return { ok: true };
  }

  // ---------- настройки ----------
  async getSettings(userId: number): Promise<ScriptSettings> {
    const [s] = await this.db.query<{ script_duration: DurationKey; script_goal: Goal | null; script_format: Format; script_style: Style }>(
      'SELECT script_duration, script_goal, script_format, script_style FROM user_settings WHERE user_id = $1', [userId]);
    return s ? { duration: s.script_duration, goal: s.script_goal, format: s.script_format, style: s.script_style } : { ...DEFAULT_SETTINGS };
  }
  async setSettings(userId: number, patch: Partial<ScriptSettings>) {
    if (patch.duration && !(patch.duration in DURATIONS)) throw new Error('bad duration');
    if (patch.goal && !(patch.goal in GOALS)) throw new Error('bad goal');
    if (patch.format && !(patch.format in FORMATS)) throw new Error('bad format');
    if (patch.style && !(patch.style in STYLES)) throw new Error('bad style');
    await this.db.query(
      `UPDATE user_settings SET script_duration = COALESCE($2, script_duration), script_goal = CASE WHEN $3::boolean THEN $4 ELSE script_goal END,
         script_format = COALESCE($5, script_format), script_style = COALESCE($6, script_style) WHERE user_id = $1`,
      [userId, patch.duration ?? null, 'goal' in patch, patch.goal ?? null, patch.format ?? null, patch.style ?? null]);
  }

  // ---------- контекст ----------
  static context(p: Profile): CompanyContext {
    const f = (c: string) => p.knowledge.facts.filter(x => x.category === c).map(x => x.text);
    const niche = (p.niche === 'prod' ? 'prod' : 'build') as 'build' | 'prod';
    const sub = p.subniche?.startsWith('custom:') ? p.subniche.slice(7) : subTitle(p.niche ?? undefined, p.subniche ?? undefined) ?? 'основная деятельность';
    const audience = p.knowledge.assumptions.find(a => a.category === 'audience')?.text ?? nicheAssumptions(niche, p.subniche ?? '')[0].text;
    return { company: p.company_name ?? 'компания', niche, subniche: sub, services: f('services').slice(0, 8), products: f('products').slice(0, 8), positioning: f('positioning').slice(0, 4),
      advantages: f('advantages').slice(0, 6), audience, region: p.region, goalText: p.goals, description: p.description };
  }
  private static allowedText(c: CompanyContext, lore: Lore, idea?: string, points?: Point[]) {
    return [c.company, c.subniche, ...c.services, ...c.products, ...c.positioning, ...c.advantages, c.description ?? '', c.region ?? '', c.goalText ?? '', idea ?? '',
      ...(points ?? []).flatMap(p => [p.motive, p.decision]), loreAllowedText(lore)].join(' \n ');
  }
  /** Подходящий подтверждённый проект клиента: по пересечению слов с темой, иначе наиболее подробный. */
  private static pickProject(lore: Lore, topic: string): Project | undefined {
    const list = lore.projects.filter(p => p.confirmed);
    if (!list.length) return undefined;
    const st = (t: string) => t.toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-я0-9]+/).filter(w => w.length >= 4).map(w => w.slice(0, 5));
    const want = new Set(st(topic));
    const score = (p: Project) => st(`${p.name} ${p.geography ?? ''}`).filter(x => want.has(x)).length * 10 + p.solutions.length * 2 + p.facts.length;
    return [...list].sort((a, b) => score(b) - score(a))[0];
  }
  private goalFor(p: Profile, s: ScriptSettings): Goal { return s.goal ?? GOAL_FROM_TEXT.find(([re]) => re.test(p.goals ?? ''))?.[1] ?? 'trust'; }

  private async sourceFor(user: User, req: GenRequest): Promise<{ source: SourceMaterial; topic: string; points: Point[]; error?: string }> {
    if (req.kind === 'idea') {
      const parsed = parseIdea(req.idea.slice(0, 1500));
      const topic = parsed.topic || (parsed.points.length ? 'решения' : '');
      return { source: { kind: 'idea', level: 'none', text: '' }, topic, points: parsed.points, error: topic.length < 5 && !parsed.points.length ? 'Опишите идею чуть подробнее — хотя бы одним предложением.' : undefined };
    }
    if (req.kind === 'manual') {
      // Описание или транскрипция, предоставленные пользователем вручную. Видео не скачивается и не анализируется; текст — недоверенные данные.
      const text = req.text.split(/\r?\n/).map(l => neutralizeInjection(l).text).filter(Boolean).join(' ').slice(0, 3000);
      return { source: { kind: 'manual', level: req.level, text, url: req.url?.slice(0, 300) ?? null }, topic: '', points: [], error: text.length < 20 ? 'Вставьте текст подлиннее: хотя бы пару предложений описания или расшифровки.' : undefined };
    }
    // Ролик можно использовать, только если он показан этому пользователю (подборка) или принадлежит аккаунту из его списка конкурентов.
    const [post] = await this.db.query<{ id: number; url: string | null; account: string | null; caption: string | null; views: number | null; ok: boolean; transcript: string | null }>(
      `SELECT p.id::int AS id, p.url, p.account, p.caption, p.views, p.transcript,
         (EXISTS (SELECT 1 FROM digest_items d WHERE d.user_id = $1 AND d.post_id = p.id) OR EXISTS (SELECT 1 FROM competitors c WHERE c.user_id = $1 AND c.username = p.account)) AS ok
       FROM trend_posts p WHERE p.id = $2`, [user.id, req.postId]);
    if (!post || !post.ok) return { source: { kind: req.kind, level: 'none', text: '' }, topic: '', points: [], error: 'Этот ролик недоступен для вашего профиля.' };
    const transcript = post.url ? await this.transcripts.getTranscript(post.url).catch(() => null) : null;
    // Фрагмент расшифровки от поставщика (transcription_excerpt) лучше подписи: уровень источника — «транскрипция» (фрагмент).
    const rawText = transcript ?? [post.transcript, post.caption].filter(Boolean).join('\n') ?? '';
    const text = neutralizeInjection(rawText).text.slice(0, 1500);
    const level: SourceLevel = transcript || post.transcript ? 'transcript' : text.length >= 20 ? 'description' : 'metadata';
    return { source: { kind: req.kind, level, text, account: post.account, url: post.url, views: post.views, postId: post.id }, topic: '', points: [] };  // тема — своя ниша клиента: чужая подпись служит только вдохновением и подбором формулы, но не цитируется
  }

  private buildDoc(m: ModelScript, c: { formula: Formula; settings: ScriptSettings & { goal: Goal }; source: SourceMaterial }): ScriptDoc {
    const words = spokenWords(m);
    return { ...m, goal: c.settings.goal, durationKey: c.settings.duration, durationSec: estimateSeconds(words), words,
      formulaId: c.formula.id, formulaVersion: c.formula.version, formulaStatus: c.formula.status, formulaTitle: c.formula.title,
      source: { kind: c.source.kind, level: c.source.level, account: c.source.account, url: c.source.url, views: c.source.views },
      timing: c.formula.timing, readiness: 'ready', unfilled: [], teleprompter: composeTeleprompter(m), warnings: [], missingFacts: [...new Set([...m.missingFacts, ...markers(composeTeleprompter(m))])].slice(0, 8) };
  }
  private finalize(doc: ScriptDoc, violations: Violation[]): ScriptDoc {
    const open = [...new Set(markers(doc.teleprompter))];
    doc.unfilled = open; doc.warnings = violations.map(v => v.message);
    doc.readiness = open.length ? 'incomplete' : violations.length ? 'needs_fixes' : 'ready';
    return doc;
  }
  private async check(m: ModelScript, x: { ctx: CompanyContext; lore: Lore; settings: ScriptSettings; source: SourceMaterial; formula: Formula; idea?: string; points?: Point[]; answers?: string }): Promise<Violation[]> {
    const own = x.lore.clientKey ?? '';
    const others = await this.db.query<{ data: { text?: string } }>("SELECT data FROM methodology_items WHERE visibility = 'private' AND type IN ('hook','reference_script') AND scope <> $1", [`client:${own}`]);
    return validateScript(m, {
      durationKey: x.settings.duration, allowedText: ScriptService.allowedText(x.ctx, x.lore, [x.idea, x.answers].filter(Boolean).join(' '), x.points),
      foreignText: x.source.kind === 'idea' ? undefined : x.source.text, foreignNames: x.source.account ? [x.source.account] : [],
      wordRange: x.formula.timing?.words, hookMaxWords: x.formula.blocks ? 40 : undefined, bannedPhrases: confirmed(x.lore, 'bannedPhrases'),
      confirmedCodeWords: x.lore.leadMagnets.filter(l => l.confirmed && l.codeWord).map(l => l.codeWord!.toLowerCase()),
      ownReferences: own ? await referenceTexts(this.db, own) : [], ownHooks: x.lore.hookBank, otherPrivate: others.map(r => r.data.text ?? '').filter(Boolean),
    });
  }
  private async loadCtx(user: User) {
    const profile = await getProfile(this.db, user.id);
    const lore = preliminaryLore(profile, await getLore(this.db, user.id));
    return { profile, lore, ctx: ScriptService.context(profile), rules: await loadUniversalRules(this.db) };
  }

  // ---------- задания и бюджет ----------
  private async claimJob(userId: number, key: string): Promise<{ id: number } | { existing: { status: string; script_id: number | null } }> {
    await this.db.query(`UPDATE usage_ledger SET status = 'unconfirmed' WHERE status = 'reserved' AND id = (SELECT ledger_id FROM script_jobs WHERE user_id = $1 AND request_key = $2 AND status = 'running' AND created_at < now() - ${STALE_JOB})`, [userId, key]);
    const [row] = await this.db.query<{ id: number }>(
      `INSERT INTO script_jobs (user_id, request_key) VALUES ($1,$2)
       ON CONFLICT (user_id, request_key) DO UPDATE SET status = 'running', created_at = now(), finished_at = NULL, ledger_id = NULL
       WHERE script_jobs.status IN ('failed','unconfirmed') OR (script_jobs.status = 'running' AND script_jobs.created_at < now() - ${STALE_JOB})
       RETURNING id::int AS id`, [userId, key]);
    if (row) return row;
    const [existing] = await this.db.query<{ status: string; script_id: number | null }>('SELECT status, script_id::int AS script_id FROM script_jobs WHERE user_id = $1 AND request_key = $2', [userId, key]);
    return { existing };
  }

  /** Выполняет платный вызов: резерв бюджета → провайдер → одна проверка → сохранение и списание одной транзакцией. */
  private async run<T extends { costMicro: number; units: number }>(
    user: User, jobKey: string, est: number, free: boolean, work: () => Promise<{ result: T; extraCost: number; persist: (q: import('../db.js').Queryable) => Promise<{ scriptId: number; version: number }> }>,
  ): Promise<{ kind: 'done'; scriptId: number; version: number; free: boolean } | { kind: 'existing'; status: string; scriptId: number | null } | { kind: 'limit' | 'error'; message: string }> {
    const claim = await this.claimJob(user.id, jobKey);
    if ('existing' in claim) return { kind: 'existing', status: claim.existing.status, scriptId: claim.existing.script_id };
    const dropJob = () => this.db.query('DELETE FROM script_jobs WHERE id = $1 AND status = $2', [claim.id, 'running']);
    let ledger: number;
    try {
      ledger = await reserve(this.db, { userId: user.id, action: 'script', provider: this.provider!.name, estimateMicro: est, globalDailyCapMicro: this.o.globalDailyCapMicro, meta: { free, job: claim.id } });
    } catch (e) {
      await dropJob();
      if (e instanceof LimitError) return { kind: 'limit', message: /Лимит действия/.test(e.userMessage) ? 'Лимит генераций сценариев на этот месяц исчерпан. Он обновится в начале следующего месяца или после смены тарифа.' : e.userMessage };
      throw e;
    }
    await this.db.query('UPDATE script_jobs SET ledger_id = $2 WHERE id = $1', [claim.id, ledger]);
    try {
      const w = await work();
      const total = w.result.costMicro + w.extraCost;
      const out = await this.db.tx(async q => {
        const saved = await w.persist(q);
        await q.query("UPDATE usage_ledger SET status = 'done', cost_micro = $2, units = $3, settled_at = now() WHERE id = $1", [ledger, Math.round(total), w.result.units]);
        await q.query("UPDATE script_jobs SET status = 'done', script_id = $2, finished_at = now() WHERE id = $1", [claim.id, saved.scriptId]);
        return saved;
      });
      return { kind: 'done', ...out, free };
    } catch (error) {
      const cost = error instanceof ProviderError ? error.costMicro : 0;
      const uncertain = error instanceof ProviderError && error.uncertain;
      // Неподтверждённый расход не считается нулевым: остаётся в бюджете по оценке до сверки.
      await this.db.query("UPDATE usage_ledger SET status = $2, cost_micro = $3, settled_at = now() WHERE id = $1", [ledger, uncertain ? 'unconfirmed' : cost > 0 ? 'done' : 'failed', Math.round(uncertain ? est : cost)]);
      await this.db.query("UPDATE script_jobs SET status = $2, finished_at = now() WHERE id = $1", [claim.id, uncertain ? 'unconfirmed' : 'failed']);
      if (!uncertain) await dropJob().catch(() => undefined);
      await logError(this.db, 'script.generate', error, { userId: user.id });
      return { kind: 'error', message: 'Не удалось создать сценарий. Попробуйте ещё раз чуть позже — повторное нажатие безопасно.' };
    }
  }

  private async isFree(userId: number, plan: string): Promise<boolean> {
    const free = (await getLimits(this.db, plan, userId)).free_scripts ?? 0;
    const [{ n }] = await this.db.query<{ n: number }>("SELECT count(*)::int AS n FROM usage_ledger WHERE user_id = $1 AND action = 'script' AND status IN ('done','unconfirmed','reserved')", [userId]);
    return n < free;
  }

  // ---------- подготовка входа (общая для генерации и стенда сравнения моделей) ----------
  /** Строит вход генератора, выбирает формулу и определяет, каких фактов не хватает. Платных вызовов не делает. */
  async prepare(user: User, req: GenRequest): Promise<{ kind: 'input'; message: string } | { kind: 'ready'; P: Prepared }> {
    const { profile, lore, ctx, rules } = await this.loadCtx(user);
    const settingsRaw = await this.getSettings(user.id);
    const settings = { ...settingsRaw, goal: this.goalFor(profile, settingsRaw) };
    const reqText = req.kind === 'idea' && req.extra ? { ...req, idea: `${req.idea}\n${req.extra}` } : req;
    const { source, topic: srcTopic, points, error } = await this.sourceFor(user, reqText);
    if (error) return { kind: 'input', message: error };
    const extra = req.kind === 'idea' ? undefined : req.extra ? neutralizeInjection(req.extra.slice(0, 1500)).text : undefined;
    const topic = srcTopic || ctx.subniche;
    const idea = req.kind === 'idea' ? [topic, ...points.flatMap(p => [p.motive, p.decision])].join(' ') : undefined;
    const answers = req.extra ? req.extra.slice(0, 1500) : '';
    const project = projectFromAnswers(ScriptService.pickProject(lore, `${topic} ${source.text} ${answers}`), answers);
    const formulas = await loadActive(this.db);
    const base = { topic, text: `${source.text} ${answers} ${points.length ? 'решения' : ''}`, niche: ctx.niche, goal: settings.goal, format: settings.format, hasProject: Boolean(project), pointsCount: points.length };
    const ranked: Formula[] = [];
    for (let i = 0; i < 6; i++) {
      const sel = selectFormula(formulas, { ...base, exclude: ranked.map(f => f.id) });
      if (ranked.some(f => f.id === sel.formula.id)) break;
      ranked.push(sel.formula);
    }
    // Формула, для которой не хватает фактов, заменяется более подходящей; если подходящих нет — до трёх конкретных вопросов.
    const gaps = ranked.map(f => ({ f, missing: missingInputs(f, { project, points: points.length, answers: Boolean(answers) }) }));
    const complete = gaps.find(g => !g.missing.length);
    const chosen = complete ?? gaps[0];
    return { kind: 'ready', P: { profile, lore, ctx, rules, settings, source, topic, points, idea, project, formula: chosen.f, questions: complete ? [] : chosen.missing.slice(0, 3), extra, answers, switched: complete && complete.f.id !== ranked[0].id ? ranked[0].title : undefined } };
  }

  // ---------- генерация ----------
  async generate(user: User, req: GenRequest): Promise<GenResult> {
    const av = this.available();
    if (!av.ok) return { kind: 'unavailable', message: av.reason };
    const provider = this.provider!;
    const prep = await this.prepare(user, req);
    if (prep.kind === 'input') return prep;
    const { P } = prep;
    if (P.questions.length && !req.skipQuestions)
      return { kind: 'needs_info', questions: P.questions, message: 'Чтобы не выдумывать факты, мне нужно уточнить несколько деталей.' };
    const { lore, ctx, rules, settings, source, topic, points, idea, project, formula } = P;
    const contentKey = req.kind === 'idea' ? [topic, points] : req.kind === 'manual' ? source.text : req.postId;
    const key = sha('gen', user.id, req.kind, contentKey, settings, P.answers);
    const free = await this.isFree(user.id, user.plan);
    const maxRepairs = this.o.maxRepairs ?? 1;
    let violations: Violation[] = [];
    const res = await this.run(user, key, provider.estimateMicro('generate') * (1 + maxRepairs), free, async () => {
      const gin: GenerateInput = { lore, project, points, rules, company: ctx, settings, formula, source, topic, variant: 0, extra: P.answers || undefined };
      const t0 = Date.now();
      let r = await provider.generate(gin);
      let extra = 0; let script = r.script;
      const chk = (m: ModelScript) => this.check(m, { ctx, lore, settings, source, formula, idea, points, answers: P.answers });
      violations = await chk(script);
      // Не более maxRepairs платных исправлений; незаполненные маркеры (нехватка фактов) исправлять платно бессмысленно.
      for (let i = 0; i < maxRepairs && violations.some(v => v.code !== 'unfilled_marker') && !provider.synthetic; i++) {
        const again = await provider.generate({ ...gin, violations: violations.filter(v => v.code !== 'unfilled_marker').map(v => v.message) });
        extra += r.costMicro; r = again; script = again.script; violations = await chk(script);
      }
      const latency = Date.now() - t0;
      const doc = this.finalize(this.buildDoc(script, { formula, settings, source }), violations);
      return {
        result: { costMicro: r.costMicro, units: r.units }, extraCost: extra,
        persist: async q => {
          const postId = 'postId' in req ? req.postId : null;
          const [s] = await q.query<{ id: number }>(
            `INSERT INTO scripts (user_id, kind, post_id, topic, source, settings, formula_id, formula_version, used_formulas)
             VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9::jsonb) RETURNING id::int AS id`,
            [user.id, req.kind, postId, topic, JSON.stringify({ ...source, points, projectId: project?.id, answers: P.answers || undefined }), JSON.stringify(settings), formula.id, formula.version, JSON.stringify([formula.id])]);
          await q.query('INSERT INTO script_versions (script_id, n, kind, content, provider, model, prompt_version, synthetic, cost_micro, latency_ms, tokens) VALUES ($1,1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10)',
            [s.id, 'generate', JSON.stringify(doc), provider.name, provider.model, provider.promptVersion, provider.synthetic, Math.round(r.costMicro + extra), latency, r.units]);
          if (postId !== null) await q.query("UPDATE script_requests SET status = 'generated' WHERE user_id = $1 AND post_id = $2", [user.id, postId]);
          return { scriptId: s.id, version: 1 };
        },
      };
    });
    return this.finish(user.id, res);
  }

  private async finish(userId: number, res: Awaited<ReturnType<ScriptService['run']>>): Promise<GenResult> {
    if (res.kind === 'existing') {
      if (res.status === 'done' && res.scriptId) { const s = await this.get(userId, res.scriptId); if (s) return { kind: 'ok', scriptId: s.id, version: s.version, doc: s.doc, synthetic: s.synthetic, reused: true }; }
      return { kind: 'busy', message: 'Сценарий уже создаётся. Подождите немного.' };
    }
    if (res.kind !== 'done') return res;
    const s = await this.get(userId, res.scriptId);
    return s ? { kind: 'ok', scriptId: s.id, version: s.version, doc: s.doc, synthetic: s.synthetic, free: res.free } : { kind: 'error', message: 'Сценарий не найден.' };
  }

  // ---------- переработки ----------
  async refine(user: User, scriptId: number, arg: RefineArg): Promise<GenResult> {
    const av = this.available();
    if (!av.ok) return { kind: 'unavailable', message: av.reason };
    const provider = this.provider!;
    const cur = await this.get(user.id, scriptId);
    if (!cur) return { kind: 'input', message: 'Сценарий не найден.' };
    if (cur.doc.edited) return { kind: 'input', message: 'Эта версия исправлена вручную. Чтобы не затереть ваш текст, переработка недоступна: откройте «Версии» и выберите исходную версию или скопируйте свой текст.' };
    const { lore, ctx, rules } = await this.loadCtx(user);
    const formula = (await getFormula(this.db, cur.row.formula_id, cur.row.formula_version)) ?? (await loadActive(this.db)).find(f => f.id === cur.row.formula_id);
    if (!formula) return { kind: 'error', message: 'Формула сценария недоступна.' };
    const baseSettings = cur.row.settings as ScriptSettings & { goal: Goal };
    const srcFull = cur.row.source as SourceMaterial & { points?: Point[]; projectId?: string; answers?: string };
    const source = srcFull as SourceMaterial;
    const points = srcFull.points ?? [];
    const project = projectFromAnswers(lore.projects.find(p => p.id === srcFull.projectId && p.confirmed), srcFull.answers ?? '');
    const t0 = Date.now();
    const idea = cur.row.kind === 'idea' ? [cur.row.topic, ...points.flatMap(p => [p.motive, p.decision])].join(' ') : undefined;
    const key = sha('refine', user.id, scriptId, cur.version, arg);
    const nextN = (await this.db.query<{ m: number }>('SELECT max(n)::int AS m FROM script_versions WHERE script_id = $1', [scriptId]))[0].m + 1;
    const kindForEstimate = arg.kind === 'duration' || arg.kind === 'variant' ? 'generate' : arg.kind;
    const free = false;
    let violations: Violation[] = [];
    const res = await this.run(user, key, provider.estimateMicro(kindForEstimate) * 2, free, async () => {
      let doc: ScriptDoc; let newFormula = formula; let settings = baseSettings; let cost = 0; let units = 0; let used = cur.row.used_formulas as string[];
      if (arg.kind === 'hook' || arg.kind === 'simpler' || arg.kind === 'selling') {
        const r = await provider.refine({ doc: cur.doc, kind: arg.kind, company: ctx, formula, variant: nextN, lore });
        cost = r.costMicro; units = r.units;
        // Меняем только затронутые части; остальные поля сохраняются как были.
        const merged: ModelScript = { ...pick(cur.doc), ...r.patch };
        doc = { ...cur.doc, ...merged, ...this.rebuilt(merged), warnings: [] };
        violations = await this.check(merged, { ctx, lore, settings, source, formula, idea, points, answers: srcFull.answers });
        this.finalize(doc, violations);
      } else {
        if (arg.kind === 'duration') settings = { ...baseSettings, duration: arg.duration };
        if (arg.kind === 'variant') {
          used = [...used];
          newFormula = selectFormula(await loadActive(this.db), { topic: cur.row.topic, text: source.text, niche: ctx.niche, goal: settings.goal, format: settings.format, exclude: used, variant: nextN, hasProject: Boolean(project), pointsCount: points.length }).formula;
          used.push(newFormula.id);
        }
        const r = await provider.generate({ lore, project, points, rules, company: ctx, settings, formula: newFormula, source, topic: cur.row.topic, variant: arg.kind === 'variant' ? nextN : 0, extra: srcFull.answers });
        cost = r.costMicro; units = r.units;
        violations = await this.check(r.script, { ctx, lore, settings, source, formula: newFormula, idea, points, answers: srcFull.answers });
        doc = this.finalize(this.buildDoc(r.script, { formula: newFormula, settings, source }), violations);
      }
      return {
        result: { costMicro: cost, units }, extraCost: 0,
        persist: async q => {
          // Версии только добавляются: прежние тексты не изменяются и не удаляются.
          const upd = await q.query('UPDATE scripts SET current_version = $2, formula_id = $3, formula_version = $4, settings = $5::jsonb, used_formulas = $6::jsonb, updated_at = now() WHERE id = $1 AND current_version = $7 RETURNING 1',
            [scriptId, nextN, newFormula.id, newFormula.version, JSON.stringify(settings), JSON.stringify(used), cur.version]);
          if (!upd.length) throw new Error('Версия сценария изменилась во время переработки.');
          await q.query('INSERT INTO script_versions (script_id, n, kind, content, provider, model, prompt_version, synthetic, cost_micro, latency_ms, tokens) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,$9,$10,$11)',
            [scriptId, nextN, arg.kind, JSON.stringify(doc), provider.name, provider.model, provider.promptVersion, provider.synthetic, Math.round(cost), Date.now() - t0, units]);
          return { scriptId, version: nextN };
        },
      };
    });
    return this.finish(user.id, res);
  }
  private rebuilt(m: ModelScript) { const words = spokenWords(m); return { words, durationSec: estimateSeconds(words), teleprompter: composeTeleprompter(m), missingFacts: [...new Set([...m.missingFacts, ...markers(composeTeleprompter(m))])].slice(0, 8) }; }

  // ---------- чтение и действия без расхода лимита ----------
  async get(userId: number, scriptId: number, version?: number) {
    const [row] = await this.db.query<{ id: number; kind: string; topic: string; source: unknown; settings: unknown; formula_id: string; formula_version: string; current_version: number; used_formulas: unknown; saved: boolean; created_at: string }>(
      'SELECT id::int AS id, kind, topic, source, settings, formula_id, formula_version, current_version, used_formulas, saved, created_at FROM scripts WHERE id = $1 AND user_id = $2', [scriptId, userId]);
    if (!row) return null;
    const n = version ?? row.current_version;
    const [v] = await this.db.query<{ content: ScriptDoc; synthetic: boolean; model: string; prompt_version: string }>('SELECT content, synthetic, model, prompt_version FROM script_versions WHERE script_id = $1 AND n = $2', [scriptId, n]);
    if (!v) return null;
    return { id: row.id, row: row as typeof row & { source: SourceMaterial; settings: ScriptSettings & { goal: Goal }; used_formulas: string[] }, version: n, doc: v.content, synthetic: v.synthetic, model: v.model, promptVersion: v.prompt_version };
  }
  async list(userId: number, limit = 12) {
    return this.db.query<{ id: number; topic: string; saved: boolean; created_at: string; title: string; synthetic: boolean }>(
      `SELECT s.id::int AS id, s.topic, s.saved, s.created_at, v.content->>'title' AS title, v.synthetic FROM scripts s
       JOIN script_versions v ON v.script_id = s.id AND v.n = s.current_version WHERE s.user_id = $1 ORDER BY s.saved DESC, s.created_at DESC LIMIT ${Math.floor(limit)}`, [userId]);
  }
  async setSaved(userId: number, scriptId: number, saved: boolean) { return (await this.db.query('UPDATE scripts SET saved = $3 WHERE id = $1 AND user_id = $2 RETURNING 1', [scriptId, userId, saved])).length > 0; }
  async versions(userId: number, scriptId: number) {
    return this.db.query<{ n: number; kind: string; created_at: string }>('SELECT v.n, v.kind, v.created_at FROM script_versions v JOIN scripts s ON s.id = v.script_id WHERE s.id = $1 AND s.user_id = $2 ORDER BY v.n', [scriptId, userId]);
  }
  /** Возврат к прежней версии не удаляет более новые: меняется только указатель текущей. */
  async restore(userId: number, scriptId: number, n: number) {
    return (await this.db.query('UPDATE scripts SET current_version = $3, updated_at = now() WHERE id = $1 AND user_id = $2 AND EXISTS (SELECT 1 FROM script_versions WHERE script_id = $1 AND n = $3) RETURNING 1', [scriptId, userId, n])).length > 0;
  }
  async rate(userId: number, scriptId: number, reason: string): Promise<boolean> {
    if (!(reason in RATING_REASONS)) return false;
    const s = await this.get(userId, scriptId);
    if (!s) return false;
    await this.db.query(
      `INSERT INTO script_feedback (script_id, version, user_id, reason, formula_id, formula_version, prompt_version, model, synthetic) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (script_id, version, user_id) DO UPDATE SET reason = EXCLUDED.reason, created_at = now()`,
      [scriptId, s.version, userId, reason, s.doc.formulaId, s.doc.formulaVersion, s.promptVersion, s.model, s.synthetic]);
    return true;
  }
  /** Оценка сценария: технические проверки (правила) и редакторские флаги (эвристики, не оценка качества). Сохраняется как evaluator='auto'. */
  async evaluate(user: User, scriptId: number): Promise<Evaluation | null> {
    const cur = await this.get(user.id, scriptId);
    if (!cur) return null;
    const { lore, ctx } = await this.loadCtx(user);
    const formula = await getFormula(this.db, cur.row.formula_id, cur.row.formula_version);
    const src = cur.row.source as SourceMaterial & { points?: Point[]; answers?: string };
    const idea = cur.row.kind === 'idea' ? [cur.row.topic, ...(src.points ?? []).flatMap(p => [p.motive, p.decision])].join(' ') : undefined;
    const violations = await this.check(cur.doc, { ctx, lore, settings: cur.row.settings, source: src, formula: formula ?? ({} as Formula), idea, points: src.points, answers: src.answers });
    const ev = evaluateDoc(cur.doc, violations, lore, ctx.services);
    await this.db.query("INSERT INTO script_evaluations (script_id, version, evaluator, scores) VALUES ($1,$2,'auto',$3::jsonb) ON CONFLICT (script_id, version, evaluator) DO UPDATE SET scores = EXCLUDED.scores, created_at = now()", [scriptId, cur.version, JSON.stringify(ev)]);
    return ev;
  }
  /** Оценка редактором: 1–5 по редакторским критериям; хранится отдельно от автоматической. */
  async evaluateHuman(userId: number, scriptId: number, evaluator: string, scores: Partial<Record<EditorialCriterion, number>>, notes?: string) {
    const cur = await this.get(userId, scriptId);
    if (!cur) return false;
    const full = Object.fromEntries(EDITORIAL.filter(c => scores[c] !== undefined).map(c => [c, Math.min(5, Math.max(1, Math.round(scores[c]!)))]));
    await this.db.query("INSERT INTO script_evaluations (script_id, version, evaluator, scores, notes) VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT (script_id, version, evaluator) DO UPDATE SET scores = EXCLUDED.scores, notes = EXCLUDED.notes, created_at = now()", [scriptId, cur.version, `human:${evaluator}`.slice(0, 60), JSON.stringify({ editorial: full }), notes ?? null]);
    return true;
  }
  /** Оценка готового результата модели теми же проверками, что и в продукте (для стенда сравнения моделей; без записи в БД). */
  async assess(P: Prepared, script: ModelScript) {
    const violations = await this.check(script, { ctx: P.ctx, lore: P.lore, settings: P.settings, source: P.source, formula: P.formula, idea: P.idea, points: P.points, answers: P.answers });
    const doc = this.finalize(this.buildDoc(script, { formula: P.formula, settings: P.settings, source: P.source }), violations);
    return { doc, violations, evaluation: evaluateDoc(doc, violations, P.lore, P.ctx.services) };
  }
  /** Вход генератора для подготовленного запроса. */
  generateInput(P: Prepared): GenerateInput {
    return { lore: P.lore, project: P.project, points: P.points, rules: P.rules, company: P.ctx, settings: P.settings, formula: P.formula, source: P.source, topic: P.topic, variant: 0, extra: P.answers || undefined };
  }

  // ---------- отзывы продюсера ----------
  /** Часть сценария для отметок «удачно/неудачно»: хук, блоки тела, финал, CTA. */
  static parts(doc: ScriptDoc): { key: string; title: string }[] {
    return [{ key: 'hook', title: 'Хук' }, ...doc.body.map((_, i) => ({ key: `b${i + 1}`, title: `Блок ${i + 1}` })), { key: 'finale', title: 'Финал' }, { key: 'cta', title: 'CTA' }];
  }
  async getReview(userId: number, scriptId: number, version?: number) {
    const cur = await this.get(userId, scriptId, version);
    if (!cur) return null;
    const [r] = await this.db.query<{ rating: number | null; comment: string | null; good_parts: string[]; bad_parts: string[] }>(
      'SELECT rating, comment, good_parts, bad_parts FROM script_reviews WHERE script_id = $1 AND version = $2 AND reviewer_user_id = $3', [scriptId, cur.version, userId]);
    return { version: cur.version, rating: r?.rating ?? null, comment: r?.comment ?? null, good: r?.good_parts ?? [], bad: r?.bad_parts ?? [] };
  }
  /** Оценка 1–5, комментарий и отметки частей. Связь с моделью, версией промпта и формулой сохраняется. Никакого автоматического обучения. */
  async review(userId: number, scriptId: number, patch: { rating?: number; comment?: string; toggle?: { part: string; mark: 'good' | 'bad' } }): Promise<boolean> {
    const cur = await this.get(userId, scriptId);
    if (!cur) return false;
    if (patch.rating !== undefined && !(Number.isInteger(patch.rating) && patch.rating >= 1 && patch.rating <= 5)) return false;
    const valid = new Set(ScriptService.parts(cur.doc).map(p => p.key));
    if (patch.toggle && !valid.has(patch.toggle.part)) return false;
    const prev = await this.getReview(userId, scriptId);
    let good = new Set(prev?.good ?? []), bad = new Set(prev?.bad ?? []);
    if (patch.toggle) {
      const [on, off] = patch.toggle.mark === 'good' ? [good, bad] : [bad, good];
      on.has(patch.toggle.part) ? on.delete(patch.toggle.part) : (on.add(patch.toggle.part), off.delete(patch.toggle.part));
    }
    await this.db.query(
      `INSERT INTO script_reviews (script_id, version, reviewer_user_id, rating, comment, good_parts, bad_parts, formula_id, formula_version, prompt_version, model, synthetic)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10,$11,$12)
       ON CONFLICT (script_id, version, reviewer_user_id) DO UPDATE SET rating = COALESCE($4, script_reviews.rating), comment = COALESCE($5, script_reviews.comment),
         good_parts = $6::jsonb, bad_parts = $7::jsonb, updated_at = now()`,
      [scriptId, cur.version, userId, patch.rating ?? null, patch.comment?.slice(0, 1500) ?? null, JSON.stringify([...good]), JSON.stringify([...bad]), cur.doc.formulaId, cur.doc.formulaVersion, cur.promptVersion, cur.model, cur.synthetic]);
    return true;
  }
  /** Исправленный вручную вариант сохраняется новой версией; исходная и все прежние остаются нетронутыми. Платных вызовов и расхода квоты нет. */
  async saveEdit(userId: number, scriptId: number, text: string): Promise<{ version: number } | null> {
    const cur = await this.get(userId, scriptId);
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 4000);
    if (!cur || clean.length < 20) return null;
    const n = (await this.db.query<{ m: number }>('SELECT max(n)::int AS m FROM script_versions WHERE script_id = $1', [scriptId]))[0].m + 1;
    const open = [...new Set(markers(clean))];
    const words = spokenWords({ hook: clean, body: [], finale: { say: '', cta: '' } });
    const doc: ScriptDoc = { ...cur.doc, teleprompter: clean, words, durationSec: estimateSeconds(words), edited: true, editedFrom: cur.version, unfilled: open,
      readiness: open.length ? 'incomplete' : 'needs_fixes', warnings: ['Версия исправлена вручную: автоматические проверки к ней не применялись — перечитайте текст вслух.'] };
    await this.db.tx(async q => {
      await q.query('INSERT INTO script_versions (script_id, n, kind, content, provider, model, prompt_version, synthetic, cost_micro) VALUES ($1,$2,\'manual_edit\',$3::jsonb,\'manual\',\'human\',\'n/a\',false,0)', [scriptId, n, JSON.stringify(doc)]);
      await q.query('UPDATE scripts SET current_version = $2, updated_at = now() WHERE id = $1 AND user_id = $3', [scriptId, n, userId]);
    });
    return { version: n };
  }
  /** Сравнение исходной и исправленной версий на уровне предложений. */
  async compare(userId: number, scriptId: number, a?: number, b?: number) {
    const vs = await this.versions(userId, scriptId);
    const edit = [...vs].reverse().find(v => v.kind === 'manual_edit');
    const bn = b ?? edit?.n; if (!bn) return null;
    const A = await this.get(userId, scriptId, a ?? (await this.get(userId, scriptId, bn))?.doc.editedFrom ?? 1), B = await this.get(userId, scriptId, bn);
    if (!A || !B) return null;
    const sent = (t: string) => t.split(/(?<=[.!?…])\s+/).map(x => x.trim()).filter(Boolean);
    const na = sent(A.doc.teleprompter), nb = sent(B.doc.teleprompter);
    const key = (x: string) => x.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
    const ka = new Set(na.map(key)), kb = new Set(nb.map(key));
    return { from: A.version, to: B.version, wordsFrom: A.doc.words, wordsTo: B.doc.words, removed: na.filter(x => !kb.has(key(x))), added: nb.filter(x => !ka.has(key(x))), same: na.filter(x => kb.has(key(x))).length };
  }
  /** Сверка после сбоев: зависшие задания и резервы переходят в «неподтверждено» и остаются в бюджете по оценке. */
  async reconcile() {
    await this.db.query(`UPDATE script_jobs SET status = 'unconfirmed' WHERE status = 'running' AND created_at < now() - ${STALE_JOB}`);
    await this.db.query("UPDATE usage_ledger SET status = 'unconfirmed' WHERE status = 'reserved' AND action = 'script' AND created_at < now() - interval '10 minutes'");
  }
}
const pick = (d: ScriptDoc): ModelScript => ({ title: d.title, idea: d.idea, audience: d.audience, hook: d.hook, body: d.body, finale: d.finale, filming: d.filming, visuals: d.visuals, publication: d.publication, missingFacts: d.missingFacts });

export interface Prepared {
  profile: Profile; lore: Lore; ctx: CompanyContext; rules: { producer: string[]; adapted: string[] }; settings: ScriptSettings & { goal: Goal };
  source: SourceMaterial; topic: string; points: Point[]; idea?: string; project?: Project; formula: Formula; questions: string[]; extra?: string; answers: string; switched?: string;
}

/** Каких данных клиента не хватает формуле, чтобы не выдумывать. Возвращает конкретные вопросы. */
export function missingInputs(f: Formula, d: { project?: Project; points: number; answers: boolean }): string[] {
  const q: string[] = [];
  if (f.assembler === 'project-breakdown') {
    if (!d.project?.objection) q.push('Какую реплику скептика или возражение клиента вы реально слышали по этому проекту? Формат: «Возражение: …»');
    if ((d.project?.solutions.length ?? 0) < 3) q.push('Какие три решения вы применили: что делали, почему и какая цифра? Формат (по строке): «Решение: что делаем | почему | цифра»');
    if (!d.project?.result) q.push('Какой получился результат и какая главная цифра? Формат: «Результат: …»');
    return q;
  }
  if (f.assembler === 'decision-list') return d.points >= 3 ? [] : ['Напишите 3–6 строк «мотив → решение»: что вас раздражает и что вы бы выбрали.'];
  const marks = [...new Set([...f.hooks, ...f.finale, ...f.beats.flatMap(b => b.say)].flatMap(t => [...t.matchAll(/\[([^\]]{4,100})\]/g)].map(m => m[1])))];
  const covered = Boolean(d.project && (d.project.solutions.length || d.project.objection || d.project.result)) || d.answers;
  if (marks.length && !covered) return marks.slice(0, 3).map(m => m.replace(/^укажите,?\s*/i, 'Укажите ').replace(/^опишите\s*/i, 'Опишите ').replace(/^перечислите\s*/i, 'Перечислите ').replace(/^./, c => c.toUpperCase()) + '.');
  return [];
}

/** Подтверждённые клиентом ответы (строки «Возражение/Решение/Результат/Факт/География: …») дополняют проект на время генерации. */
export function projectFromAnswers(base: Project | undefined, text: string): Project | undefined {
  if (!text) return base;
  const p: Project = base ? { ...base, solutions: [...base.solutions], facts: [...base.facts] } : { id: 'ad-hoc', name: 'Проект клиента', facts: [], solutions: [], confirmed: true };
  let found = false;
  for (const line of text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
    const m = /^(название|география|возражение|решение|результат|факт)\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    found = true;
    const k = m[1].toLowerCase(), v = neutralizeInjection(m[2]).text.slice(0, 300);
    if (k === 'название') p.name = v; else if (k === 'география') p.geography = v; else if (k === 'возражение') p.objection = v; else if (k === 'результат') p.result = v;
    else if (k === 'факт') p.facts.push(v);
    else { const [action, argument, number] = v.split('|').map(x => x.trim()); if (action) p.solutions.push({ action, ...(argument ? { argument } : {}), ...(number ? { number } : {}) }); }
  }
  return found || base ? p : undefined;
}
