import { Bot, InlineKeyboard, webhookCallback } from 'grammy';
import type { BotEngine, Reply } from './bot/engine.js';
import { logError } from './log.js';
import type { Db } from './db.js';

async function send(ctx: { reply: (text: string, other?: any) => Promise<unknown> }, replies: Reply[]) {
  for (const r of replies) {
    let markup: InlineKeyboard | undefined;
    if (r.buttons?.length) {
      markup = new InlineKeyboard();
      for (const row of r.buttons) { for (const btn of row) markup.text(btn.text, btn.data); markup.row(); }
    }
    // Без parse_mode: текст может содержать фрагменты сайта пользователя.
    await ctx.reply(r.text, markup ? { reply_markup: markup } : undefined);
  }
}

/** Отправка ответов движка в чат по chat_id (используется планировщиком). */
export async function sendReplies(bot: Bot, chatId: number, replies: Reply[]) {
  await send({ reply: (text, other) => bot.api.sendMessage(chatId, text, other) }, replies);
}

export function createBot(token: string, engine: BotEngine, db: Db) {
  const bot = new Bot(token);
  const base = (ctx: { update: { update_id: number }; from?: { id: number; username?: string; first_name?: string }; chat?: { id: number } }) =>
    ctx.from && ctx.chat ? { updateId: ctx.update.update_id, tgUserId: ctx.from.id, chatId: ctx.chat.id, username: ctx.from.username, firstName: ctx.from.first_name } : null;

  bot.on('callback_query:data', async ctx => {
    await ctx.answerCallbackQuery().catch(() => undefined);
    void ctx.replyWithChatAction('typing').catch(() => undefined);
    const chatId = ctx.callbackQuery.message?.chat.id ?? ctx.from.id;
    const info = base({ update: ctx.update, from: ctx.from, chat: { id: chatId } });
    if (info) await send(ctx, await engine.handle({ ...info, callback: ctx.callbackQuery.data }));
  });
  bot.on('message:text', async ctx => {
    void ctx.replyWithChatAction('typing').catch(() => undefined);
    const info = base(ctx);
    if (info) await send(ctx, await engine.handle({ ...info, text: ctx.message.text }));
  });
  bot.on('message', async ctx => {
    const info = base(ctx);
    if (info) await send(ctx, await engine.handle({ ...info, text: '' }));
  });
  bot.catch(error => { void logError(db, 'telegram', error.error, { details: { updateId: error.ctx.update.update_id } }); });
  return bot;
}
export { webhookCallback };
