import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FetchBlockedError, SafeFetcher, isPublicAddress, parsePublicUrl } from '../src/site/safeFetch.js';
import { fakeDeps } from './helpers.js';

const blocked = (url: string) => assert.throws(() => parsePublicUrl(url), FetchBlockedError, url);

test('SSRF: недопустимые адреса отклоняются до сетевого запроса', () => {
  for (const u of ['http://127.0.0.1/', 'http://localhost/', 'http://10.1.2.3/', 'http://192.168.0.1/', 'http://172.16.0.1/', 'http://169.254.169.254/latest/meta-data',
    'http://[::1]/', 'http://[fd00::1]/', 'http://[::ffff:127.0.0.1]/', 'http://2130706433/', 'http://0x7f.0.0.1/', 'http://0.0.0.0/',
    'http://example.ru:8080/', 'http://user:pass@example.ru/', 'file:///etc/passwd', 'ftp://example.ru/', 'http://intranet/', 'http://db.internal/', 'http://printer.local/', 'javascript:alert(1)']) blocked(u);
  parsePublicUrl('https://example.ru/path?x=1');
});

test('isPublicAddress: публичные и закрытые диапазоны', () => {
  assert.equal(isPublicAddress('93.184.216.34'), true);
  assert.equal(isPublicAddress('2606:2800:220:1:248:1893:25c8:1946'), true);
  for (const a of ['127.0.0.1', '10.0.0.1', '100.64.0.1', '169.254.1.1', '224.0.0.1', '::1', 'fe80::1', '::ffff:10.0.0.1', '2001:db8::1', 'not-ip']) assert.equal(isPublicAddress(a), false, a);
});

test('SSRF: домен, указывающий на закрытый адрес (в т.ч. смешанный ответ DNS), блокируется', async () => {
  const log: string[] = [];
  const f = new SafeFetcher({ deps: fakeDeps({}, log) });
  await assert.rejects(f.get('http://private.example.ru/'), /Закрытый адрес/);
  await assert.rejects(f.get('https://mixed.ru/'), /Закрытый адрес/);
  assert.deepEqual(log, [], 'сетевых запросов быть не должно');
});

test('перенаправления: на другой сайт и на закрытый адрес запрещены; www и http→https допустимы', async () => {
  const pages = {
    'https://a.ru/x': { status: 302, headers: { location: 'https://evil.ru/' } },
    'https://a.ru/y': { status: 302, headers: { location: 'http://169.254.169.254/' } },
    'http://a.ru/z': { status: 301, headers: { location: 'https://www.a.ru/z' } },
    'https://www.a.ru/z': { body: 'ok' },
    'https://a.ru/loop': { status: 302, headers: { location: 'https://a.ru/loop' } },
  };
  const f = new SafeFetcher({ deps: fakeDeps(pages) });
  await assert.rejects(f.get('https://a.ru/x'), /другой сайт/);
  await assert.rejects(f.get('https://a.ru/y'), FetchBlockedError);
  assert.equal((await f.get('http://a.ru/z')).body, 'ok');
  await assert.rejects(f.get('https://a.ru/loop'), /перенаправлений/);
});

test('ограничение размера, типа содержимого и статуса', async () => {
  const pages = {
    'https://a.ru/big': { body: 'x'.repeat(5000) },
    'https://a.ru/decl': { body: 'x', headers: { 'content-length': '999999999' } },
    'https://a.ru/pdf': { type: 'application/pdf', body: '%PDF' },
    'https://a.ru/500': { status: 500, body: 'err' },
  };
  const f = new SafeFetcher({ deps: fakeDeps(pages), maxBytes: 1000 });
  await assert.rejects(f.get('https://a.ru/big'), /слишком велика/);
  await assert.rejects(f.get('https://a.ru/decl'), /слишком велика/);
  await assert.rejects(f.get('https://a.ru/pdf'), /не в текстовом формате/);
  await assert.rejects(f.get('https://a.ru/500'), /HTTP 500/);
});

test('зависший сайт прерывается по таймауту', async () => {
  const deps = { ...fakeDeps({}), request: () => new Promise<never>(() => {}) };
  await assert.rejects(new SafeFetcher({ deps, timeoutMs: 50 }).get('https://a.ru/'), /не отвечает/);
});
