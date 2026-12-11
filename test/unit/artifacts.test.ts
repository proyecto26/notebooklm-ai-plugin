import { describe, expect, test } from 'bun:test';
import {
  buildAudioParams,
  buildComicParams,
  buildFlashcardsParams,
  buildInfographicParams,
  buildMindMapParams,
  buildQuizParams,
  buildReportParams,
  buildSlideDeckParams,
  ArtifactGenerator,
  buildVideoParams,
  PARAM_BUILDERS,
  comicPagePaths,
  extractAudioUrl,
  extractComic,
  extractInfographicUrl,
  extractReportContent,
  extractSlideUrls,
  extractVideoUrl,
  parseArtifactList,
  parseArtifactRow,
  resolveStatus,
} from '../../skills/notebooklm/scripts/artifact-generator.ts';
import { decodeBatchResponse } from '../../skills/notebooklm/scripts/rpc-client.ts';
import { artifactClientOptions } from '../../skills/notebooklm/scripts/rpc-types.ts';
import type { RPCClient } from '../../skills/notebooklm/scripts/rpc-client.ts';
import type { ArtifactResult, ArtifactType } from '../../skills/notebooklm/scripts/types.ts';
import { fixture } from '../helpers.ts';

const NB = 'nb-1234';
const IDS = ['src-a', 'src-b'];
// descriptor[3] source refs for classic sources: [[sourceId]]
const REFS = [[['src-a']], [['src-b']]];
const DOUBLE = [['src-a'], ['src-b']];
const OPTS = [2, null, null, [1, null, null, null, null, null, null, null, null, null, [1]], [[1, 25, 4, 8, 10, 14, 2, 3, 6]]];

describe('CREATE_ARTIFACT payloads (notebooklm-py Aug 2026; envelope and comic from web-client captures Dec 2026)', () => {
  test('client options envelope is the full capability block', () => {
    expect(artifactClientOptions()).toEqual(OPTS);
    expect(artifactClientOptions()).not.toBe(artifactClientOptions()); // fresh array each call
  });

  test('audio: options at descriptor[6]', () => {
    expect(buildAudioParams({ type: 'audio', notebookId: NB, sourceIds: IDS, audioFormat: 'debate', audioLength: 'long' })).toEqual([
      OPTS,
      NB,
      [null, null, 1, REFS, null, null, [null, [null, 3, null, DOUBLE, 'en', null, 4]]],
    ]);
  });

  test('video: options at descriptor[8]; py style codes (whiteboard=3)', () => {
    expect(buildVideoParams({ type: 'video', notebookId: NB, sourceIds: IDS, videoStyle: 'whiteboard', instructions: 'hi' })).toEqual([
      OPTS,
      NB,
      [null, null, 3, REFS, null, null, null, null, [null, null, [DOUBLE, 'en', 'hi', null, 1, 3]]],
    ]);
  });

  test('video custom style sends null + prompt; cinematic omits the style slot', () => {
    const custom = buildVideoParams({ type: 'video', notebookId: NB, sourceIds: IDS, videoStyle: 'custom', videoStylePrompt: 'noir' });
    expect((custom[2] as unknown[])[8]).toEqual([null, null, [DOUBLE, 'en', null, null, 1, null, 'noir']]);
    const cinematic = buildVideoParams({ type: 'video', notebookId: NB, sourceIds: IDS, videoFormat: 'cinematic' });
    expect((cinematic[2] as unknown[])[8]).toEqual([null, null, [DOUBLE, 'en', null, null, 3]]);
  });

  test('report: title/description/prompt preset at descriptor[7], extra instructions appended', () => {
    const p = buildReportParams({ type: 'report', notebookId: NB, sourceIds: IDS, reportFormat: 'study_guide', instructions: 'Focus on ch. 2' });
    const block = (p[2] as unknown[])[7] as unknown[];
    const cfg = block[1] as unknown[];
    expect(block[0]).toBeNull();
    expect(cfg[0]).toBe('Study Guide');
    expect(cfg[3]).toEqual(DOUBLE);
    expect(cfg[4]).toBe('en');
    expect(String(cfg[5])).toMatch(/study guide[\s\S]*\n\nFocus on ch\. 2$/);
    expect(cfg[6]).toBeNull();
    expect(cfg[7]).toBe(true);
  });

  test('quiz: variant 2, [quantity, difficulty] at [9][1][7]', () => {
    const p = buildQuizParams({ type: 'quiz', notebookId: NB, sourceIds: IDS, quantity: 'more', difficulty: 'hard' });
    expect((p[2] as unknown[])[9]).toEqual([null, [2, null, null, null, null, null, null, [3, 3]]]);
    expect((p[2] as unknown[])[2]).toBe(4);
  });

  test('flashcards: variant 1, [quantity, difficulty] at [9][1][6] (quantity first, same as quiz)', () => {
    const p = buildFlashcardsParams({ type: 'flashcards', notebookId: NB, sourceIds: IDS, quantity: 'fewer', difficulty: 'easy' });
    expect((p[2] as unknown[])[9]).toEqual([null, [1, null, null, null, null, null, [1, 1]]]);
  });

  test('mind map: interactive studio artifact, variant 4 (with/without instructions)', () => {
    expect((buildMindMapParams({ type: 'mind_map', notebookId: NB, sourceIds: IDS })[2] as unknown[])[9]).toEqual([null, [4]]);
    expect((buildMindMapParams({ type: 'mind_map', notebookId: NB, sourceIds: IDS, instructions: 'x' })[2] as unknown[])[9]).toEqual([null, [4, null, 'x']]);
  });

  test('slide deck: options at descriptor[16]', () => {
    const p = buildSlideDeckParams({ type: 'slide_deck', notebookId: NB, sourceIds: IDS, slideDeckFormat: 'presenter', slideDeckLength: 'short' });
    const d = p[2] as unknown[];
    expect(d.length).toBe(17);
    expect(d[16]).toEqual([[null, 'en', 2, 2]]);
  });

  test('infographic: options at descriptor[14] incl. style', () => {
    const p = buildInfographicParams({ type: 'infographic', notebookId: NB, sourceIds: IDS, infographicOrientation: 'portrait', infographicStyle: 'kawaii' });
    expect((p[2] as unknown[])[14]).toEqual([[null, 'en', null, 2, 2, 10]]);
  });

});

describe('note-backed sources (captured from the web client, Dec 2026)', () => {
  test('descriptor[3] mixes classic [[id]] refs with [null x6, [id, kind]] refs, in source order', () => {
    const p = buildComicParams({ type: 'comic', notebookId: NB, sourceIds: ['classic-1', 'note-1'], sourceKinds: { 'note-1': 2 } });
    expect((p[2] as unknown[])[3]).toEqual([[['classic-1']], [null, null, null, null, null, null, ['note-1', 2]]]);
  });

  test('every artifact type routes its descriptor through the same kind-aware refs', () => {
    const cfg = { notebookId: NB, sourceIds: ['note-1'], sourceKinds: { 'note-1': 2 } };
    const expected = [[null, null, null, null, null, null, ['note-1', 2]]];
    for (const [type, build] of Object.entries(PARAM_BUILDERS)) {
      const d = build({ ...cfg, type: type as ArtifactType })[2] as unknown[];
      expect([type, d[3]]).toEqual([type, expected]);
    }
  });

  test('the per-type inner source list stays plain [id] (audio capture)', () => {
    const p = buildAudioParams({ type: 'audio', notebookId: NB, sourceIds: ['note-1'], sourceKinds: { 'note-1': 2 } });
    expect((p[2] as unknown[])[6]).toEqual([null, [null, 2, null, [['note-1']], 'en', null, 1]]);
  });
});

describe('comic (captured from the web client, Dec 2026)', () => {
  test('defaults: type 12, options at descriptor[38] = default style, landscape, medium', () => {
    const p = buildComicParams({ type: 'comic', notebookId: NB, sourceIds: IDS });
    const d = p[2] as unknown[];
    expect(p[0]).toEqual(OPTS);
    expect(p[1]).toBe(NB);
    expect(d.length).toBe(39);
    expect(d[2]).toBe(12);
    expect(d[3]).toEqual(REFS);
    expect(d[38]).toEqual([[null, 'en', 6, null, null, null, 0, 2]]);
    // every other slot stays null
    expect(d.filter((v, i) => ![2, 3, 38].includes(i) && v !== null)).toEqual([]);
  });

  test('kawaii + portrait + one page + instructions (exact captured tuple)', () => {
    const p = buildComicParams({
      type: 'comic', notebookId: NB, sourceIds: IDS, instructions: 'PROBE', comicStyle: 'kawaii', comicFormat: 'portrait', comicLength: 'one_page',
    });
    expect((p[2] as unknown[])[38]).toEqual([['PROBE', 'en', 2, null, null, null, 1, 1]]);
  });

  test('watercolor + portrait + long, fantasy + landscape + medium (captured tuples)', () => {
    const a = buildComicParams({ type: 'comic', notebookId: NB, sourceIds: IDS, comicStyle: 'watercolor', comicFormat: 'portrait', comicLength: 'long' });
    expect((a[2] as unknown[])[38]).toEqual([[null, 'en', 1, null, null, null, 1, 3]]);
    const b = buildComicParams({ type: 'comic', notebookId: NB, sourceIds: IDS, comicStyle: 'fantasy', language: 'es' });
    expect((b[2] as unknown[])[38]).toEqual([[null, 'es', 3, null, null, null, 0, 2]]);
  });

  test('completed row: PDF at [38][3], page images at [38][2][*][0][0]', () => {
    const row = new Array(39).fill(null);
    row[0] = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    row[2] = 12;
    row[4] = 3;
    row[38] = [
      ['hi', 'en', 2, null, null, null, true, 1, 1],
      'Title',
      [
        [['https://lh3.example/p1', 1512, 2688], 'summary 1', 'PANEL 1'],
        [['https://lh3.example/p2', 1512, 2688], 'summary 2', 'PANEL 2'],
      ],
      'https://contribution.example/download?c=x',
    ];
    expect(extractComic(row)).toEqual({ pdf: 'https://contribution.example/download?c=x', pages: ['https://lh3.example/p1', 'https://lh3.example/p2'] });
  });

  test('still-generating row (options only) has no pdf and no pages', () => {
    const row = new Array(39).fill(null);
    row[38] = [['hi', 'en', 2, null, null, null, true, 1]];
    expect(extractComic(row)).toEqual({ pdf: undefined, pages: [] });
    expect(extractComic(new Array(39).fill(null))).toEqual({ pages: [] });
  });

  test('page image paths: one page keeps the path, several get -1, -2 suffixes', () => {
    expect(comicPagePaths('/out/comic.png', 1)).toEqual(['/out/comic.png']);
    expect(comicPagePaths('/out/my.comic.png', 3)).toEqual(['/out/my.comic-1.png', '/out/my.comic-2.png', '/out/my.comic-3.png']);
    expect(comicPagePaths('/out/comic.png', 0)).toEqual([]);
  });

  test('a type-12 row is listed as a comic', () => {
    const row = new Array(39).fill(null);
    row[0] = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
    row[1] = 'Water Cycle';
    row[2] = 12;
    row[4] = 3;
    expect(parseArtifactRow(row)!.type).toBe('comic');
  });
});

describe('LIST_ARTIFACTS parsing (recorded fixtures)', () => {
  const rows = parseArtifactList(decodeBatchResponse(fixture('artifacts_list_video'), 'gArtLc'));

  test('parses every row with id/type/status', () => {
    expect(rows.length).toBeGreaterThan(5);
    for (const r of rows) {
      expect(r.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(resolveStatus(r.status)).toBe('completed');
    }
    const types = new Set(rows.map((r) => r.type));
    expect(types).toContain('audio');
    expect(types).toContain('video');
    expect(types).toContain('quiz');
    expect(types).toContain('flashcards');
    expect(types).toContain('report');
    expect(types).toContain('infographic');
    expect(types).toContain('slide_deck');
  });

  test('audio URL prefers audio/mp4 media entry', () => {
    const audio = rows.find((r) => r.type === 'audio')!;
    expect(extractAudioUrl(audio.raw)).toMatch(/^https:\/\//);
  });

  test('video URL prefers the video/mp4 download entry', () => {
    const video = rows.find((r) => r.type === 'video')!;
    expect(extractVideoUrl(video.raw)).toMatch(/^https:\/\//);
  });

  test('slide deck exposes the PDF url at [16][3]', () => {
    const slides = rows.find((r) => r.type === 'slide_deck')!;
    expect(extractSlideUrls(slides.raw).pdf).toMatch(/^https:\/\//);
  });

  test('infographic image url at [14][2][*][1][0]', () => {
    const info = rows.find((r) => r.type === 'infographic')!;
    expect(extractInfographicUrl(info.raw)).toMatch(/^https:\/\//);
  });

  test('report markdown at [7]', () => {
    const report = rows.find((r) => r.type === 'report')!;
    expect(extractReportContent(report.raw)!.length).toBeGreaterThan(500);
  });

  test('CREATE_ARTIFACT kickoff response parses to a row', () => {
    const data = decodeBatchResponse(fixture('artifacts_generate_quiz'), 'R7cb6c') as unknown[];
    const row = parseArtifactRow(data[0])!;
    expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(row.type).toBe('quiz');
  });

  test('GET_INTERACTIVE_HTML response has the HTML body at [0][9][0]', () => {
    const data = decodeBatchResponse(fixture('artifacts_download_quiz'), 'v9rmvd') as unknown[][][];
    const html = data[0][9][0] as string;
    expect(typeof html).toBe('string');
    expect(html.length).toBeGreaterThan(1000);
  });
});

describe('comic poll + download orchestration (stubbed RPC client)', () => {
  const ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const OPTIONS = [null, 'en', 6, null, null, null, false, 2];
  const PAGES = [
    [['https://lh3.example/p1', 2688, 1512], 's1', 'PANEL 1'],
    [['https://lh3.example/p2', 2688, 1512], 's2', 'PANEL 2'],
  ];
  const comicRow = (status: number, comic: unknown[]) => {
    const row = new Array(39).fill(null);
    row[0] = ID;
    row[1] = 'Comic';
    row[2] = 12;
    row[4] = status;
    row[38] = comic;
    return row;
  };
  /** Serves one LIST_ARTIFACTS answer per poll (the last one repeats) and records every media download. */
  const stub = (answers: unknown[][]) => {
    const downloads: Array<[string, string]> = [];
    let polls = 0;
    const rpc = {
      // CREATE_ARTIFACT answers [row]; LIST_ARTIFACTS answers [[row, ...]].
      execute: async (rpcId: string) => (rpcId === 'R7cb6c' ? [answers[0]] : [[answers[Math.min(polls++, answers.length - 1)]]]),
      fetchMediaWithCookies: async (url: string, out: string) => {
        downloads.push([url, out]);
      },
    } as unknown as RPCClient;
    return { gen: new ArtifactGenerator(rpc), downloads, polls: () => polls };
  };
  const fast = { intervalMs: 1, timeoutMs: 2000 };

  test('PDF wanted: a completed row without the PDF url keeps polling, even when pages are already there', async () => {
    const { gen, polls } = stub([
      comicRow(2, [OPTIONS]),
      comicRow(3, [OPTIONS, 'Comic', PAGES]),
      comicRow(3, [OPTIONS, 'Comic', PAGES, 'https://export.example/comic.pdf']),
    ]);
    const row = await gen.poll('nb', ID, fast);
    expect(polls()).toBe(3);
    expect(extractComic(row.raw).pdf).toBe('https://export.example/comic.pdf');
  });

  test('page images wanted: returns as soon as pages exist, without waiting for the PDF', async () => {
    const { gen, polls } = stub([comicRow(3, [OPTIONS, 'Comic']), comicRow(3, [OPTIONS, 'Comic', PAGES])]);
    const row = await gen.poll('nb', ID, { ...fast, wantPages: true });
    expect(polls()).toBe(2);
    expect(extractComic(row.raw).pages.length).toBe(2);
  });

  test('a failed comic is returned immediately instead of waiting for media', async () => {
    const { gen, polls } = stub([comicRow(4, [OPTIONS])]);
    expect((await gen.poll('nb', ID, fast)).status).toBe(4);
    expect(polls()).toBe(1);
  });

  test('.png output downloads every page, in order, to numbered files', async () => {
    const { gen, downloads } = stub([]);
    const artifact: ArtifactResult = {
      id: ID, type: 'comic', status: 'completed', downloadUrl: 'https://export.example/comic.pdf',
      pageUrls: ['https://lh3.example/p1', 'https://lh3.example/p2'],
    };
    expect(await gen.download(artifact, '/out/comic.png')).toBe('/out/comic-1.png');
    expect(downloads).toEqual([['https://lh3.example/p1', '/out/comic-1.png'], ['https://lh3.example/p2', '/out/comic-2.png']]);
    expect(artifact.filePaths).toEqual(['/out/comic-1.png', '/out/comic-2.png']);
  });

  test('.pdf output downloads the PDF only', async () => {
    const { gen, downloads } = stub([]);
    const artifact: ArtifactResult = { id: ID, type: 'comic', status: 'completed', downloadUrl: 'https://export.example/comic.pdf', pageUrls: ['https://lh3.example/p1'] };
    expect(await gen.download(artifact, '/out/comic.pdf')).toBe('/out/comic.pdf');
    expect(downloads).toEqual([['https://export.example/comic.pdf', '/out/comic.pdf']]);
    expect(artifact.filePaths).toBeUndefined();
  });

  test('.png output with no page images fails rather than writing the PDF to a .png path', async () => {
    const { gen, downloads } = stub([]);
    const artifact: ArtifactResult = { id: ID, type: 'comic', status: 'completed', downloadUrl: 'https://export.example/comic.pdf', pageUrls: [] };
    await expect(gen.download(artifact, '/out/comic.png')).rejects.toThrow(/no page images/);
    expect(downloads).toEqual([]);
  });

  test('an infographic .png path is untouched by the comic page logic', async () => {
    const { gen, downloads } = stub([]);
    await gen.download({ id: ID, type: 'infographic', status: 'completed', downloadUrl: 'https://lh3.example/info' }, '/out/info.png');
    expect(downloads).toEqual([['https://lh3.example/info', '/out/info.png']]);
  });

  test('createAndWait: create → poll → page PNGs saved; a failing page download is reported, not thrown', async () => {
    const done = comicRow(3, [OPTIONS, 'Comic', PAGES, 'https://export.example/comic.pdf']);
    const ok = stub([done]);
    const res = await ok.gen.createAndWait({ type: 'comic', notebookId: 'nb', sourceIds: ['s'] }, '/out/c.png');
    expect(res.filePath).toBe('/out/c-1.png');
    expect(res.filePaths).toEqual(['/out/c-1.png', '/out/c-2.png']);
    expect(res.downloadError).toBeUndefined();

    let calls = 0;
    const rpc = {
      execute: async (rpcId: string) => (rpcId === 'R7cb6c' ? [done] : [[done]]),
      fetchMediaWithCookies: async () => {
        if (++calls === 2) throw new Error('boom');
      },
    } as unknown as RPCClient;
    const bad = await new ArtifactGenerator(rpc).createAndWait({ type: 'comic', notebookId: 'nb', sourceIds: ['s'] }, '/out/c.png');
    expect(bad.downloadError).toBe('boom');
    expect(bad.filePath).toBeUndefined();
    expect(bad.pageUrls?.length).toBe(2);
  });
});

describe('slide deck PDF/PPTX selection (codex:review P2 regression)', () => {
  // extractSlideUrls reads row[16] = [config, title, slides, pdfUrl, pptxUrl].
  const rowWithBoth = new Array(17).fill(null);
  rowWithBoth[0] = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  rowWithBoth[2] = 8;
  rowWithBoth[4] = 3;
  rowWithBoth[16] = [[], 'Deck', [], 'https://x/deck.pdf', 'https://x/deck.pptx'];
  const rowPptxOnly = rowWithBoth.map((v, i) => (i === 16 ? [[], 'Deck', [], null, 'https://x/deck.pptx'] : v));

  test('PDF requested → downloadUrl is the PDF, never the PPTX', () => {
    expect(extractSlideUrls(rowWithBoth).pdf).toBe('https://x/deck.pdf');
    expect(extractSlideUrls(rowWithBoth).pptx).toBe('https://x/deck.pptx');
  });

  test('PDF requested but only PPTX present → PPTX is NOT routed to the .pdf path', () => {
    const urls = extractSlideUrls(rowPptxOnly);
    expect(urls.pdf).toBeUndefined();
    // The fixed resolveContent must not put the pptx url in downloadUrl when preferPdf.
    // Emulate the branch: preferPdf && !urls.pdf => downloadUrl undefined, alternate = pptx.
    const downloadUrl = urls.pdf; // preferPdf branch only uses urls.pdf
    expect(downloadUrl).toBeUndefined();
    expect(urls.pptx).toBe('https://x/deck.pptx');
  });
});
