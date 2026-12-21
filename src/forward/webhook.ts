import { createHmac } from 'node:crypto';
import type { CompiledRoute } from './filters.js';
import type { DeliveryJob } from './store.js';
import type { WebhookBody } from './types.js';

export const SIGNATURE_HEADER = 'X-Telegram-MCP-Signature';
export const TIMESTAMP_HEADER = 'X-Telegram-MCP-Timestamp';

/** Signature: hex HMAC-SHA256 over "<timestamp>.<raw body>", sent as "sha256=<hex>". */
export function signBody(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')}`;
}

export class WebhookError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** Server-requested delay (Retry-After), in ms. */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

/** Header values must be Latin-1; anything beyond ASCII (say, a Chinese route name) is percent-encoded. */
function headerValue(v: string): string {
  return /^[\x20-\x7e]*$/.test(v) ? v : encodeURIComponent(v);
}

export function buildRequest(job: DeliveryJob, route: CompiledRoute, now = Date.now(), opts: { test?: boolean } = {}) {
  const body: WebhookBody = {
    ...(opts.test ? { event: 'webhook.test' as const, test: true as const } : { event: 'message.new' as const }),
    deliveryId: job.uid,
    route: job.route,
    source: job.source,
    message: job.payload,
  };
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(now / 1000));
  const headers: Record<string, string> = {
    ...(route.headers ?? {}),
    'Content-Type': 'application/json',
    'User-Agent': 'telegram-mcp-forwarder',
    'X-Telegram-MCP-Delivery': job.uid,
    'X-Telegram-MCP-Route': headerValue(job.route),
    'X-Telegram-MCP-Attempt': String(job.attempts + 1),
    [TIMESTAMP_HEADER]: timestamp,
  };
  if (route.secret) headers[SIGNATURE_HEADER] = signBody(route.secret, timestamp, raw);
  return { body: raw, headers };
}

export async function sendWebhook(
  job: DeliveryJob,
  route: CompiledRoute,
  timeoutMs: number,
  opts: { test?: boolean } = {},
): Promise<void> {
  const { body, headers } = buildRequest(job, route, Date.now(), opts);
  let res: Response;
  try {
    res = await fetch(route.url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual',
    });
  } catch (e: any) {
    throw new WebhookError(`request failed: ${e?.message ?? e}`, null);
  }
  // Drain the body so the connection can be reused. the body is
  // deliberately NOT kept — it can echo message content or secrets, and it
  // would outlive the message in deliveries.last_error and the logs.
  await res.text().catch(() => '');
  if (res.status >= 200 && res.status < 300) return;
  const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
  throw new WebhookError(`HTTP ${res.status}`, res.status, retryAfter);
}

function parseRetryAfter(v: string | null): number | null {
  if (!v) return null;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}
