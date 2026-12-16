/**
 * Real-Chromium inspect against a local HTTP server. Skipped when
 * Playwright's Chromium is not installed (`npm run browsers:install`).
 */
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { inspectPage } from '../../src/core/inspect';
import { LocalBrowserSessionProvider } from '../../src/providers/playwright';

function chromiumAvailable(): boolean {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

const PAGE = `<!doctype html><title>Fixture</title><body><p>static</p>
<script>
  document.title = navigator.webdriver ? 'webdriver' : 'Fixture';
  setTimeout(() => { const a = document.createElement('article'); a.textContent = 'late'; document.body.append(a); }, 300);
</script>`;

describe.skipIf(!chromiumAvailable())('inspect (real Chromium)', () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(PAGE);
  });
  let url = '';
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => server.close());

  it('waits for late content, counts selectors and meters bytes', async () => {
    const res = await inspectPage(
      new LocalBrowserSessionProvider({ stealth: true }),
      { url, waitFor: ['article'], selectors: ['article'], settleMs: 5000 }
    );
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.title).toBe('Fixture');
    expect(res.matches).toEqual({ article: 1 });
    expect(res.text).toContain('late');
    expect(res.bytes).toBeGreaterThan(0);
  });
});
