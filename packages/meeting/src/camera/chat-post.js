// Runs in Nexus's own dedicated browser, in the extension's isolated world.
// Posts the long detail of an answer into the meeting chat, so spoken answers can stay short.
// The text comes only from Nexus's own control server (camera-reader channel), never from the page,
// and each outbox id is sent at most once, even across reloads.
(() => {
  const visible = (e) => Boolean(e && e.getClientRects().length);
  const normalize = (text) => String(text || '').replace(/\s/g, '');
  const SENT_KEY = 'nexusChatSent';
  const sent = () => {
    try {
      return new Set(JSON.parse(localStorage.getItem(SENT_KEY) || '[]'));
    } catch {
      return new Set();
    }
  };
  const remember = (id) => {
    try {
      const all = [...sent(), id].slice(-50);
      localStorage.setItem(SENT_KEY, JSON.stringify(all));
    } catch {}
  };
  const status = (value) => {
    if (document.documentElement) document.documentElement.dataset.nexusChatPost = value;
  };
  let pending = null,
    busy = false,
    openedAt = 0;
  function editorFor() {
    const topic = normalize(document.title.replace(/\s*[-–|]\s*(?:Feishu|飞书).*$/i, ''));
    return [...document.querySelectorAll('pre.lark-editor[contenteditable="true"]')].find(
      (e) => visible(e) && topic && normalize(e.dataset.text).endsWith(topic),
    );
  }
  function insert(editor, text) {
    editor.focus();
    const lines = String(text).split('\n');
    lines.forEach((line, i) => {
      if (i) document.execCommand('insertLineBreak');
      if (line) document.execCommand('insertText', false, line);
    });
    if (normalize(editor.textContent) === normalize(text)) return true;
    // Fallback: one line, never a partial message.
    editor.textContent = '';
    editor.focus();
    return (
      document.execCommand('insertText', false, lines.filter(Boolean).join('；')) &&
      normalize(editor.textContent) === normalize(lines.join(''))
    );
  }
  function tick() {
    if (busy) return;
    busy = true;
    chrome.runtime
      .sendMessage({ type: 'nexus-camera-state' })
      .then((state) => {
        const chat = state?.chat;
        if (!/^\/w\/meeting\/\d{9,12}(?:\/|$)/.test(location.pathname)) {
          pending = null;
          return;
        }
        // Let the join introduction go first; both use the same composer.
        if (
          !['sent', 'delivery_unconfirmed', 'editor_unavailable'].includes(
            document.documentElement?.dataset.nexusJoinGreeting || '',
          )
        )
          return;
        if (chat?.id && chat.text && !sent().has(chat.id) && pending?.id !== chat.id)
          pending = { id: chat.id, text: chat.text, since: Date.now(), submittedAt: null };
        if (!pending) return;
        if (Date.now() - pending.since > 60000) {
          remember(pending.id);
          status('expired');
          pending = null;
          return;
        }
        const editor = editorFor();
        if (pending.submittedAt !== null) {
          if (editor && !normalize(editor.textContent)) {
            remember(pending.id);
            status('sent');
            pending = null;
          } else if (Date.now() - pending.submittedAt > 10000) {
            remember(pending.id);
            status('delivery_unconfirmed');
            pending = null;
          }
          return;
        }
        if (!editor) {
          const toggle = [...document.querySelectorAll('button')].find(
            (e) =>
              visible(e) &&
              e.getAttribute('aria-expanded') !== 'true' &&
              e.querySelector('svg[data-icon="ChatOutlined"],svg[data-icon="ChatFilled"]'),
          );
          if (toggle && Date.now() - openedAt > 5000) {
            openedAt = Date.now();
            toggle.click();
            status('opening_chat');
          }
          return;
        }
        // Never replace a draft someone typed by hand in Nexus's browser.
        if (editor.textContent.trim()) {
          status('waiting_for_empty_composer');
          return;
        }
        if (!insert(editor, pending.text)) {
          editor.textContent = '';
          remember(pending.id);
          status('editor_unavailable');
          pending = null;
          return;
        }
        pending.submittedAt = Date.now();
        status('submitted');
        const options = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
        editor.dispatchEvent(new KeyboardEvent('keydown', options));
        editor.dispatchEvent(new KeyboardEvent('keyup', options));
      })
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }
  setInterval(tick, 1000);
})();
