import { neutralizeInjection } from '../site/sanitize.js';
import type { Point } from './types.js';

/** Разбор идеи пользователя: строки «мотив → решение» превращаются в список решений, остальное — тема. Каждая строка очищается от инструкций отдельно. */
export function parseIdea(raw: string): { topic: string; points: Point[] } {
  const points: Point[] = []; const rest: string[] = [];
  for (const line of raw.split(/\r?\n/).map(l => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim()).filter(Boolean)) {
    const m = /^(.*?)\s*(?:→|->|=>)\s*(.+)$/.exec(line);
    if (m) {
      const motive = neutralizeInjection(m[1]).text.slice(0, 200), decision = neutralizeInjection(m[2]).text.slice(0, 250);
      if (decision.length >= 3) points.push({ motive, decision });
    } else { const t = neutralizeInjection(line).text; if (t) rest.push(t); }
  }
  return { topic: rest.join(' ').slice(0, 300), points: points.slice(0, 6) };
}
