import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { LogFn, NotebookLMCookieFileV1 } from './types.js';
import { resolveCookiePath } from './paths.js';
import { NOTEBOOKLM_HOST } from './constants.js';

export const NOTEBOOKLM_COOKIE_NAMES = [
    'SID',
    'HSID',
    'SSID',
    'APISID',
    'SAPISID',
    '__Secure-1PSID',
    '__Secure-1PSIDTS',
    '__Secure-1PSIDCC',
    '__Secure-1PAPISID',
    '__Secure-3PSID',
    '__Secure-3PSIDTS',
    '__Secure-3PAPISID',
    'NID',
    'AEC',
    'SOCS',
    'SIDCC',
    '__Secure-ENID',
] as const;

export const NOTEBOOKLM_REQUIRED_COOKIES = ['SID', '__Secure-1PSID'] as const;

export function hasRequiredCookies(cookieMap: Record<string, string>): boolean {
    return NOTEBOOKLM_REQUIRED_COOKIES.every((name) => Boolean(cookieMap[name]));
}

function resolveCookieDomain(cookie: { domain?: string; url?: string }): string | null {
    const rawDomain = cookie.domain?.trim();
    if (rawDomain) {
        return rawDomain.startsWith('.') ? rawDomain.slice(1) : rawDomain;
    }
    const rawUrl = cookie.url?.trim();
    if (rawUrl) {
        try {
            return new URL(rawUrl).hostname;
        } catch {
            return null;
        }
    }
    return null;
}

function pickCookieValue<T extends { name?: string; value?: string; domain?: string; path?: string; url?: string }>(
    cookies: T[],
    name: string,
): string | undefined {
    const matches = cookies.filter((cookie) => cookie.name === name && typeof cookie.value === 'string');
    if (matches.length === 0) return undefined;

    const preferredDomain = matches.find((cookie) => {
        const domain = resolveCookieDomain(cookie);
        return domain === 'google.com' && (cookie.path ?? '/') === '/';
    });
    const googleDomain = matches.find((cookie) => (resolveCookieDomain(cookie) ?? '').endsWith('google.com'));
    return (preferredDomain ?? googleDomain ?? matches[0])?.value;
}

/**
 * Ranks a cookie's domain for de-duplication: the same cookie name can exist for
 * several Google hosts (e.g. the per-service `OSID` for the legacy
 * notebooklm.google.com AND the current notebook.google.com). The app host must win,
 * then the `.google.com` root, then anything else — otherwise the stale copy is sent
 * and Google answers with a ServiceLogin redirect (`osid=1`).
 */
function cookieDomainRank(domain: string, path: string): number {
    if (domain === NOTEBOOKLM_HOST) return 3;
    if (domain === 'google.com' && path === '/') return 2;
    if (domain === 'google.com') return 1;
    return 0;
}

export function buildCookieMap<
    T extends { name?: string; value?: string; domain?: string; path?: string; url?: string },
>(cookies: T[]): Record<string, string> {
    const cookieMap: Record<string, string> = {};
    const rank: Record<string, number> = {};

    // Capture ALL Google-domain cookies, not just a hardcoded list.
    // Google's passive login check requires cookies like OSID, __Secure-OSID,
    // __Host-GAPS, LSID, __Host-1PLSID, ACCOUNT_CHOOSER, etc. that are
    // not in the standard auth cookie set but are essential for session validation.
    for (const cookie of cookies) {
        if (!cookie.name || typeof cookie.value !== 'string' || !cookie.value) continue;
        const domain = resolveCookieDomain(cookie);
        if (!domain || !domain.endsWith('google.com')) continue;
        const r = cookieDomainRank(domain, cookie.path ?? '/');
        if (!(cookie.name in cookieMap) || r > rank[cookie.name]) {
            cookieMap[cookie.name] = cookie.value;
            rank[cookie.name] = r;
        }
    }

    return cookieMap;
}

export async function readCookieMapFromDisk(options?: {
    cookiePath?: string;
    log?: LogFn;
}): Promise<Record<string, string>> {
    const cookiePath = options?.cookiePath ?? resolveCookiePath();

    try {
        const raw = await readFile(cookiePath, 'utf8');
        const parsed = JSON.parse(raw) as Partial<NotebookLMCookieFileV1> | Record<string, unknown>;

        const cookieMap =
            (parsed as Partial<NotebookLMCookieFileV1>).version === 1
                ? (parsed as Partial<NotebookLMCookieFileV1>).cookieMap
                : (parsed as Record<string, unknown>);

        if (!cookieMap || typeof cookieMap !== 'object') return {};
        const normalized: Record<string, string> = {};
        for (const [key, value] of Object.entries(cookieMap)) {
            if (typeof value === 'string' && value.trim()) {
                normalized[key] = value;
            }
        }

        if (Object.keys(normalized).length > 0) {
            options?.log?.(`[notebooklm] Loaded cookies from ${cookiePath}`);
        }

        return normalized;
    } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') return {};
        options?.log?.(
            `[notebooklm] Failed to read cookies from ${cookiePath}: ${error instanceof Error ? error.message : String(error)}`,
        );
        return {};
    }
}

export async function writeCookieMapToDisk(
    cookieMap: Record<string, string>,
    options?: { cookiePath?: string; log?: LogFn },
): Promise<void> {
    const cookiePath = options?.cookiePath ?? resolveCookiePath();
    await mkdir(path.dirname(cookiePath), { recursive: true });

    const payload: NotebookLMCookieFileV1 = {
        version: 1,
        updatedAt: new Date().toISOString(),
        cookieMap,
    };

    await writeFile(cookiePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    try {
        await chmod(cookiePath, 0o600);
    } catch {
        // ignore chmod failures (e.g. on Windows)
    }
    options?.log?.(`[notebooklm] Saved cookies to ${cookiePath}`);
}

export function formatCookieHeader(cookieMap: Record<string, string>): string {
    return Object.entries(cookieMap)
        .filter(([, value]) => Boolean(value))
        .map(([name, value]) => `${name}=${value}`)
        .join('; ');
}

/** Per-service session cookies Google scopes to the NotebookLM app host only. */
const APP_HOST_ONLY_COOKIES = new Set(['OSID', '__Secure-OSID']);

/**
 * Cookie header for a media request to `hostname`: an approximation of browser
 * cookie scoping (the saved map keeps no domain, so it works from cookie names).
 *
 * The saved cookie map is flat (name -> value, no domain), so it cannot be sent
 * as-is to every host:
 *  - the app host gets everything;
 *  - other `google.com` hosts get the account cookies but not the app-host `OSID`
 *    pair (it makes `lh3.google.com` bounce through accounts.google.com forever and
 *    `contribution.usercontent.google.com` answer 403) nor any `__Host-` cookie
 *    (bound to the single host that set it);
 *  - every other host gets none — including `googleusercontent.com` and
 *    `googlevideo.com`, which authorise through the signed URL, not cookies.
 */
export function cookieHeaderForHost(cookieMap: Record<string, string>, hostname: string): string {
    const host = hostname.toLowerCase();
    if (host === NOTEBOOKLM_HOST) return formatCookieHeader(cookieMap);
    if (host !== 'google.com' && !host.endsWith('.google.com')) return '';
    return formatCookieHeader(
        Object.fromEntries(
            Object.entries(cookieMap).filter(([name]) => !APP_HOST_ONLY_COOKIES.has(name) && !name.startsWith('__Host-')),
        ),
    );
}
