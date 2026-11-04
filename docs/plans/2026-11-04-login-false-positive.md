# Plan: fix NotebookLM login false positive on notebook.google.com (v1.1.0)

## Problem (verified by an independent agent, 2026-11-04)
- `login --force` returns "NotebookLM cookies validated successfully" within seconds, before the user signs in.
  `getNotebookLMCookiesViaChrome` (skills/notebooklm/scripts/auth.ts:340-352) accepts as soon as SID and
  `__Secure-1PSID` exist (cookie-store.ts:28-31) and the tab URL is a NotebookLM host without `/login`.
- `https://notebook.google.com/` (constants.ts NOTEBOOKLM_URL) now serves a "Gemini Notebook" app shell with HTTP 200
  even with no cookies (499,307 vs 499,398 bytes with cookies; user-id WIZ key `S06Grb` empty in both). So that URL
  check proves nothing.
- `RPCClient.init()` (rpc-client.ts:240-310) fetches the root, passes the shell check, then throws
  "Failed to extract CSRF token (SNlM0e)" (rpc-client.ts:293-298). `/notebook/<id>` answers 302 to `/login?continue=…`
  with the saved cookies (OSID and __Secure-OSID present but not authenticating).
- `validateNotebookLMSession` (auth.ts:219-260) has the same weakness but is unused.
- Unknown: whether SNlM0e is absent only because the session is signed out, or because the new app no longer embeds it.

## Fix (round 2, after Codex/Seldon r1: token drift must not loop; probes must be bounded)
1. New pure module `scripts/session.ts`:
   - `inspectAppShell(html) -> { userId?: string; csrf?: string; sessionId?: string }` (regex on WIZ keys
     `S06Grb`, `SNlM0e`, `FdrFJe`; no guessing other keys).
   - `classifySession(probe) -> 'signed_out' | 'signed_in' | 'signed_in_no_csrf'`.
   - `class SessionError extends Error { kind: 'signed_out' | 'token_source_changed' | 'network' | 'unexpected' }`.
   Identity, not the CSRF token, decides "signed in": signed_in iff `userId` non-empty.
2. `checkSession(cookieMap, { timeoutMs, signal })` in session.ts: GET root with cookies, `redirect:'manual'`,
   `AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])`; returns the classification; network/timeout ->
   SessionError('network'). Never logs cookie or token values.
3. Login loop (auth.ts:321-363): after required cookies exist, call `checkSession` with
   `timeoutMs = min(tokenCheckTimeoutMs, remaining login budget)` (finally using the unused tokenCheckTimeoutMs,
   auth.ts:274). Accept when classification is `signed_in` OR `signed_in_no_csrf` (identity proven), so token
   drift exits the loop and is reported by init(), not masked as waiting. Reject `signed_out` and keep the window
   open; log "Waiting for you to sign in to notebook.google.com…" once. The tab-URL check stays only as a hint.
   The `finally` cleanup (auth.ts:364-374) still runs on timeout/abort.
4. Delete unused `validateNotebookLMSession` (auth.ts:219-260).
5. `RPCClient.init()` (rpc-client.ts:240-310) uses `inspectAppShell` and throws `SessionError('signed_out')` when
   userId is empty, `SessionError('token_source_changed')` when signed in but SNlM0e missing (message: "signed in,
   but the app no longer exposes SNlM0e; the skill needs an update" — no "login --force" advice).
6. main.ts cached-login path (main.ts:154-162): re-authenticate only on `SessionError` kind `signed_out`. For
   `token_source_changed`, `network`, `unexpected`: print the error and exit non-zero without opening Chrome
   (prevents the misleading recovery loop).
7. Tests (test/unit/session.test.ts, bun test, mocked fetch / mocked CDP `send`, synthetic fixtures with fake
   values only):
   a. inspectAppShell/classifySession for signed-out shell, signed-in, signed-in-no-csrf.
   b. checkSession aborts at its timeout (fetch that never resolves) -> SessionError('network') within budget.
   c. Login loop: browser shows a NotebookLM URL and required cookies, but checkSession says signed_out -> does
      not return; returns on signed_in; returns on signed_in_no_csrf; times out cleanly and calls Browser.close.
   d. init() error kind per fixture; main.ts login does not relaunch Chrome for token_source_changed or network.
8. Live check (manual, after the user signs in): `chat` against notebook 20e727fb-2044-4a43-9b08-a589872d0d0b.
   If `token_source_changed` occurs, capture one batchexecute request in DevTools to find the `at=` source (separate change).
9. Bump to 1.1.1 + CHANGELOG. No commit/push without user approval.

## Out of scope
Changing endpoints, RPC ids, or the chat stream format.
