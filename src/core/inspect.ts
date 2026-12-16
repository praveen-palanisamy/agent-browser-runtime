/**
 * Page inspection: load one public URL in a fresh, cookie-less browser
 * context and report what a visitor on this network would see — final URL,
 * HTTP status, title, a visible-text snippet, selector match counts,
 * transferred bytes and an optional screenshot.
 *
 * Typical uses: reachability checks ("is this page blocked from this egress
 * address?"), health probes of public pages, and evidence capture. No session
 * is injected and nothing is persisted; the context is disposed afterwards.
 */

import type { Page, Route } from 'playwright-core';
import type { AgentSessionState, SessionProvider } from './types';

/** Playwright `request.resourceType()` values a caller may block. */
export type InspectResourceType =
  | 'document'
  | 'stylesheet'
  | 'image'
  | 'media'
  | 'font'
  | 'script'
  | 'texttrack'
  | 'xhr'
  | 'fetch'
  | 'eventsource'
  | 'websocket'
  | 'manifest'
  | 'other';

export type InspectRequest = {
  /** Absolute http(s) URL. */
  url: string;
  waitUntil?: 'commit' | 'domcontentloaded' | 'load' | 'networkidle';
  /** Navigation timeout. Default 30 s, max 120 s. */
  timeoutMs?: number;
  /**
   * Time allowed after navigation for client-rendered content. With
   * `waitFor`, inspection continues as soon as one selector is attached;
   * without it, the page is given exactly this long. Default 0, max 60 s.
   */
  settleMs?: number;
  /** Selectors to wait for (any one) during `settleMs`. */
  waitFor?: string[];
  /** Selectors whose match counts are reported in `matches`. */
  selectors?: string[];
  /** Max characters of `document.body.innerText` returned. Default 2000, max 20000. */
  textLimit?: number;
  /**
   * Resource types aborted before they hit the network (saves bandwidth).
   * Uses request interception, which some bot challenges detect; a launch
   * flag such as `--blink-settings=imagesEnabled=false` is less visible.
   */
  block?: InspectResourceType[];
  /** Abort further requests once this many bytes were received (request interception, as `block`). */
  maxBytes?: number;
  screenshot?: boolean | 'fullPage';
  /** Overrides the provider's user agent for this context. */
  userAgent?: string;
  /** Accept-Language / navigator.language, e.g. `en-US`. */
  locale?: string;
};

export type InspectResult = {
  /** Navigation produced a response (any status). */
  ok: boolean;
  url: string;
  finalUrl?: string;
  status?: number;
  title?: string;
  text?: string;
  matches?: Record<string, number>;
  /** Encoded bytes received (headers + bodies), when the browser reports it. */
  bytes?: number;
  requests: number;
  blockedRequests: number;
  /** `maxBytes` was reached and later requests were aborted. */
  byteCapHit?: boolean;
  durationMs: number;
  screenshotBase64?: string;
  error?: string;
};

export const INSPECT_LIMITS = {
  timeoutMs: 120_000,
  settleMs: 60_000,
  textLimit: 20_000,
  selectors: 20,
} as const;

const clamp = (v: number | undefined, fallback: number, max: number) =>
  Math.min(Math.max(Number.isFinite(v) ? Number(v) : fallback, 0), max);

/** Returns an error message, or null when the request is acceptable. */
export function validateInspectRequest(req: InspectRequest): string | null {
  let parsed: URL;
  try {
    parsed = new URL(req.url);
  } catch {
    return 'url must be an absolute URL';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return 'url must use http or https';
  }
  const sels = [...(req.selectors ?? []), ...(req.waitFor ?? [])];
  if (sels.length > INSPECT_LIMITS.selectors) {
    return `at most ${INSPECT_LIMITS.selectors} selectors`;
  }
  if (sels.some((s) => typeof s !== 'string' || !s.trim())) {
    return 'selectors must be non-empty strings';
  }
  return null;
}

/**
 * True when `url`'s hostname equals or is a subdomain of one entry in
 * `allow`. An empty allowlist permits every host.
 */
export function isHostAllowed(url: string, allow: readonly string[]): boolean {
  if (allow.length === 0) return true;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return allow.some((entry) => {
    const want = entry.trim().toLowerCase().replace(/^\.+/, '');
    return want !== '' && (host === want || host.endsWith(`.${want}`));
  });
}

type ByteMeter = { read(): number | undefined };

/** Sums CDP `encodedDataLength`; undefined on non-Chromium browsers. */
async function meterBytes(page: Page): Promise<ByteMeter> {
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    let total = 0;
    cdp.on('Network.loadingFinished', (e: { encodedDataLength?: number }) => {
      total += e.encodedDataLength ?? 0;
    });
    return { read: () => total };
  } catch {
    return { read: () => undefined };
  }
}

function emptyState(req: InspectRequest): AgentSessionState | undefined {
  if (!req.userAgent) return undefined;
  return {
    platform: 'inspect',
    storageState: { cookies: [], origins: [] },
    userAgent: req.userAgent,
    capturedAt: new Date().toISOString(),
  };
}

async function readPage(
  page: Page,
  req: InspectRequest
): Promise<Pick<InspectResult, 'title' | 'text' | 'matches'>> {
  const limit = clamp(req.textLimit, 2000, INSPECT_LIMITS.textLimit);
  const title = await page.title().catch(() => '');
  const text = await page
    .evaluate(() => document.body?.innerText ?? '')
    .catch(() => '');
  const matches: Record<string, number> = {};
  for (const sel of req.selectors ?? []) {
    matches[sel] = await page
      .locator(sel)
      .count()
      .catch(() => -1);
  }
  return {
    title,
    text: text.replace(/\s+\n/g, '\n').slice(0, limit),
    matches: req.selectors?.length ? matches : undefined,
  };
}

export async function inspectPage(
  provider: SessionProvider,
  req: InspectRequest
): Promise<InspectResult> {
  const started = Date.now();
  const invalid = validateInspectRequest(req);
  if (invalid) {
    return {
      ok: false,
      url: req.url,
      requests: 0,
      blockedRequests: 0,
      durationMs: 0,
      error: invalid,
    };
  }
  const handle = await provider.acquire({
    platform: 'inspect',
    state: emptyState(req),
  });
  const result: InspectResult = {
    ok: false,
    url: req.url,
    requests: 0,
    blockedRequests: 0,
    durationMs: 0,
  };
  try {
    const { context } = handle;
    await context.clearCookies();
    if (req.locale) {
      await context.setExtraHTTPHeaders({ 'Accept-Language': req.locale });
    }
    const page = await context.newPage();
    const meter = await meterBytes(page);
    const block = new Set(req.block ?? []);
    const cap = req.maxBytes && req.maxBytes > 0 ? req.maxBytes : undefined;
    page.on('request', () => {
      result.requests += 1;
    });
    if (block.size > 0 || cap) {
      await page.route('**/*', (route: Route) => {
        const type = route.request().resourceType() as InspectResourceType;
        const over = cap !== undefined && (meter.read() ?? 0) >= cap;
        if (over) result.byteCapHit = true;
        if (block.has(type) || (over && type !== 'document')) {
          result.blockedRequests += 1;
          return route.abort('blockedbyclient');
        }
        return route.continue();
      });
    }
    try {
      const response = await page.goto(req.url, {
        waitUntil: req.waitUntil ?? 'domcontentloaded',
        timeout: clamp(req.timeoutMs, 30_000, INSPECT_LIMITS.timeoutMs),
      });
      result.ok = response !== null;
      result.status = response?.status();
    } catch (e) {
      result.error = e instanceof Error ? e.message.split('\n')[0] : String(e);
    }
    const settle = clamp(req.settleMs, 0, INSPECT_LIMITS.settleMs);
    if (settle > 0 && result.ok) {
      if (req.waitFor?.length) {
        await page
          .waitForSelector(req.waitFor.join(', '), {
            state: 'attached',
            timeout: settle,
          })
          .catch(() => undefined);
      } else {
        await page.waitForTimeout(settle);
      }
    }
    result.finalUrl = page.url();
    Object.assign(result, await readPage(page, req));
    if (req.screenshot) {
      const png = await page
        .screenshot({ fullPage: req.screenshot === 'fullPage' })
        .catch(() => undefined);
      result.screenshotBase64 = png?.toString('base64');
    }
    result.bytes = meter.read();
  } finally {
    await handle.dispose();
  }
  result.durationMs = Date.now() - started;
  return result;
}
