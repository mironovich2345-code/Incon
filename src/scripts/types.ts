import type { Lore, Project } from '../lore/types.js';
import { z } from 'zod';

export const GOALS = { reach: 'Охваты', subscribers: 'Подписчики', trust: 'Доверие', leads: 'Заявки', sales: 'Продажи' } as const;
export const FORMATS = { talking: 'Говорящая голова', demo: 'Демонстрация объекта', review: 'Обзор продукта', interview: 'Интервью', compare: 'Сравнение' } as const;
export const STYLES = { expert: 'Экспертный', casual: 'Разговорный', provocative: 'Провокационный', educational: 'Образовательный', selling: 'Продающий' } as const;
export const DURATIONS = { '15-30': [15, 30], '30-45': [30, 45], '45-60': [45, 60], '60-90': [60, 90] } as const;
export type Goal = keyof typeof GOALS;
export type Format = keyof typeof FORMATS;
export type Style = keyof typeof STYLES;
export type DurationKey = keyof typeof DURATIONS;

export interface ScriptSettings { duration: DurationKey; goal: Goal | null; format: Format; style: Style }
/** По умолчанию: 45–60 секунд, говорящая голова, разговорный экспертный стиль, цель — из профиля. */
export const DEFAULT_SETTINGS: ScriptSettings = { duration: '45-60', goal: null, format: 'talking', style: 'casual' };

export type FormulaStatus = 'preliminary' | 'draft' | 'approved' | 'archived';
export interface Beat { label: string; guide: string; say: string[] }
export interface Formula {
  id: string; version: string; title: string; status: FormulaStatus; source: string;
  mechanic: string; hookPrinciple: string; retention: string[];
  goals: Goal[]; formats: Format[]; niches: ('build' | 'prod' | '*')[];
  /** Ключевые основы слов темы (для выбора формулы). */
  triggers: string[];
  /** hook — варианты хуков (выбирается один), beats — тело, finale — варианты завершения. */
  hooks: string[]; beats: Beat[]; finale: string[];
  structure: string[]; examples: string[]; mistakes: string[]; ctaRules: string;
  /** Происхождение: producer — авторская методология; preliminary — универсальная временная; adapted/developer — адаптация разработчика. */
  origin?: 'producer' | 'preliminary' | 'adapted' | 'developer';
  /** Хронометраж и объём исходной формулы: переопределяют общие настройки длительности. */
  timing?: { sec: [number, number]; words: [number, number] };
  blocks?: { name: string; goal: string; from: number; to: number }[];
  /** Оригинальные правила формулы и отдельно — адаптация разработчика для других отраслей (не выдаётся за авторское). */
  rules?: string[]; adaptedRules?: string[];
  /** Какие данные клиента нужны, чтобы формула применялась без выдумывания: подтверждённый проект и/или список решений с мотивами. */
  requires?: ('project' | 'points')[];
  /** Способ сборки текста из данных клиента (для формул, требующих проект или список решений). */
  assembler?: 'project-breakdown' | 'decision-list';
}
export const formulaSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}$/), version: z.string().regex(/^\d+\.\d+\.\d+$/), title: z.string().min(3).max(120),
  status: z.enum(['preliminary', 'draft', 'approved', 'archived']), source: z.string().min(3).max(300),
  mechanic: z.string().min(10).max(1500), hookPrinciple: z.string().min(5).max(800), retention: z.array(z.string().max(300)).min(1).max(10),
  goals: z.array(z.enum(['reach', 'subscribers', 'trust', 'leads', 'sales'])).min(1), formats: z.array(z.enum(['talking', 'demo', 'review', 'interview', 'compare'])).min(1),
  niches: z.array(z.enum(['build', 'prod', '*'])).min(1), triggers: z.array(z.string().min(2).max(30)).max(30),
  hooks: z.array(z.string().min(5).max(300)).min(1).max(8),
  beats: z.array(z.object({ label: z.string().max(60), guide: z.string().max(400), say: z.array(z.string().min(3).max(300)).min(1).max(6) })).min(1).max(8),
  finale: z.array(z.string().min(3).max(300)).min(1).max(5),
  structure: z.array(z.string().max(200)).min(1).max(12), examples: z.array(z.string().max(400)).max(10), mistakes: z.array(z.string().max(300)).max(10), ctaRules: z.string().max(600),
  origin: z.enum(['producer', 'preliminary', 'adapted', 'developer']).optional(),
  timing: z.object({ sec: z.tuple([z.number(), z.number()]), words: z.tuple([z.number(), z.number()]) }).optional(),
  blocks: z.array(z.object({ name: z.string().max(80), goal: z.string().max(200), from: z.number(), to: z.number() })).max(12).optional(),
  rules: z.array(z.string().max(400)).max(30).optional(), adaptedRules: z.array(z.string().max(400)).max(30).optional(),
  requires: z.array(z.enum(['project', 'points'])).optional(),
  assembler: z.enum(['project-breakdown', 'decision-list']).optional(),
});

/** Уровни полноты данных об источнике. */
export type SourceLevel = 'none' | 'metadata' | 'description' | 'transcript' | 'video';
export const SOURCE_LABELS: Record<SourceLevel, string> = {
  none: 'ваша тема', metadata: 'только метаданные ролика (аккаунт, просмотры, дата) — сам ролик не просматривался',
  description: 'описание публикации — сам ролик и его структура не анализировались', transcript: 'транскрипция ролика', video: 'полный анализ видео',
};
export interface SourceMaterial {
  kind: 'trend' | 'competitor' | 'idea' | 'manual'; level: SourceLevel;
  /** Недоверенный текст источника (описание, транскрипция), уже очищенный от инструкций. */
  text: string; account?: string | null; url?: string | null; views?: number | null; postId?: number | null;
}

export interface ModelScript {
  title: string; idea: string; audience: string; hook: string;
  body: { say: string; show: string }[]; finale: { say: string; cta: string };
  filming: string[]; visuals: string[]; publication: { caption: string; hashtags: string[] }; missingFacts: string[];
}
export const modelScriptSchema = z.object({
  title: z.string().min(3).max(120), idea: z.string().min(5).max(400), audience: z.string().min(3).max(200), hook: z.string().min(5).max(300),
  body: z.array(z.object({ say: z.string().min(3).max(600), show: z.string().max(300) })).min(1).max(10),
  finale: z.object({ say: z.string().min(3).max(400), cta: z.string().min(3).max(300) }),
  filming: z.array(z.string().max(300)).max(8), visuals: z.array(z.string().max(300)).max(8),
  publication: z.object({ caption: z.string().max(1000), hashtags: z.array(z.string().max(40)).max(8) }),
  missingFacts: z.array(z.string().max(200)).max(8),
});

export interface ScriptDoc extends ModelScript {
  goal: Goal; durationKey: DurationKey; durationSec: number; words: number;
  formulaId: string; formulaVersion: string; formulaStatus: FormulaStatus; formulaTitle: string;
  source: { kind: SourceMaterial['kind']; level: SourceLevel; account?: string | null; url?: string | null; views?: number | null };
  teleprompter: string; warnings: string[];
  /** ready — технические проверки пройдены (редакторская оценка не выполнена); incomplete — есть незаполненные маркеры; needs_fixes — есть замечания автопроверки. */
  readiness: 'ready' | 'incomplete' | 'needs_fixes';
  unfilled: string[]; edited?: boolean; editedFrom?: number;
  /** Хронометраж формулы продюсера (переопределяет выбранную длительность). */
  timing?: { sec: [number, number]; words: [number, number] };
}

export interface CompanyContext {
  company: string; niche: 'build' | 'prod'; subniche: string; services: string[]; products: string[]; positioning: string[]; advantages: string[];
  audience: string; region: string | null; goalText: string | null; description: string | null;
}
export interface Point { motive: string; decision: string }
export interface GenerateInput {
  lore: Lore; project?: Project; points?: Point[];
  /** Правила методологии: оригинальные правила продюсера и адаптации разработчика хранятся и передаются раздельно. */
  rules?: { producer: string[]; adapted: string[] };
  company: CompanyContext; settings: ScriptSettings & { goal: Goal }; formula: Formula; source: SourceMaterial; topic: string;
  /** Номер варианта: для детерминированного выбора хука/формулировок в тестовом режиме. */
  variant: number; violations?: string[];
  /** Ответы клиента на уточняющие вопросы (его собственные подтверждённые сведения). */
  extra?: string;
}
export type RefineKind = 'hook' | 'simpler' | 'selling';
export interface RefineInput { lore: Lore; doc: ScriptDoc; kind: RefineKind; company: CompanyContext; formula: Formula; variant: number }
export interface ScriptProvider {
  readonly name: string; readonly model: string; readonly promptVersion: string;
  /** true для тестового провайдера: результат не является результатом реальной модели. */
  readonly synthetic: boolean;
  estimateMicro(kind: 'generate' | RefineKind): number;
  generate(input: GenerateInput): Promise<{ script: ModelScript; costMicro: number; units: number }>;
  refine(input: RefineInput): Promise<{ patch: Partial<ModelScript>; costMicro: number; units: number }>;
}
export const PROMPT_VERSION = 'rs03-p1';
