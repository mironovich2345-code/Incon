export interface Niche { id: string; title: string; subs: { id: string; title: string }[] }
export const NICHES: Niche[] = [
  { id: 'build', title: '🏗 Строительство', subs: [
    { id: 'houses', title: 'Частные дома и коттеджи' }, { id: 'frame', title: 'Каркасные дома и бани' },
    { id: 'repair', title: 'Ремонт и отделка' }, { id: 'roof', title: 'Кровля и фасады' },
    { id: 'engineering', title: 'Инженерные системы' }, { id: 'design', title: 'Проектирование и архитектура' },
  ] },
  { id: 'prod', title: '🏭 Производство', subs: [
    { id: 'furniture', title: 'Мебель' }, { id: 'metal', title: 'Металлообработка' },
    { id: 'windows', title: 'Окна и двери' }, { id: 'concrete', title: 'Бетон и ЖБИ' },
    { id: 'wood', title: 'Деревообработка' }, { id: 'materials', title: 'Стройматериалы' },
  ] },
];
export const findNiche = (id?: string) => NICHES.find(n => n.id === id);
export const subTitle = (niche?: string, sub?: string) => findNiche(niche)?.subs.find(s => s.id === sub)?.title;

/** Предположения по нише (не из сайта) — всегда помечаются как предположения. */
export function nicheAssumptions(niche: string, sub: string): { category: 'audience' | 'topics'; text: string; basis: string }[] {
  const t = subTitle(niche, sub) ?? sub;
  const basis = `типично для ниши «${t}»`;
  return [
    { category: 'audience', text: niche === 'build' ? 'Частные заказчики и владельцы объектов, планирующие строительство или ремонт' : 'Заказчики и оптовые покупатели продукции предприятия', basis },
    { category: 'topics', text: 'Закулисье работы: как создаётся результат по этапам', basis },
    { category: 'topics', text: 'Ошибки заказчиков и как их избежать', basis },
    { category: 'topics', text: 'Сравнение материалов и решений, честные цены', basis },
  ];
}
