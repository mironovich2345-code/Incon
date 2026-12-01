import type { Db } from '../db.js';
import type { Formula } from '../scripts/types.js';

/**
 * ОБЕЗЛИЧЕННЫЕ ТЕСТОВЫЕ формулы для публичного кода и тестов. Это не методология продюсера: структура, числа и правила придуманы для проверки механики.
 * Авторские формулы хранятся в приватном хранилище (PostgreSQL) и загружаются командой `npm run admin -- methodology:load` (docs/methodology-import.md).
 */
const base = { version: '0.0.1', status: 'approved' as const, origin: 'developer' as const, source: 'Обезличенная тестовая формула (не методология продюсера)', niches: ['*'] as Formula['niches'] };

export const SAMPLE_PROJECT_BREAKDOWN: Formula = {
  ...base, id: 'sample-project-breakdown', title: 'Тест: разбор проекта', assembler: 'project-breakdown',
  mechanic: 'Берём один подтверждённый проект: возражение клиента, три решения с аргументами, итог.', hookPrinciple: 'Реплика скептика и ответ опытом.',
  retention: ['Конкретная цифра в решении'], goals: ['leads', 'trust'], formats: ['talking', 'demo'],
  triggers: ['разобрать проект', 'разбор проекта', 'разобрать заказ', 'разбор заказа', 'кейс'],
  hooks: ['{objection}'], beats: [{ label: 'Решение', guide: 'Решение с аргументом', say: ['{solution}'] }], finale: ['{result}'],
  structure: ['Заход и возражение', 'Решения', 'Итог', 'CTA'], examples: [], mistakes: ['Выдуманные цифры'], ctaRules: 'Один призыв; кодовое слово только с подтверждённым материалом.',
  timing: { sec: [45, 60], words: [100, 150] }, blocks: [{ name: 'Заход', goal: 'Остановить пролистывание', from: 0, to: 8 }, { name: 'Решения', goal: 'Показать решения', from: 8, to: 40 }, { name: 'Итог', goal: 'Результат и CTA', from: 40, to: 60 }],
  rules: ['Использовать только данные подтверждённого проекта.'], adaptedRules: [], requires: ['project'],
};
export const SAMPLE_DECISION_LIST: Formula = {
  ...base, id: 'sample-decision-list', title: 'Тест: список решений', assembler: 'decision-list',
  mechanic: 'Список из нескольких решений по схеме «мотив → решение», предоставленных клиентом.', hookPrinciple: 'Рамка списка.',
  retention: ['Бытовой мотив'], goals: ['leads', 'trust', 'subscribers', 'reach'], formats: ['talking'],
  triggers: ['решения', 'решений', 'я бы выбра', 'выбрал себе', 'выбрала себе'],
  hooks: ['{frame}'], beats: [{ label: 'Решения', guide: 'Список', say: ['{points}'] }], finale: ['{cta}'],
  structure: ['Рамка', 'Решения', 'CTA'], examples: [], mistakes: ['Выдуманные привычки'], ctaRules: 'Один призыв.',
  timing: { sec: [30, 45], words: [70, 110] }, blocks: [{ name: 'Рамка', goal: 'Задать тему', from: 0, to: 6 }, { name: 'Решения', goal: 'Мотив → решение', from: 6, to: 38 }, { name: 'CTA', goal: 'Призыв', from: 38, to: 45 }],
  rules: ['Мотивы и решения берутся только от клиента.'], adaptedRules: [], requires: ['points'],
};

/** Общие правила письма разработчика (не авторские). */
export const DEVELOPER_RULES: { id: string; text: string }[] = [
  { id: 'short-phrases', text: 'Короткие разговорные фразы, как в живой речи.' },
  { id: 'confirmed-numbers', text: 'Цифры — только подтверждённые данные клиента.' },
  { id: 'terms-to-life', text: 'Профессиональный термин — сразу в бытовое последствие.' },
  { id: 'no-officialese', text: 'Без канцелярита и штампов.' },
  { id: 'one-cta', text: 'Один понятный призыв; материал в призыве — только подтверждённый клиентом.' },
];
export const ADAPTED_RULES: { id: string; derivedFrom: string; text: string }[] = [
  { id: 'adapt-geo-optional', derivedFrom: 'developer', text: 'Географический заход — правило конкретного клиента; без привязки к городу используется отраслевой заход.' },
  { id: 'adapt-no-foreign-lore', derivedFrom: 'developer', text: 'Опыт, проекты, личные предпочтения, красные линии и лид-магниты относятся только к профилю своего клиента.' },
  { id: 'adapt-no-unconfirmed-offers', derivedFrom: 'developer', text: 'Не обещать отправку материалов или услуг, существование которых клиент не подтвердил.' },
  { id: 'adapt-safety', derivedFrom: 'developer', text: 'Строительные и производственные советы не должны быть опасными: газ, электрика, несущие конструкции — только через специалиста и согласование.' },
  { id: 'adapt-prod-process', derivedFrom: 'developer', text: 'Для производства «проект» — заказ, изделие или участок процесса с подтверждёнными цифрами.' },
];

export async function seedSampleFormulas(db: Db) {
  for (const f of [SAMPLE_PROJECT_BREAKDOWN, SAMPLE_DECISION_LIST])
    await db.query('INSERT INTO script_formulas (id, version, status, source, data) VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT (id, version) DO NOTHING', [f.id, f.version, f.status, f.source, JSON.stringify(f)]);
}
