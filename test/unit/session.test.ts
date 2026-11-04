import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { waitForSignedInCookies } from '../../skills/notebooklm/scripts/auth.ts';
import { RPCClient } from '../../skills/notebooklm/scripts/rpc-client.ts';
import {
  SessionError,
  checkSession,
  classifySession,
  inspectAppShell,
  redactUrl,
  sessionErrorFor,
} from '../../skills/notebooklm/scripts/session.ts';

// Synthetic app shells: the shape of notebook.google.com's WIZ_global_data, fake values only.
const shell = (wiz: string) => `<html><script>window.WIZ_global_data = {${wiz}};</script><script>LabsTailwindUi</script></html>`;
const SIGNED_OUT = shell('"S06Grb":"","FdrFJe":"-1","Im6cmf":"/_/LabsTailwindUi"');
const SIGNED_IN = shell('"S06Grb":"FAKE_USER","SNlM0e":"FAKE_CSRF:1","FdrFJe":"-2"');
const NO_CSRF = shell('"S06Grb":"FAKE_USER","FdrFJe":"-3"');
const COOKIES = { SID: 'fake', '__Secure-1PSID': 'fake' };

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});
const serve = (body: string, init: ResponseInit = { status: 200 }) => {
  globalThis.fetch = (async () => new Response(body, init)) as unknown as typeof fetch;
};

describe('reading the app shell', () => {
  test('signed-out shell (empty account id, no token) is signed_out', () => {
    const p = inspectAppShell(SIGNED_OUT);
    expect(p.userId).toBeUndefined();
    expect(p.csrf).toBeUndefined();
    expect(classifySession(p)).toBe('signed_out');
  });
  test('account id and token is signed_in', () => {
    expect(inspectAppShell(SIGNED_IN)).toEqual({ userId: 'FAKE_USER', csrf: 'FAKE_CSRF:1', sessionId: '-2' });
    expect(classifySession(inspectAppShell(SIGNED_IN))).toBe('signed_in');
  });
  test('whitespace around the colons does not change the result', () => {
    const spaced = shell('"S06Grb" : "FAKE_USER", "SNlM0e":  "FAKE_CSRF:1"');
    expect(inspectAppShell(spaced)).toEqual({ userId: 'FAKE_USER', csrf: 'FAKE_CSRF:1', sessionId: undefined });
    expect(classifySession(inspectAppShell(spaced))).toBe('signed_in');
  });
  test('a token alone counts as signed in (account-id key renamed), an empty token does not', () => {
    expect(classifySession(inspectAppShell(shell('"SNlM0e":"FAKE_CSRF:1"')))).toBe('signed_in');
    expect(classifySession(inspectAppShell(shell('"S06Grb":"","SNlM0e":""')))).toBe('signed_out');
  });
  test('redirect diagnostics never include query strings', () => {
    expect(redactUrl('https://notebook.google.com/x?token=FAKE_SECRET#f')).toBe('https://notebook.google.com/x');
  });
  test('account id without token is signed_in_no_csrf, reported as a skill bug', () => {
    const p = inspectAppShell(NO_CSRF);
    expect(classifySession(p)).toBe('signed_in_no_csrf');
    expect(sessionErrorFor(p)?.kind).toBe('token_source_changed');
    expect(sessionErrorFor(p)?.message).not.toContain('login --force');
  });
});

describe('checkSession', () => {
  test('aborts at its own budget when the request never answers', async () => {
    globalThis.fetch = ((_u: unknown, init?: RequestInit) =>
      new Promise((_r, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
      )) as unknown as typeof fetch;
    const t0 = Date.now();
    const err = await checkSession(COOKIES, { timeoutMs: 50 }).catch((e) => e);
    expect(err).toBeInstanceOf(SessionError);
    expect(err.kind).toBe('network');
    expect(Date.now() - t0).toBeLessThan(1000);
  });
  test('a redirect to /login is signed_out, not an error', async () => {
    serve('', { status: 302, headers: { location: 'https://notebook.google.com/login?continue=x' } });
    expect(await checkSession(COOKIES, { timeoutMs: 1000 })).toBe('signed_out');
  });
  test('classifies the served page', async () => {
    serve(SIGNED_IN);
    expect(await checkSession(COOKIES, { timeoutMs: 1000 })).toBe('signed_in');
  });
});

describe('RPCClient.init()', () => {
  test('signed-out shell throws SessionError signed_out', async () => {
    serve(SIGNED_OUT);
    await expect(new RPCClient(COOKIES).init()).rejects.toMatchObject({ kind: 'signed_out' });
  });
  test('signed in without a token throws token_source_changed', async () => {
    serve(NO_CSRF);
    await expect(new RPCClient(COOKIES).init()).rejects.toMatchObject({ kind: 'token_source_changed' });
  });
  test('signed in with a token succeeds', async () => {
    serve(SIGNED_IN);
    await new RPCClient(COOKIES).init();
  });
  test('a redirect to the login page is signed_out', async () => {
    serve('', { status: 302, headers: { location: 'https://notebook.google.com/login?continue=x' } });
    await expect(new RPCClient(COOKIES).init()).rejects.toMatchObject({ kind: 'signed_out' });
  });
});

describe('login loop', () => {
  // A fake clock so the loop runs instantly: each sleep advances time.
  const clock = () => {
    let t = 0;
    return { now: () => t, sleep: async (ms: number) => { t += ms; } };
  };

  test('does not accept cookies while the real check says signed_out, then accepts once signed in', async () => {
    const states = ['signed_out', 'signed_out', 'signed_in'] as const;
    let i = 0;
    const got = await waitForSignedInCookies({
      readCookies: async () => COOKIES,
      checkSession: async () => states[Math.min(i++, states.length - 1)],
      timeoutMs: 60_000, tokenCheckTimeoutMs: 5_000, pollIntervalMs: 1_000, ...clock(),
    });
    expect(got).toEqual(COOKIES);
    expect(i).toBe(3);
  });

  test('a signed-in page without a token ends the wait (init reports it, no endless loop)', async () => {
    const got = await waitForSignedInCookies({
      readCookies: async () => COOKIES,
      checkSession: async () => 'signed_in_no_csrf',
      timeoutMs: 60_000, tokenCheckTimeoutMs: 5_000, pollIntervalMs: 1_000, ...clock(),
    });
    expect(got).toEqual(COOKIES);
  });

  test('never checks the session before the Google cookies exist', async () => {
    let checks = 0;
    let reads = 0;
    await waitForSignedInCookies({
      readCookies: async () => (++reads < 3 ? {} : COOKIES),
      checkSession: async () => { checks++; return 'signed_in'; },
      timeoutMs: 60_000, tokenCheckTimeoutMs: 5_000, pollIntervalMs: 1_000, ...clock(),
    });
    expect(checks).toBe(1);
  });

  test('a slow cookie read past the deadline times out instead of accepting', async () => {
    const c = clock();
    let checks = 0;
    const err = await waitForSignedInCookies({
      readCookies: async () => { await c.sleep(15_000); return COOKIES; },
      checkSession: async () => { checks++; return 'signed_in'; },
      timeoutMs: 1_000, tokenCheckTimeoutMs: 30_000, pollIntervalMs: 1_000, ...c,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.message)).toContain('Timed out');
    expect(checks).toBe(0);
  });

  test('times out with the last state, and each check gets at most the remaining budget', async () => {
    const budgets: number[] = [];
    const c = clock();
    const err = await waitForSignedInCookies({
      readCookies: async () => COOKIES,
      checkSession: async (_m, budget) => { budgets.push(budget); return 'signed_out'; },
      timeoutMs: 3_500, tokenCheckTimeoutMs: 30_000, pollIntervalMs: 1_000, ...c,
    }).catch((e) => e);
    expect(String(err.message)).toContain('Timed out after 3500ms');
    expect(String(err.message)).toContain('not signed in yet');
    expect(Math.max(...budgets)).toBeLessThanOrEqual(3_500);
    expect(c.now()).toBe(3_500);
  });
});

// The signed-out branch opens Chrome, so it is not run here; init()'s signed_out error is covered above.
describe('login command with a cached session (CLI subprocess, fetch mocked)', () => {
  const MAIN = path.resolve(import.meta.dir, '../../skills/notebooklm/scripts/main.ts');
  const MOCK = path.join(import.meta.dir, 'session-fetch-mock.ts');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nlm-session-'));
  const cookiePath = path.join(dir, 'cookies.json');
  writeFileSync(cookiePath, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), cookieMap: COOKIES }));
  const run = (page: string) =>
    spawnSync(process.execPath, ['--preload', MOCK, MAIN, 'login'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        NLM_FAKE_PAGE: page,
        NOTEBOOKLM_COOKIE_PATH: cookiePath,
        NOTEBOOKLM_DATA_DIR: dir,
      },
      timeout: 30_000,
    });

  test('a verified session does not open Chrome', () => {
    const r = run('signed_in');
    expect(r.stdout + r.stderr).toContain('Already authenticated');
    expect(r.stdout + r.stderr).not.toContain('Opening Chrome');
  });
  for (const page of ['signed_in_no_csrf', 'network']) {
    test(`${page}: reports and exits 1 without opening Chrome`, () => {
      const r = run(page);
      expect(r.status).toBe(1);
      expect(r.stdout + r.stderr).toContain('Cannot verify the NotebookLM session');
      expect(r.stdout + r.stderr).not.toContain('Opening Chrome');
    });
  }
});
