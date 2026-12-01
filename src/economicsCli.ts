import { table } from './economics.js';
const rub = Number(process.env.TRENDSEE_CREDIT_RUB);
console.log(table(undefined, Number.isFinite(rub) && rub > 0 ? rub : undefined));
