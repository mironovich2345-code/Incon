/**
 * Загрузчик публичных страниц. Логика защиты от SSRF и DNS rebinding адаптирована из Leadmen (lib/site.ts):
 * проверка всех адресов DNS, закрепление проверенного адреса при соединении, лимит размера, запрет нестандартных портов.
 */
import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import ipaddr from 'ipaddr.js';

export class FetchBlockedError extends Error {
  constructor(message: string, readonly code: 'bad_url' | 'private_address' | 'redirect' | 'too_large' | 'content_type' | 'dns' | 'http' | 'timeout' | 'network') {
    super(message);
    this.name = 'FetchBlockedError';
  }
}

export function isPublicAddress(address: string): boolean {
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try { parsed = ipaddr.process(address); } catch { return false; }
  if (parsed.range() !== 'unicast') return false;
  if (parsed.kind() === 'ipv6') return (parsed as ipaddr.IPv6).match(ipaddr.IPv6.parse('2000::'), 3);
  return true;
}

const BLOCKED_SUFFIX = /(^|\.)(localhost|local|internal|intranet|lan|home|corp|localdomain)$/i;

export function parsePublicUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new FetchBlockedError('Некорректный адрес.', 'bad_url'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchBlockedError('Допустимы только http и https.', 'bad_url');
  if (url.username || url.password) throw new FetchBlockedError('Адрес с логином и паролем не поддерживается.', 'bad_url');
  if (url.port) throw new FetchBlockedError('Нестандартные порты не поддерживаются.', 'bad_url');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_SUFFIX.test(host)) throw new FetchBlockedError('Недопустимый адрес сайта.', 'private_address');
  if (ipaddr.isValid(host)) {
    if (!isPublicAddress(host)) throw new FetchBlockedError('Закрытый адрес сайта.', 'private_address');
  } else if (!host.includes('.')) {
    throw new FetchBlockedError('Укажите полный адрес сайта, например example.ru.', 'bad_url');
  }
  return url;
}

export interface RawResponse {
  status: number;
  headers: Record<string, string | undefined>;
  body: AsyncIterable<Uint8Array>;
  destroy(): void;
}
export interface FetchDeps {
  resolve(host: string): Promise<{ address: string; family: number }[]>;
  request(url: URL, pinned: { address: string; family: number }, timeoutMs: number): Promise<RawResponse>;
}

export const defaultDeps: FetchDeps = {
  resolve: host => lookup(host, { all: true }),
  request: (url, pinned, timeoutMs) => new Promise<RawResponse>((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = send(url, {
      agent: false, timeout: timeoutMs,
      headers: { 'User-Agent': 'RS01ContentBot/1.0', Accept: 'text/html,text/plain;q=0.9', 'Accept-Encoding': 'identity' },
      // Соединяемся только с адресом, который уже проверен (защита от DNS rebinding).
      lookup: (_host, options, callback) => {
        if ((options as { all?: boolean }).all) (callback as any)(null, [pinned]);
        else (callback as any)(null, pinned.address, pinned.family);
      },
    }, res => {
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(res.headers)) headers[k] = Array.isArray(v) ? v[0] : v;
      resolve({ status: res.statusCode ?? 0, headers, body: res, destroy: () => res.destroy() });
    });
    req.once('timeout', () => req.destroy(new Error('timeout')));
    req.once('error', reject);
    req.end();
  }),
};

export interface FetchResult { url: string; status: number; contentType: string; body: string }

export class SafeFetcher {
  private readonly deps: FetchDeps;
  private readonly maxBytes: number;
  private readonly timeoutMs: number;
  private readonly maxRedirects: number;
  constructor(opts: { deps?: FetchDeps; maxBytes?: number; timeoutMs?: number; maxRedirects?: number } = {}) {
    this.deps = opts.deps ?? defaultDeps;
    this.maxBytes = opts.maxBytes ?? 1_000_000;
    this.timeoutMs = opts.timeoutMs ?? 8000;
    this.maxRedirects = opts.maxRedirects ?? 3;
  }

  async get(raw: string): Promise<FetchResult> {
    let url = parsePublicUrl(raw);
    for (let hop = 0; ; hop++) {
      const response = await this.once(url);
      if (response.status >= 300 && response.status < 400 && response.headers.location) {
        response.destroy();
        if (hop >= this.maxRedirects) throw new FetchBlockedError('Слишком много перенаправлений.', 'redirect');
        let next: URL;
        try { next = parsePublicUrl(new URL(response.headers.location, url).href); } catch (e) {
          throw e instanceof FetchBlockedError ? e : new FetchBlockedError('Некорректное перенаправление.', 'redirect');
        }
        const base = (u: URL) => u.hostname.replace(/^www\./i, '').toLowerCase();
        if (base(next) !== base(url) || (url.protocol === 'https:' && next.protocol === 'http:')) {
          throw new FetchBlockedError('Перенаправление на другой сайт не разрешено.', 'redirect');
        }
        url = next;
        continue;
      }
      if (response.status < 200 || response.status >= 300) {
        response.destroy();
        throw new FetchBlockedError(`Сайт ответил HTTP ${response.status}.`, 'http');
      }
      const contentType = (response.headers['content-type'] ?? '').toLowerCase();
      if (!/^(text\/(html|plain)|application\/xhtml\+xml)/.test(contentType)) {
        response.destroy();
        throw new FetchBlockedError('Страница не в текстовом формате.', 'content_type');
      }
      const declared = Number(response.headers['content-length']);
      if (Number.isFinite(declared) && declared > this.maxBytes) {
        response.destroy();
        throw new FetchBlockedError('Страница слишком велика.', 'too_large');
      }
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of response.body) {
          total += chunk.length;
          if (total > this.maxBytes) { response.destroy(); throw new FetchBlockedError('Страница слишком велика.', 'too_large'); }
          chunks.push(Buffer.from(chunk));
        }
      } catch (error) {
        if (error instanceof FetchBlockedError) throw error;
        throw new FetchBlockedError('Соединение прервано при загрузке.', 'network');
      }
      return { url: url.href, status: response.status, contentType, body: Buffer.concat(chunks).toString('utf8') };
    }
  }

  private async once(url: URL): Promise<RawResponse> {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses: { address: string; family: number }[];
    if (ipaddr.isValid(host)) {
      addresses = [{ address: host, family: host.includes(':') ? 6 : 4 }];
    } else {
      try { addresses = await this.deps.resolve(host); } catch { throw new FetchBlockedError('Домен не найден.', 'dns'); }
    }
    if (!addresses.length) throw new FetchBlockedError('Домен не найден.', 'dns');
    if (addresses.some(entry => !isPublicAddress(entry.address))) throw new FetchBlockedError('Закрытый адрес сайта.', 'private_address');
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.deps.request(url, addresses[0], this.timeoutMs),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new FetchBlockedError('Сайт не отвечает.', 'timeout')), this.timeoutMs + 500); }),
      ]);
    } catch (error) {
      if (error instanceof FetchBlockedError) throw error;
      throw new FetchBlockedError('Сайт недоступен.', 'network');
    } finally { clearTimeout(timer); }
  }
}
