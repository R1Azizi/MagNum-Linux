'use strict';

const path = require('node:path');
const { CHATGPT_USER_TURN_SEL: USER_TURN_SEL, checkConversation, conversationId, isNewPage, sameConversation } = require('./conversation-access');

const CHATGPT_URL = 'https://chatgpt.com/';
const CHATGPT_NEW_CHAT = 'https://chatgpt.com/';
const CHATGPT_LOGIN_URL = 'https://chatgpt.com/auth/login';
const SEND_PATHS = new Set(['/backend-api/conversation', '/backend-api/f/conversation']);

// Covers: Codex-style (ProseMirror), classic (#prompt-textarea), lightweight (textarea)
const COMPOSER_SEL = [
  'div.ProseMirror[data-composer-markdown]',
  'form[data-chatgpt-composer] div[contenteditable="true"]',
  '#prompt-textarea',
  'div[contenteditable="true"][data-virtualkeyboard]',
  'textarea[data-mobile-composer-prompt]',
  'form[data-chatgpt-composer] textarea'
].join(', ');

const SEND_SEL = [
  'button[type="submit"][aria-label="Send"]',
  'form[data-chatgpt-composer] button[type="submit"]',
  'button[data-testid="send-button"]',
  'button[data-composer-submit]',
  'button[aria-label="Send prompt"]',
  'button[aria-label="Send"]',
  'button[aria-label="Send message"]',
  'form[data-chatgpt-composer] button[aria-label*="send" i]',
  'form[data-chatgpt-composer] button.bg-composer-primary',
  'button:has(svg.icon-primary-action)'
].join(', ');

const STOP_SEL = [
  'button[data-testid="stop-button"]',
  'button[data-composer-voice-stop]',
  'button[data-composer-stop]',
  'button[aria-label="Stop streaming"]',
  'button[aria-label="Stop generating"]',
  'button[aria-label="Stop answering"]',
  'form[data-chatgpt-composer] button[aria-label*="stop" i]'
].join(', ');

const CHATGPT_MSG = {
  en: {
    closed: 'ChatGPT session was closed. Please reconnect.',
    notReady: 'ChatGPT is not ready to receive messages yet. If a sign-in window is open, please sign in first.',
    mediaRejected: 'ChatGPT did not finish attaching the selected files.',
    sendFailed: 'Could not send message to ChatGPT. Please start a new chat and try again.',
    cancelled: 'Task was cancelled by user.',
    thinking: 'ChatGPT is thinking and writing...',
    preparing: 'ChatGPT is preparing response...',
    errorPrefix: (e) => `ChatGPT error: ${e}`,
    timeout: 'ChatGPT response timed out before completion. Please re-send your prompt.'
  },
  fa: {
    mediaRejected: 'بارگذاری فایل‌های انتخاب‌شده در ChatGPT کامل نشد.',
    closed: 'اتصال با \u200FChatGPT\u200F قطع شده است. لطفاً دوباره متصل شوید.',
    notReady: '\u200FChatGPT\u200F هنوز آماده دریافت پیام نیست. اگر پنجره ورود باز است، ابتدا وارد حساب خود شوید.',
    sendFailed: 'ارسال پیام به \u200FChatGPT\u200F انجام نشد. لطفاً یک گفتگوی جدید باز کنید و دوباره تلاش کنید.',
    cancelled: 'عملیات توسط کاربر متوقف شد.',
    thinking: '\u200FChatGPT\u200F در حال فکر کردن و نوشتن است...',
    preparing: '\u200FChatGPT\u200F در حال آماده‌سازی پاسخ است...',
    errorPrefix: (e) => `خطای \u200FChatGPT\u200F: \u200F${e}\u200F`,
    timeout: 'زمان انتظار برای دریافت پاسخ \u200FChatGPT\u200F به پایان رسید. لطفاً پیام خود را دوباره بفرستید.'
  }
};

function normalizePrompt(value) {
  return String(value || '').replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
}

function decodeComposerMarkdown(value) {
  // The composer escapes literal punctuation and spaces and auto-links bare URLs.
  const tokens = /\[(https?:\/\/[^\s()[\]\\]+)\]\((https?:\/\/[^\s()[\]\\]+)\)|\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])|&#x20;/gi;
  return value.replace(tokens, (token, label, destination, punctuation) => {
    if (label !== undefined) return label === destination ? label : token;
    return punctuation ?? ' ';
  });
}

class ChatGptDriver {
  constructor(page) {
    this.page = page;
    this.isAborted = false;
    this.thinkEnabled = true;
    this._baseline = null;
    this.lang = 'en';
    this._cursor = null;
  }

  t(key, ...args) {
    const table = CHATGPT_MSG[this.lang === 'fa' ? 'fa' : 'en'] || CHATGPT_MSG.en;
    const v = table[key];
    return typeof v === 'function' ? v(...args) : v;
  }

  abort() {
    this.isAborted = true;
    if (this.replyUrl && this._baseline) return this.readOwnedState({ clickStop: true });
  }

  async humanMoveTo(targetX, targetY) {
    if (!this.page || this.page.isClosed()) return;
    const vp = this.page.viewportSize() || { width: 1280, height: 800 };
    const start = this._cursor || {
      x: Math.round(vp.width * (0.28 + Math.random() * 0.44)),
      y: Math.round(vp.height * (0.45 + Math.random() * 0.35)),
    };
    const dx = targetX - start.x;
    const dy = targetY - start.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 2) {
      await this.page.mouse.move(targetX, targetY);
      this._cursor = { x: targetX, y: targetY };
      return;
    }

    const spread = Math.min(90, Math.max(12, dist * (0.12 + Math.random() * 0.18)));
    const sign = Math.random() < 0.5 ? 1 : -1;
    const nx = -dy / dist;
    const ny = dx / dist;
    const tCtrl = 0.35 + Math.random() * 0.3;
    const cx = start.x + dx * tCtrl + nx * spread * sign;
    const cy = start.y + dy * tCtrl + ny * spread * sign;

    const steps = Math.min(22, Math.max(8, Math.round(dist / 35) + Math.floor(Math.random() * 5)));
    for (let i = 1; i <= steps; i++) {
      if (this.isAborted || !this.page || this.page.isClosed()) break;
      const rawT = i / steps;
      const t = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
      const inv = 1 - t;
      const jitter = i < steps ? (Math.random() - 0.5) * 2.2 : 0;
      const x = inv * inv * start.x + 2 * inv * t * cx + t * t * targetX + jitter;
      const y = inv * inv * start.y + 2 * inv * t * cy + t * t * targetY + jitter;
      await this.page.mouse.move(x, y);
      await this.page.waitForTimeout(Math.floor(Math.random() * 12) + 6);
    }
    this._cursor = { x: targetX, y: targetY };
  }

  async humanClick(target) {
    if (!this.page || this.page.isClosed()) return false;
    try {
      let locator = null;
      if (typeof target === 'string') {
        locator = this.page.locator(target).last();
      } else if (target && typeof target.boundingBox === 'function') {
        locator = target;
      }
      if (!locator) return false;

      await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
      const box = await locator.boundingBox({ timeout: 2000 }).catch(() => null);
      if (!box || box.width <= 0 || box.height <= 0) return false;

      const clickX = box.x + box.width * (0.25 + Math.random() * 0.5);
      const clickY = box.y + box.height * (0.25 + Math.random() * 0.5);

      await this.humanMoveTo(clickX, clickY);
      await this.page.waitForTimeout(Math.floor(Math.random() * 55) + 35);
      await this.page.mouse.down();
      await this.page.waitForTimeout(Math.floor(Math.random() * 55) + 40);
      await this.page.mouse.up();
      return true;
    } catch { return false; }
  }

  async setThinkEnabled(enable = true) {
    if (!this.page || this.page.isClosed()) return false;
    const want = Boolean(enable);
    try {
      const candidates = [
        this.page.locator('form[data-chatgpt-composer] button:has-text("Think")').last(),
        this.page.locator('button[aria-label*="think" i]').last(),
        this.page.locator('button[data-testid="thinking-toggle"]').last()
      ];
      let btn = null;
      for (const c of candidates) {
        if (await c.isVisible({ timeout: 600 }).catch(() => false)) { btn = c; break; }
      }
      if (!btn) { this.thinkEnabled = want; return false; }
      const readState = async () => {
        const pressed = await btn.getAttribute('aria-pressed').catch(() => null);
        if (pressed === 'true') return true;
        if (pressed === 'false') return false;
        const cls = (await btn.getAttribute('class').catch(() => '')) || '';
        if (/active|selected|pressed/i.test(cls)) return true;
        return null;
      };
      let cur = await readState();
      if (cur === want) { this.thinkEnabled = want; return true; }
      await this.humanClick(btn);
      await this.page.waitForTimeout(450);
      const menuOpen = await this.page.locator('[role="menu"]').first().isVisible({ timeout: 300 }).catch(() => false);
      if (menuOpen) {
        await this.page.keyboard.press('Escape').catch(() => {});
        await this.page.waitForTimeout(250);
      }
      cur = await readState();
      if (cur === null || cur === want) { this.thinkEnabled = want; return true; }
      await this.humanClick(btn);
      await this.page.waitForTimeout(400);
      await this.page.keyboard.press('Escape').catch(() => {});
      this.thinkEnabled = want;
      return true;
    } catch {
      await this.page.keyboard.press('Escape').catch(() => {});
      return false;
    }
  }

  async setThinkingLevel(level) {
    return this.setThinkEnabled(!/^(off|low|instant|standard|fast|minimal)$/i.test(String(level || '')));
  }

  async setDeepThink(enable = true) {
    return this.setThinkEnabled(Boolean(enable));
  }

  async findInputElement() {
    if (!this.page || this.page.isClosed()) return null;
    for (const sel of COMPOSER_SEL.split(', ')) {
      const loc = this.page.locator(sel);
      const n = await loc.count().catch(() => 0);
      for (let i = n - 1; i >= 0; i--) {
        const input = loc.nth(i);
        const usable = await input.evaluate(el => {
          const { width, height } = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return width >= 4 && height >= 4 && style.visibility === 'visible' && style.opacity !== '0'
            && !el.matches(':disabled, [readonly]') && !el.closest('[inert]');
        }, null, { timeout: 500 }).catch(() => false);
        if (usable) return input;
      }
    }
    return null;
  }

  async readComposerText(input = null) {
    input ??= await this.findInputElement();
    if (!input) return '';
    return input.evaluate(el => {
      const txt = el.value ?? el.innerText ?? el.textContent;
      return String(txt || '').replace(/\u00a0/g, ' ').trim();
    }, null, { timeout: 500 }).catch(() => '');
  }

  async removeAttachmentCards({ names = null, pastedOnly = false, target = this.page.url() } = {}) {
    for (let attempt = 0; attempt < 20; attempt++) {
      if (this.isAborted || this.page.isClosed()) return;
      const removed = await this.page.evaluate(({ names, pastedOnly, target }) => {
        if (location.href !== target) return false;
        const root = document.querySelector('[data-composer-attachments]');
        if (!root) return false;
        for (const card of root.children) {
          const label = (card.innerText || card.textContent || '').trim();
          if (pastedOnly && !/^(?:adding pasted text|pasted text)\b/i.test(label)
              && !card.querySelector('[aria-label*="pasted text" i], [data-testid*="pasted-text" i]')) continue;
          if (names && ![card, ...card.querySelectorAll('span, div')].some(el => names.includes(el.textContent.trim()))) continue;
          const remove = Array.from(card.querySelectorAll('button')).find(b => !b.disabled && /remove|delete|cancel|discard|حذف/i.test(
            [b.getAttribute('aria-label'), b.title, b.getAttribute('data-testid')].join(' ')
          ));
          if (!remove) continue;
          remove.click();
          return true;
        }
        return false;
      }, { names, pastedOnly, target }).catch(() => false);
      if (!removed) return;
      await this.page.waitForTimeout(120);
    }
  }

  async clearComposer({ attempts = 3, settleMs = 300, waitMs = 8000, clearAllAttachments = false, clearPastedOnly = false, target = this.page.url() } = {}) {
    if (!this.page || this.page.isClosed()) return false;

    if (clearAllAttachments) {
      await this.removeAttachmentCards({ target });
    } else if (clearPastedOnly) {
      await this.removeAttachmentCards({ pastedOnly: true, target });
    }

    let input = await this.findInputElement();
    if (!input) {
      await this.page.waitForSelector(COMPOSER_SEL, { timeout: waitMs }).catch(() => {});
      input = await this.findInputElement();
      if (!input) return false;
    }

    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (this.page.url() !== target || this.isAborted) return false;
      if (!(await this.readComposerText(input))) {
        if (attempts > 2) {
          await this.page.waitForTimeout(attempt === 1 ? 450 : settleMs);
          if (!(await this.readComposerText(input))) return true;
          continue;
        }
        return true;
      }

      await input.focus().catch(() => {});
      await this.page.waitForTimeout(80);

      if (this.page.url() !== target || this.isAborted) return false;
      await input.evaluate((el, target) => {
        if (location.href !== target) return;
        const isField = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT';
        const fire = () => {
          try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })); } catch {}
          try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch {}
        };
        el.focus();
        if (isField) {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
            || Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
          if (setter) setter.call(el, ''); else el.value = '';
          fire();
          return;
        }
        try {
          const range = document.createRange();
          range.selectNodeContents(el);
          const s = window.getSelection();
          s.removeAllRanges();
          s.addRange(range);
          document.execCommand('delete', false, null);
        } catch {}
        if ((el.textContent || '').trim() !== '') {
          try { document.execCommand('selectAll', false, null); document.execCommand('delete', false, null); } catch {}
        }
        if ((el.textContent || '').trim() !== '') {
          while (el.firstChild) el.removeChild(el.firstChild);
        }
        fire();
      }, target, { timeout: 500 }).catch(() => {});

      if (await this.readComposerText(input)) {
        if (this.page.url() !== target || this.isAborted) return false;
        await input.press('Control+a', { timeout: 500 }).catch(() => {});
        if (this.page.url() !== target || this.isAborted) return false;
        await input.press('Backspace', { timeout: 500 }).catch(() => {});
      }

      await this.page.waitForTimeout(settleMs);
      if (!(await this.readComposerText(input))) return true;
    }
    return !(await this.readComposerText(input));
  }

  async clickContinueButton() {
    if (!this.page || this.page.isClosed()) return false;
    try {
      const loc = this.page.locator('button:has-text("Continue generating"), div[role="button"]:has-text("Continue generating")').last();
      if (await loc.isVisible({ timeout: 500 }).catch(() => false)) return await this.humanClick(loc);
    } catch {}
    return false;
  }

  chatChanged() {
    const error = new Error('ChatGPT conversation ownership could not be confirmed. Check the browser before sending again.');
    error.code = 'PROVIDER_CHAT_CHANGED';
    return error;
  }

  observeSubmission(target, text, pasted) {
    const submission = { request: null, messageId: null, conversationId: null, accepted: false, rejection: 'no send POST observed' };
    const targetId = conversationId('chatgpt', target);
    const expected = normalizePrompt(text);
    const onRequest = request => {
      if (submission.request || request.method() !== 'POST') return;
      const url = new URL(request.url());
      if (url.origin !== new URL(CHATGPT_URL).origin || !SEND_PATHS.has(url.pathname)) return;
      try {
        if (request.redirectedFrom() || request.frame() !== this.page.mainFrame()) {
          submission.rejection = 'unexpected request frame or redirect';
          return;
        }
        const payload = request.postDataJSON();
        const messages = payload?.messages;
        if (payload?.action !== 'next' || !Array.isArray(messages)) {
          submission.rejection = 'unexpected action or message list';
          return;
        }
        if (messages.length !== 1) {
          submission.rejection = `message count ${messages.length}`;
          return;
        }
        const [message] = messages;
        if (message?.author?.role !== 'user' || typeof message.id !== 'string' || !message.id) {
          submission.rejection = 'user message or ID missing';
          return;
        }
        const parts = message.content?.parts;
        const submittedText = Array.isArray(parts) ? parts.filter(part => typeof part === 'string').join('\n') : '';
        const content = normalizePrompt(submittedText);
        const hasPastedAttachment = pasted && !content
          && Array.isArray(message.metadata?.attachments) && message.metadata.attachments.length > 0;
        if (content !== expected && !hasPastedAttachment) {
          const isMarkdown = message.metadata?.serialization_metadata?.render_format === 'markdown';
          if (!isMarkdown || normalizePrompt(decodeComposerMarkdown(submittedText)) !== expected) {
            submission.rejection = `prompt mismatch, expected ${expected.length}, request ${content.length}`;
            return;
          }
        }
        const id = payload.conversation_id ?? null;
        if ((id !== null && (typeof id !== 'string' || !id)) || (targetId && targetId !== id)) {
          submission.rejection = 'conversation ID mismatch';
          return;
        }
        submission.request = request;
        submission.messageId = message.id;
        submission.conversationId = id;
      } catch {
        submission.rejection = 'could not read request frame or JSON';
      }
    };
    const onResponse = response => {
      if (response.request() === submission.request && response.ok()) submission.accepted = true;
    };
    this.page.on('request', onRequest);
    this.page.on('response', onResponse);
    return {
      submission,
      dispose: () => {
        this.page.off('request', onRequest);
        this.page.off('response', onResponse);
      }
    };
  }

  readOwnedState(options = {}) {
    if (!this.replyUrl || !this.replyUserId) return null;
    return this.extractLiveState({
      targetUrl: this.replyUrl,
      userMessageId: this.replyUserId,
      firstTurn: this.replyFirstTurn,
      ...options
    });
  }

  assertRoute(target, allowNewConversation = false) {
    if (this.isAborted) throw new Error(this.t('cancelled'));
    const url = this.page.url();
    if (allowNewConversation && isNewPage('chatgpt', target) && sameConversation('chatgpt', url, url)) return;
    this.assertSendTarget?.();
    if (url === target || sameConversation('chatgpt', url, target)) return;
    throw this.chatChanged();
  }

  sendFailure(stage) {
    const code = `CHATGPT_${stage}`;
    const error = new Error(`${this.t('sendFailed')} [${code}]`);
    error.code = code;
    return error;
  }

  async uploadFiles(filePaths = []) {
    if (!filePaths.length) return;
    const target = this.page.url();
    this.assertRoute(target);
    const input = this.page.locator('input[aria-label="Attach files"], input[type="file"][multiple]').last();
    if (!await input.count()) throw new Error(this.t('mediaRejected'));
    this.assertRoute(target);
    await input.setInputFiles(filePaths);
    const names = filePaths.map(file => path.basename(file));
    const deadline = Date.now() + Math.min(120000, 15000 + filePaths.length * 30000);
    while (Date.now() < deadline) {
      this.assertRoute(target);
      const ready = await this.page.evaluate(names => {
        const attachments = document.querySelector('[data-composer-attachments]');
        const busy = attachments?.querySelector('[role="progressbar"], [class*="spinner"], [class*="animate-spin"]');
        return attachments && !busy && names.every(name => attachments.innerText.includes(name));
      }, names);
      if (ready) return;
      await this.page.waitForTimeout(250);
    }
    throw new Error(this.t('mediaRejected'));
  }

  clearStagedMedia(names = null) {
    if (!this.page || this.page.isClosed()) return;
    return this.removeAttachmentCards({ names });
  }

  async _getComposerState({ submit = null } = {}) {
    const input = await this.findInputElement();
    if (!input) return null;
    if (submit) this.assertRoute(submit.target);
    return input.evaluate((ed, { sendSel, submit }) => {
      if (submit && location.href !== submit.target) return null;
      const visible = (el) => {
        const { width, height } = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return width >= 4 && height >= 4 && style.visibility === 'visible' && style.opacity !== '0';
      };

      const composerShell = ed.closest('form') || ed.closest('[data-composer-body]') || document.body;

      const isField = ed.tagName === 'TEXTAREA' || ed.tagName === 'INPUT';
      let text = isField ? ed.value : (ed.innerText || ed.textContent || '');
      // innerText includes layout boundaries that are absent from ProseMirror's draft.
      const desc = ed.matches('.ProseMirror') && ed.pmViewDesc;
      const doc = desc?.node;
      if (desc?.dom === ed && doc?.type?.name === 'doc' &&
          Number.isInteger(doc.content?.size) && typeof doc.textBetween === 'function') {
        text = doc.textBetween(0, doc.content.size, '\n');
      }
      const val = text.replace(/\u00a0/g, ' ');
      const valLen = val.trim().length;
      const hasLiteralPaste = Boolean(!isField && ed.querySelector('[data-prompt-literal-paste]'));

      const attContainer = composerShell.querySelector('[data-composer-attachments]');
      let cardCount = 0;
      let pastedCount = 0;
      let addingPasted = false;

      if (attContainer) {
        const directCards = Array.from(attContainer.children).filter(el => {
          const r = el.getBoundingClientRect();
          return r && r.width > 10 && r.height > 10;
        });
        cardCount = directCards.length;
        const attText = (attContainer.innerText || attContainer.textContent || '').replace(/\s+/g, ' ').trim();
        addingPasted = /adding pasted text/i.test(attText) || Boolean(
          attContainer.querySelector('[role="progressbar"], [class*="spinner"], [class*="animate-spin"]')
        );

        for (const c of directCards) {
          const ct = (c.innerText || c.textContent || '').replace(/\s+/g, ' ').trim();
          const hasPastedCue =
            /adding pasted text|pasted text|\bpasted\b/i.test(ct) ||
            Boolean(c.querySelector('[aria-label*="pasted" i], [data-testid*="paste" i]'));
          if (hasPastedCue) pastedCount++;
        }
        if (cardCount === 0 && attText.length > 0) {
          cardCount = 1;
          if (/adding pasted text|pasted/i.test(attText)) pastedCount = 1;
        }
      } else {
        const shellAdding = Array.from(composerShell.querySelectorAll('span, div, p')).some(el =>
          el.children.length === 0 && !ed.contains(el) && visible(el) &&
          /adding pasted text/i.test((el.textContent || '').trim())
        );
        if (shellAdding) {
          addingPasted = true;
          cardCount = 1;
          pastedCount = 1;
        }
      }

      const button = Array.from(composerShell.querySelectorAll(sendSel)).find(b => {
        const label = b.getAttribute('aria-label') || '';
        return visible(b) && !b.matches(':disabled, [aria-disabled="true"]') && !b.closest('[inert]')
          && !/stop|cancel|voice|attach|upload|file|dictat|microphone|record/i.test(label)
          && !b.matches('[data-composer-stop], [data-composer-voice-start], [data-composer-voice-stop], [data-dictation-button]');
      });
      const sendReady = Boolean(button) && !addingPasted;
      // Recheck the matched draft and the same Send control immediately before submitting.
      const clicked = Boolean(submit && sendReady && val === submit.val && pastedCount === submit.pastedCount);
      if (clicked) button.click();

      return { val, valLen, hasLiteralPaste, cardCount, pastedCount, addingPasted, sendReady, clicked };
    }, { sendSel: SEND_SEL, submit }, { timeout: 500 }).catch(() => null);
  }

  async _waitForPasteAccepted(preSnap, expectedLen, timeoutMs, target) {
    const deadline = Date.now() + timeoutMs;
    const minTextLen = Math.max(1, Math.min(Math.floor(expectedLen * 0.7), 50));
    while (Date.now() < deadline) {
      this.assertRoute(target);
      const snap = await this._getComposerState();
      if (snap) {
        if (snap.addingPasted || snap.cardCount > preSnap.cardCount || snap.pastedCount > preSnap.pastedCount) {
          return { accepted: true, mode: 'card' };
        }
        if (snap.valLen >= minTextLen && snap.valLen > preSnap.valLen) {
          return { accepted: true, mode: 'text' };
        }
      }
      await this.page.waitForTimeout(80);
    }
    return { accepted: false, mode: null };
  }

  async _dispatchSyntheticPaste(input, text, target) {
    this.assertRoute(target);
    return input.evaluate((el, { content, target }) => {
      if (location.href !== target) return false;
      el.focus();
      try {
        const dt = new DataTransfer();
        dt.setData('text/plain', content);
        el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt }));
        return true;
      } catch {
        return false;
      }
    }, { content: text, target }, { timeout: 500 }).catch(() => false);
  }

  async _insertInlineText(input, fullText, expected, target) {
    await input.focus();
    this.assertRoute(target);
    await this.page.keyboard.insertText(fullText);
    await this.page.waitForTimeout(250);
    const state = await this._getComposerState();
    if (state && (normalizePrompt(state.val) === expected || state.addingPasted || state.pastedCount)) return;

    this.assertRoute(target);
    await input.evaluate((el, { content, target }) => {
      if (location.href !== target) return;
      el.focus();
      const isField = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT';
      if (isField) {
        if (el.maxLength >= 0 && content.length > el.maxLength) return;
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set;
        if (setter) setter.call(el, content); else el.value = content;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }

      // Chromium can emit multiple input events for one multiline keyboard insert.
      // Replace the draft with escaped paragraph nodes in one rich-text edit.
      const paragraphs = document.createElement('div');
      for (const line of content.split(/\r\n?|\n/)) {
        const paragraph = document.createElement('p');
        if (line) paragraph.textContent = line;
        else paragraph.append(document.createElement('br'));
        paragraphs.append(paragraph);
      }
      const range = document.createRange();
      range.selectNodeContents(el);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      document.execCommand('insertHTML', false, paragraphs.innerHTML);
    }, { content: fullText, target }, { timeout: 500 }).catch(() => {});
    await this.page.waitForTimeout(250);
  }

  async sendMessage(text, options = {}) {
    if (options.lang) this.lang = options.lang === 'fa' ? 'fa' : 'en';
    if (!this.page || this.page.isClosed()) throw new Error(this.t('closed'));
    const target = this.page.url();
    this.replyUrl = null;
    this.replyUserId = null;
    this._baseline = null;
    this.assertRoute(target);
    const auth = await this.getAuthState();
    if (auth.status === 'login_page' || auth.status === 'captcha') {
      const error = new Error(auth.status === 'captcha' ? 'CAPTCHA_REQUIRED' : 'CHATGPT_LOGIN_REQUIRED');
      error.code = error.message;
      throw error;
    }

    await this.setThinkEnabled(typeof options.chatgptThink === 'boolean' ? options.chatgptThink : this.thinkEnabled);
    this.assertRoute(target);
    if (!await this.clearComposer({ attempts: 2, waitMs: 3000, settleMs: 120, clearPastedOnly: true, target })) {
      this.assertRoute(target);
      throw new Error(this.t('notReady'));
    }
    const before = await this.extractLiveState();
    const composer = await this._getComposerState();
    const input = await this.findInputElement();
    if (!before || !composer || !input) throw new Error(this.t('notReady'));
    this._baseline = { ids: before.turnIds, lastText: before.bodyText, count: before.turnCount };
    const full = String(text);
    const expected = normalizePrompt(full);
    this.assertRoute(target);
    await input.focus();
    this.assertRoute(target);
    let pasted = false;
    if (!isNewPage('chatgpt', target) && (full.length > 60 || /[\r\n]/.test(full))) {
      if (await this._dispatchSyntheticPaste(input, full, target)) {
        const result = await this._waitForPasteAccepted(composer, full.length, 1000, target);
        pasted = result.accepted && result.mode === 'card';
      }
    }

    let ready = null;
    if (pasted) {
      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        this.assertRoute(target);
        const state = await this._getComposerState();
        if (state?.sendReady && state.pastedCount > composer.pastedCount) {
          ready = state;
          break;
        }
        await this.page.waitForTimeout(100);
      }
    }
    if (!ready) {
      pasted = false;
      this.assertRoute(target);
      if (!await this.clearComposer({ attempts: 2, waitMs: 2000, settleMs: 100, clearPastedOnly: true, target })) {
        this.assertRoute(target);
        throw this.sendFailure('COMPOSER_CLEAR_FAILED');
      }
      const inlineInput = await this.findInputElement();
      if (!inlineInput) throw new Error(this.t('notReady'));
      await this._insertInlineText(inlineInput, full, expected, target);
      const deadline = Date.now() + 3500;
      let state;
      while (Date.now() < deadline) {
        this.assertRoute(target);
        state = await this._getComposerState();
        if (state?.sendReady && normalizePrompt(state.val) === expected) {
          ready = state;
          break;
        }
        await this.page.waitForTimeout(100);
      }
      if (!ready) {
        this.assertRoute(target);
        if (!state) throw new Error(this.t('notReady'));
        const actual = normalizePrompt(state.val);
        if (actual === expected) throw this.sendFailure('SEND_NOT_READY');
        let commonPrefix = 0;
        while (commonPrefix < Math.min(expected.length, actual.length) &&
          expected[commonPrefix] === actual[commonPrefix]) commonPrefix++;
        const error = this.sendFailure('COMPOSER_MISMATCH');
        error.message += ` (expected ${expected.length}, composer ${actual.length}, matching prefix ${commonPrefix})`;
        throw error;
      }
    }

    // The user message ID from this Send must be rendered on the
    // candidate route. An older chat can contain the exact same prompt.
    const firstTurn = isNewPage('chatgpt', target);
    const { submission, dispose } = this.observeSubmission(target, full, pasted);
    try {
      const sent = await this._getComposerState({ submit: { target, val: ready.val, pastedCount: ready.pastedCount } });
      if (!sent?.clicked) {
        this.assertRoute(target);
        throw this.sendFailure('CLICK_BLOCKED');
      }
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        this.assertRoute(target, firstTurn);
        const url = this.page.url();
        const id = conversationId('chatgpt', url);
        if (id && submission.accepted &&
            (!submission.conversationId || submission.conversationId === id) &&
            !before.userIds.includes(submission.messageId)) {
          const state = await this.extractLiveState({
            targetUrl: url, userMessageId: submission.messageId, firstTurn
          });
          if (state && sameConversation('chatgpt', url, this.page.url())) {
            this.replyUrl = state.url;
            this.replyUserId = submission.messageId;
            this.replyFirstTurn = firstTurn;
            this.assertRoute(this.replyUrl);
            return true;
          }
        }
        await this.page.waitForTimeout(150);
      }
      const error = this.chatChanged();
      if (!submission.request) error.message += ` [CHATGPT_REQUEST_NOT_MATCHED] (${submission.rejection})`;
      else if (!submission.accepted) error.message += ' [CHATGPT_REQUEST_NOT_ACCEPTED]';
      else error.message += ' [CHATGPT_RENDERED_TURN_NOT_CONFIRMED]';
      throw error;
    } finally {
      dispose();
    }
  }

  async extractLiveState({ targetUrl = null, userMessageId = null, firstTurn = false, clickStop = false } = {}) {
    if (!this.page || this.page.isClosed()) return null;
    try {
      return await this.page.evaluate(({ compSel, stopSel, userSel, targetUrl, userMessageId, firstTurn, clickStop }) => {
        if (targetUrl) {
          const expected = new URL(targetUrl);
          if (location.origin !== expected.origin ||
              location.pathname.replace(/\/$/, '') !== expected.pathname.replace(/\/$/, '')) return null;
        }
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (!r || r.width < 2 || r.height < 2) return false;
          const st = window.getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
        };
        const norm = (s) => (s || '').replace(/\u00a0/g, ' ').trim();
        const url = location.href;

        const composer = document.querySelector(compSel);
        const composerReady = !!composer && visible(composer) && !composer.hasAttribute('disabled');

        const onAuthHost = /(^|\.)auth\.openai\.com$/.test(location.hostname) || location.hostname === 'accounts.google.com';
        const loginModal = document.querySelector('#mobile-auth-dialog[open]');
        const loginBtn = document.querySelector('button[data-login-button], a[href*="/auth/login"]');
        const needsLogin = onAuthHost || !!loginModal || /\/auth\/(login|login_with)/.test(location.pathname) || (loginBtn && visible(loginBtn));

        const cfTitle = /just a moment|attention required|verify you are human/i.test(document.title);
        const cfStage = document.querySelector('#challenge-stage, #turnstile-wrapper, iframe[src*="challenges.cloudflare.com"]');
        const bodyHead = (document.body ? document.body.innerText : '').slice(0, 1500);
        const captcha = !composerReady && (cfTitle || (cfStage && visible(cfStage)) || /verify you are human|checking your browser/i.test(bodyHead));

        const stopButtons = Array.from(document.querySelectorAll(stopSel)).filter(visible);
        const stopVisible = stopButtons.length > 0;
        const streamingEl = document.querySelector('.result-streaming, [data-dil-streaming="true"], [data-testid="conversation-turn-streaming"], [data-is-streaming="true"]');
        const thinkLeaf = Array.from(document.querySelectorAll('span, div, p'))
          .filter(el => el.children.length === 0 && visible(el) && !el.closest('form[data-chatgpt-composer], pre, code'))
          .reverse()
          .find(el => /^(Thinking|Reasoning|Generating)(…|\.{3})?$/i.test((el.textContent || '').trim()));
        const thinkingVisible = !!streamingEl || !!thinkLeaf;

        const idSelector = '[data-message-id], [data-dil-message-id]';
        const userTurns = Array.from(document.querySelectorAll(userSel)).filter(visible)
          .filter(el => !el.querySelector(userSel));
        const userIds = userTurns.map(el => {
          const unit = el.closest('[data-chatgpt-search-unit-key$=":user"][data-chatgpt-search-message-ids]');
          if (unit) {
            const id = unit.getAttribute('data-chatgpt-search-message-ids').trim();
            // The user unit must name one message, even if a list contains the submitted ID.
            return /\s/.test(id) ? '' : id;
          }
          const message = el.closest(idSelector) || el.querySelector(idSelector);
          return message?.getAttribute('data-message-id') || message?.getAttribute('data-dil-message-id') || '';
        });
        const ownedUser = userMessageId && userTurns.at(-1);
        if (userMessageId && (userIds.at(-1) !== userMessageId ||
            (firstTurn && userTurns.length !== 1) || userIds.indexOf(userMessageId) !== userIds.length - 1)) return null;

        const isReply = el => visible(el) && (!ownedUser ||
          (!ownedUser.contains(el) && Boolean(ownedUser.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)));
        let turnEls = Array.from(document.querySelectorAll('[data-response-body]')).filter(isReply);
        let idAttr = 'data-response-body';
        if (!turnEls.length) {
          turnEls = Array.from(document.querySelectorAll('[data-message-author-role="assistant"]')).filter(isReply);
          idAttr = 'data-message-id';
        }
        if (!turnEls.length) {
          turnEls = Array.from(document.querySelectorAll('[data-dil-response]')).filter(isReply);
          idAttr = 'data-dil-message-id';
        }
        const idOf = (el) => {
          const direct = el.getAttribute(idAttr);
          if (direct) return direct;
          const dil = el.querySelector('[data-dil-message-id]');
          if (dil) return dil.getAttribute('data-dil-message-id') || '';
          const sel = el.querySelector('[data-chatgpt-selection-message-id]');
          if (sel) return sel.getAttribute('data-chatgpt-selection-message-id') || '';
          return '';
        };
        const turnIds = turnEls.map(idOf);
        const lastEl = turnEls.length ? turnEls[turnEls.length - 1] : null;
        const lastTurnId = lastEl ? idOf(lastEl) : '';

        const wrapCodeFence = (raw, lang = 'json') => {
          const s = (raw || '').trim();
          const maxRun = (s.match(/`+/g) || []).reduce((m, r) => Math.max(m, r.length), 2);
          const fence = '`'.repeat(Math.max(3, maxRun + 1));
          return fence + lang + '\n' + s + '\n' + fence;
        };

        let bodyText = '';
        if (lastEl) {
          const codes = Array.from(lastEl.querySelectorAll('[data-chatgpt-copy-code]'))
            .map(n => n.getAttribute('data-chatgpt-copy-code') || '')
            .filter(c => c.trim().length > 0);
          const actionCode = [...codes].reverse().find(c => /["«“]action["»”]\s*:/i.test(c));
          if (actionCode) {
            bodyText = wrapCodeFence(actionCode, 'json');
          } else {
            const rawFull = norm(lastEl.innerText || lastEl.textContent || '');
            const looksLikePlainAction = /["«“]action["»”]\s*:/i.test(rawFull);
            if (!looksLikePlainAction && codes.length) {
              bodyText = codes.map(c => {
                const t = c.trim();
                const lang = /^[{[]/.test(t) ? 'json' : '';
                return wrapCodeFence(t, lang);
              }).join('\n');
            } else {
              const clone = lastEl.cloneNode(true);
              clone.querySelectorAll('button, [data-markdown-copy="exclude"], [class*="actionRow"], [class*="turn-action"], [data-code-block-controls]').forEach(n => n.remove());
              clone.querySelectorAll('br').forEach(br => br.replaceWith(document.createTextNode('\n')));
              clone.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote, tr').forEach(b => {
                b.appendChild(document.createTextNode('\n'));
              });
              bodyText = norm(clone.innerText || clone.textContent || '');
            }
          }
        }

        let finishedMarker = false;
        if (lastEl) {
          const scope = lastEl.closest('[data-turn-key]') || lastEl.parentElement || lastEl;
          finishedMarker = !!scope.querySelector(
            'button[aria-label="Rate response"], button[aria-label="Read aloud"], [data-testid="copy-turn-action-button"], button[aria-label="More actions"], button[aria-label="Good response"], button[aria-label="Bad response"]'
          );
        }
        const responseComplete = Array.from(document.querySelectorAll('[role="status"]'))
          .some(el => /response complete/i.test(el.textContent || ''));

        const RATE_RE = /you(?:'ve| have) reached|usage limit|rate limit|too many requests|out of (?:free )?messages|limit reached|try again later|upgrade to (?:plus|pro)|get plus to|you(?:'re| are) out of/i;
        const bannerEls = Array.from(document.querySelectorAll('[role="alert"], [data-testid*="rate-limit"], [class*="rate-limit"], [class*="usage-limit"], [class*="error-banner"], [data-testid="conversation-error"]'))
          .filter(el => visible(el) && (!el.closest('pre, code, [data-response-body]') || el.matches('[data-testid="conversation-error"], [data-testid*="rate-limit"]')));
        const bannerText = bannerEls.map(el => norm(el.innerText || '')).join('\n');
        const rateLimit = RATE_RE.test(bannerText);
        const errorText = /error|wrong|failed|unable|couldn't/i.test(bannerText) ? bannerText.slice(0, 400) : '';

        const notFound = !composerReady && /conversation not found|this conversation may have been deleted|doesn't exist|page not found/i.test(bodyHead);

        if (clickStop && ownedUser && !needsLogin && !captcha) stopButtons.find(button => !button.disabled)?.click();
        return {
          bodyText, turnIds, turnCount: turnEls.length, userIds, lastTurnId,
          stopVisible, thinkingVisible, finishedMarker, responseComplete,
          rateLimit, errorText, needsLogin, captcha, notFound, composerReady, url
        };
      }, { compSel: COMPOSER_SEL, stopSel: STOP_SEL, userSel: USER_TURN_SEL, targetUrl, userMessageId, firstTurn, clickStop });
    } catch { return null; }
  }

  async getAuthState() {
    if (!this.page || this.page.isClosed()) return { status: 'closed', url: '' };
    const url = this.page.url();
    if (/auth\.openai\.com|accounts\.google\.com|\/auth\/login/.test(url)) return { status: 'login_page', url };
    const st = await this.extractLiveState();
    if (!st) return { status: 'loading', url };
    if (st.captcha) return { status: 'captcha', url };
    if (st.needsLogin) return { status: 'login_page', url };
    if (!st.composerReady) return { status: 'no_input', url };
    return { status: 'ready', url };
  }

  async waitForCompletion(onProgress, onStatus = null) {
    if (!this.replyUrl || !this._baseline) throw new Error(this.t('sendFailed'));
    const baseline = this._baseline;
    const baseIds = new Set(baseline.ids || []);
    let lastLen = -1, stable = 0, loops = 0, emptyNew = 0;
    let sawRunning = false, sawNewTurn = false, lastEmitted = '';
    let routeWaitSince = null;

    while (true) {
      if (this.isAborted) throw new Error(this.t('cancelled'));
      if (!this.page || this.page.isClosed()) throw new Error(this.t('closed'));
      await this.page.waitForTimeout(700);
      if (this.isAborted) throw new Error(this.t('cancelled'));
      loops++;

      this.assertRoute(this.replyUrl);
      const state = await this.readOwnedState();
      this.assertRoute(this.replyUrl);
      if (!state) {
        routeWaitSince ??= Date.now();
        if (Date.now() - routeWaitSince >= 3500) throw this.chatChanged();
        continue;
      }
      routeWaitSince = null;

      if (state.captcha) { const e = new Error('CAPTCHA_REQUIRED'); e.code = 'CAPTCHA_REQUIRED'; throw e; }
      if (state.needsLogin) { const e = new Error('CHATGPT_LOGIN_REQUIRED'); e.code = 'CHATGPT_LOGIN_REQUIRED'; throw e; }
      if (state.rateLimit) { const e = new Error('CHATGPT_RATE_LIMIT'); e.code = 'CHATGPT_RATE_LIMIT'; throw e; }

      const running = state.stopVisible || state.thinkingVisible;
      if (running) sawRunning = true;

      let isNewTurn = false;
      if (state.lastTurnId) {
        isNewTurn = !baseIds.has(state.lastTurnId);
      } else {
        isNewTurn = state.turnCount > (baseline.count || 0) ||
          (!!state.bodyText && state.bodyText !== (baseline.lastText || ''));
      }
      if (isNewTurn && (state.bodyText || '').length > 0) sawNewTurn = true;

      if (running) {
        stable = 0;
        lastLen = (state.bodyText || '').length;
        if (isNewTurn && state.bodyText && state.bodyText !== lastEmitted && typeof onProgress === 'function') {
          onProgress({ text: state.bodyText });
          lastEmitted = state.bodyText;
        }
        if (typeof onStatus === 'function') onStatus(this.t('thinking'));
        continue;
      }

      if (!sawNewTurn) {
        const cont = await this.clickContinueButton();
        if (cont) { sawRunning = true; stable = 0; await this.page.waitForTimeout(1000); continue; }
        if (loops > 110 && !sawRunning) {
          const e = new Error('NO_NEW_RESPONSE: ChatGPT never started a new reply.');
          e.code = 'NO_NEW_RESPONSE'; throw e;
        }
        if (loops > 300) {
          const e = new Error('NO_NEW_RESPONSE: ChatGPT response could not be located.');
          e.code = 'NO_NEW_RESPONSE'; throw e;
        }
        if (typeof onStatus === 'function') onStatus(this.t('preparing'));
        continue;
      }

      const text = isNewTurn ? state.bodyText || '' : '';
      if (text.length > 5) {
        emptyNew = 0;
        if (text.length === lastLen) stable++;
        else {
          lastLen = text.length;
          stable = 0;
          if (typeof onProgress === 'function' && text !== lastEmitted) {
            onProgress({ text });
            lastEmitted = text;
          }
        }
        const need = (state.finishedMarker || state.responseComplete) ? 1 : 3;
        if (stable >= need) {
          await this.page.waitForTimeout(450);
          const verify = await this.readOwnedState();
          this.assertRoute(this.replyUrl);
          if (verify && verify.url === this.page.url() && !verify.stopVisible && !verify.thinkingVisible &&
              (verify.bodyText || '') === text &&
              (!state.lastTurnId || verify.lastTurnId === state.lastTurnId) &&
              (!verify.lastTurnId || !baseIds.has(verify.lastTurnId))) {
            console.log('✅ ChatGPT response finished and verified (pre-send baseline).');
            this._baseline = null;
            return text;
          }
          if (verify && (verify.stopVisible || verify.thinkingVisible)) sawRunning = true;
          stable = 0;
          continue;
        }
      } else {
        emptyNew++;
        stable = 0;
        if (emptyNew > 40) {
          if (state.errorText) throw new Error(this.t('errorPrefix', state.errorText));
          const e = new Error('NO_NEW_RESPONSE: ChatGPT started a reply but no content was captured.');
          e.code = 'NO_NEW_RESPONSE'; throw e;
        }
      }

      if (loops > 420) {
        throw new Error(this.t('timeout'));
      }
    }
  }

  async startNewChat() {
    if (!this.page || this.page.isClosed()) return false;
    try {
      this._baseline = null;
      this.replyUrl = null;
      this.replyUserId = null;
      const checkClean = async () => {
        const cleanPage = await this.page.evaluate(userSel => {
          if (location.origin !== 'https://chatgpt.com' || location.pathname !== '/') return false;
          const hasTurns = Boolean(document.querySelector(`[data-response-body], [data-message-author-role], [data-turn], ${userSel}`));
          const att = document.querySelector('[data-composer-attachments]');
          return !hasTurns && !att?.children.length;
        }, USER_TURN_SEL).catch(() => false);
        return cleanPage && !(await this.readComposerText());
      };

      if (await checkClean()) return true;

      let navigatedInApp = false;
      const spaBtn = this.page.locator('a[data-testid="create-new-chat-button"], button[data-testid="create-new-chat-button"], button[aria-label="New chat"]').first();
      if (await spaBtn.isVisible({ timeout: 400 }).catch(() => false)) {
        navigatedInApp = await this.humanClick(spaBtn);
      } else {
        await this.page.keyboard.press('Control+Shift+O').catch(() => {});
        navigatedInApp = true;
      }

      let isNewPage = false;
      if (navigatedInApp) {
        const deadline = Date.now() + 1500;
        while (Date.now() < deadline) {
          const ok = await this.page.evaluate(userSel =>
            location.origin === 'https://chatgpt.com' && location.pathname === '/' &&
            !document.querySelector(`[data-response-body], [data-message-author-role], ${userSel}`),
            USER_TURN_SEL
          ).catch(() => false);
          if (ok) { isNewPage = true; break; }
          await this.page.waitForTimeout(80);
        }
      }

      if (!isNewPage) {
        await this.page.goto(CHATGPT_NEW_CHAT, { waitUntil: 'domcontentloaded', timeout: 25000 });
        await this.page.waitForSelector(COMPOSER_SEL, { timeout: 8000 }).catch(() => {});
      }

      const auth = await this.getAuthState();
      if (auth.status === 'login_page' || auth.status === 'captcha') return true;

      const needsClear = await this.page.evaluate(() => {
        const att = document.querySelector('[data-composer-attachments]');
        return Boolean(att && att.children.length > 0);
      }).catch(() => false);

      if (needsClear || (await this.readComposerText())) {
        await this.clearComposer({ attempts: 2, settleMs: 180, waitMs: 2500, clearAllAttachments: true });
      }
      return await checkClean();
    } catch (e) {
      console.warn('ChatGPT startNewChat warning:', e.message);
      return false;
    }
  }

  getConversationCandidate() {
    return this.replyUrl;
  }

  async getChatUrl() {
    const state = await this.readOwnedState();
    return state && sameConversation('chatgpt', state.url, this.page.url()) ? state.url : null;
  }

  async parkTab() {
    if (!this.page || this.page.isClosed()) return;
    try {
      // ★ قبل از پارک، پیش‌نویس ارسال‌نشده پاک شود تا ChatGPT اصلاً آن را ذخیره نکند
      await this.clearComposer({ attempts: 2, waitMs: 1500, settleMs: 150, clearAllAttachments: true }).catch(() => {});
      await this.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 8000 });
    } catch (e) { console.warn('parkTab warning:', e.message); }
  }

  checkConversation(target, diagnose) {
    return checkConversation(this.page, 'chatgpt', target, diagnose);
  }
}

module.exports = ChatGptDriver;
module.exports.CHATGPT_URL = CHATGPT_URL;
module.exports.CHATGPT_NEW_CHAT = CHATGPT_NEW_CHAT;
module.exports.CHATGPT_LOGIN_URL = CHATGPT_LOGIN_URL;
