# Plan: Comics artifact + Dec 2026 Gemini Notebook wire changes (v1.2.0)

Status: implemented in the working tree, not committed. Every wire shape below was captured from the
`notebook.google.com` web client on 2026-12-11 (requests intercepted in the page and not sent, except where a
live result is stated) and then exercised against a live test notebook through the skill's own code.

## Problem

1. Studio has a new artifact, **Comics** ("Customize Comic": visual style, language, format, length, sources,
   description). The skill has no type for it; `artifacts list` shows a comic as `report`
   (`inferArtifactType` default branch).
2. **Text pasted in the web app is no longer a classic source.** `GET_NOTEBOOK` (`rLM1Ne`) returns it at
   `notebook[17]` as `[id, null, [1, null, [created], null, null, [updated], true, 2], null, title]`, not in
   `notebook[1]`. `parseNotebookSources` only read `notebook[1]`, so a notebook holding only pasted text had
   "0 ready sources": `generate` failed with `INVALID_ARGUMENT` (empty source list) and `chat` ran with no sources.
3. Those sources are **referenced differently** in requests (a different slot of the same tuple):
   - `CREATE_ARTIFACT` descriptor[3]: classic `[[id]]`, note-backed `[null x6, [id, 2]]`.
   - Chat (`GenerateFreeFormStreamed`) params[0]: classic `[[id]]`, note-backed `[null, null, null, [id, 2]]`.
   - The per-type inner source list (e.g. audio descriptor[6][1][3]) stays `[[id]]` for both.
   Captured with one classic URL source and one pasted-text source in the same notebook.
4. **Media downloads fail for this account.** `fetchMediaWithCookies` sent the whole flat cookie map to every
   redirect hop. The notebook-host cookies `OSID` / `__Secure-OSID` make `lh3.google.com` bounce through
   `accounts.google.com` until the redirect limit, and make `contribution.usercontent.google.com` (comic PDF)
   answer 403. Without those two cookies both return the file (PNG 200 after 2 hops; PDF 200 directly).
5. The web client's `CREATE_ARTIFACT` capability list is now `[[1, 25, 4, 8, 10, 14, 2, 3, 6]]`
   (was `[[1, 4, 8, 2, 3, 6]]`).

## Captured comic format

- Type code `12`. Options at descriptor[38]:
  `[[instructions|null, language, style, null, null, null, format, length]]`.
- style: default `6`, watercolor `1`, kawaii `2`, fantasy `3`. format: landscape `0`, portrait `1`.
  length: one-page `1`, medium `2`, long `3`.
  Captured tuples: defaults `[null,"en",6,null,null,null,0,2]`; fantasy `[null,"en",3,…,0,2]`;
  watercolor+portrait+long `[null,"en",1,…,1,3]`; kawaii+one-page with text `["…","en",2,…,_,1]`.
- Completed `LIST_ARTIFACTS` row: `row[2] = 12`, `row[38] = [options, title, pages, pdfUrl]`, each page
  `[[pngUrl, width, height], summary, script]`. The row echoes format as a boolean (`true` = portrait).

## Changes

1. `scripts/rpc-types.ts`: `ARTIFACT_TYPE_CODE.comic = 12`; `COMIC_STYLE`, `COMIC_FORMAT`, `COMIC_LENGTH`;
   new capability list in `artifactClientOptions()`; `NOTE_SOURCE_KIND = 2`;
   `artifactSourceRef(id, kind?)` and `chatSourceRef(id, kind?)` (classic shape when `kind` is undefined).
2. `scripts/types.ts`: `'comic'` artifact type; `comicStyle|comicFormat|comicLength`;
   `ArtifactConfig.sourceKinds?: Record<id, kind>`; `ArtifactResult.pageUrls`, `filePaths`.
3. `scripts/artifact-generator.ts`: `descriptor()` takes the config and builds descriptor[3] with
   `artifactSourceRef(id, config.sourceKinds?.[id])` for every type; `buildComicParams`; `inferArtifactType`
   maps 12 to `comic`; `extractComic(row)`; `comicPagePaths()`; comic is a media type, so `poll` waits for the
   file that will be saved (PDF, or page images when the output path ends in `.png`); `download()` saves page
   PNGs (`name-1.png`, … when several) and never writes the PDF to a `.png` path. Removed unused `tripleNest`.
4. `scripts/source-manager.ts`: `SourceInfo.kind?`; `parseNoteSourceRow`; `parseNotebookSources` returns
   classic rows then `notebook[17]` rows (type `pasted_text`, status `ready`); `readySourceRefs(sources)`.
5. `scripts/chat.ts`: `sourceKinds` option; params[0] built with `chatSourceRef`.
6. `scripts/cookie-store.ts` + `scripts/rpc-client.ts`: `cookieHeaderForHost(cookieMap, hostname)` — all cookies
   for the app host; other `google.com` hosts get the account cookies without `OSID`/`__Secure-OSID` and without
   any `__Host-` cookie; every other host (including `googleusercontent.com` and `googlevideo.com`, which
   authorise through the signed URL) gets none. Used per redirect hop in the Node download path. A 120 s idle
   timeout bounds both download strategies (the cookie-less `fetch` and the Node request).
7. `scripts/main.ts`: `generate comic` (alias `comics`), `--style/--format/--length` validated against the enum
   maps before any request; default output `.pdf`; prints every saved page; `generate` and `chat` pass
   `sourceKinds` from `readySourceRefs`.
8. Docs and manifests: SKILL.md, README, CHANGELOG 1.2.0, version 1.2.0 and "comics" in all four manifests,
   eval 7, live tests use `readySourceRefs`.

## Verification done

- `bun test unit`: 96 pass (was 77). New: comic payload tuples, mixed source refs for every builder, comic row
  extraction, page paths, note-backed source parsing, chat refs, per-host cookie selection, and comic
  poll/download/createAndWait behaviour against a stubbed RPC client.
- `tsc --noEmit` clean. `scripts/check-manifests.sh --allow-skips`: manifests consistent at 1.2.0,
  `claude plugin validate` passes (Agent Plugins schema check skipped locally: no python `jsonschema`).
- Live, test notebook with one URL source and one pasted-text source:
  `sources list` shows both; `chat` answers from and cites the pasted-text source; `generate comics
  --length one_page --style watercolor --output x.png` completes and saves a 2688x1512 PNG; a kawaii portrait
  one-page comic saved as a 1-page PDF and a 1512x2688 PNG; `generate report` completes with both sources;
  `sources add-url` still lands in `notebook[1]`.

## Review round 1 (Codex as Seldon judge, 2026-12-11): approve_with_changes, 0.86

- Blocking, medium: the idle timeout did not cover the first download strategy. Fixed: both strategies are bounded.
- Cookie scope still wider than a browser's. Fixed: scoping in change 6 tightened and re-verified live
  (page PNG: `lh3.googleusercontent.com` no cookies -> `lh3.google.com` with cookies -> 200 image/png;
  PDF: 200 application/pdf).
- Tests covered helpers, not orchestration. Fixed: poll/download/createAndWait tests added.
- CLI help placed the comic output note under Report. Fixed.

## Not verified / known gaps

- Whether a completed multi-page comic row can list only some of its pages is unknown; PNG mode saves the pages
  present in the row that poll returns.

- Only one-page comics were generated live, so multi-page PNG naming is unit-tested only.
- Audio, video, slide deck and infographic downloads were not re-run with the per-host cookie change.
- `sources delete` on a note-backed source is untested (the web client may use a different RPC for it).
- Note-backed sources are reported `ready` unconditionally; no in-progress state has been observed for them.
- Kind `2` is the only kind observed. An unknown kind read from `meta[7]` is passed through as-is.
- `LIST_ARTIFACTS` still sends the short `[2]` first param (web client now sends the full capability envelope);
  it works today and is left unchanged.

## Follow-up after the eval run (2026-12-11)

Running the cases in `test/evals.json` against the live notebook changed three things in this plan:

- `notebook[17]` holds every note, not only pasted text. A row is a source only when `meta[6]` is
  `true`; plain notes (`false`, no kind) are skipped by `parseNoteSourceRow`, and `notes list`
  marks the flagged ones.
- Data tables were removed. The Studio panel no longer offers them and `CREATE_ARTIFACT` rejects
  type 9 with `INVALID_ARGUMENT` (1.1.1 fails the same way), so the type, its builder, CSV export,
  tests and eval are gone.
- Sessions expired within about six hours twice. Not fixed here; the docs now say so.
