export const CATEGORIES = ['services', 'products', 'positioning', 'advantages', 'audience', 'topics'] as const;
export type Category = (typeof CATEGORIES)[number];
export const CATEGORY_TITLES: Record<Category, string> = {
  services: 'Услуги', products: 'Продукция', positioning: 'Позиционирование',
  advantages: 'Преимущества', audience: 'Предполагаемая аудитория', topics: 'Темы контента',
};

/** Подтверждённое сведение: есть источник (URL страницы или "user"). */
export interface Fact { category: Category; text: string; source: string }
/** Предположение ИИ: источника нет, указано основание. */
export interface Assumption { category: Category; text: string; basis: string }
export interface Knowledge {
  facts: Fact[];
  assumptions: Assumption[];
  sources: { url: string; fetchedAt: string }[];
}
export const emptyKnowledge = (): Knowledge => ({ facts: [], assumptions: [], sources: [] });

export interface PageData {
  url: string; title: string; description: string;
  headings: string[]; items: string[]; text: string;
}
export interface RawItem {
  category: Category; text: string; claim: 'fact' | 'assumption';
  evidenceUrl?: string; quote?: string; basis?: string;
}
export interface LlmProvider {
  readonly name: string;
  /** Верхняя оценка стоимости вызова в микро-USD (для резервирования бюджета). */
  estimateMicro(pages: PageData[]): number;
  analyzeSite(input: { company: string; niche: string; subniche: string; pages: PageData[] }):
    Promise<{ items: RawItem[]; costMicro: number; units: number }>;
}
