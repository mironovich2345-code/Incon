import type { Db } from './db.js';
import type { Reply } from './bot/engine.js';

export interface PilotConfig { enabled: boolean; adminIds: Set<number>; paused: boolean }
export const parseIds = (s: string) => new Set(s.split(/[,\s]+/).map(x => Number(x)).filter(n => Number.isSafeInteger(n) && n !== 0));
export const noPilot: PilotConfig = { enabled: false, adminIds: new Set(), paused: false };

export const DENIED = 'Доступ к боту пока закрыт: идёт закрытое тестирование. Если вы участвуете, отправьте команду /id и сообщите число владельцу.';
export const PAUSED = 'Тестирование на паузе. Сообщения не обрабатываются, платные сервисы отключены. Мы сообщим, когда оно продолжится.';

export async function isAllowed(db: Db, p: PilotConfig, tgId: number): Promise<boolean> {
  if (!p.enabled) return true;
  if (p.adminIds.has(tgId)) return true;
  return (await db.query('SELECT 1 FROM pilot_users WHERE tg_id = $1', [tgId])).length > 0;
}

/** Управление списком участников. Доступно только администраторам из PILOT_ADMIN_IDS. Без обращений к платным API. */
export async function adminCommand(db: Db, adminId: number, text: string): Promise<Reply[]> {
  const [, cmd = 'help', a, ...rest] = text.trim().split(/\s+/);
  const id = Number(a);
  const validId = Number.isSafeInteger(id) && id > 0;
  switch (cmd) {
    case 'add':
      if (!validId) return [{ text: 'Формат: /pilot add <telegram_id> [заметка]' }];
      await db.query('INSERT INTO pilot_users (tg_id, added_by, note) VALUES ($1,$2,$3) ON CONFLICT (tg_id) DO UPDATE SET note = EXCLUDED.note', [id, adminId, rest.join(' ').slice(0, 100) || null]);
      return [{ text: `Участник ${id} добавлен.` }];
    case 'remove':
      if (!validId) return [{ text: 'Формат: /pilot remove <telegram_id>' }];
      return [{ text: (await db.query('DELETE FROM pilot_users WHERE tg_id = $1 RETURNING 1', [id])).length ? `Участник ${id} удалён: доступ закрыт, его данные сохранены.` : 'Такого участника нет.' }];
    case 'list': {
      const rows = await db.query<{ tg_id: number; note: string | null }>('SELECT tg_id::float8 AS tg_id, note FROM pilot_users ORDER BY added_at');
      return [{ text: rows.length ? `Участники (${rows.length}):\n${rows.map(r => `• ${r.tg_id}${r.note ? ` — ${r.note}` : ''}`).join('\n')}` : 'Список участников пуст.' }];
    }
    case 'quota': {
      const n = Number(rest[0]);
      if (!validId || !Number.isInteger(n) || n < 0 || n > 1000) return [{ text: 'Формат: /pilot quota <telegram_id> <число генераций в месяц, 0–1000>' }];
      const [u] = await db.query<{ id: number }>('SELECT id::int AS id FROM users WHERE tg_id = $1', [id]);
      if (!u) return [{ text: 'Пользователь ещё не заходил в бот.' }];
      await db.query("INSERT INTO user_limits (user_id, key, value) VALUES ($1,'scripts_per_month',$2) ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value", [u.id, n]);
      return [{ text: `Квота пользователя ${id}: ${n} генераций в месяц.` }];
    }
    case 'stats': {
      const [s] = await db.query<{ u: number; sc: number; cost: number; unconf: number }>(
        `SELECT (SELECT count(*) FROM users)::int AS u, (SELECT count(*) FROM scripts)::int AS sc,
                COALESCE((SELECT sum(cost_micro) FROM usage_ledger WHERE status = 'done'),0)::float8 AS cost,
                (SELECT count(*) FROM usage_ledger WHERE status = 'unconfirmed')::int AS unconf`);
      return [{ text: `Пользователей: ${s.u}, сценариев: ${s.sc}, расход LLM: $${(Number(s.cost) / 1e6).toFixed(4)}, неподтверждённых операций: ${s.unconf}.` }];
    }
    default:
      return [{ text: 'Команды: /pilot list · /pilot add <id> [заметка] · /pilot remove <id> · /pilot quota <id> <n> · /pilot stats' }];
  }
}
