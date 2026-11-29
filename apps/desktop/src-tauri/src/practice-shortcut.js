// A native webview has its own keyboard focus. Request the practice toolbar's chat action
// through a navigation the host cancels, without granting the site a native command.
if (['leetcode.com', 'leetcode.cn'].includes(location.hostname)) {
  let lastControl;
  document.addEventListener('focusin', event => {
    if (event.target instanceof HTMLElement && event.target !== document.body) lastControl = event.target;
  });
  window.addEventListener('lct-practice-return', () => {
    if (lastControl?.isConnected) lastControl.focus({ preventScroll: true });
  });
  window.addEventListener('keydown', event => {
    const modifier = /Mac/.test(navigator.platform) ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    if (!event.isTrusted || event.isComposing || !modifier || event.altKey) return;
    const key = event.key.toLowerCase();
    const action = ({ '=': 'larger', '+': 'larger', '-': 'smaller', '0': 'reset', j: 'ask' })[key];
    if (!action || (key === 'j' && event.shiftKey)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.repeat) location.assign('https://lct-shortcut.invalid/' + action);
  }, true);
  // The host refuses pages outside LeetCode without telling the reader. Hand a clicked link that
  // leaves LeetCode to the host, which keeps sign-in pages in the view and opens the rest in the
  // system browser.
  document.addEventListener('click', event => {
    if (!event.isTrusted || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link) return;
    let url;
    try { url = new URL(link.href, location.href); } catch { return; }
    if (url.protocol !== 'https:' || ['leetcode.com', 'leetcode.cn'].includes(url.hostname)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    location.assign('https://lct-shortcut.invalid/open?url=' + encodeURIComponent(url.href));
  }, true);
}
