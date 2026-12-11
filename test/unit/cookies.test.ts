import { describe, expect, test } from 'bun:test';
import { buildCookieMap, cookieHeaderForHost, hasRequiredCookies } from '../../skills/notebooklm/scripts/cookie-store.ts';

describe('cookie map', () => {
  test('prefers the per-service cookie scoped to notebook.google.com over the legacy notebooklm.google.com one', () => {
    // Chrome profiles that signed in before the rename hold both; sending the stale
    // one makes Google answer with ServiceLogin?osid=1 even though the session is valid.
    const map = buildCookieMap([
      { name: 'OSID', value: 'OLD', domain: 'notebooklm.google.com', path: '/' },
      { name: 'OSID', value: 'NEW', domain: 'notebook.google.com', path: '/' },
      { name: '__Secure-OSID', value: 'NEW-S', domain: 'notebook.google.com', path: '/' },
      { name: '__Secure-OSID', value: 'OLD-S', domain: 'notebooklm.google.com', path: '/' },
    ]);
    expect(map.OSID).toBe('NEW');
    expect(map['__Secure-OSID']).toBe('NEW-S');
  });

  test('prefers the .google.com root cookie over other subdomains, ignores non-Google cookies', () => {
    const map = buildCookieMap([
      { name: 'SID', value: 'sub', domain: 'accounts.google.com', path: '/' },
      { name: 'SID', value: 'root', domain: '.google.com', path: '/' },
      { name: 'foo', value: 'x', domain: 'example.com', path: '/' },
      { name: '__Secure-1PSID', value: 'p', domain: '.google.com', path: '/' },
    ]);
    expect(map.SID).toBe('root');
    expect(map.foo).toBeUndefined();
    expect(hasRequiredCookies(map)).toBe(true);
  });

  test('other google.com hosts get the account cookies, never the app-host OSID pair or __Host- cookies', () => {
    // OSID on lh3.google.com loops through sign-in; on the PDF export host it answers 403.
    const map = { SID: 's', '__Secure-1PSID': 'p', OSID: 'o', '__Secure-OSID': 'so', '__Host-GAPS': 'g' };
    expect(cookieHeaderForHost(map, 'notebook.google.com')).toBe('SID=s; __Secure-1PSID=p; OSID=o; __Secure-OSID=so; __Host-GAPS=g');
    for (const host of ['lh3.google.com', 'contribution.usercontent.google.com', 'accounts.google.com', 'GOOGLE.com']) {
      expect(cookieHeaderForHost(map, host)).toBe('SID=s; __Secure-1PSID=p');
    }
  });

  test('hosts outside google.com get no cookies: signed-URL media hosts and look-alike domains', () => {
    const map = { SID: 's', OSID: 'o' };
    for (const host of ['lh3.googleusercontent.com', 'rr1.googlevideo.com', 'example.com', 'evilgoogle.com', 'google.com.evil.io']) {
      expect(cookieHeaderForHost(map, host)).toBe('');
    }
  });
});
