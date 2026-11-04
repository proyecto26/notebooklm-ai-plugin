import { formatCookieHeader } from './cookie-store.js';
import { NOTEBOOKLM_URL, USER_AGENT } from './constants.js';

/**
 * Whether a NotebookLM session is really signed in.
 *
 * Since the move to notebook.google.com ("Gemini Notebook"), the root page answers 200 with the
 * full app shell even with no cookies at all, so neither the HTTP status, the tab URL nor the
 * presence of cookie *names* proves anything. What differs is the page's WIZ_global_data:
 *   S06Grb  the signed-in account id (empty when signed out)
 *   SNlM0e  the CSRF token every batchexecute call needs (the "at" field)
 *   FdrFJe  the session id
 * Identity decides "signed in"; a signed-in page without SNlM0e means Google changed where the
 * token lives, which is a skill bug, not an expired session.
 */

export interface AppShellProbe {
    userId?: string;
    csrf?: string;
    sessionId?: string;
}

export type SessionState = 'signed_out' | 'signed_in' | 'signed_in_no_csrf';

export type SessionErrorKind = 'signed_out' | 'token_source_changed' | 'network' | 'unexpected';

export class SessionError extends Error {
    constructor(
        readonly kind: SessionErrorKind,
        message: string,
    ) {
        super(message);
        this.name = 'SessionError';
    }
}

function wizValue(html: string, key: string): string | undefined {
    // String.raw keeps the backslashes: in a plain template literal "\s" would become a literal "s".
    const m = html.match(new RegExp(String.raw`"${key}"\s*:\s*"([^"]*)"`));
    return m && m[1] ? m[1] : undefined;
}

/** Origin and path only: query strings and fragments can carry tokens, so they never reach a message. */
export function redactUrl(url: string): string {
    try {
        const u = new URL(url, 'https://notebook.google.com/');
        return `${u.origin}${u.pathname}`.slice(0, 120);
    } catch {
        return url.split(/[?#]/)[0].slice(0, 120);
    }
}

/** Reads the identity and token fields from the app page. Never returns anything else. */
export function inspectAppShell(html: string): AppShellProbe {
    return { userId: wizValue(html, 'S06Grb'), csrf: wizValue(html, 'SNlM0e'), sessionId: wizValue(html, 'FdrFJe') };
}

/** True when the HTML is the NotebookLM app shell at all (signed in or not). */
export function isAppShell(html: string): boolean {
    return html.includes('LabsTailwindUi') || html.includes('WIZ_global_data');
}

/**
 * A CSRF token is only ever issued to a signed-in session, so either field proves identity.
 * That keeps login working if Google renames the account-id key but still embeds SNlM0e.
 */
export function classifySession(p: AppShellProbe): SessionState {
    if (p.csrf) return 'signed_in';
    if (p.userId) return 'signed_in_no_csrf';
    return 'signed_out';
}

export const SIGNED_OUT_MESSAGE =
    'Not signed in to notebook.google.com. Run "login --force" and finish signing in in the window that opens.';
export const TOKEN_SOURCE_CHANGED_MESSAGE =
    'Signed in, but the NotebookLM page no longer exposes its CSRF token (SNlM0e). ' +
    'Google changed the app; the skill needs an update (signing in again will not help).';

/** Turns a probe into the error init() should raise, or null when the session is usable. */
export function sessionErrorFor(p: AppShellProbe): SessionError | null {
    const state = classifySession(p);
    if (state === 'signed_out') return new SessionError('signed_out', SIGNED_OUT_MESSAGE);
    if (state === 'signed_in_no_csrf') return new SessionError('token_source_changed', TOKEN_SOURCE_CHANGED_MESSAGE);
    return null;
}

/**
 * Fetches the app root with the given cookies and classifies the session, within timeoutMs.
 * Network failures, timeouts and non-app pages become SessionError('network' | 'unexpected');
 * a redirect to a login page is 'signed_out'. Cookie and token values are never logged.
 */
export async function checkSession(
    cookieMap: Record<string, string>,
    opts: { timeoutMs: number; signal?: AbortSignal; fetchImpl?: typeof fetch },
): Promise<SessionState> {
    const signals = [AbortSignal.timeout(Math.max(1, opts.timeoutMs))];
    if (opts.signal) signals.push(opts.signal);
    const signal = AbortSignal.any(signals);
    const doFetch = opts.fetchImpl ?? fetch;
    let html: string;
    try {
        const res = await doFetch(NOTEBOOKLM_URL, {
            headers: { Cookie: formatCookieHeader(cookieMap), 'User-Agent': USER_AGENT },
            redirect: 'manual',
            signal,
        });
        if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get('location') ?? '';
            if (/accounts\.google\.com|\/login|ServiceLogin/.test(location)) return 'signed_out';
            throw new SessionError('unexpected', `NotebookLM redirected (${res.status}) to ${redactUrl(location)}.`);
        }
        if (!res.ok) throw new SessionError('unexpected', `NotebookLM answered HTTP ${res.status}.`);
        html = await res.text();
    } catch (err) {
        if (err instanceof SessionError) throw err;
        const reason = signal.aborted ? `timed out after ${opts.timeoutMs} ms` : err instanceof Error ? err.message : String(err);
        throw new SessionError('network', `Could not reach NotebookLM (${reason}).`);
    }
    if (!isAppShell(html)) throw new SessionError('unexpected', 'NotebookLM returned a page that is not the app.');
    return classifySession(inspectAppShell(html));
}
