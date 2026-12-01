import { defaultFullCost, fullCostTable, scriptCostUsd, table } from './economics.js';

const rub = Number(process.env.TRENDSEE_CREDIT_RUB);
const hasRub = Number.isFinite(rub) && rub > 0;
console.log('Тренды (кредиты Public API Trendsee):');
console.log(table(undefined, hasRub ? rub : undefined));
console.log(`\nПолная себестоимость на подписчика в месяц. Параметры (НЕ подтверждены, примерные): ${JSON.stringify({ ...defaultFullCost, ...(hasRub ? { creditRub: rub } : {}) })}`);
console.log(`Одна генерация сценария: ≈$${scriptCostUsd(defaultFullCost).toFixed(5)}.`);
console.log(fullCostTable(undefined, hasRub ? { creditRub: rub } : {}));
