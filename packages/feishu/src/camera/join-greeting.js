// Runs in Nexus's own dedicated browser, in the extension's isolated world.
// Only a fixed introduction can be sent; meeting text cannot change this action.
(() => {
  const MESSAGE =
    '大家好，我是 Nexus，面向公司所有人的协同伙伴 Co-Agent。会上我会持续听取讨论；需要我参与时，请直接叫我 Nexus。';
  const visible = (e) => Boolean(e && e.getClientRects().length);
  const normalize = (text) => String(text || '').replace(/\s/g, '');
  let admission = null,
    busy = false;
  const status = (value) => {
    if (document.documentElement) document.documentElement.dataset.nexusJoinGreeting = value;
  };
  const button = (icon) =>
    [...document.querySelectorAll('button')].find(
      (e) => visible(e) && e.querySelector('svg[data-icon="' + icon + '"]'),
    );
  const report = (value) => {
    if (admission) admission.status = value;
    status(value);
  };
  function check() {
    if (busy) return;
    busy = true;
    try {
      const match = location.pathname.match(/^\/w\/meeting\/(\d{9,12})(?:\/|$)/);
      // A genuine leave navigates away. Temporary toolbar re-renders do not
      // reset a sent/submitted introduction and cannot create another send.
      if (!match) {
        admission = null;
        status('not_in_meeting');
        return;
      }
      if (!button('CallEndFilled') || !/Nexus\s*\((?:Me|我)\)/i.test(document.body?.innerText || '')) return;
      const key = match[1];
      if (admission?.key !== key) {
        admission = { key, status: 'waiting', openedAt: 0, submittedAt: null };
        status('waiting_for_chat');
      }
      if (admission.status === 'sent') return;
      const topic = normalize(document.title.replace(/\s*[-–|]\s*(?:Feishu|飞书).*$/i, ''));
      const editor = [...document.querySelectorAll('pre.lark-editor[contenteditable="true"]')].find(
        (e) => visible(e) && topic && normalize(e.dataset.text).endsWith(topic),
      );
      if (admission.submittedAt !== null) {
        // A visible delivered message plus cleared composer is the local send
        // receipt. On an ambiguous outcome never press Enter a second time.
        if (
          editor &&
          !normalize(editor.textContent).includes(normalize(MESSAGE)) &&
          (document.body.innerText || '').includes(MESSAGE)
        )
          report('sent');
        else if (Date.now() - admission.submittedAt > 10000) report('delivery_unconfirmed');
        return;
      }
      if (!editor) {
        const toggle = [...document.querySelectorAll('button')].find(
          (e) =>
            visible(e) &&
            e.getAttribute('aria-expanded') !== 'true' &&
            e.querySelector('svg[data-icon="ChatOutlined"],svg[data-icon="ChatFilled"]'),
        );
        if (toggle && Date.now() - admission.openedAt > 5000) {
          admission.openedAt = Date.now();
          toggle.click();
          report('opening_chat');
        }
        return;
      }
      // Never replace a manually entered draft or send to a private chat.
      if (editor.textContent.trim()) {
        report('waiting_for_empty_composer');
        return;
      }
      editor.focus();
      if (!document.execCommand('insertText', false, MESSAGE) || editor.textContent.trim() !== MESSAGE) {
        admission.submittedAt = Date.now();
        report('editor_unavailable');
        return;
      }
      admission.submittedAt = Date.now();
      report('submitted');
      const options = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
      editor.dispatchEvent(new KeyboardEvent('keydown', options));
      editor.dispatchEvent(new KeyboardEvent('keyup', options));
    } catch {
      report('unavailable');
    } finally {
      busy = false;
    }
  }
  setInterval(check, 1000);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', check, { once: true });
  else check();
})();
