import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import process from 'node:process';

import { buildCookieMap, hasRequiredCookies } from './cookie-store.js';
import { resolveChromeProfileDir } from './paths.js';
import type { LogFn } from './types.js';

import { NOTEBOOKLM_URL } from './constants.js';
import { SessionError, checkSession, type SessionState } from './session.js';

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            if (!address || typeof address === 'string') {
                server.close(() => reject(new Error('Unable to allocate a free TCP port for Chrome debugging.')));
                return;
            }
            const port = address.port;
            server.close((err) => {
                if (err) reject(err);
                else resolve(port);
            });
        });
    });
}

function findChromeExecutable(): string | undefined {
    const override = process.env.NOTEBOOKLM_CHROME_PATH?.trim();
    if (override && fs.existsSync(override)) return override;

    const candidates: string[] = [];
    switch (process.platform) {
        case 'darwin':
            candidates.push(
                '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
                '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
                '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
                '/Applications/Chromium.app/Contents/MacOS/Chromium',
                '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
            );
            break;
        case 'win32':
            candidates.push(
                'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
                'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
                'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
                'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            );
            break;
        default:
            candidates.push(
                '/usr/bin/google-chrome',
                '/usr/bin/google-chrome-stable',
                '/usr/bin/chromium',
                '/usr/bin/chromium-browser',
                '/snap/bin/chromium',
                '/usr/bin/microsoft-edge',
                '/usr/bin/microsoft-edge-stable',
            );
            break;
    }

    for (const p of candidates) {
        if (fs.existsSync(p)) return p;
    }
    return undefined;
}

async function fetchJson<T = unknown>(url: string): Promise<T> {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) {
        throw new Error(`Request failed: ${res.status} ${res.statusText} (${url})`);
    }
    return (await res.json()) as T;
}

async function waitForChromeDebugPort(
    port: number,
    timeoutMs: number,
): Promise<{ webSocketDebuggerUrl: string }> {
    const start = Date.now();
    let lastError: unknown = null;

    while (Date.now() - start < timeoutMs) {
        try {
            const version = await fetchJson<{ webSocketDebuggerUrl?: string }>(
                `http://127.0.0.1:${port}/json/version`,
            );
            if (version.webSocketDebuggerUrl) {
                return { webSocketDebuggerUrl: version.webSocketDebuggerUrl };
            }
            lastError = new Error('Missing webSocketDebuggerUrl');
        } catch (error) {
            lastError = error;
        }

        await sleep(200);
    }

    throw new Error(
        `Chrome debugging endpoint did not become ready within ${timeoutMs}ms: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
}

class CdpConnection {
    private ws: WebSocket;
    private nextId = 0;
    private pending = new Map<
        number,
        { resolve: (value: unknown) => void; reject: (reason: Error) => void; timer: ReturnType<typeof setTimeout> | null }
    >();

    private constructor(ws: WebSocket) {
        this.ws = ws;
        this.ws.addEventListener('message', (event) => {
            try {
                const data = (() => {
                    if (typeof event.data === 'string') return event.data;
                    if (event.data instanceof ArrayBuffer) {
                        return new TextDecoder().decode(new Uint8Array(event.data));
                    }
                    if (ArrayBuffer.isView(event.data)) {
                        return new TextDecoder().decode(event.data);
                    }
                    return String(event.data);
                })();
                const msg = JSON.parse(data) as { id?: number; result?: unknown; error?: { message?: string } };
                if (!msg.id) return;
                const pending = this.pending.get(msg.id);
                if (!pending) return;
                this.pending.delete(msg.id);
                if (pending.timer) clearTimeout(pending.timer);
                if (msg.error?.message) pending.reject(new Error(msg.error.message));
                else pending.resolve(msg.result);
            } catch {
                // ignore malformed events
            }
        });

        this.ws.addEventListener('close', () => {
            for (const [id, pending] of this.pending.entries()) {
                this.pending.delete(id);
                if (pending.timer) clearTimeout(pending.timer);
                pending.reject(new Error('Chrome DevTools connection closed.'));
            }
        });
    }

    static async connect(url: string, timeoutMs: number): Promise<CdpConnection> {
        const ws = new WebSocket(url);
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Timed out connecting to Chrome DevTools.')), timeoutMs);
            ws.addEventListener('open', () => {
                clearTimeout(timer);
                resolve();
            });
            ws.addEventListener('error', () => {
                clearTimeout(timer);
                reject(new Error('Failed to connect to Chrome DevTools.'));
            });
        });
        return new CdpConnection(ws);
    }

    async send<T = unknown>(
        method: string,
        params?: Record<string, unknown>,
        options?: { sessionId?: string; timeoutMs?: number },
    ): Promise<T> {
        const id = (this.nextId += 1);
        const message: Record<string, unknown> = { id, method };
        if (params) message.params = params;
        if (options?.sessionId) message.sessionId = options.sessionId;

        const timeoutMs = options?.timeoutMs ?? 15_000;

        const result = await new Promise<unknown>((resolve, reject) => {
            const timer =
                timeoutMs > 0
                    ? setTimeout(() => {
                          this.pending.delete(id);
                          reject(new Error(`CDP command timeout (${method}) after ${timeoutMs}ms.`));
                      }, timeoutMs)
                    : null;
            this.pending.set(id, {
                resolve,
                reject: (reason) => reject(reason),
                timer,
            });
            this.ws.send(JSON.stringify(message));
        });

        return result as T;
    }

    close(): void {
        try {
            this.ws.close();
        } catch {
            // ignore
        }
    }
}

/**
 * Validates cookies by fetching NotebookLM and checking for the "SNlM0e" session token
 * in the HTML response. This confirms the cookies grant authenticated access.
 */
export async function getNotebookLMCookiesViaChrome(options?: {
    timeoutMs?: number;
    debugConnectTimeoutMs?: number;
    tokenCheckTimeoutMs?: number;
    pollIntervalMs?: number;
    log?: LogFn;
    userDataDir?: string;
    chromePath?: string;
}): Promise<Record<string, string>> {
    const log = options?.log;
    const timeoutMs = options?.timeoutMs ?? 5 * 60_000;
    const debugConnectTimeoutMs = options?.debugConnectTimeoutMs ?? 30_000;
    const tokenCheckTimeoutMs = options?.tokenCheckTimeoutMs ?? 30_000;
    const pollIntervalMs = options?.pollIntervalMs ?? 2_000;
    const userDataDir = options?.userDataDir ?? resolveChromeProfileDir();

    const chromePath = options?.chromePath ?? findChromeExecutable();
    if (!chromePath) {
        throw new Error(
            'Unable to locate a Chrome/Chromium executable. Install Google Chrome or set NOTEBOOKLM_CHROME_PATH.',
        );
    }

    await mkdir(userDataDir, { recursive: true });

    const port = await getFreePort();
    log?.(`[notebooklm] Launching Chrome for cookie sync (profile: ${userDataDir})`);

    const chrome = spawn(
        chromePath,
        [
            `--remote-debugging-port=${port}`,
            `--user-data-dir=${userDataDir}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-blink-features=AutomationControlled',
            '--start-maximized',
            NOTEBOOKLM_URL,
        ],
        { stdio: 'ignore' },
    );

    let cdp: CdpConnection | null = null;
    try {
        const { webSocketDebuggerUrl } = await waitForChromeDebugPort(port, debugConnectTimeoutMs);
        cdp = await CdpConnection.connect(webSocketDebuggerUrl, debugConnectTimeoutMs);

        const { targetId } = await cdp.send<{ targetId: string }>('Target.createTarget', { url: NOTEBOOKLM_URL });
        const { sessionId } = await cdp.send<{ sessionId: string }>('Target.attachToTarget', {
            targetId,
            flatten: true,
        });

        await cdp.send('Page.enable', {}, { sessionId });
        await cdp.send('Network.enable', {}, { sessionId });

        log?.('[notebooklm] Please log in to NotebookLM in the opened browser window.');

        return await waitForSignedInCookies({
            readCookies: async () => {
                // Network.getAllCookies also returns cookies Network.getCookies misses due to URL scoping.
                const response = await cdp!.send<{ cookies?: unknown[] }>('Network.getAllCookies', {}, { sessionId, timeoutMs: 15_000 });
                const rawCookies = Array.isArray(response.cookies) ? response.cookies : [];
                return buildCookieMap(
                    rawCookies.filter(
                        (cookie): cookie is { name?: string; value?: string; domain?: string; path?: string; url?: string } =>
                            Boolean(cookie && typeof cookie === 'object'),
                    ),
                );
            },
            checkSession: (cookieMap, budgetMs) => checkSession(cookieMap, { timeoutMs: budgetMs }),
            timeoutMs,
            tokenCheckTimeoutMs,
            pollIntervalMs,
            log,
        });
    } finally {
        if (cdp) {
            try {
                await cdp.send('Browser.close', {}, { timeoutMs: 5_000 });
            } catch {
                // ignore
            }
            cdp.close();
        }

        const killTimer = setTimeout(() => {
            if (!chrome.killed) {
                try {
                    chrome.kill('SIGKILL');
                } catch {
                    // ignore
                }
            }
        }, 2_000);
        killTimer.unref?.();
        try {
            chrome.kill('SIGTERM');
        } catch {
            // ignore
        }
    }
}

/**
 * Polls the browser until the user is really signed in to NotebookLM, then returns the cookies.
 *
 * Cookie names and the tab URL prove nothing on notebook.google.com (the root serves the app shell
 * signed out), so each candidate cookie set is checked with a real request. A signed-in page without
 * a CSRF token also ends the wait: that is reported by RPCClient.init() as a skill bug instead of
 * keeping the user waiting for a sign-in that already happened. Every check is bounded by the
 * remaining budget, so the caller's cleanup runs on time.
 */
export async function waitForSignedInCookies(deps: {
    readCookies: () => Promise<Record<string, string>>;
    checkSession: (cookieMap: Record<string, string>, budgetMs: number) => Promise<SessionState>;
    timeoutMs: number;
    tokenCheckTimeoutMs: number;
    pollIntervalMs: number;
    log?: LogFn;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
}): Promise<Record<string, string>> {
    const now = deps.now ?? Date.now;
    const pause = deps.sleep ?? sleep;
    const start = now();
    let lastError: string | null = null;
    let askedToSignIn = false;
    for (;;) {
        const remaining = deps.timeoutMs - (now() - start);
        if (remaining <= 0) break;
        const cookieMap = await deps.readCookies();
        // The cookie read can take a while (CDP has its own timeout), so re-check the deadline after it.
        const budget = deps.timeoutMs - (now() - start);
        if (budget <= 0) break;
        if (hasRequiredCookies(cookieMap)) {
            try {
                const state = await deps.checkSession(cookieMap, Math.min(deps.tokenCheckTimeoutMs, budget));
                if (state !== 'signed_out') {
                    deps.log?.('[notebooklm] Signed in to NotebookLM (session verified).');
                    return cookieMap;
                }
                lastError = 'not signed in yet';
            } catch (error) {
                lastError = error instanceof SessionError ? `${error.kind}: ${error.message}` : error instanceof Error ? error.message : String(error);
            }
        } else {
            lastError = 'Google sign-in cookies not present yet';
        }
        if (!askedToSignIn) {
            deps.log?.('[notebooklm] Waiting for you to sign in to notebook.google.com in the browser window...');
            askedToSignIn = true;
        }
        const left = deps.timeoutMs - (now() - start);
        if (left <= 0) break;
        await pause(Math.min(deps.pollIntervalMs, left));
    }
    throw new Error(
        `Timed out after ${deps.timeoutMs}ms waiting for NotebookLM sign-in${lastError ? ` (last state: ${lastError})` : ''}.`,
    );
}
