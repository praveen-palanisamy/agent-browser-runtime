import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse, readInspect } from '../src/cli';
import {
  AgentRunnerClient,
  AgentRunnerError,
} from '../src/client/runner-client';
import {
  inspectPage,
  isHostAllowed,
  validateInspectRequest,
} from '../src/core/inspect';
import type { SessionProvider } from '../src/core/types';
import { desktopUserAgent } from '../src/providers/playwright';
import { loadConfig } from '../src/service/config';
import { AgentRunner } from '../src/service/runner';
import { createRunnerServer } from '../src/service/server';

const TOKEN = 'test-token-0123456789abcdef';

describe('inspect request rules', () => {
  it('accepts http(s) only and caps selectors', () => {
    expect(validateInspectRequest({ url: 'https://a.example/' })).toBeNull();
    expect(validateInspectRequest({ url: 'file:///etc/passwd' })).toMatch(
      /http/
    );
    expect(validateInspectRequest({ url: 'nope' })).toMatch(/absolute/);
    expect(
      validateInspectRequest({
        url: 'https://a.example/',
        selectors: Array.from({ length: 21 }, (_, i) => `#s${i}`),
      })
    ).toMatch(/at most/);
    expect(
      validateInspectRequest({ url: 'https://a.example/', waitFor: [' '] })
    ).toMatch(/non-empty/);
  });

  it('matches hosts and subdomains against the allowlist', () => {
    expect(
      isHostAllowed('https://www.example.com/news/', ['example.com'])
    ).toBe(true);
    expect(isHostAllowed('https://example.com/', ['.example.com'])).toBe(true);
    expect(isHostAllowed('https://notexample.com/', ['example.com'])).toBe(
      false
    );
    expect(isHostAllowed('https://evil.example/', [])).toBe(true);
    expect(isHostAllowed('garbage', ['example.com'])).toBe(false);
  });

  it('builds a desktop user agent without HeadlessChrome', () => {
    const ua = desktopUserAgent('131.0.6778.33', 'linux');
    expect(ua).toContain('Chrome/131.0.0.0');
    expect(ua).toContain('X11; Linux x86_64');
    expect(ua).not.toContain('Headless');
    expect(desktopUserAgent('1.2', 'darwin')).toContain('Macintosh');
  });
});

describe('inspect CLI flags', () => {
  it('collects repeated flags and the page URL', () => {
    const { cmd, flags, args } = parse([
      'inspect',
      'https://x.example/',
      '--selector',
      'div.a, div.b',
      '--selector',
      'article.post',
      '--block',
      'image,font',
      '--settle-ms',
      '5000',
      '--local',
    ]);
    expect(cmd).toBe('inspect');
    expect(args).toEqual(['https://x.example/']);
    const str = (k: string) =>
      typeof flags[k] === 'string' ? (flags[k] as string) : undefined;
    const req = readInspect(args[0], str, flags);
    expect(req.selectors).toEqual(['div.a, div.b', 'article.post']);
    expect(req.block).toEqual(['image', 'font']);
    expect(req.settleMs).toBe(5000);
    expect(flags.local).toBe(true);
  });
});

describe('inspect config', () => {
  it('is off by default and parses allowlist and browser flags', () => {
    const off = loadConfig({ AGENT_RUNNER_TOKEN: TOKEN });
    expect(off.inspect).toEqual({ enabled: false, allow: [] });
    expect(off.local).toMatchObject({ headless: true, stealth: false });
    const on = loadConfig({
      AGENT_RUNNER_TOKEN: TOKEN,
      AGENT_RUNNER_INSPECT: 'true',
      AGENT_RUNNER_INSPECT_ALLOW: 'example.com, example.org',
      AGENT_RUNNER_STEALTH: '1',
      AGENT_RUNNER_HEADLESS: 'false',
      AGENT_RUNNER_BROWSER_ARGS: '--a=1  --b',
    });
    expect(on.inspect).toEqual({
      enabled: true,
      allow: ['example.com', 'example.org'],
    });
    expect(on.local).toMatchObject({
      headless: false,
      stealth: true,
      args: ['--a=1', '--b'],
    });
  });
});

/** Provider whose page reports fixed values; enough to test orchestration. */
function fakePageProvider(): SessionProvider & { disposed: number } {
  const provider = {
    id: 'fake',
    disposed: 0,
    async acquire() {
      const page = {
        on() {},
        async route() {},
        async goto() {
          return { status: () => 200 };
        },
        async waitForSelector() {},
        async waitForTimeout() {},
        url: () => 'https://www.example.com/final',
        title: async () => 'Example',
        evaluate: async () => 'Hello\nworld',
        locator: () => ({ count: async () => 3 }),
        screenshot: async () => Buffer.from('png'),
        context: () => ({
          newCDPSession: async () => {
            throw new Error('no cdp');
          },
        }),
      };
      return {
        context: {
          clearCookies: async () => {},
          setExtraHTTPHeaders: async () => {},
          newPage: async () => page,
        } as never,
        exportState: async () => ({ cookies: [], origins: [] }),
        dispose: async () => {
          provider.disposed += 1;
        },
      };
    },
  };
  return provider;
}

describe('inspectPage', () => {
  it('reports status, title, text, matches and disposes the browser', async () => {
    const provider = fakePageProvider();
    const res = await inspectPage(provider, {
      url: 'https://www.example.com/',
      selectors: ['article'],
      waitFor: ['article'],
      settleMs: 100,
      screenshot: true,
    });
    expect(res).toMatchObject({
      ok: true,
      status: 200,
      title: 'Example',
      text: 'Hello\nworld',
      matches: { article: 3 },
      finalUrl: 'https://www.example.com/final',
    });
    expect(res.bytes).toBeUndefined();
    expect(res.screenshotBase64).toBe(Buffer.from('png').toString('base64'));
    expect(provider.disposed).toBe(1);
  });

  it('rejects invalid requests without launching a browser', async () => {
    const provider = fakePageProvider();
    const res = await inspectPage(provider, { url: 'ftp://x' });
    expect(res.ok).toBe(false);
    expect(provider.disposed).toBe(0);
  });
});

describe('POST /v1/inspect', () => {
  const env = {
    AGENT_RUNNER_TOKEN: TOKEN,
    AGENT_RUNNER_INSPECT: 'true',
    AGENT_RUNNER_INSPECT_ALLOW: 'example.com',
    PORT: '0',
  };
  const runner = new AgentRunner(loadConfig(env), [], () => fakePageProvider());
  const server = createRunnerServer(runner);
  let client: AgentRunnerClient;

  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    client = new AgentRunnerClient({
      baseUrl: `http://127.0.0.1:${port}`,
      token: TOKEN,
    });
  });
  afterAll(() => server.close());

  it('inspects an allowed host', async () => {
    const res = await client.inspect({ url: 'https://www.example.com/' });
    expect(res).toMatchObject({ ok: true, title: 'Example' });
    expect(res.runner?.provider).toBe('fake');
  });

  it('refuses hosts outside the allowlist and bad URLs', async () => {
    await expect(
      client.inspect({ url: 'https://other.test/' })
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof AgentRunnerError && e.status === 403
    );
    await expect(client.inspect({ url: 'file:///x' })).rejects.toSatisfy(
      (e: unknown) => e instanceof AgentRunnerError && e.status === 400
    );
  });

  it('is refused when inspect is disabled', async () => {
    const off = new AgentRunner(
      loadConfig({ AGENT_RUNNER_TOKEN: TOKEN }),
      [{ platform: 'x' } as never],
      () => fakePageProvider()
    );
    await expect(
      off.inspect({ url: 'https://www.example.com/' })
    ).rejects.toThrow(/disabled/);
  });
});
