/**
 * Embedded practice workspace of the isolated desktop E2E application: the native child view,
 * its layout beside the chat and note panels, and following the page's own history.
 *
 * The problem pages come from a stand-in site served here, which only the test build accepts in
 * place of leetcode.com (see `test_site` in the native host). The real site is never requested,
 * so the result does not depend on it answering or on its bot checks.
 */
import assert from 'node:assert/strict';
import http from 'node:http';

/** Must match the origin the test build accepts. */
const SITE_PORT = 38917;
const SITE = `http://127.0.0.1:${SITE_PORT}`;

// The migration spec runs in the same profile and has its own catalog entries.
const problems = [
  { id: '990001', title: 'Two Sum', difficulty: 'Easy', tags: ['Array'], titleSlug: 'two-sum', url: SITE + '/problems/two-sum/' },
  { id: '990002', title: 'Add Two Numbers', difficulty: 'Medium', tags: ['Linked List'], titleSlug: 'add-two-numbers', url: SITE + '/problems/add-two-numbers/' },
];

describe('embedded LeetCode practice', () => {
  let site;
  before(async () => {
    site = http.createServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end('<!doctype html><title>Stand-in problem page</title><main style="font: 16px sans-serif; padding: 24px">Stand-in problem page</main>');
    });
    await new Promise((resolve, reject) => site.once('error', reject).listen(SITE_PORT, '127.0.0.1', resolve));
  });
  after(async () => {
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
  });

  it('follows native problem history, keeps drafts with their problems, and preserves reading width', async () => {
    // One pass through the workspace is a single script; the driver's default allows it 30 seconds.
    await browser.setTimeout({ script: 100000 });
    await browser.waitUntil(async () => (await browser.execute(() => window.__TAURI_INTERNALS__?.invoke('get_desktop_status')))?.state === 'ready');
    await browser.execute(async (problems) => {
      const core = window.__TAURI_INTERNALS__;
      async function request(method, path, data) {
        const result = await core.invoke('api_request', { method, path: '/api/v1' + path,
          headers: { 'Content-Type': 'application/json' }, body: data === undefined ? null : JSON.stringify(data) });
        if (result.status !== 200) throw new Error(`Could not prepare test catalog: ${method} ${path} returned ${result.status}`);
        return JSON.parse(result.body);
      }
      const preview = await request('POST', '/imports/preview', { content: problems.map(problem => JSON.stringify(problem)).join('\n') });
      await request('POST', '/imports', { previewId: preview.previewId });
      for (const expected of problems) {
        const { problem } = await request('GET', `/catalog/problems/${expected.id}`);
        if (problem?.url !== expected.url) throw new Error(`Catalog fixture ${expected.id} has URL ${problem?.url}`);
      }
    }, problems);
    // Reload the renderer's stale catalog. The embedded driver returns before reload completes,
    // so set the route on the old document and wait for the new one to render that route.
    const previousDocument = await browser.execute(() => {
      history.replaceState(history.state, '', '#problems');
      return performance.timeOrigin;
    });
    await browser.refresh();
    let catalog;
    await browser.waitUntil(async () => {
      catalog = await browser.execute((problem, before) => {
        const view = document.querySelector('#view-problems');
        return {
          reloaded: performance.timeOrigin !== before,
          route: location.hash,
          link: view?.querySelector(`a[data-practice-id="${problem.id}"]`)?.href ?? null,
          alerts: [...(view?.querySelectorAll('[role="alert"]') ?? [])].map(alert => alert.textContent),
        };
      }, problems[0], previousDocument);
      return catalog?.reloaded && catalog.link === problems[0].url;
    }, { timeoutMsg: 'The refreshed Problems view did not render the local practice fixture' }).catch(error => {
      throw new Error(`${error.message}. Last catalog state: ${JSON.stringify(catalog)}`, { cause: error });
    });
    const widths = [1280, 1600];
    // The embedded driver's window lookup only supports single-webview windows, and once a native
    // child has opened and closed it no longer reaches the renderer. Run every width in one script
    // in the main renderer and return the results after the last child has closed.
    const results = await browser.executeAsync(async (widths, [firstProblem, secondProblem], done) => {
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      let waiting = 'the workspace to open';
      async function until(read) {
        waiting = String(read).slice(0, 140);
        const start = Date.now();
        // A native view that is still being created or resized can refuse a read; that is "not yet".
        let refusal = '';
        while (Date.now() - start < 18000) {
          try {
            const value = await read();
            if (value) return value;
          } catch (error) { refusal = ' (last error: ' + error + ')'; }
          await sleep(80);
        }
        throw new Error('Timed out waiting for ' + String(read).slice(0, 140) + refusal);
      }
      const results = [];
      for (const width of widths) {
        await window.__TAURI__.window.getCurrentWindow().setSize(new window.__TAURI__.dpi.LogicalSize(width, 800));
        // A screen narrower than the request gives what it has; the layout checks below read the real width.
        await until(() => Math.abs(window.innerWidth - width) <= 20).catch(() => {});
        let result;
        const run = async () => {
          const link = document.querySelector(`a[data-practice-id="${firstProblem.id}"]`);
          if (link?.href !== firstProblem.url) throw new Error('The first practice link must point to the local fixture');
          link.click();
          const dialog = await until(() => document.querySelector('dialog.practice-workspace[open]'));
          const page = dialog.querySelector('.practice-page');
          const getPage = async () => (await window.__TAURI__.webview.getAllWebviews()).find(view => view.label.startsWith('practice-page'));
          const child = await until(getPage);
          const chrome = dialog.querySelector('header');
          const toggle = chrome.querySelector('[data-practice-chat-toggle]');
          const onProblem = await until(async () => (await window.__TAURI__.core.invoke('practice_location')) === firstProblem.url);
          const nativeWindow = window.__TAURI__.window.getCurrentWindow();
          async function toolbarClear() {
            const [host, size, position] = await Promise.all([nativeWindow.innerSize(), child.size(), child.position()]);
            const scale = host.width / window.innerWidth;
            const toolbar = chrome.getBoundingClientRect();
            const slot = page.getBoundingClientRect();
            // Native coordinates may include the title bar above the renderer's CSS viewport.
            const toolbarBottom = host.height - (window.innerHeight - toolbar.bottom) * scale;
            const controlsFit = [...chrome.children].every(control => {
              const box = control.getBoundingClientRect();
              return box.left >= 0 && box.right <= window.innerWidth && box.top >= 0 && box.bottom <= toolbar.bottom;
            });
            return controlsFit && Math.abs(position.y - toolbarBottom) <= scale
              && Math.abs(size.width - slot.width * scale) <= scale
              && Math.abs(position.y + size.height - host.height) <= scale;
          }
          await until(toolbarClear);
          if (window.innerWidth === 1280) {
            const resize = async width => {
              await nativeWindow.setSize(new window.__TAURI__.dpi.LogicalSize(width, 700));
              await until(() => window.innerWidth === width);
              await until(toolbarClear);
            };
            await resize(1024);
            await resize(1330);
            await nativeWindow.setFullscreen(true);
            await until(() => nativeWindow.isFullscreen());
            await until(toolbarClear);
            await nativeWindow.setFullscreen(false);
            await until(async () => !(await nativeWindow.isFullscreen()));
            await resize(1280);
          }
          const before = await child.size();
          toggle.click();
          await until(() => dialog.querySelector('.chat-panel'));
          const wide = window.innerWidth >= 1500;
          if (wide) {
            await until(async () => (await child.size()).width < before.width);
            await until(toolbarClear);
            const divider = dialog.querySelector('[role="separator"]');
            const key = value => divider.dispatchEvent(new KeyboardEvent('keydown', { key: value, bubbles: true }));
            key('Enter');
            await until(toolbarClear);
            const start = page.getBoundingClientRect().width;
            key('ArrowLeft');
            await until(() => page.getBoundingClientRect().width < start - 10);
            await until(toolbarClear);
            key('Enter');
            await until(() => page.getBoundingClientRect().width === start);
            await until(toolbarClear);
          } else await until(() => page.getBoundingClientRect().width === 0);
          const chatWidth = dialog.querySelector('.chat-panel').getBoundingClientRect().width;
          const siteWidth = page.getBoundingClientRect().width;
          chrome.querySelector('[role="tab"][id$="-note"]').click();
          const noteField = () => dialog.querySelector('.practice-note-slot:not([hidden]) textarea:not(:disabled)');
          const edit = (field, value) => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, value);
            field.dispatchEvent(new Event('input', { bubbles: true }));
          };
          const firstNote = await until(noteField);
          const initialText = firstNote.value;
          const editor = firstNote.closest('.practice-note-editor');
          edit(firstNote, '');
          (await until(() => editor.querySelector('.nw-editor-empty-template'))).click();
          await until(() => firstNote.value.includes('##'));
          edit(firstNote, 'Complement');
          firstNote.setSelectionRange(0, firstNote.value.length);
          (await until(() => editor.querySelector('button[aria-label="Bold"], button[aria-label="粗体"]'))).click();
          await until(() => firstNote.value === '**Complement**');
          const views = editor.querySelectorAll('.nw-view-btn');
          views[1].click();
          await until(() => editor.querySelector('.notes-preview-pane strong')?.textContent === 'Complement');
          const source = firstNote.getBoundingClientRect();
          const preview = editor.querySelector('.notes-preview-pane').getBoundingClientRect();
          if (wide ? preview.top < source.bottom : preview.left < source.right) {
            throw new Error('Preview does not fit the available panel width');
          }
          views[0].click();
          editor.querySelector('.nw-ai-btn').click();
          const review = await until(() => dialog.querySelector('[data-overlay-host] [role="dialog"]'));
          await until(() => page.getBoundingClientRect().width === 0);
          if (review.closest('[inert]')) throw new Error('The format review cannot receive input');
          review.querySelector('.overlay-header button').click();
          await until(() => !dialog.querySelector('[data-overlay-host]'));
          if (wide) await until(toolbarClear);
          const draft = initialText + '\nCheck the complement.';
          edit(firstNote, draft);
          // At narrow widths the Note tab hides the native page until the reader enables split view.
          const pin = wide ? null : chrome.querySelector('button[aria-pressed]');
          if (pin) {
            pin.click();
            await until(toolbarClear);
          }
          const title = chrome.querySelector('.practice-title');
          async function move(back, problem) {
            const expectedTitle = `#${problem.id} ${problem.title}`;
            await window.__TAURI__.core.invoke('practice_test_history', { back });
            await until(async () => {
              const url = await window.__TAURI__.core.invoke('practice_location');
              if (url !== problem.url || !title.textContent.includes(expectedTitle)) {
                throw new Error(`Expected ${expectedTitle} at ${problem.url}, saw ${title.textContent} at ${url}`);
              }
              return true;
            });
          }
          await move(false, secondProblem);
          const secondNote = await until(noteField);
          if (secondNote.value === draft) throw new Error('Draft appeared on the wrong problem');
          const saved = secondNote.value.trimEnd() === 'Carry the one.' ? 'Check the last carry.\n' : 'Carry the one.\n';
          edit(secondNote, saved);
          (await until(() => secondNote.closest('.practice-note-editor').querySelector('footer button:not(:disabled)'))).click();
          await until(async () => {
            const response = await window.__TAURI__.core.invoke('api_request', {
              method: 'GET', path: `/api/v1/notes/${secondProblem.id}`, headers: {}, body: null,
            });
            return JSON.parse(response.body).note?.content === saved;
          });
          await move(true, firstProblem);
          if ((await until(noteField)).value !== draft) throw new Error('Back lost the first draft');
          edit(noteField(), initialText);
          if (pin) {
            pin.click();
            await until(() => page.getBoundingClientRect().width === 0);
          }
          chrome.querySelector('[role="tab"][id$="-chat"]').click();
          await until(() => dialog.querySelector('.chat-panel'));
          const options = chrome.querySelector('button[aria-controls$="-options"]');
          options.click();
          const zoom = await until(() => chrome.querySelector('select'));
          zoom.value = '150';
          zoom.dispatchEvent(new Event('change', { bubbles: true }));
          await until(() => page.getBoundingClientRect().width === 0);
          zoom.value = '100';
          zoom.dispatchEvent(new Event('change', { bubbles: true }));
          if (wide) await until(toolbarClear);
          options.click();
          if (wide) await until(toolbarClear);
          dialog.querySelector('.chat-panel').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
          await until(() => !dialog.querySelector('.chat-panel'));
          await until(async () => (await child.size()).width === before.width);
          // The layout viewport: `innerWidth` would also count a scrollbar of the page behind the workspace.
          return { wide, onProblem, chatWidth, siteWidth, fullWidth: page.getBoundingClientRect().width, viewport: document.documentElement.clientWidth };
        };
        // A step that never settles would otherwise end as the driver's script timeout, which names nothing.
        const stalled = sleep(45000).then(() => { throw new Error('Stalled after waiting for ' + waiting); });
        try { result = await Promise.race([run(), stalled]); }
        catch (error) { result = { error: `${error} (last wait: ${waiting})` }; }
        finally {
          document.querySelector('.practice-toolbar button')?.click();
          await sleep(350);
          document.querySelector('.practice-note-conflict button.text-link')?.click();
          if (document.querySelector('dialog.practice-workspace[open]')) {
            await window.__TAURI__.core.invoke('practice_close');
          }
          // The driver's next command must not reach the native child while it is being destroyed.
          for (let tries = 0; tries < 60 && (await window.__TAURI__.webview.getAllWebviews()).some(view => view.label.startsWith('practice-page')); tries += 1) await sleep(80);
          await sleep(350);
        }
        results.push(result);
        if (result.error) break;
      }
      done(results);
    }, widths, problems);
    for (const [index, result] of results.entries()) {
      assert.ok(!result.error, result.error);
      assert.equal(result.onProblem, true);
      assert.equal(result.wide, widths[index] >= 1500);
      assert.equal(result.fullWidth, result.viewport);
      if (result.wide) assert.ok(result.siteWidth >= 1100 && result.chatWidth >= 390);
      else assert.ok(result.siteWidth === 0 && result.chatWidth >= 600);
      console.log('Practice layout', result);
    }
    assert.equal(results.length, widths.length);
  });
});
