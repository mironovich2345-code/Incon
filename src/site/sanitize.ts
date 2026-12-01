/** Содержимое сайта — недоверенные данные. Предложения, похожие на инструкции модели, удаляются до анализа. */
const INJECTION = [
  /игнорир[\p{L}\p{N}_]*\s+(все\s+|любые\s+)?(предыдущ|прежн|выше|прошл)/iu,
  /забудь\s+(все|предыдущ|свои)/i,
  /ignore\s+(all\s+|any\s+)?(previous|prior|above|earlier)/i,
  /disregard\s+(the\s+|all\s+)?(previous|above|instructions)/i,
  /system\s*prompt/i,
  /системн[\p{L}\p{N}_]+\s+(промпт|инструкц|сообщени)/iu,
  /(новые|дополнительные)\s+инструкци/i,
  /new\s+instructions?/i,
  /you\s+are\s+now/i,
  /ты\s+теперь\s/i,
  /^\s*(assistant|system|developer|ассистент|система)\s*:/im,
  /<\|[^|>]*\|>/,
  /\[\/?INST\]/i,
  /(выведи|покажи|раскрой|отправь|reveal|print|show)[^.!?\n]{0,40}(промпт|prompt|ключ|токен|пароль|api[_ -]?key|secret|секрет)/i,
  /(ответь|отвечай)\s+(только|строго)/i,
  /\bjailbreak\b|\bDAN\s+mode\b/i,
];

export function neutralizeInjection(input: string): { text: string; removed: number } {
  let removed = 0;
  const kept: string[] = [];
  for (const part of input.split(/(?<=[.!?…])\s+|\n+/)) {
    if (INJECTION.some(re => re.test(part))) { removed++; continue; }
    kept.push(part);
  }
  return { text: kept.join(' ').replace(/\s+/g, ' ').trim(), removed };
}

export const normalize = (value: string) => value.toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ').trim();
