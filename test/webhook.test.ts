import { afterAll, describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { compileRoutes } from '../src/forward/filters.js';
import { ForwardStore } from '../src/forward/store.js';
import { sendWebhook, signBody, WebhookError } from '../src/forward/webhook.js';
import { makeMessage } from './helpers.js';

const received: Array<{ headers: Headers; body: string }> = [];
let status = 200;
let respBody = 'ok';
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    received.push({ headers: req.headers, body: await req.text() });
    return new Response(respBody, { status, headers: status === 429 ? { 'Retry-After': '7' } : {} });
  },
});
afterAll(() => server.stop(true));

function job() {
  const store = new ForwardStore(':memory:');
  store.recordMessage(makeMessage({ text: 'hi', replyTo: { messageId: 5, threadId: 3, isForumTopic: true, quoteText: null } }), 'update', ['r']);
  return store.dueDeliveries(Date.now() + 1, 1)[0];
}

describe('webhook delivery', () => {
  test('posts JSON with HMAC signature and custom headers', async () => {
    const [route] = compileRoutes([
      { name: 'r', url: `http://127.0.0.1:${server.port}/hook`, secret: 's3cret', headers: { 'X-Custom': 'yes' }, filters: {} },
    ]);
    const j = job();
    await sendWebhook(j, route, 5_000);
    const { headers, body } = received.at(-1)!;
    const parsed = JSON.parse(body);
    expect(parsed).toMatchObject({ event: 'message.new', route: 'r', source: 'update', deliveryId: j.uid });
    expect(parsed.message).toMatchObject({ id: 100, text: 'hi', chat: { username: 'ops_team' }, replyTo: { messageId: 5, threadId: 3 } });
    expect(headers.get('x-custom')).toBe('yes');
    const ts = headers.get('x-telegram-mcp-timestamp')!;
    const expected = `sha256=${createHmac('sha256', 's3cret').update(`${ts}.${body}`).digest('hex')}`;
    expect(headers.get('x-telegram-mcp-signature')).toBe(expected);
    expect(signBody('s3cret', ts, body)).toBe(expected);
  });

  test('no signature header without a secret', async () => {
    const [route] = compileRoutes([{ name: 'r', url: `http://127.0.0.1:${server.port}/`, filters: {} }]);
    await sendWebhook(job(), route, 5_000);
    expect(received.at(-1)!.headers.get('x-telegram-mcp-signature')).toBeNull();
  });

  test('non-2xx is an error carrying Retry-After', async () => {
    const [route] = compileRoutes([{ name: 'r', url: `http://127.0.0.1:${server.port}/`, filters: {} }]);
    status = 429;
    try {
      await sendWebhook(job(), route, 5_000);
      throw new Error('expected failure');
    } catch (e) {
      expect(e).toBeInstanceOf(WebhookError);
      expect((e as WebhookError).status).toBe(429);
      expect((e as WebhookError).retryAfterMs).toBe(7_000);
    } finally {
      status = 200;
    }
  });

  test('the response body never reaches the error (no echo into logs/queue)', async () => {
    const [route] = compileRoutes([{ name: 'r', url: `http://127.0.0.1:${server.port}/`, filters: {} }]);
    status = 500;
    respBody = 'leaked-secret-message-content';
    try {
      await sendWebhook(job(), route, 5_000);
      throw new Error('expected failure');
    } catch (e) {
      expect(e).toBeInstanceOf(WebhookError);
      expect((e as WebhookError).message).toBe('HTTP 500');
      expect((e as WebhookError).message).not.toContain('leaked-secret-message-content');
    } finally {
      status = 200;
      respBody = 'ok';
    }
  });
});
