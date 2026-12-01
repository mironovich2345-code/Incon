import type { Queryable } from './db.js';

const PATTERNS: RegExp[] = [
  /\b\d{6,}:[A-Za-z0-9_-]{30,}\b/g,           // токен Telegram-бота
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,               // ключи OpenAI-подобного формата
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bpostgres(?:ql)?:\/\/[^\s"']+/gi,         // строки подключения с паролем
];
let knownSecrets: string[] = [];
export function registerSecrets(values: string[]) { knownSecrets = values.filter(v => v.length >= 8); }

export function redact(input: string): string {
  let out = input;
  for (const secret of knownSecrets) out = out.split(secret).join('[скрыто]');
  for (const pattern of PATTERNS) out = out.replace(pattern, '[скрыто]');
  return out;
}

export async function logError(db: Queryable | null, scope: string, error: unknown, extra: { userId?: number | null; details?: Record<string, unknown> } = {}) {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const message = redact(raw).slice(0, 1000);
  const details = JSON.parse(redact(JSON.stringify(extra.details ?? {}))) as Record<string, unknown>;
  console.error(JSON.stringify({ level: 'error', scope, message, userId: extra.userId ?? null, details }));
  if (!db) return;
  try {
    await db.query('INSERT INTO error_log (scope, user_id, message, details) VALUES ($1,$2,$3,$4::jsonb)',
      [scope, extra.userId ?? null, message, JSON.stringify(details)]);
  } catch (dbError) {
    console.error(JSON.stringify({ level: 'error', scope: 'log', message: redact(String(dbError)).slice(0, 300) }));
  }
}
