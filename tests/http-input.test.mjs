import assert from 'node:assert/strict';
import test from 'node:test';

import { bodyByteLength, decodePathSegment, declaredContentLength, parseCookies, parseRequestUrl, rejectOversizedBody, responseCanWrite } from '../src/server/http-input.mjs';

test('Cookie 解析只在第一个等号处分隔并容忍畸形编码', () => {
  assert.deepEqual(parseCookies('session=abc%3D123; theme=dark'), { session: 'abc=123', theme: 'dark' });
  assert.deepEqual(parseCookies('broken=%E0%A4%A; =ignored; flag'), {});
  assert.deepEqual(parseCookies('session=abc=def'), { session: 'abc=def' });
});

test('Content-Length 只接受安全的非负整数', () => {
  assert.equal(declaredContentLength({ headers: { 'content-length': '42' } }), 42);
  assert.equal(declaredContentLength({ headers: { 'content-length': '4, 4' } }), null);
  assert.equal(declaredContentLength({ headers: { 'content-length': '-1' } }), null);
  assert.equal(declaredContentLength({ headers: {} }), null);
});

test('声明的超大请求体会立即拒绝并排空请求流', () => {
  const request = {
    headers: { 'content-length': '5000001' },
    resumed: false,
    resume() { this.resumed = true; },
  };
  assert.throws(() => rejectOversizedBody(request, 5_000_000, '请求内容过大'), /请求内容过大/);
  assert.equal(request.resumed, true);
});

test('没有可信 Content-Length 时仍按实际字节数计算', () => {
  assert.equal(bodyByteLength(Buffer.from('中文')), 6);
  assert.equal(bodyByteLength('中文'), 6);
  assert.equal(bodyByteLength(new Uint8Array([1, 2, 3])), 3);
});

test('响应已结束、已发送响应头或连接已销毁时禁止二次写入', () => {
  assert.equal(responseCanWrite({}), true);
  assert.equal(responseCanWrite({ headersSent: true }), false);
  assert.equal(responseCanWrite({ writableEnded: true }), false);
  assert.equal(responseCanWrite({ destroyed: true }), false);
  assert.equal(responseCanWrite({ writable: false }), false);
  assert.equal(responseCanWrite({ closed: true }), false);
  assert.equal(responseCanWrite(null), false);
});

test('路径片段解码拒绝损坏编码、控制字符和编码后的分隔符', () => {
  assert.equal(decodePathSegment('abc%2D123'), 'abc-123');
  assert.throws(() => decodePathSegment('%E0%A4%A'), /请求路径无效/);
  assert.throws(() => decodePathSegment('%00'), /请求路径无效/);
  assert.throws(() => decodePathSegment('a%2Fb'), /请求路径无效/);
  assert.throws(() => decodePathSegment('a%5Cb'), /请求路径无效/);
});

test('请求 URL 解析不依赖损坏的 Host 头', () => {
  assert.equal(parseRequestUrl({ url: '/api/health', headers: { host: '[' } }).pathname, '/api/health');
  assert.throws(() => parseRequestUrl({ url: 'http://[', headers: { host: 'valid.example' } }), /请求路径无效/);
});
