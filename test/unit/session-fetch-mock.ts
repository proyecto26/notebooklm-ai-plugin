// Preloaded into a CLI subprocess: replaces fetch with a fake NotebookLM page chosen by NLM_FAKE_PAGE,
// and fails loudly if anything else is requested. Values are fake.
const page = process.env.NLM_FAKE_PAGE ?? 'signed_out';
const SHELL = (wiz: string) => `<html><script>window.WIZ_global_data = {${wiz}};</script><script>LabsTailwindUi</script></html>`;
const PAGES: Record<string, string> = {
  signed_out: SHELL('"S06Grb":"","FdrFJe":"-1"'),
  signed_in: SHELL('"S06Grb":"FAKE_USER","SNlM0e":"FAKE_CSRF:1","FdrFJe":"-2"'),
  signed_in_no_csrf: SHELL('"S06Grb":"FAKE_USER","FdrFJe":"-3"'),
};
globalThis.fetch = (async (input: unknown) => {
  const url = String(input instanceof Request ? input.url : input);
  if (page === 'network') throw new TypeError('fetch failed');
  if (!url.startsWith('https://notebook.google.com/')) throw new Error(`UNEXPECTED_FETCH ${url}`);
  return new Response(PAGES[page], { status: 200, headers: { 'content-type': 'text/html' } });
}) as typeof fetch;
