import type { Db } from '../db.js';
import { LimitError, fail, getLimits, reserve, settle } from '../costs.js';
import { logError } from '../log.js';
import { NICHES, findNiche, nicheAssumptions } from '../niches.js';
import { SiteUnavailableError, type SiteAnalysis } from '../site/analyzer.js';
import { parsePublicUrl, FetchBlockedError } from '../site/safeFetch.js';
import type { Knowledge } from '../site/types.js';
import { casDialog, eraseUser, getDialog, getProfile, patchProfile, setDialog, upsertUser, type Profile, type User } from '../store.js';
import { GOALS, knowledgeText, profileText } from './texts.js';
import { DENIED, PAUSED, adminCommand, isAllowed, type PilotConfig } from '../pilot.js';
import { formatStatus, formatReports } from '../trendsee/status.js';
import { aiQueryFor } from '../trendsee/relevance.js';
import { getLore, loreSummary, refreshPreliminary, saveLore, loreStats } from '../lore/lore.js';
import { LORE_TEXT_KEYS } from '../lore/types.js';
import { FIELD_HINT, LORE_TITLES, PROJECT_HINT, confirmHypotheses, isTextKey, parseMagnet, parseProject, setTextField } from '../lore/edit.js';
import { CompetitorService, parseInstagram } from '../trendsee/competitors.js';
import { RATING_REASONS, ScriptService, type GenRequest, type GenResult, type RefineArg } from '../scripts/service.js';
import { actionButtons, fullReplies, overview, publication, scriptBody, teleprompter, tips } from '../scripts/render.js';
import { DURATIONS, FORMATS, GOALS as SCRIPT_GOALS, STYLES, type DurationKey, type Format, type Goal, type Style } from '../scripts/types.js';
import { DigestService, UNAVAILABLE_TEXT, moscow } from '../trendsee/digest.js';

export interface Incoming {
  updateId: number; tgUserId: number; chatId: number; username?: string; firstName?: string;
  text?: string; callback?: string;
}
export interface Button { text: string; data: string }
export interface Reply { text: string; buttons?: Button[][] }
export interface SiteAnalyzerPort {
  readonly providerName: string;
  estimateMicro(): number;
  analyze(input: { rawUrl: string; company: string; niche: string; subniche: string }): Promise<SiteAnalysis>;
}
export interface EngineDeps { pilot?: PilotConfig; db: Db; analyzer: SiteAnalyzerPort; globalDailyCapMicro: number; now?: () => number; digest: DigestService; competitors: CompetitorService; scripts: ScriptService }

const ANALYSIS_STALE_MS = 120_000;
const b = (step: string, action: string, text: string): Button => ({ text, data: `${step}|${action}` });
const clean = (s: string, max: number) => s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

const LOCKED: Record<string, { title: string; text: string }> = {
  review: { title: '🎬 Разобрать Reels', text: 'Разбор Reels пока недоступен. Он появится после подключения транскрибации и анализа роликов (следующие этапы).' },
};

type LoreKey = (typeof LORE_TEXT_KEYS)[number] | 'projects' | 'leadMagnets' | 'codeWords';
export class BotEngine {
  private readonly queues = new Map<number, Promise<unknown>>();
  constructor(private readonly deps: EngineDeps) {}

  /** Обрабатывает одно обновление Telegram. Обновления одного пользователя выполняются строго по очереди. */
  handle(e: Incoming): Promise<Reply[]> {
    const prev = this.queues.get(e.tgUserId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.process(e));
    this.queues.set(e.tgUserId, run);
    void run.finally(() => { if (this.queues.get(e.tgUserId) === run) this.queues.delete(e.tgUserId); }).catch(() => undefined);
    return run;
  }

  private async process(e: Incoming): Promise<Reply[]> {
    const { db } = this.deps;
    let userId: number | null = null;
    try {
      const pilot = this.deps.pilot;
      // Закрытая диагностика Trendsee: только администраторам; единственный внешний вызов — бесплатный GET /v1/account.
      if (pilot?.adminIds.has(e.tgUserId) && /^\/trendsee_status(@\w+)?(\s|$)/i.test(e.text ?? '')) {
        if (/\sreset\b/i.test(e.text!)) { await this.deps.digest.trends.clearBlock(); }
        if (/\sreport\b/i.test(e.text!)) return [{ text: await formatReports(db) }];
        return [{ text: formatStatus(await this.deps.digest.trends.status()) }];
      }
      if (pilot?.enabled) {
        // Закрытый контур: посторонние не создают записей, не вызывают платные API и не видят данных.
        const admin = pilot.adminIds.has(e.tgUserId);
        if (/^\/id(@\w+)?$/i.test(e.text ?? '')) return [{ text: `Ваш Telegram ID: ${e.tgUserId}. Сообщите это число владельцу пилота, чтобы получить доступ.` }];
        if (admin && /^\/pilot(@\w+)?(\s|$)/i.test(e.text ?? '')) return adminCommand(db, e.tgUserId, e.text!.replace(/^\/pilot(@\w+)?/i, '/pilot'));
        if (!await isAllowed(db, pilot, e.tgUserId)) return [{ text: DENIED }];  // посторонним не раскрываем даже паузу
        if (pilot.paused && !admin) return [{ text: PAUSED }];
      }
      if ((await db.query('SELECT 1 FROM processed_updates WHERE update_id = $1', [e.updateId])).length) return [];
      const user = await upsertUser(db, e);
      if (pilot?.enabled && user.plan === 'trial') { await db.query("UPDATE users SET plan = 'pilot' WHERE id = $1", [user.id]); user.plan = 'pilot'; }
      userId = user.id;
      const replies = await this.route(user, e);
      await db.query('INSERT INTO processed_updates (update_id) VALUES ($1) ON CONFLICT DO NOTHING', [e.updateId]);
      return replies;
    } catch (error) {
      await logError(db, 'bot.handle', error, { userId, details: { updateId: e.updateId } });
      await db.query('INSERT INTO processed_updates (update_id) VALUES ($1) ON CONFLICT DO NOTHING', [e.updateId]).catch(() => undefined);
      return [{ text: 'Что-то пошло не так. Ваши данные сохранены. Нажмите «Продолжить» — вернёмся к последнему шагу.', buttons: [[b('resume', 'go', '▶️ Продолжить')]] }];
    }
  }

  private async route(user: User, e: Incoming): Promise<Reply[]> {
    const { db } = this.deps;
    const dialog = await getDialog(db, user.id);
    const profile = await getProfile(db, user.id);
    const text = e.text !== undefined ? clean(e.text, 2000) : undefined;

    if (text !== undefined && /^\/(start|menu|help)(@\w+)?$/i.test(text)) {
      if (profile.status === 'confirmed') return this.go(user, 'menu', {});
      const fresh = !profile.niche && dialog.step === 'niche';
      const intro = fresh
        ? [{ text: 'Привет! Я ИИ-сценарист для строительства и производства. Каждый день буду находить успешные Reels в вашей нише и писать оригинальные сценарии под вашу компанию.\n\nСначала познакомимся с компанией — это займёт пару минут.' }]
        : [{ text: 'С возвращением! Продолжим с того места, где остановились.' }];
      if (dialog.step === 'analyzing') return [...intro, ...await this.analysisStatus(user, dialog)];
      return [...intro, ...await this.render(user, dialog.step, dialog.data)];
    }

    if (e.callback !== undefined) {
      const [step, action = ''] = e.callback.split('|');
      if (step === 'resume') return this.render(user, dialog.step, dialog.data);
      if (step === 'reel') return this.onReel(user, action);
      if (step === 'scr') return this.onScript(user, action);
      if (step === 'ai') return this.onAi(user, action);
      if (step !== dialog.step) {
        return [{ text: 'Эта кнопка уже неактуальна.' }, ...await this.render(user, dialog.step, dialog.data)];
      }
      return this.onCallback(user, profile, dialog.data, step, action);
    }
    if (text === undefined || !text) return this.render(user, dialog.step, dialog.data);
    return this.onText(user, profile, dialog.data, dialog.step, text);
  }

  // ---------- переходы ----------
  private async go(user: User, step: string, data: Record<string, any>): Promise<Reply[]> {
    await setDialog(this.deps.db, user.id, step, data);
    return this.render(user, step, data);
  }
  /** Следующий шаг: либо возврат к экрану, откуда пользователь пришёл редактировать, либо обычное продолжение. */
  private advance(user: User, data: Record<string, any>, next: string): Promise<Reply[]> {
    const back = data.returnTo as string | undefined;
    if (back) { const { returnTo: _drop, ...rest } = data; return this.go(user, back, rest); }
    return this.go(user, next, {});
  }

  // ---------- отрисовка шагов ----------
  async render(user: User, step: string, data: Record<string, any>): Promise<Reply[]> {
    const profile = await getProfile(this.deps.db, user.id);
    switch (step) {
      case 'niche':
        return [{ text: 'Шаг 1. В какой сфере работает ваша компания?', buttons: NICHES.map(n => [b('niche', `n:${n.id}`, n.title)]) }];
      case 'subniche': {
        const n = findNiche(profile.niche ?? undefined) ?? NICHES[0];
        return [{ text: 'Уточните направление:', buttons: [...n.subs.map(s => [b('subniche', `s:${s.id}`, s.title)]), [b('subniche', 'custom', 'Другое…')]] }];
      }
      case 'subniche_custom': return [{ text: 'Напишите своё направление в одном-двух словах (например, «стальные лестницы»).' }];
      case 'company': return [{ text: 'Шаг 2. Как называется ваша компания?' }];
      case 'site':
        return [{ text: 'Шаг 3. Пришлите ссылку на сайт — я изучу до 6 публичных страниц и сам соберу описание компании. Если сайта нет, нажмите «Нет сайта».', buttons: [[b('site', 'skip', 'Нет сайта')]] }];
      case 'analyzing': return this.analysisStatus(user, { step, data });
      case 'site_failed':
        return [{ text: `Не удалось получить данные с сайта${profile.site_error ? `: ${profile.site_error}` : ''}\nМожно повторить, описать компанию вручную или продолжить без сайта.`,
          buttons: [...(data.noRetry ? [] : [[b('site_failed', 'retry', '🔄 Повторить')]]), [b('site_failed', 'manual', '✍️ Описать вручную')], [b('site_failed', 'newurl', '🔗 Другая ссылка')]] }];
      case 'manual':
        return [{ text: 'Опишите компанию одним сообщением: чем занимаетесь, какие услуги или продукцию предлагаете, чем отличаетесь от других (хотя бы 2–3 предложения).' }];
      case 'region':
        return [{ text: 'Регион работы (необязательно), например «Москва и область».', buttons: [[b('region', 'skip', 'Пропустить')]] }];
      case 'goals':
        return [{ text: 'Какая главная цель контента? (необязательно)', buttons: [...Object.entries(GOALS).map(([k, v]) => [b('goals', `g:${k}`, v)]), [b('goals', 'skip', 'Пропустить')]] }];
      case 'competitors':
        return [{ text: 'Конкуренты (необязательно): пришлите ссылки на их Instagram/сайты или названия, каждого с новой строки.', buttons: [[b('competitors', 'skip', 'Пропустить')]] }];
      case 'confirm': {
        const confirmed = profile.status === 'confirmed';
        const hasAssumptions = profile.knowledge.assumptions.length > 0;
        const loreNow = await getLore(this.deps.db, user.id);
        return [{ text: profileText(profile) + `\n\n${loreSummary(loreNow, profile)}` + (confirmed ? '' : '\n\nВсё верно?'), buttons: [
          [b('confirm', 'ok', confirmed ? '⬅️ В меню' : '✅ Всё верно')],
          [b('confirm', 'edit', '✏️ Изменить'), b('confirm', 'lore', '🧬 Лор компании')],
          ...(hasAssumptions ? [[b('confirm', 'drop', '🧹 Убрать предположения ИИ')]] : []),
        ] }];
      }
      case 'edit':
        return [{ text: 'Что изменить?', buttons: [
          [b('edit', 'niche', 'Ниша'), b('edit', 'company', 'Название')],
          [b('edit', 'site', 'Сайт'), b('edit', 'manual', 'Описание')],
          [b('edit', 'region', 'Регион'), b('edit', 'goals', 'Цели')],
          [b('edit', 'competitors', 'Конкуренты')],
          [b('edit', 'back', '⬅️ Назад')],
        ] }];
      case 'menu': return this.menu();
      case 'create':
        return [{ text: 'Как создать сценарий? Настройки необязательны: по умолчанию сценарий создаётся сразу.', buttons: [
          [b('create', 'trend', '🔥 На основе тренда')], [b('create', 'comp', '👥 На основе конкурента')], [b('create', 'idea', '💡 На свою тему')],
          [b('create', 'mdesc', '📎 По описанию ролика'), b('create', 'mtr', '📎 По транскрипции')],
          [b('create', 'sset', '⚙️ Настройки сценария')], [b('create', 'home', '⬅️ В меню')]] }];
      case 'idea':
        return [{ text: 'Напишите идею своими словами, например: «Хочу рассказать, почему нельзя экономить на фундаменте». Данные о компании я возьму из профиля.\nЕсли хотите список решений, добавьте строки «мотив → решение» (3–6 строк): так я не буду ничего придумывать за вас.', buttons: [[b('idea', 'cancel', 'Отмена')]] }];
      case 'manual_text':
        return [{ text: `Вставьте ${data.level === 'transcript' ? 'транскрипцию (расшифровку речи) ролика' : 'описание публикации'} текстом, до 3000 символов. Видео загружать не нужно: мы его не скачиваем и не просматриваем. Формулировки не копируются, текст служит вдохновением.`, buttons: [[b('manual_text', 'cancel', 'Отмена')]] }];
      case 'qa': return this.qaReply((data.questions as string[]) ?? []);
      case 'rv_comment': return [{ text: 'Напишите комментарий к сценарию одним сообщением.', buttons: [[b('rv_comment', 'cancel', 'Отмена')]] }];
      case 'rv_edit': return [{ text: 'Пришлите ваш исправленный вариант текста целиком (сплошным текстом). Исходная версия сохранится.', buttons: [[b('rv_edit', 'cancel', 'Отмена')]] }];
      case 'sset': return this.settingsScript(user);
      case 'lore': return this.loreScreen(user, profile);
      case 'lore_edit': return this.loreEditPrompt(data);
      case 'scripts': return this.scriptsList(user);
      case 'comp': return this.compList(user);
      case 'comp_add':
        return [{ text: 'Пришлите ссылку на публичный Instagram-аккаунт конкурента (instagram.com/имя или @имя).', buttons: [[b('comp_add', 'cancel', 'Отмена')]] }];
      case 'comp_view': return this.compView(user, profile, data);
      case 'settings': return this.settingsScreen(user);
      case 'trend_days':
        return [{ text: 'За какой период искать трендовые ролики? Чем длиннее период, тем больше находится публикаций, но они старше. Первый запрос по новому периоду — отдельное платное обращение к источнику (общее для всех участников).', buttons: [[30, 90, 180].map(n => b('trend_days', `d:${n}`, `${n} дней`)), [b('trend_days', 'back', '⬅️ Назад')]] }];
      case 'settings_time':
        return [{ text: 'Во сколько присылать ежедневную подборку (по Москве)? Выберите время или напишите его в формате ЧЧ:ММ.',
          buttons: [['07:00', '08:00', '09:00'].map(t => b('settings_time', `t:${t}`, t)), ['10:00', '11:00', '12:00'].map(t => b('settings_time', `t:${t}`, t)), [b('settings_time', 'cancel', 'Отмена')]] }];
      case 'delete_confirm':
        return [{ text: 'Удалить профиль компании и все ваши данные? Это необратимо.', buttons: [[b('delete_confirm', 'yes', '🗑 Да, удалить')], [b('delete_confirm', 'no', 'Отмена')]] }];
      default: return this.go(user, 'niche', {});
    }
  }

  private menu(): Reply[] {
    const lock = (id: string) => b('menu', id, `${LOCKED[id].title} 🔒`);
    return [{ text: 'Главное меню. Значком 🔒 отмечены разделы, которые появятся на следующих этапах.', buttons: [
      [b('menu', 'top', this.deps.digest.trends.available().ok ? '🔥 Топ-10 Reels' : '🔥 Топ-10 Reels 🔒')], [b('menu', 'create', '✍️ Создать сценарий')], [lock('review')],
      [b('menu', 'competitors', '👥 Мои конкуренты')], [b('menu', 'scripts', '📚 Мои сценарии')],
      [b('menu', 'company', '🏢 Моя компания')], [b('menu', 'sub', '💳 Подписка')], [b('menu', 'settings', '⚙️ Настройки')],
    ] }];
  }

  // ---------- кнопки ----------
  private async onCallback(user: User, profile: Profile, data: Record<string, any>, step: string, action: string): Promise<Reply[]> {
    const { db } = this.deps;
    switch (step) {
      case 'niche': {
        const id = action.replace(/^n:/, '');
        if (!findNiche(id)) return this.render(user, 'niche', data);
        await patchProfile(db, user.id, { niche: id, subniche: null });
        return this.go(user, 'subniche', data);
      }
      case 'subniche': {
        if (action === 'custom') return this.go(user, 'subniche_custom', data);
        const id = action.replace(/^s:/, '');
        if (!findNiche(profile.niche ?? undefined)?.subs.some(s => s.id === id)) return this.render(user, 'subniche', data);
        await patchProfile(db, user.id, { subniche: id });
        return this.advance(user, data, 'company');
      }
      case 'site':
        if (action !== 'skip') return this.render(user, step, data);
        await patchProfile(db, user.id, { website: null, site_status: 'skipped', site_error: null });
        return profile.description || data.returnTo ? this.advance(user, data, 'manual') : this.go(user, 'manual', data);
      case 'site_failed':
        if (action === 'retry' && profile.website && !data.noRetry) return this.startAnalysis(user, profile, step, data, profile.website);
        if (action === 'manual' || action === 'newurl') {
          const { noRetry: _drop, ...rest } = data;
          return this.go(user, action === 'manual' ? 'manual' : 'site', rest);
        }
        return this.render(user, step, data);
      case 'region':
        if (action === 'skip') await patchProfile(db, user.id, { region: null });
        return this.advance(user, data, 'goals');
      case 'goals':
        if (action === 'skip') await patchProfile(db, user.id, { goals: null });
        else if (action.startsWith('g:') && GOALS[action.slice(2)]) await patchProfile(db, user.id, { goals: GOALS[action.slice(2)] });
        else return this.render(user, step, data);
        return this.advance(user, data, 'competitors');
      case 'competitors':
        if (action === 'skip') await patchProfile(db, user.id, { competitors: [] });
        return this.advance(user, data, 'confirm');
      case 'confirm':
        if (action === 'edit') return this.go(user, 'edit', {});
        if (action === 'lore') return this.go(user, 'lore', {});
        if (action === 'drop') {
          await patchProfile(db, user.id, { knowledge: { ...profile.knowledge, assumptions: [] } });
          return [{ text: 'Предположения ИИ убраны из профиля.' }, ...await this.go(user, 'confirm', {})];
        }
        if (action === 'ok') {
          const first = profile.status !== 'confirmed';
          await patchProfile(db, user.id, { status: 'confirmed' });
          if (!first) return this.go(user, 'menu', {});
          if (!this.deps.digest.trends.available().ok) return [{ text: '🎉 Профиль сохранён. Он будет основой для всех сценариев. Создавайте сценарии на свою тему в разделе «Создать сценарий».' }, ...await this.go(user, 'menu', {})];
          const fresh = await getProfile(db, user.id);
          const digest = await this.deps.digest.current(user.id, fresh, 'first');
          return [{ text: '🎉 Профиль сохранён. Он будет основой для всех сценариев. Подбираю первую подборку Reels…' }, ...digest, ...await this.go(user, 'menu', {})];
        }
        return this.render(user, step, data);
      case 'edit': {
        if (action === 'back') return this.go(user, 'confirm', {});
        const target: Record<string, string> = { niche: 'niche', company: 'company', site: 'site', manual: 'manual', region: 'region', goals: 'goals', competitors: 'competitors' };
        if (!target[action]) return this.render(user, step, data);
        return this.go(user, target[action], { returnTo: 'confirm' });
      }
      case 'menu': return this.onMenu(user, profile, action);
      case 'create':
        if (action === 'home') return this.go(user, 'menu', {});
        if (action === 'idea') return this.go(user, 'idea', {});
        if (action === 'mdesc' || action === 'mtr') return this.go(user, 'manual_text', { level: action === 'mtr' ? 'transcript' : 'description' });
        if (action === 'sset') return this.go(user, 'sset', {});
        if (action === 'comp') return [{ text: 'Выберите аккаунт, откройте его лучшие публикации и нажмите «Создать сценарий на основе ролика».' }, ...await this.go(user, 'comp', {})];
        if (action === 'trend') return [{ text: 'Нажмите «Создать сценарий на основе ролика» под подходящим роликом.' }, ...await this.openTop(user, profile), ...await this.go(user, 'menu', {})];
        return this.render(user, step, data);
      case 'idea': return this.go(user, 'create', {});
      case 'manual_text': case 'rv_comment': case 'rv_edit': return step === 'manual_text' ? this.go(user, 'create', {}) : this.go(user, 'menu', {});
      case 'qa': {
        if (action === 'cancel') return this.go(user, 'menu', {});
        const req = data.req as GenRequest;
        if (action !== 'skip' || !req) return this.render(user, step, data);
        await setDialog(db, user.id, 'menu', {});
        return this.scriptResult(await this.deps.scripts.generate(user, { ...req, skipQuestions: true }));
      }
      case 'sset': {
        if (action === 'home') return this.go(user, 'create', {});
        const [k, v] = action.split(':');
        try {
          if (k === 'd' && v in DURATIONS) await this.deps.scripts.setSettings(user.id, { duration: v as DurationKey });
          else if (k === 'g' && (v === 'auto' || v in SCRIPT_GOALS)) await this.deps.scripts.setSettings(user.id, { goal: v === 'auto' ? null : v as Goal });
          else if (k === 'f' && v in FORMATS) await this.deps.scripts.setSettings(user.id, { format: v as Format });
          else if (k === 's' && v in STYLES) await this.deps.scripts.setSettings(user.id, { style: v as Style });
        } catch { /* неизвестное значение игнорируется */ }
        return this.go(user, 'sset', {});
      }
      case 'lore': {
        if (action === 'home') return this.go(user, 'confirm', {});
        if (action === 'okall') { await saveLore(db, user.id, confirmHypotheses(await getLore(db, user.id))); return this.go(user, 'lore', {}); }
        const mg = /^mg:(\d+)$/.exec(action);
        if (mg) { const l = await getLore(db, user.id); const m = l.leadMagnets[Number(mg[1])]; if (m) { m.confirmed = !m.confirmed; await saveLore(db, user.id, l); } return this.go(user, 'lore', {}); }
        const e = /^e:(\w+)$/.exec(action);
        if (e && (isTextKey(e[1]) || e[1] === 'projects' || e[1] === 'leadMagnets')) return this.go(user, 'lore_edit', { key: e[1] });
        return this.render(user, step, data);
      }
      case 'lore_edit': return this.go(user, 'lore', {});
      case 'scripts': return this.go(user, 'menu', {});
      case 'comp': {
        if (action === 'home') return this.go(user, 'menu', {});
        if (action === 'add') return this.go(user, 'comp_add', {});
        const m = /^([vd]):(\d+)$/.exec(action);
        if (!m) return this.render(user, step, data);
        const row = await this.deps.competitors.get(user.id, Number(m[2]));
        if (!row) return [{ text: 'Этого аккаунта уже нет в списке.' }, ...await this.go(user, 'comp', {})];
        if (m[1] === 'd') {
          await this.deps.competitors.remove(user.id, row.id);
          return [{ text: `@${row.username} удалён из вашего списка.` }, ...await this.go(user, 'comp', {})];
        }
        return this.go(user, 'comp_view', { id: row.id, sort: 'views' });
      }
      case 'comp_add': return this.go(user, 'comp', {});
      case 'comp_view': {
        if (action === 'back') return this.go(user, 'comp', {});
        const m = /^sort:(views|date)$/.exec(action);
        return m ? this.go(user, 'comp_view', { ...data, sort: m[1] }) : this.render(user, step, data);
      }
      case 'settings': {
        if (action === 'home') return this.go(user, 'menu', {});
        if (action === 'toggle') {
          await db.query('UPDATE user_settings SET daily_enabled = NOT daily_enabled WHERE user_id = $1', [user.id]);
          return this.go(user, 'settings', {});
        }
        if (action === 'time') return this.go(user, 'settings_time', {});
        if (action === 'days') return this.go(user, 'trend_days', {});
        if (action === 'redo') { await patchProfile(db, user.id, { status: 'draft' }); return this.go(user, 'niche', {}); }
        if (action === 'delete') return this.go(user, 'delete_confirm', {});
        return this.render(user, step, data);
      }
      case 'trend_days': {
        const m = /^d:(30|90|180)$/.exec(action);
        if (m) await db.query('UPDATE user_settings SET trend_days = $2 WHERE user_id = $1', [user.id, Number(m[1])]);
        return this.go(user, 'settings', {});
      }
      case 'settings_time': {
        const m = /^t:(\d{2}:\d{2})$/.exec(action);
        if (m) return this.setTime(user, m[1]);
        return this.go(user, 'settings', {});
      }
      case 'delete_confirm':
        if (action === 'yes') {
          await eraseUser(db, user.id);
          return [{ text: 'Все ваши данные удалены. Если захотите вернуться, отправьте /start.' }];
        }
        return this.go(user, 'menu', {});
      default: return this.render(user, step, data);
    }
  }

  private async onMenu(user: User, profile: Profile, action: string): Promise<Reply[]> {
    const { db } = this.deps;
    const back: Button[][] = [[b('menu', 'home', '⬅️ В меню')]];
    if (LOCKED[action]) return [{ text: LOCKED[action].text, buttons: back }];
    switch (action) {
      case 'home': return this.menu();
      case 'company': return this.go(user, 'confirm', {});
      case 'top': return [...await this.openTop(user, profile), ...this.menu()];
      case 'competitors': return this.go(user, 'comp', {});
      case 'create': return this.go(user, 'create', {});
      case 'scripts': return this.go(user, 'scripts', {});
      case 'sub': {
        const limits = await getLimits(db, user.plan, user.id);
        const [{ n }] = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM usage_ledger WHERE user_id = $1 AND action = 'site_analysis' AND created_at >= date_trunc('day', now())", [user.id]);
        return [{ text: `💳 Подписка\nТариф: ${user.plan === 'trial' ? 'пробный' : user.plan}\nОплата пока не подключена: платные тарифы появятся позже.\n\nЛимиты тарифа:\n• Анализов сайта в сутки: ${limits.site_analyses_per_day ?? '—'} (использовано сегодня: ${n})\n• Конкурентов в профиле: ${limits.competitors_max ?? '—'}\n• Сценариев в месяц: ${limits.scripts_per_month ?? '—'} (с этапа 2)\n• Разборов Reels в месяц: ${limits.reel_analyses_per_month ?? '—'} (с этапа 2)`, buttons: back }];
      }
      case 'settings': return this.go(user, 'settings', {});
      default: return this.menu();
    }
  }

  // ---------- текст ----------
  private async onText(user: User, profile: Profile, data: Record<string, any>, step: string, text: string): Promise<Reply[]> {
    const { db } = this.deps;
    switch (step) {
      case 'subniche_custom':
        if (text.length < 3) return [{ text: 'Слишком коротко. Напишите направление словами.' }];
        await patchProfile(db, user.id, { subniche: `custom:${clean(text, 60)}` });
        return this.advance(user, data, 'company');
      case 'company':
        if (text.length < 2) return [{ text: 'Название слишком короткое. Введите название компании.' }];
        await patchProfile(db, user.id, { company_name: clean(text, 120) });
        return this.advance(user, data, 'site');
      case 'site': {
        let url: string;
        try {
          url = parsePublicUrl(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`).href;
        } catch (error) {
          return [{ text: `${error instanceof FetchBlockedError ? error.message : 'Не похоже на адрес сайта.'} Пришлите ссылку вида example.ru или нажмите «Нет сайта».` }];
        }
        return this.startAnalysis(user, profile, 'site', data, url);
      }
      case 'site_failed': return this.render(user, step, data);
      case 'manual': {
        if (text.length < 15) return [{ text: 'Расскажите чуть подробнее (хотя бы одно-два предложения).' }];
        const k = profile.knowledge;
        const sub = profile.subniche ?? '';
        const knowledge: Knowledge = {
          ...k,
          facts: [...k.facts.filter(f => f.source !== 'user'), { category: 'positioning', text: clean(text, 600), source: 'user' }],
          assumptions: k.assumptions.length ? k.assumptions : nicheAssumptions(profile.niche ?? 'build', sub).map(a => ({ ...a })),
        };
        await patchProfile(db, user.id, { description: clean(text, 600), knowledge });
        await refreshPreliminary(db, user.id);
        return this.advance(user, data, 'region');
      }
      case 'region':
        await patchProfile(db, user.id, { region: clean(text, 100) });
        return this.advance(user, data, 'goals');
      case 'goals':
        await patchProfile(db, user.id, { goals: clean(text, 100) });
        return this.advance(user, data, 'competitors');
      case 'competitors': {
        const limits = await getLimits(db, user.plan, user.id);
        const max = limits.competitors_max ?? 5;
        const all = [...new Set(text.split(/[\n,;]+/).map(s => clean(s, 100)).filter(s => s.length >= 2))];
        await patchProfile(db, user.id, { competitors: all.slice(0, max) });
        for (const item of all.slice(0, max)) if (parseInstagram(item)) await this.deps.competitors.addPending(user, item);
        const note = all.length > max ? [{ text: `Сохранил первых ${max}: столько позволяет ваш тариф.` }] : [];
        return [...note, ...await this.advance(user, data, 'confirm')];
      }
      case 'lore_edit': {
        const key = String(data.key);
        let lore = await getLore(db, user.id);
        if (key === 'projects') {
          const p = parseProject(text);
          if ('error' in p) return [{ text: p.error }];
          lore = { ...lore, projects: [...lore.projects.filter(x => x.id !== p.id), p].slice(-8) };
        } else if (key === 'leadMagnets') {
          const m = parseMagnet(text);
          if ('error' in m) return [{ text: m.error ?? 'Ошибка формата.' }];
          lore = { ...lore, leadMagnets: [...lore.leadMagnets.filter(x => x.codeWord !== m.codeWord), { name: m.name, description: m.description, codeWord: m.codeWord, confirmed: false }].slice(-8),
            codeWords: [...lore.codeWords.filter(x => x.word !== m.codeWord), { word: m.codeWord, action: m.name }].slice(-12) };
        } else if (isTextKey(key)) lore = setTextField(lore, key, text);
        await saveLore(db, user.id, lore);
        return [{ text: key === 'leadMagnets' ? 'Сохранено. Пока вы не подтвердите, что материал существует, он не будет упоминаться в роликах.' : 'Сохранено.' }, ...await this.go(user, 'lore', {})];
      }
      case 'idea': {
        const req: GenRequest = { kind: 'idea', idea: text };
        const res = await this.deps.scripts.generate(user, req);
        if (res.kind === 'input') return [{ text: res.message }];
        return this.afterGen(user, req, res);
      }
      case 'manual_text': {
        const req: GenRequest = { kind: 'manual', text, level: data.level === 'transcript' ? 'transcript' : 'description' };
        const res = await this.deps.scripts.generate(user, req);
        if (res.kind === 'input') return [{ text: res.message }];
        return this.afterGen(user, req, res);
      }
      case 'qa': {
        const req = data.req as GenRequest;
        if (!req) return this.go(user, 'menu', {});
        await setDialog(db, user.id, 'menu', {});
        return this.scriptResult(await this.deps.scripts.generate(user, { ...req, extra: [req.extra, text].filter(Boolean).join('\n'), skipQuestions: true }));
      }
      case 'rv_comment': {
        const id = Number(data.scriptId);
        const ok = await this.deps.scripts.review(user.id, id, { comment: text });
        await setDialog(db, user.id, 'menu', {});
        return [{ text: ok ? 'Комментарий сохранён.' : 'Сценарий не найден.', buttons: ok ? this.reviewButtons(id) : undefined }];
      }
      case 'rv_edit': {
        const id = Number(data.scriptId);
        const saved = await this.deps.scripts.saveEdit(user.id, id, text);
        await setDialog(db, user.id, 'menu', {});
        if (!saved) return [{ text: 'Текст слишком короткий или сценарий не найден.' }];
        return [{ text: `Ваш вариант сохранён как версия ${saved.version}. Исходная версия не изменена.`, buttons: this.reviewButtons(id) }];
      }
      case 'comp_add': {
        const res = await this.deps.competitors.add(user, text);
        if (!res.ok) return [{ text: res.message }];
        return [...(res.note ? [{ text: res.note }] : [{ text: `@${res.row.username} добавлен.` }]), ...await this.go(user, 'comp', {})];
      }
      case 'settings_time': {
        const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
        if (!m) return [{ text: 'Не понял время. Напишите, например, 09:00.' }];
        return this.setTime(user, `${m[1].padStart(2, '0')}:${m[2]}`);
      }
      case 'analyzing': return this.analysisStatus(user, { step, data });
      default: return [{ text: 'Выберите вариант кнопкой под сообщением.' }, ...await this.render(user, step, data)];
    }
  }

  // ---------- тренды, конкуренты, настройки ----------
  private async openTop(user: User, profile: Profile): Promise<Reply[]> {
    if (!this.deps.digest.trends.available().ok) return [{ text: 'Топ-10 Reels пока недоступен: источник трендов не подключён. Остальные разделы работают.' }];
    if (await this.deps.digest.hasToday(user.id)) return this.deps.digest.current(user.id, profile, 'manual');
    try {
      const id = await reserve(this.deps.db, { userId: user.id, action: 'top_reels_view', provider: 'trendsee', estimateMicro: 0, globalDailyCapMicro: this.deps.globalDailyCapMicro });
      await settle(this.deps.db, id, 0);
    } catch (error) {
      if (error instanceof LimitError) return [{ text: error.userMessage }];
      throw error;
    }
    return this.deps.digest.current(user.id, profile, 'manual');
  }

  private async compList(user: User): Promise<Reply[]> {
    const rows = await this.deps.competitors.list(user.id);
    const max = (await getLimits(this.deps.db, user.plan, user.id)).competitors_max ?? 5;
    const lines = rows.length ? rows.map(r => `• @${r.username}${r.note ? ` — ${r.note}` : ''}`).join('\n') : 'Список пока пуст.';
    return [{ text: `👥 Мои конкуренты (${rows.length} из ${max})\n${lines}\n\nОткройте аккаунт, чтобы увидеть его самые успешные публикации.`, buttons: [
      ...rows.map(r => [b('comp', `v:${r.id}`, `📊 @${r.username}`), b('comp', `d:${r.id}`, '🗑 Убрать')]),
      ...(rows.length < max ? [[b('comp', 'add', '➕ Добавить аккаунт')]] : []),
      [b('comp', 'home', '⬅️ В меню')],
    ] }];
  }

  private async compView(user: User, profile: Profile, data: Record<string, any>): Promise<Reply[]> {
    const row = await this.deps.competitors.get(user.id, Number(data.id));
    if (!row) return this.go(user, 'comp', {});
    const sort: 'views' | 'date' = data.sort === 'date' ? 'date' : 'views';
    const res = await this.deps.competitors.top(user, profile, row, sort);
    return [...res.replies, { text: 'Выберите действие:', buttons: [[b('comp_view', 'sort:views', `${sort === 'views' ? '✓ ' : ''}По просмотрам`), b('comp_view', 'sort:date', `${sort === 'date' ? '✓ ' : ''}По дате`)], [b('comp_view', 'back', '⬅️ К списку')]] }];
  }

  private async settingsScreen(user: User): Promise<Reply[]> {
    const [s] = await this.deps.db.query<{ daily_enabled: boolean; daily_time: string }>('SELECT daily_enabled, daily_time FROM user_settings WHERE user_id = $1', [user.id]);
    const on = s?.daily_enabled ?? true;
    return [{ text: `⚙️ Настройки\nЕжедневная подборка: ${on ? `включена, ${s?.daily_time ?? '09:00'} по Москве` : 'выключена'}`, buttons: [
      [b('settings', 'toggle', on ? '🔕 Выключить рассылку' : '🔔 Включить рассылку')], [b('settings', 'time', '🕘 Изменить время')],
      [b('settings', 'days', `📅 Период трендов: ${await this.deps.digest.daysFor(user.id)} дн.`)],
      [b('settings', 'redo', '🔁 Пройти онбординг заново')], [b('settings', 'delete', '🗑 Удалить мои данные')], [b('settings', 'home', '⬅️ В меню')],
    ] }];
  }

  private async setTime(user: User, hm: string): Promise<Reply[]> {
    const { db } = this.deps;
    await db.query('UPDATE user_settings SET daily_time = $2, daily_enabled = true WHERE user_id = $1', [user.id, hm]);
    const today = moscow((this.deps.now ?? Date.now)());
    // Если новое время уже прошло, сегодняшнюю подборку не шлём «задним числом».
    if (hm <= today.hm) await db.query("INSERT INTO digest_deliveries (user_id, local_date, kind, status) VALUES ($1,$2,'daily','skipped') ON CONFLICT DO NOTHING", [user.id, today.date]);
    return [{ text: `Готово: подборка будет приходить в ${hm} по Москве.` }, ...await this.go(user, 'settings', {})];
  }

  private async onReel(user: User, action: string): Promise<Reply[]> {
    const m = /^mk:(\d+)$/.exec(action);
    if (!m) return [{ text: 'Кнопка недействительна.' }];
    const { db, digest, scripts } = this.deps;
    const id = Number(m[1]);
    const [post] = await db.query<{ shown: boolean; competitor: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM digest_items d WHERE d.user_id = $1 AND d.post_id = p.id) AS shown,
              EXISTS (SELECT 1 FROM competitors c WHERE c.user_id = $1 AND c.username = p.account) AS competitor
       FROM trend_posts p WHERE p.id = $2`, [user.id, id]);
    if (!post || !(post.shown || post.competitor)) return [{ text: 'Этот ролик недоступен для вашего профиля.' }];
    const profile = await getProfile(db, user.id);
    const [full] = await digest.trends.postsByIds([id]);
    const kind = post.competitor && !post.shown ? 'competitor' : 'trend';
    await db.query(`INSERT INTO script_requests (user_id, post_id, source, context) VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT (user_id, post_id) DO NOTHING`,
      [user.id, id, kind, JSON.stringify({ company: profile.company_name, niche: profile.niche, subniche: profile.subniche, goals: profile.goals, post: full })]);
    const req: GenRequest = { kind, postId: id };
    return this.afterGen(user, req, await scripts.generate(user, req), false);
  }

  /** Результат генерации: при нехватке фактов — вопросы (шаг 'qa'), иначе готовый сценарий. */
  private async afterGen(user: User, req: GenRequest, res: GenResult, resetStep = true): Promise<Reply[]> {
    if (res.kind === 'needs_info') { await setDialog(this.deps.db, user.id, 'qa', { req, questions: res.questions }); return this.qaReply(res.questions); }
    if (resetStep) await setDialog(this.deps.db, user.id, 'menu', {});
    return this.scriptResult(res);
  }
  private qaReply(questions: string[]): Reply[] {
    return [{ text: `Чтобы не выдумывать факты, уточню до трёх деталей:\n${questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}\n\nОтветьте одним сообщением. Или продолжите без ответов: получится черновик с пометками «[укажите …]».`, buttons: [[b('qa', 'skip', 'Продолжить без ответов')], [b('qa', 'cancel', 'Отмена')]] }];
  }
  private reviewButtons(id: number): Button[][] {
    return [[1, 2, 3, 4, 5].map(n => ({ text: `${n}⭐`, data: `scr|rr:${id}:${n}` })), [{ text: '💬 Комментарий', data: `scr|rc:${id}` }, { text: '✏️ Моя версия', data: `scr|re:${id}` }],
      [{ text: '👍👎 Удачные/неудачные части', data: `scr|pt:${id}` }, { text: '↔️ Сравнить версии', data: `scr|cmp:${id}` }], [{ text: '⬅️ К сценарию', data: `scr|open:${id}` }]];
  }

  /** Расширенный AI-поиск: платная операция только после показа цены, баланса, остатка бюджета и явного подтверждения. */
  private async onAi(user: User, action: string): Promise<Reply[]> {
    const { digest } = this.deps; const trends = digest.trends;
    const profile = await getProfile(this.deps.db, user.id);
    const query = aiQueryFor(profile);
    if (action === 'no') return [{ text: 'Хорошо, AI-поиск не запускаю. Ничего не списано.' }];
    if (action === 'ask') {
      const p = await trends.aiPreview(user, query);
      if (!p.ok) return [{ text: `🔎 Расширенный AI-поиск сейчас недоступен: ${p.message}${p.remaining ? `\nОстаток бюджета: сегодня ${p.remaining.day} из ${trends.cfg.dailyCreditsCap}, месяц ${p.remaining.month} из ${trends.cfg.monthlyCreditsCap} кредитов.` : ''}` }];
      const cost = p.reuse === 'none' ? `Стоимость: ${p.quote} кредитов ≈ ${p.rub.toFixed(2)} ₽ (1 кредит = ${trends.cfg.creditRub.toFixed(2)} ₽).` : p.reuse === 'ready' ? 'Готовый результат такого же поиска за сегодня уже есть — бесплатно.' : 'Такой поиск уже выполняется — результат придёт и вам, бесплатно.';
      return [{ text: `🔎 Расширенный AI-поиск\nЗапрос: «${p.query}»\n${cost}\nБаланс у поставщика: ${p.balance} кредитов. Остаток бюджета: сегодня ${p.remaining.day} из ${trends.cfg.dailyCreditsCap}, месяц ${p.remaining.month} из ${trends.cfg.monthlyCreditsCap}.\nСегодня AI-поисков: ${p.usedToday} из ${p.userLimit}.\nПоиск асинхронный: обычно занимает несколько минут, результат придёт сообщением. Подходящие ролики показываются только после фильтра по теме вашей компании.`,
        buttons: [[b('ai', 'go', p.reuse === 'none' ? '✅ Подтвердить и запустить' : '✅ Получить результат')], [b('ai', 'no', 'Отмена')]] }];
    }
    if (action === 'go') {
      const r = await trends.startAiSearch(user, query);
      if (r.kind === 'unavailable') return [{ text: `AI-поиск не запущен: ${r.message}` }];
      if (r.kind === 'ready') { await trends.markAiNotified(r.searchId, user.id); return digest.renderAi(user.id, profile, r.postIds ?? []); }
      return [{ text: r.kind === 'attached' ? '🔎 Такой AI-поиск уже идёт. Пришлю результат сообщением, когда он завершится.' : '🔎 AI-поиск запущен. Результат придёт сообщением (обычно через несколько минут).' }];
    }
    return [{ text: 'Кнопка недействительна.' }];
  }

  private scriptResult(res: GenResult): Reply[] {
    if (res.kind === 'needs_info') return this.qaReply(res.questions);
    if (res.kind !== 'ok') return [{ text: res.message, buttons: res.kind === 'limit' ? [[b('menu', 'home', '🏠 В меню')]] : undefined }];
    return fullReplies(res.doc, res.scriptId, { synthetic: res.synthetic, version: res.version, free: res.free, reused: res.reused });
  }

  private async onScript(user: User, action: string): Promise<Reply[]> {
    const m = /^(\w+):(\d+)(?::([\w-]+))?$/.exec(action);
    if (!m) return [{ text: 'Кнопка недействительна.' }];
    const [, act, idS, arg] = m; const id = Number(idS);
    const { scripts } = this.deps;
    const cur = await scripts.get(user.id, id);
    if (!cur) return [{ text: 'Сценарий не найден.' }];
    const o = { synthetic: cur.synthetic, version: cur.version };
    const back = (r: GenResult, only?: 'hook' | 'body'): Reply[] => {
      if (r.kind !== 'ok') return this.scriptResult(r);
      const ov = { synthetic: r.synthetic, version: r.version };
      if (only === 'hook') return [{ text: `🎣 Новый хук (версия ${r.version}); остальной текст не менялся:\n${r.doc.hook}`, buttons: actionButtons(id) }];
      if (only === 'body') return [{ text: overview(r.doc, ov) }, { text: scriptBody(r.doc) }, { text: tips(r.doc), buttons: actionButtons(id) }];
      return fullReplies(r.doc, r.scriptId, ov);
    };
    switch (act) {
      case 'open': return fullReplies(cur.doc, id, o);
      case 'rv': { const r = await scripts.getReview(user.id, id); return [{ text: `🧪 Отзыв по версии ${cur.version}${r?.rating ? ` · оценка: ${r.rating}⭐` : ''}${r?.comment ? '\nКомментарий сохранён.' : ''}\nЭти оценки сохраняются вместе с моделью, версией промпта и формулой; автоматического обучения на них нет.`, buttons: this.reviewButtons(id) }]; }
      case 'rr': { const ok = arg ? await scripts.review(user.id, id, { rating: Number(arg) }) : false; return [{ text: ok ? `Оценка ${arg}⭐ сохранена.` : 'Не удалось сохранить оценку.', buttons: this.reviewButtons(id) }]; }
      case 'rc': return this.go(user, 'rv_comment', { scriptId: id });
      case 're': return this.go(user, 'rv_edit', { scriptId: id });
      case 'pt': case 'pg': case 'pb': {
        if (act !== 'pt' && arg) await scripts.review(user.id, id, { toggle: { part: arg, mark: act === 'pg' ? 'good' : 'bad' } });
        const r = await scripts.getReview(user.id, id);
        const rows = ScriptService.parts(cur.doc).map(p => [{ text: `${r?.good.includes(p.key) ? '✅ ' : ''}👍 ${p.title}`, data: `scr|pg:${id}:${p.key}` }, { text: `${r?.bad.includes(p.key) ? '❌ ' : ''}👎`, data: `scr|pb:${id}:${p.key}` }]);
        return [{ text: 'Отметьте удачные (👍) и неудачные (👎) части. Повторное нажатие снимает отметку.', buttons: [...rows, [{ text: '⬅️ Назад', data: `scr|rv:${id}` }]] }];
      }
      case 'cmp': {
        const c = await scripts.compare(user.id, id);
        if (!c) return [{ text: 'Сначала сохраните свой вариант («✏️ Моя версия»).', buttons: this.reviewButtons(id) }];
        const list = (t: string[]) => t.length ? t.slice(0, 6).map(x => `• ${x}`).join('\n') : '—';
        return [{ text: `↔️ Версия ${c.from} → версия ${c.to}\nСлов: ${c.wordsFrom} → ${c.wordsTo}; без изменений предложений: ${c.same}\n\nУбрано:\n${list(c.removed)}\n\nДобавлено:\n${list(c.added)}`.slice(0, 3900), buttons: this.reviewButtons(id) }];
      }
      case 'menu': return this.go(user, 'menu', {});
      case 'copy': return [{ text: teleprompter(cur.doc) }, { text: 'Текст выше — сплошной, для телесуфлёра. Нажмите и удерживайте его, чтобы скопировать.', buttons: actionButtons(id) }];
      case 'pub': return [{ text: publication(cur.doc), buttons: actionButtons(id) }];
      case 'save': await scripts.setSaved(user.id, id, true); return [{ text: '💾 Сохранено в разделе «Мои сценарии».', buttons: actionButtons(id) }];
      case 'rate': return [{ text: 'Как вам сценарий?', buttons: [...Object.entries(RATING_REASONS).map(([k, v]) => [{ text: v, data: `scr|rt:${id}:${k}` }]), [{ text: '⬅️ Назад', data: `scr|open:${id}` }]] }];
      case 'rt': {
        const ok = arg ? await scripts.rate(user.id, id, arg) : false;
        return [{ text: ok ? 'Спасибо, оценка сохранена. Она помогает улучшать формулы; автоматического обучения и платного анализа оценок нет.' : 'Не удалось сохранить оценку.', buttons: actionButtons(id) }];
      }
      case 'vers': {
        const v = await scripts.versions(user.id, id);
        return [{ text: `🕘 Версии сценария (текущая — ${cur.version}). Старые версии не удаляются.`, buttons: [...v.map(x => [{ text: `${x.n === cur.version ? '✓ ' : ''}№${x.n} · ${({ generate: 'первая', variant: 'другой вариант', hook: 'новый хук', simpler: 'проще', selling: 'продающий', duration: 'длительность' } as Record<string, string>)[x.kind] ?? x.kind}`, data: `scr|rs:${id}:${x.n}` }]), [{ text: '⬅️ Назад', data: `scr|open:${id}` }]] }];
      }
      case 'rs': { if (arg && await scripts.restore(user.id, id, Number(arg))) { const s = await scripts.get(user.id, id); if (s) return fullReplies(s.doc, id, { synthetic: s.synthetic, version: s.version }); } return [{ text: 'Версия не найдена.' }]; }
      case 'dur': return [{ text: 'Какая длительность?', buttons: [Object.keys(DURATIONS).map(k => ({ text: `${k.replace('-', '–')} с`, data: `scr|dr:${id}:${k}` })), [{ text: '⬅️ Назад', data: `scr|open:${id}` }]] }];
      case 'dr': return arg && arg in DURATIONS ? back(await scripts.refine(user, id, { kind: 'duration', duration: arg as DurationKey })) : [{ text: 'Кнопка недействительна.' }];
      case 'hook': return back(await scripts.refine(user, id, { kind: 'hook' }), 'hook');
      case 'simp': return back(await scripts.refine(user, id, { kind: 'simpler' } as RefineArg), 'body');
      case 'sell': return back(await scripts.refine(user, id, { kind: 'selling' } as RefineArg), 'body');
      case 'var': return back(await scripts.refine(user, id, { kind: 'variant' }));
      default: return [{ text: 'Кнопка недействительна.' }];
    }
  }

  private async loreScreen(user: User, profile: Profile): Promise<Reply[]> {
    const lore = await getLore(this.deps.db, user.id);
    const mark = (k: LoreKey) => (k === 'projects' ? lore.projects.length : k === 'leadMagnets' ? lore.leadMagnets.length : k === 'codeWords' ? lore.codeWords.length : (lore.fields[k]?.length ?? 0)) ? (isTextKey(k) && lore.fields[k]!.some(i => i.status === 'hypothesis') ? '💡' : '✅') : '➖';
    const keys: LoreKey[] = [...LORE_TEXT_KEYS, 'projects', 'leadMagnets'];
    const rows: Button[][] = [];
    for (let i = 0; i < keys.length; i += 2) rows.push(keys.slice(i, i + 2).map(k => b('lore', `e:${k}`, `${mark(k)} ${LORE_TITLES[k]}`)));
    const magnets = lore.leadMagnets.map((m, i) => [b('lore', `mg:${i}`, `${m.confirmed ? '✅' : '⚠️'} «${m.codeWord ?? '—'}» · ${m.name.slice(0, 28)}`)]);
    const st = loreStats(lore, profile);
    return [{ text: `🧬 Лор компании\nЗаполнено ${st.filled} из ${st.total}. ✅ подтверждено, 💡 гипотеза (проверьте), ➖ пусто.\nЛид-магниты участвуют в роликах только после вашего подтверждения, что материал существует и вы можете его отправить (⚠️ → ✅).\nНичего придумывать не нужно: пустые поля остаются пустыми.`,
      buttons: [...rows, ...magnets, ...(st.hypotheses ? [[b('lore', 'okall', '✅ Подтвердить все гипотезы')]] : []), [b('lore', 'home', '⬅️ Назад')]] }];
  }
  private loreEditPrompt(data: Record<string, any>): Reply[] {
    const k = String(data.key);
    const hint = k === 'projects' ? PROJECT_HINT : k === 'leadMagnets' ? 'Формат: кодовое слово — название — что получит человек. Например: «чеклист — Чек-лист приёмки — PDF на 2 страницы». Материал будет считаться несуществующим, пока вы не подтвердите его кнопкой.'
      : isTextKey(k) ? `${FIELD_HINT[k] ?? ''}\nНапишите текст (по строке на пункт) или «-», чтобы очистить.` : '';
    return [{ text: `${(LORE_TITLES as Record<string, string>)[k] ?? k}\n${hint}`, buttons: [[b('lore_edit', 'cancel', 'Отмена')]] }];
  }

  private async scriptsList(user: User): Promise<Reply[]> {
    const rows = await this.deps.scripts.list(user.id);
    if (!rows.length) return [{ text: '📚 Мои сценарии\nПока пусто. Создайте первый сценарий — он появится здесь.', buttons: [[b('scripts', 'home', '⬅️ В меню')]] }];
    return [{ text: '📚 Мои сценарии (сохранённые сверху, затем недавние). Расширенная история и поиск появятся позже.', buttons: [
      ...rows.map(r => [{ text: `${r.saved ? '💾 ' : ''}${r.synthetic ? '🧪 ' : ''}${(r.title ?? r.topic).slice(0, 48)}`, data: `scr|open:${r.id}` }]), [b('scripts', 'home', '⬅️ В меню')]] }];
  }

  private async settingsScript(user: User): Promise<Reply[]> {
    const s = await this.deps.scripts.getSettings(user.id);
    const mark = (on: boolean, t: string) => `${on ? '✓ ' : ''}${t}`;
    const row = <T extends string>(k: string, entries: [T, string][], cur: T | null) => entries.map(([v, t]) => b('sset', `${k}:${v}`, mark(cur === v, t)));
    return [{ text: `⚙️ Настройки сценария (необязательно)\nДлительность: ${s.duration.replace('-', '–')} с · Цель: ${s.goal ? SCRIPT_GOALS[s.goal] : 'из профиля'} · Формат: ${FORMATS[s.format]} · Стиль: ${STYLES[s.style]}`, buttons: [
      row('d', (Object.keys(DURATIONS) as DurationKey[]).map(k => [k, k.replace('-', '–')]), s.duration),
      [...row('g', [['auto', 'Из профиля']], s.goal ?? 'auto' as never)],
      row('g', (Object.entries(SCRIPT_GOALS) as [Goal, string][]).slice(0, 3), s.goal), row('g', (Object.entries(SCRIPT_GOALS) as [Goal, string][]).slice(3), s.goal),
      row('f', (Object.entries(FORMATS) as [Format, string][]).slice(0, 3), s.format), row('f', (Object.entries(FORMATS) as [Format, string][]).slice(3), s.format),
      row('s', (Object.entries(STYLES) as [Style, string][]).slice(0, 3), s.style), row('s', (Object.entries(STYLES) as [Style, string][]).slice(3), s.style),
      [b('sset', 'home', '⬅️ Назад')]] }];
  }

  // ---------- анализ сайта ----------
  private async analysisStatus(user: User, dialog: { step: string; data: Record<string, any> }): Promise<Reply[]> {
    const started = Date.parse(dialog.data.analysisStartedAt ?? '');
    const now = (this.deps.now ?? Date.now)();
    if (Number.isFinite(started) && now - started < ANALYSIS_STALE_MS) return [{ text: '⏳ Анализ сайта ещё идёт. Подождите немного.' }];
    // Прошлый анализ оборвался (перезапуск или сбой): разблокируем диалог.
    await patchProfile(this.deps.db, user.id, { site_status: 'failed', site_error: 'предыдущий анализ не завершился' });
    return this.go(user, 'site_failed', { returnTo: dialog.data.returnTo });
  }

  private async startAnalysis(user: User, profile: Profile, fromStep: string, data: Record<string, any>, url: string): Promise<Reply[]> {
    const { db, analyzer } = this.deps;
    const now = (this.deps.now ?? Date.now)();
    // Атомарно занимаем шаг: второй одновременный запрос получит отказ.
    if (!await casDialog(db, user.id, fromStep, 'analyzing', { ...data, analysisStartedAt: new Date(now).toISOString() })) {
      return [{ text: '⏳ Анализ уже выполняется.' }];
    }
    await patchProfile(db, user.id, { website: url, site_status: 'running', site_error: null });
    let ledgerId: number;
    try {
      ledgerId = await reserve(db, { userId: user.id, action: 'site_analysis', provider: analyzer.providerName, estimateMicro: analyzer.estimateMicro(), globalDailyCapMicro: this.deps.globalDailyCapMicro, meta: { url } });
    } catch (error) {
      await patchProfile(db, user.id, { site_status: 'failed', site_error: error instanceof LimitError ? error.userMessage : 'лимит' });
      if (!(error instanceof LimitError)) throw error;
      return this.go(user, 'site_failed', { ...data, noRetry: true });
    }
    try {
      const result = await analyzer.analyze({ rawUrl: url, company: profile.company_name ?? '', niche: profile.niche ?? 'build', subniche: profile.subniche ?? '' });
      await settle(db, ledgerId, result.costMicro, result.units);
      const prev = (await getProfile(db, user.id)).knowledge;
      const knowledge: Knowledge = {
        facts: [...prev.facts.filter(f => f.source === 'user'), ...result.knowledge.facts],
        assumptions: result.knowledge.assumptions,
        sources: result.knowledge.sources,
      };
      await patchProfile(db, user.id, { knowledge, site_status: 'ok', site_error: null });
      await refreshPreliminary(db, user.id);
      const summary = `Изучил страниц сайта: ${result.pagesRead}.\n\n${knowledgeText(knowledge)}\n\nВсё это можно будет проверить и исправить на экране подтверждения.`;
      const rest = !profile.description && !knowledge.facts.length
        ? await this.go(user, 'manual', data)
        : await this.advance(user, data, 'region');
      return [{ text: summary.length > 3900 ? summary.slice(0, 3890) + '…' : summary }, ...rest];
    } catch (error) {
      const cost = (error as { costMicro?: number }).costMicro ?? 0;
      await fail(db, ledgerId, cost);
      if (error instanceof SiteUnavailableError) {
        await patchProfile(db, user.id, { site_status: 'failed', site_error: error.message });
      } else {
        await logError(db, 'site.analyze', error, { userId: user.id, details: { url } });
        await patchProfile(db, user.id, { site_status: 'failed', site_error: 'внутренняя ошибка анализа' });
      }
      return this.go(user, 'site_failed', data);
    }
  }
}
