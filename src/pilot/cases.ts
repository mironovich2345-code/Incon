import type { Db } from '../db.js';
import { DEMO_BUILD, DEMO_PROD, seedClient, seedPost, type ClientSpec } from '../demo/seed.js';
import type { GenRequest } from '../scripts/service.js';
import type { User } from '../store.js';

/** 20 тестовых заданий закрытого пилота. Компании и тексты вымышленные; «полный лор» и «минимум информации» чередуются. */
export const CLIENTS: Record<string, ClientSpec> = {
  'houses-full': { ...DEMO_BUILD, tgId: 9_700_000_001 },
  'houses-min': { tgId: 9_700_000_002, company: 'ДомМин', niche: 'build', subniche: 'houses' },
  'repair-full': { tgId: 9_700_000_003, company: 'РемонтТест', niche: 'build', subniche: 'repair', region: 'Санкт-Петербург', goals: 'Заявки и обращения',
    description: 'Ремонт квартир под ключ с договором и поэтапной приёмкой.',
    facts: { services: ['Ремонт квартир под ключ', 'Дизайн-проект'], positioning: ['Ремонт под ключ с поэтапной приёмкой'], advantages: ['Поэтапная приёмка работ'] },
    fields: { positioning: ['Ремонт под ключ с поэтапной приёмкой'], expertiseProof: ['Мы делаем ремонт квартир с 2016 года'], geography: ['Санкт-Петербург'] },
    projects: [{ id: 'r1', name: 'Квартира 54 м²', geography: 'Санкт-Петербург', facts: ['54 м²'], objection: 'Ремонт всегда выходит за смету', confirmed: true,
      solutions: [{ action: 'Фиксируем смету в договоре до начала работ', argument: 'Так видно, за что платите', number: '54 м²' }, { action: 'Принимаем каждый этап по акту', argument: 'Ошибка находится сразу, а не в конце' }, { action: 'Закупаем материалы по согласованному списку', argument: 'Нет случайных замен' }],
      result: 'Квартира 54 м² сдана по акту поэтапной приёмки' }], magnets: [{ codeWord: 'смета', name: 'образец сметы на ремонт', description: 'Образец сметы в PDF', confirmed: true }] },
  'repair-min': { tgId: 9_700_000_004, company: 'РемМин', niche: 'build', subniche: 'repair' },
  'prod-full': { ...DEMO_PROD, tgId: 9_700_000_005 },
  'prod-min': { tgId: 9_700_000_006, company: 'ЦехМин', niche: 'prod', subniche: 'furniture' },
};

export interface PilotCase { id: number; group: 'дома' | 'ремонт' | 'производство' | 'адаптация'; client: string; title: string; req?: GenRequest; post?: { kind: 'trend' | 'competitor'; caption: string; account: string } }
const POINTS_REPAIR = 'Решения для ремонта квартиры\nне люблю переделывать → принимал бы каждый этап по акту\nне хочу доплат → фиксировал бы смету до начала работ\nне доверяю на слово → просил бы список материалов заранее';
const POINTS_PROD = 'Решения для заказа металлоконструкций\nне люблю сюрпризы на площадке → просил бы сборку узлами в цехе\nне доверяю словам → требовал бы контроль швов\nне хочу ждать детали → заказывал бы комплектом';
const POINTS_BUILD = 'Решения для каркасного дома\nне люблю мёрзнуть зимой → ставил бы тёплый пол\nне хочу переплачивать за отопление → считал бы теплопотери заранее\nне доверяю на слово → принимал бы работы по этапам';

export const CASES: PilotCase[] = [
  { id: 1, group: 'дома', client: 'houses-full', title: 'Разбор проекта дома', req: { kind: 'idea', idea: 'Разобрать проект: дом 120 м² в Раменском' } },
  { id: 2, group: 'дома', client: 'houses-full', title: 'Список решений для дома', req: { kind: 'idea', idea: POINTS_BUILD } },
  { id: 3, group: 'дома', client: 'houses-min', title: 'Фундамент (минимум данных)', req: { kind: 'idea', idea: 'Хочу рассказать, почему нельзя экономить на фундаменте' } },
  { id: 4, group: 'дома', client: 'houses-min', title: 'Что входит в строительство под ключ (минимум данных)', req: { kind: 'idea', idea: 'Что входит в строительство дома под ключ' } },
  { id: 5, group: 'дома', client: 'houses-full', title: 'Проверка кровли при приёмке', req: { kind: 'idea', idea: 'Как проверить кровлю перед приёмкой работ' } },
  { id: 6, group: 'ремонт', client: 'repair-full', title: 'Разбор квартиры', req: { kind: 'idea', idea: 'Разобрать проект: квартира 54 м²' } },
  { id: 7, group: 'ремонт', client: 'repair-full', title: 'Список решений для ремонта', req: { kind: 'idea', idea: POINTS_REPAIR } },
  { id: 8, group: 'ремонт', client: 'repair-min', title: 'Скрытые расходы (минимум данных)', req: { kind: 'idea', idea: 'Скрытые расходы при ремонте квартиры' } },
  { id: 9, group: 'ремонт', client: 'repair-min', title: 'Как не переплатить за материалы (минимум данных)', req: { kind: 'idea', idea: 'Как не переплатить за материалы при ремонте' } },
  { id: 10, group: 'ремонт', client: 'repair-full', title: 'Из чего складывается цена ремонта', req: { kind: 'idea', idea: 'Сколько стоит ремонт и из чего складывается цена' } },
  { id: 11, group: 'производство', client: 'prod-full', title: 'Разбор заказа', req: { kind: 'idea', idea: 'Разобрать заказ: каркас склада 600 м²' } },
  { id: 12, group: 'производство', client: 'prod-full', title: 'Список решений для заказа', req: { kind: 'idea', idea: POINTS_PROD } },
  { id: 13, group: 'производство', client: 'prod-min', title: 'Чертёж заказчика (минимум данных)', req: { kind: 'idea', idea: 'Почему важен чертёж заказчика' } },
  { id: 14, group: 'производство', client: 'prod-min', title: 'Что скрыто за низкой ценой (минимум данных)', req: { kind: 'idea', idea: 'Что скрыто за низкой ценой изделия' } },
  { id: 15, group: 'производство', client: 'prod-full', title: 'Контроль качества швов', req: { kind: 'idea', idea: 'Как мы контролируем качество швов на изделиях' } },
  { id: 16, group: 'адаптация', client: 'houses-full', title: 'Описание ролика: сборка стены', req: { kind: 'manual', level: 'description', text: 'Строитель за один день собирает каркас стены и объясняет, почему важно проверять геометрию перед обшивкой. Показывает уровень и замер диагоналей.' } },
  { id: 17, group: 'адаптация', client: 'repair-full', title: 'Транскрипция: выравнивание стен', req: { kind: 'manual', level: 'transcript', text: 'Смотрите, здесь мастер выравнивает стену. Сначала он проверяет поверхность правилом, потом отмечает впадины. Многие пропускают этот шаг и потом удивляются, почему плитка ложится криво. Главное правило: сначала основание, потом отделка.' } },
  { id: 18, group: 'адаптация', client: 'prod-full', title: 'Описание ролика: участок резки', req: { kind: 'manual', level: 'description', text: 'В ролике показан участок резки металла: оператор объясняет, как раскрой по чертежу снижает отходы, и показывает готовые заготовки.' } },
  { id: 19, group: 'адаптация', client: 'houses-min', title: 'Ролик конкурента: ошибки при выборе подрядчика', post: { kind: 'competitor', caption: 'Три ошибки при выборе подрядчика на строительство дома', account: 'rival_builder' } },
  { id: 20, group: 'адаптация', client: 'prod-min', title: 'Тренд: путь изделия по цеху', post: { kind: 'trend', caption: 'Закулисье цеха: путь изделия от чертежа до отгрузки', account: 'example_shop' } },
];

/** Создаёт вымышленных клиентов (идемпотентно) и возвращает пользователей и подготовленные запросы. */
export async function seedCases(db: Db): Promise<{ users: Record<string, User>; requests: Map<number, GenRequest> }> {
  const users: Record<string, User> = {};
  for (const [k, spec] of Object.entries(CLIENTS)) users[k] = await seedClient(db, spec);
  const requests = new Map<number, GenRequest>();
  for (const c of CASES) {
    if (c.req) requests.set(c.id, c.req);
    else if (c.post) { const id = await seedPost(db, users[c.client].id, c.post.kind, 100 + c.id, c.post.caption, c.post.account); requests.set(c.id, { kind: c.post.kind, postId: id }); }
  }
  return { users, requests };
}
