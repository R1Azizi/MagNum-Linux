'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { checkConversation, isNewPage, remoteProvider, sameConversation } = require('./conversation-access');

const ZAI_URL = 'https://chat.z.ai/';
const ZAI_NEW_CHAT = 'https://chat.z.ai/';
const ZAI_LOGIN_URL = 'https://chat.z.ai/auth';
const ZAI_MODEL = process.env.MAGNUM_ZAI_MODEL || 'GLM-5.3-Flash';
const ZAI_EFFORT_LEVELS = ['low', 'high', 'max'];
const ROUTE_CONFIRM_MS = 3000;
const STOP_CONFIRM_MS = 4000;

const COMPOSER_SEL = [
  'textarea#chat-input',
  '#chat-input',
  'textarea[placeholder*="Send a Message" i]',
  '.messageInputContainer textarea'
].join(', ');

const SEND_SEL = [
  '#send-message-button',
  'button.sendMessageButton',
  'button[aria-label="Send Message"]',
  '.messageInputContainer form button[type="submit"]'
].join(', ');

const MODEL_BTN_SEL = [
  'button.modelSelectorButton',
  'button[aria-label="Select a model"]',
  '#model-selector-input-x-preview-l-button'
].join(', ');

const ZAI_MSG = {
  en: {
    closed: 'Z.ai session was closed. Please reconnect.',
    effortFailed: (level) => `Could not set Z.ai to ${level} effort. Check the model menu in the Z.ai browser.`,
    notReady: 'Z.ai is not ready to receive messages yet. If a sign-in window is open, please sign in first.',
    sendFailed: 'Could not send message to Z.ai. Please start a new chat and try again.',
    cancelled: 'Task was cancelled by user.',
    thinking: 'Z.ai (GLM-5.3-Flash) is thinking and writing...',
    preparing: 'Z.ai (GLM-5.3-Flash) is preparing response...',
    errorPrefix: (e) => `Z.ai error: ${e}`,
    timeout: 'Z.ai response timed out before completion. Please re-send your prompt.',
    mediaRejected: 'Z.ai rejected the attached file.',
    captchaWaiting: 'Waiting for CAPTCHA verification in the Z.ai window...',
    captchaResolved: 'CAPTCHA verified — waiting for Z.ai response...'
  },
  fa: {
    effortFailed: (level) => `تنظیم سطح تفکر Z.ai روی ${level} ممکن نشد. منوی مدل را در مرورگر بررسی کنید.`,
    closed: 'اتصال با \u200FZ.ai\u200F قطع شده است. لطفاً دوباره متصل شوید.',
    notReady: '\u200FZ.ai\u200F هنوز آماده دریافت پیام نیست. اگر پنجره ورود باز است، ابتدا وارد حساب خود شوید.',
    sendFailed: 'ارسال پیام به \u200FZ.ai\u200F انجام نشد. لطفاً یک گفتگوی جدید باز کنید و دوباره تلاش کنید.',
    cancelled: 'عملیات توسط کاربر متوقف شد.',
    thinking: '\u200FZ.ai (GLM-5.3-Flash)\u200F در حال فکر کردن و نوشتن است...',
    preparing: '\u200FZ.ai (GLM-5.3-Flash)\u200F در حال آماده‌سازی پاسخ است...',
    errorPrefix: (e) => `خطای \u200FZ.ai\u200F: \u200F${e}\u200F`,
    timeout: 'زمان انتظار برای دریافت پاسخ \u200FZ.ai\u200F به پایان رسید. لطفاً پیام خود را دوباره بفرستید.',
    mediaRejected: 'فایل پیوست‌شده توسط \u200FZ.ai\u200F پذیرفته نشد.',
    captchaWaiting: 'در انتظار حل کپچا در پنجره \u200FZ.ai\u200F...',
    captchaResolved: 'کپچا تأیید شد — در انتظار پاسخ \u200FZ.ai\u200F...'
  }
};

function normalizeEffort(lv) {
  const s = String(lv || '').trim().toLowerCase();
  if (s === 'low' || s === 'max') return s;
  return 'high';
}

function runPsEncoded(script, extraEnv = {}) {
  return new Promise((resolve) => {
    const b64 = Buffer.from(script, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', b64],
      { windowsHide: true, timeout: 10000, env: { ...process.env, ...extraEnv } },
      (err, stdout) => resolve(err ? '' : String(stdout || '').trim())
    );
  });
}

function injectPromptZaiFallback({ selector, content }) {
  const norm = (s) => (s || '').replace(/\r/g, '').replace(/\u00a0/g, ' ').trim();
  const el = document.querySelector(selector);
  if (!el) return { ok: false, via: 'no-input' };
  el.focus();

  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set
    || Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  if (setter) setter.call(el, ''); else el.value = '';
  el.dispatchEvent(new Event('input', { bubbles: true }));

  if (setter) setter.call(el, content); else el.value = content;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));

  const got = norm(el.value || '');
  const want = norm(content);
  return { ok: got === want, via: 'textarea-native-fallback' };
}

class ZaiDriver {
  constructor(page) {
    this.page = page;
    this.isAborted = false;
    this.thinkingLevel = 'high';
    this._baseline = null;
    this.conversationUrl = null;
    this.firstSubmission = null;
    this.submissionActive = false;
    this.submissionAcknowledged = false;
    this.stopResult = null;
    this.lang = 'en';
    this._onCaptcha = null;
    this._cursor = null;
  }

  t(key, ...args) {
    const table = ZAI_MSG[this.lang === 'fa' ? 'fa' : 'en'] || ZAI_MSG.en;
    const v = table[key];
    return typeof v === 'function' ? v(...args) : v;
  }

  abort() {
    this.isAborted = true;
    return this.stopResult ??= this.stopOwnedGeneration();
  }

  async stopOwnedGeneration() {
    if (!this.submissionActive) return true;
    const deadline = Date.now() + STOP_CONFIRM_MS;
    let clicked = null;
    while (Date.now() < deadline && !this.page.isClosed()) {
      const candidate = this.getConversationCandidate();
      if (candidate && (!this.isSendTarget || this.isSendTarget())) {
        const state = await this.extractLiveState({
          targetUrl: candidate,
          firstUserId: this.firstSubmission?.messageId,
          clickStop: !clicked && !this._baseline?.stopVisible,
          requireSubmittedComposer: !this.firstSubmission?.messageId && !this.submissionAcknowledged
        });
        if (state && clicked) {
          if (state.documentStartedAt !== clicked.documentStartedAt) return false;
          // The controls can disappear during rendering. Require a newly
          // finalized assistant turn from the generation we clicked.
          const replyAtClick = this.isNewReply(clicked) && clicked.lastTurnId;
          const finalized = state.lastTurnId && this.isNewReply(state) && state.finishedMarker
            && (!replyAtClick || (state.lastTurnId === replyAtClick && !clicked.finishedMarker));
          if (finalized && !state.captcha && !state.needsLogin && !state.stopVisible && !state.thinkingVisible) return true;
        }
        if (state?.stopClicked) clicked = state;
      } else if (clicked || ((this.conversationUrl || this.firstSubmission?.url) && !isNewPage('zai', this.page.url()))) {
        return false;
      }
      await this.page.waitForTimeout(100);
    }
    return false;
  }

  // The create request carries the first turn and its response supplies the ID
  // used by the SPA. Observe only a matching request initiated by this tab's main frame.
  observeFirstSubmission(text) {
    const submission = this.firstSubmission = { request: null, messageId: null, url: null };
    const normalize = value => value.replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ').trim();
    const expected = normalize(text);
    const onRequest = request => {
      if (submission.request || request.method() !== 'POST' || request.redirectedFrom()
          || remoteProvider(request.url()) !== 'zai' || new URL(request.url()).pathname !== '/api/v1/chats/new') return;
      try {
        if (request.frame() !== this.page.mainFrame()) return;
        const messages = Object.values(request.postDataJSON().chat.history.messages);
        const first = messages.filter(message => message?.role === 'user' && message.parentId == null);
        if (first.length === 1 && typeof first[0].id === 'string' && first[0].id
            && typeof first[0].content === 'string' && normalize(first[0].content) === expected) {
          submission.request = request;
          submission.messageId = first[0].id;
        }
      } catch {}
    };
    const onResponse = async response => {
      if (response.request() !== submission.request || !response.ok()) return;
      const result = await response.json().catch(() => null);
      const id = result?.id;
      if (submission !== this.firstSubmission || typeof id !== 'string' || !/^[\w-]+$/.test(id)) return;
      submission.url = new URL('/c/' + id, ZAI_URL).href;
      this.dispose();
    };
    this.page.on('request', onRequest);
    this.page.on('response', onResponse);
    this.stopObservingSubmission = () => {
      this.page.off('request', onRequest);
      this.page.off('response', onResponse);
    };
  }

  dispose() {
    this.stopObservingSubmission?.();
    this.stopObservingSubmission = null;
  }

  getConversationCandidate() {
    const url = this.conversationUrl || this.firstSubmission?.url;
    return url && !this.page.isClosed() && sameConversation('zai', url, this.page.url()) ? url : null;
  }

  readSubmissionState() {
    const candidate = this.getConversationCandidate();
    if (candidate && (!this.isSendTarget || this.isSendTarget())) {
      return this.extractLiveState({ targetUrl: candidate, firstUserId: this.firstSubmission?.messageId });
    }
    if (!this.conversationUrl && isNewPage('zai', this.page.url()) && (!this.isSendTarget || this.isSendTarget())) {
      return this.extractLiveState({ targetUrl: ZAI_URL, includeReply: false });
    }
    return null;
  }

  chatChanged() {
    const error = new Error('Z.ai conversation ownership could not be confirmed. Check the browser before sending again.');
    error.code = 'PROVIDER_CHAT_CHANGED';
    return error;
  }

  async _getViewport() {
    const vp = this.page.viewportSize();
    if (vp && vp.width > 100 && vp.height > 100) return vp;
    return await this.page.evaluate(() => ({
      width: window.innerWidth || 1280,
      height: window.innerHeight || 800
    })).catch(() => ({ width: 1280, height: 800 }));
  }

  async humanMoveTo(targetX, targetY) {
    if (!this.page || this.page.isClosed()) return;
    const vp = await this._getViewport();
    if (!this._cursor) {
      this._cursor = {
        x: Math.round(vp.width * (0.28 + Math.random() * 0.44)),
        y: Math.round(vp.height * (0.42 + Math.random() * 0.36))
      };
      await this.page.mouse.move(this._cursor.x, this._cursor.y).catch(() => {});
    }

    const start = this._cursor;
    const dx = targetX - start.x;
    const dy = targetY - start.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 3) {
      await this.page.mouse.move(targetX, targetY);
      this._cursor = { x: targetX, y: targetY };
      return;
    }

    const spread = Math.min(95, Math.max(14, dist * (0.14 + Math.random() * 0.18)));
    const sign = Math.random() < 0.5 ? 1 : -1;
    const nx = -dy / dist;
    const ny = dx / dist;
    const tCtrl = 0.32 + Math.random() * 0.36;
    const cx = start.x + dx * tCtrl + nx * spread * sign;
    const cy = start.y + dy * tCtrl + ny * spread * sign;

    const steps = Math.min(26, Math.max(10, Math.round(dist / 30) + Math.floor(Math.random() * 6)));
    for (let i = 1; i <= steps; i++) {
      if (this.isAborted || !this.page || this.page.isClosed()) break;
      const rawT = i / steps;
      const t = rawT < 0.5 ? 4 * rawT * rawT * rawT : 1 - Math.pow(-2 * rawT + 2, 3) / 2;
      const inv = 1 - t;
      const jitter = i < steps ? (Math.random() - 0.5) * 2.4 : 0;
      const x = inv * inv * start.x + 2 * inv * t * cx + t * t * targetX + jitter;
      const y = inv * inv * start.y + 2 * inv * t * cy + t * t * targetY + jitter;
      await this.page.mouse.move(x, y);
      await this.page.waitForTimeout(Math.floor(Math.random() * 11) + 6);
    }

    if (dist > 140 && Math.random() < 0.45) {
      const overX = targetX + (Math.random() - 0.5) * 6;
      const overY = targetY + (Math.random() - 0.5) * 4;
      await this.page.mouse.move(overX, overY, { steps: 2 }).catch(() => {});
      await this.page.waitForTimeout(Math.floor(Math.random() * 35) + 25);
      await this.page.mouse.move(targetX, targetY, { steps: 2 }).catch(() => {});
    }
    this._cursor = { x: targetX, y: targetY };
  }

  async humanClick(target, beforeClick) {
    if (!this.page || this.page.isClosed()) return false;
    try {
      let locator = null;
      if (typeof target === 'string') locator = this.page.locator(target).last();
      else if (target && typeof target.boundingBox === 'function') locator = target;
      if (!locator) return false;

      await locator.scrollIntoViewIfNeeded({ timeout: 1500 }).catch(() => {});
      const box = await locator.boundingBox({ timeout: 2000 }).catch(() => null);
      if (!box || box.width <= 0 || box.height <= 0) return false;

      const x = box.x + box.width * (0.28 + Math.random() * 0.44);
      const y = box.y + box.height * (0.28 + Math.random() * 0.44);
      await this.humanMoveTo(x, y);
      await this.page.waitForTimeout(Math.floor(Math.random() * 65) + 40);
      beforeClick?.();
      await this.page.mouse.down();
      await this.page.waitForTimeout(Math.floor(Math.random() * 55) + 38);
      await this.page.mouse.up();
      return true;
    } catch {
      return false;
    }
  }

  async _readSelectorButtonState() {
    return this.page.evaluate((sel) => {
      const btn = document.querySelector(sel);
      if (!btn) return null;
      const txt = (btn.innerText || btn.textContent || '').replace(/\s+/g, ' ').trim();
      const spans = Array.from(btn.querySelectorAll('span')).map(s => (s.innerText || '').trim()).filter(Boolean);
      return { txt, spans };
    }, MODEL_BTN_SEL).catch(() => null);
  }

  async _readMenuEffort() {
    return this.page.evaluate(() => {
      const menu = Array.from(document.querySelectorAll('[role="menu"][data-state="open"], [data-radix-popper-content-wrapper]'))
        .find(el => {
          const r = el.getBoundingClientRect();
          return r && r.width > 50 && r.height > 50;
        });
      if (!menu) return null;
      const txt = (menu.innerText || menu.textContent || '').replace(/\s+/g, ' ');
      const m = txt.match(/\bEffort\s+(Low|High|Max)\b/i);
      if (m) return m[1].toLowerCase();
      const slider = menu.querySelector('[role="slider"], input[type="range"]');
      if (slider) {
        const vt = (slider.getAttribute('aria-valuetext') || '').toLowerCase();
        if (vt === 'low' || vt === 'high' || vt === 'max') return vt;
      }
      return null;
    }).catch(() => null);
  }

  async _ensureMenuOpen() {
    const isOpen = await this.page.evaluate(() => {
      return Array.from(document.querySelectorAll('[role="menu"][data-state="open"], [data-radix-popper-content-wrapper]'))
        .some(el => {
          const r = el.getBoundingClientRect();
          return r && r.width > 50 && r.height > 50;
        });
    }).catch(() => false);
    if (isOpen) return true;

    const btn = this.page.locator(MODEL_BTN_SEL).first();
    if (!(await btn.isVisible({ timeout: 1500 }).catch(() => false))) return false;
    const clicked = await this.humanClick(btn);
    if (!clicked) return false;
    await this.page.waitForTimeout(480);
    return true;
  }

  async ensureModelAndEffort(wantedModel = ZAI_MODEL, wantedEffort = this.thinkingLevel) {
    if (!this.page || this.page.isClosed()) return false;
    const targetEffort = normalizeEffort(wantedEffort);
    const targetModelRe = new RegExp(wantedModel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');

    try {
      const pre = await this._readSelectorButtonState();
      if (pre) {
        const hasModel = targetModelRe.test(pre.txt);
        const hasEffort = new RegExp(`\\b${targetEffort}\\b`, 'i').test(pre.txt);
        if (hasModel && hasEffort) {
          this.thinkingLevel = targetEffort;
          return true;
        }
      }

      if (!(await this._ensureMenuOpen())) return false;

      const currentAfterOpen = await this._readSelectorButtonState();
      if (!currentAfterOpen || !targetModelRe.test(currentAfterOpen.txt)) {
        const tagged = await this.page.evaluate((modelName) => {
          document.querySelectorAll('[data-magnum-zai-model]').forEach(el => el.removeAttribute('data-magnum-zai-model'));
          const menus = Array.from(document.querySelectorAll('[role="menu"][data-state="open"], [data-radix-popper-content-wrapper]'));
          const menu = menus.find(m => { const r = m.getBoundingClientRect(); return r.width > 50 && r.height > 50; });
          if (!menu) return false;
          const lower = modelName.toLowerCase();
          const items = Array.from(menu.querySelectorAll('[role="menuitem"], [role="menuitemradio"], [role="option"], button, div'));
          let match = items.find(el => {
            const firstLine = (el.innerText || '').trim().split('\n')[0].trim().toLowerCase();
            return firstLine === lower;
          });
          if (!match) {
            match = items.find(el => {
              const t = (el.innerText || '').trim().toLowerCase();
              return t.includes(lower) && el.children.length <= 4;
            });
          }
          if (!match) return false;
          match.setAttribute('data-magnum-zai-model', '1');
          return true;
        }, wantedModel).catch(() => false);

        if (tagged) {
          const itemLoc = this.page.locator('[data-magnum-zai-model="1"]').first();
          await this.humanClick(itemLoc);
          await this.page.evaluate(() => {
            document.querySelectorAll('[data-magnum-zai-model]').forEach(el => el.removeAttribute('data-magnum-zai-model'));
          }).catch(() => {});
          await this.page.waitForTimeout(480);
        }
      }

      if ((await this._readMenuEffort()) !== targetEffort) {
        await this._ensureMenuOpen();

        for (let attempt = 1; attempt <= 2; attempt++) {
          if ((await this._readMenuEffort()) === targetEffort) break;

          const trackInfo = await this.page.evaluate(() => {
            const menus = Array.from(document.querySelectorAll('[role="menu"][data-state="open"], [data-radix-popper-content-wrapper]'));
            const menu = menus.find(m => { const r = m.getBoundingClientRect(); return r.width > 50 && r.height > 50; });
            if (!menu) return null;

            const slider = menu.querySelector('[role="slider"], input[type="range"]');
            if (slider) {
              let track = slider;
              for (let i = 0; i < 4 && track; i++) {
                const r = track.getBoundingClientRect();
                if (r.width >= 100 && r.height >= 14 && r.height <= 64) break;
                track = track.parentElement;
              }
              const r = (track || slider).getBoundingClientRect();
              const sr = slider.getBoundingClientRect();
              return {
                x: r.left, y: r.top, width: r.width, height: r.height,
                thumbX: sr.left + sr.width / 2, thumbY: sr.top + sr.height / 2,
                hasRoleSlider: true
              };
            }

            const effortLeaf = Array.from(menu.querySelectorAll('span, div, p, label'))
              .find(el => el.children.length === 0 && /^Effort$/i.test((el.textContent || '').trim()));
            if (effortLeaf) {
              let boxParent = effortLeaf.parentElement;
              for (let up = 0; up < 3 && boxParent && boxParent !== menu; up++) {
                const candidate = Array.from(boxParent.querySelectorAll('div, span')).find(el => {
                  if (el.contains(effortLeaf)) return false;
                  const r = el.getBoundingClientRect();
                  return r.width >= 100 && r.height >= 16 && r.height <= 56;
                });
                if (candidate) {
                  const r = candidate.getBoundingClientRect();
                  return { x: r.left, y: r.top, width: r.width, height: r.height, hasRoleSlider: false };
                }
                boxParent = boxParent.parentElement;
              }
            }
            return null;
          }).catch(() => null);

          if (trackInfo && trackInfo.width > 40) {
            const frac = targetEffort === 'low' ? 0.12 : targetEffort === 'max' ? 0.88 : 0.50;
            const clickX = trackInfo.x + trackInfo.width * frac;
            const clickY = trackInfo.y + trackInfo.height * 0.50;

            await this.humanMoveTo(clickX, clickY);
            await this.page.waitForTimeout(45);
            this.assertSendTarget?.();
            await this.page.mouse.down();
            await this.page.waitForTimeout(45);
            await this.page.mouse.up();
            await this.page.waitForTimeout(320);

            if ((await this._readMenuEffort()) === targetEffort) break;

            if (trackInfo.thumbX != null) {
              await this.humanMoveTo(trackInfo.thumbX, trackInfo.thumbY);
              await this.page.mouse.down();
              await this.humanMoveTo(clickX, clickY);
              await this.page.waitForTimeout(45);
              await this.page.mouse.up();
              await this.page.waitForTimeout(320);
              if ((await this._readMenuEffort()) === targetEffort) break;
            }

            if (trackInfo.hasRoleSlider) {
              const sliderLoc = this.page.locator('[role="menu"][data-state="open"] [role="slider"], [data-radix-popper-content-wrapper] [role="slider"], [role="menu"][data-state="open"] input[type="range"]').first();
              await sliderLoc.focus().catch(() => {});
              await this.page.keyboard.press('Home').catch(() => {});
              await this.page.waitForTimeout(150);
              const steps = targetEffort === 'low' ? 0 : targetEffort === 'high' ? 1 : 2;
              for (let s = 0; s < steps; s++) {
                if ((await this._readMenuEffort()) === targetEffort) break;
                await this.page.keyboard.press('ArrowRight').catch(() => {});
                await this.page.waitForTimeout(150);
              }
            }
          }
        }
      }

      const menuEffort = await this._readMenuEffort();
      await this.page.keyboard.press('Escape').catch(() => {});
      await this.page.waitForTimeout(220);

      const finalBtn = await this._readSelectorButtonState();
      const effort = finalBtn?.txt.match(/\b(Low|High|Max)\b/i)?.[1]?.toLowerCase() || menuEffort;
      if (!finalBtn || !targetModelRe.test(finalBtn.txt) || effort !== targetEffort) return false;
      this.thinkingLevel = effort;
      return true;
    } catch (e) {
      console.warn('⚠️ Z.ai ensureModelAndEffort warning:', e.message);
      await this.page.keyboard.press('Escape').catch(() => {});
      return false;
    }
  }

  async ensureModel(wantedModel = ZAI_MODEL) {
    return this.ensureModelAndEffort(wantedModel, this.thinkingLevel);
  }

  async setThinkingLevel(level = 'high') {
    const target = normalizeEffort(level);
    this.thinkingLevel = target;
    return this.ensureModelAndEffort(ZAI_MODEL, target);
  }

  async setDeepThink(enable = true) {
    return this.setThinkingLevel(enable ? 'high' : 'low');
  }

  async findInputElement() {
    for (const sel of COMPOSER_SEL.split(', ')) {
      const loc = this.page.locator(sel).last();
      if (await loc.isVisible({ timeout: 800 }).catch(() => false)) return loc;
    }
    return null;
  }

  async clickContinueButton() {
    if (!this.page || this.page.isClosed()) return false;
    try {
      const loc = this.page.locator('#messages-container button:has-text("Continue generating"), #messages-container button:has-text("Continue")').last();
      if (await loc.isVisible({ timeout: 400 }).catch(() => false)) {
        return await this.humanClick(loc, this.assertSendTarget);
      }
    } catch {}
    return false;
  }

  async clickSendButton(beforeClick) {
    if (!this.page || this.page.isClosed()) return false;
    for (const sel of SEND_SEL.split(', ')) {
      const loc = this.page.locator(sel).last();
      if (await loc.isVisible({ timeout: 500 }).catch(() => false)) {
        const disabled = await loc.isDisabled().catch(() => false);
        if (!disabled) {
          const clicked = await this.humanClick(loc, beforeClick);
          if (clicked) return true;
          this.assertSendTarget?.();
        }
      }
    }
    return false;
  }

  async _pasteViaOsClipboard(text) {
    if (process.platform !== 'win32') return false;
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const setPath = path.join(os.tmpdir(), `magnum-clip-set-${stamp}.txt`);
    const prevPath = path.join(os.tmpdir(), `magnum-clip-prev-${stamp}.txt`);
    let mode = '';

    try {
      fs.writeFileSync(setPath, text, 'utf8');
      const setScript = `
Add-Type -AssemblyName System.Windows.Forms
$setPath = $env:MAGNUM_CLIP_SET_PATH
$prevPath = $env:MAGNUM_CLIP_PREV_PATH
try {
  if (-not [System.Windows.Forms.Clipboard]::ContainsText() -and ([System.Windows.Forms.Clipboard]::ContainsImage() -or [System.Windows.Forms.Clipboard]::ContainsFileDropList())) {
    [Console]::Out.WriteLine('__NONTEXT__')
    exit 0
  }
  $hadPrev = $false
  if ([System.Windows.Forms.Clipboard]::ContainsText()) {
    $old = [System.Windows.Forms.Clipboard]::GetText()
    if ($old) {
      [System.IO.File]::WriteAllText($prevPath, $old, [System.Text.Encoding]::UTF8)
      $hadPrev = $true
    }
  }
  $txt = [System.IO.File]::ReadAllText($setPath, [System.Text.Encoding]::UTF8)
  [System.Windows.Forms.Clipboard]::SetDataObject($txt, $true, 10, 100)
  if ($hadPrev) { [Console]::Out.WriteLine('__OK_PREV__') } else { [Console]::Out.WriteLine('__OK_EMPTY__') }
} catch {
  [Console]::Out.WriteLine('__ERR__' + $_.Exception.Message)
}
`;
      mode = await runPsEncoded(setScript, {
        MAGNUM_CLIP_SET_PATH: setPath,
        MAGNUM_CLIP_PREV_PATH: prevPath,
      });

      if (mode !== '__OK_PREV__' && mode !== '__OK_EMPTY__') {
        return false;
      }

      await this.page.keyboard.down('Control');
      await this.page.waitForTimeout(35 + Math.floor(Math.random() * 35));
      await this.page.keyboard.press('v');
      await this.page.waitForTimeout(35 + Math.floor(Math.random() * 35));
      await this.page.keyboard.up('Control');
      await this.page.waitForTimeout(320 + Math.floor(Math.random() * 180));
      return true;
    } catch {
      return false;
    } finally {
      if (mode === '__OK_PREV__' || mode === '__OK_EMPTY__') {
        const restoreScript = `
Add-Type -AssemblyName System.Windows.Forms
$prevPath = $env:MAGNUM_CLIP_PREV_PATH
try {
  if ($prevPath -and (Test-Path -LiteralPath $prevPath)) {
    $old = [System.IO.File]::ReadAllText($prevPath, [System.Text.Encoding]::UTF8)
    if ($old) { [System.Windows.Forms.Clipboard]::SetDataObject($old, $true, 10, 100) }
  } else {
    [System.Windows.Forms.Clipboard]::Clear()
  }
} catch {}
`;
        await runPsEncoded(restoreScript, { MAGNUM_CLIP_PREV_PATH: prevPath }).catch(() => {});
      }
      try { fs.unlinkSync(setPath); } catch {}
      try { fs.unlinkSync(prevPath); } catch {}
    }
  }

  async _fillComposerHuman(input, text) {
    const full = String(text || '');
    const clicked = await this.humanClick(input, this.assertSendTarget);
    this.assertSendTarget?.();
    if (!clicked) await input.focus().catch(() => {});
    await this.page.waitForTimeout(Math.floor(Math.random() * 160) + 150);

    const existingLen = await this.page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return el ? (el.value || '').length : 0;
    }, COMPOSER_SEL).catch(() => 0);

    if (existingLen > 0) {
      await this.page.keyboard.press('Control+a').catch(() => {});
      await this.page.waitForTimeout(80);
      await this.page.keyboard.press('Backspace').catch(() => {});
      await this.page.waitForTimeout(120);
    }

    const isComposedReady = () => this.page.evaluate(({ sel, sendSel, expectedLen }) => {
      const el = document.querySelector(sel);
      const val = el ? (el.value || '').trim() : '';
      if (val.length >= Math.min(expectedLen * 0.7, 10)) return true;
      const sb = document.querySelector(sendSel);
      return Boolean(sb && !sb.disabled);
    }, { sel: COMPOSER_SEL, sendSel: SEND_SEL, expectedLen: full.trim().length }).catch(() => false);

    if (full.length <= 160) {
      const lines = full.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (i > 0) {
          await this.page.keyboard.press('Shift+Enter');
          await this.page.waitForTimeout(Math.floor(Math.random() * 60) + 40);
        }
        if (lines[i].length > 0) {
          await this.page.keyboard.type(lines[i], { delay: Math.floor(Math.random() * 32) + 26 });
        }
      }
      if (await isComposedReady()) return true;
    } else {
      // 1) Preferred: genuine OS clipboard + Ctrl+V paste (fires native trusted paste + insertFromPaste)
      const pasted = await this._pasteViaOsClipboard(full);
      if (pasted && await isComposedReady()) return true;

      // 2) Fallback: chunked insertText + real keystroke touch
      const CHUNK = 3500;
      for (let i = 0; i < full.length; i += CHUNK) {
        this.assertSendTarget?.();
        await this.page.keyboard.insertText(full.slice(i, i + CHUNK));
        if (i + CHUNK < full.length) {
          await this.page.waitForTimeout(Math.floor(Math.random() * 65) + 45);
        }
      }
      await this.page.waitForTimeout(Math.floor(Math.random() * 120) + 90);
      await this.page.keyboard.type(' ', { delay: 45 });
      await this.page.waitForTimeout(Math.floor(Math.random() * 90) + 70);
      await this.page.keyboard.press('Backspace');
      if (await isComposedReady()) return true;
    }

    const fb = await this.page.evaluate(injectPromptZaiFallback, { selector: COMPOSER_SEL, content: full }).catch(() => ({ ok: false }));
    if (fb && fb.ok) {
      await input.focus().catch(() => {});
      await this.page.keyboard.type(' ', { delay: 40 });
      await this.page.keyboard.press('Backspace');
      return true;
    }
    return false;
  }

  async uploadFiles(filePaths = []) {
    if (!this.page || this.page.isClosed() || !filePaths.length) return;
    try {
      const input = this.page.locator('.messageInputContainer input[type="file"], input[type="file"][multiple]').first();
      if (!(await input.count().catch(() => 0))) {
        console.warn('⚠️ Z.ai: file input not found — upload skipped.');
        return;
      }
      console.log(`📤 Uploading ${filePaths.length} file(s) to Z.ai...`);
      this.assertSendTarget?.();
      await input.setInputFiles(filePaths);
      const names = filePaths.map(p => require('node:path').basename(p));
      const deadline = Date.now() + Math.min(120000, 15000 + filePaths.length * 30000);
      let stable = 0;
      while (Date.now() < deadline) {
        if (!this.page || this.page.isClosed()) return;
        this.assertSendTarget?.();
        const st = await this.page.evaluate((ns) => {
          const box = document.querySelector('.messageInputContainer');
          if (!box) return null;
          const text = box.innerText || '';
          const imgs = box.querySelectorAll('img').length;
          const spinners = box.querySelectorAll('[class*="animate-spin"], [role="progressbar"]').length;
          const hasAllNames = ns.every(n => text.includes(n));
          return { spinners, ok: (hasAllNames || imgs > 0) && spinners === 0 };
        }, names).catch(() => null);
        if (st && st.ok) {
          stable++;
          if (stable >= 2) break;
        } else {
          stable = 0;
        }
        await this.page.waitForTimeout(600);
      }
      await this.page.waitForTimeout(500);
    } catch (err) {
      this.assertSendTarget?.();
      console.warn('⚠️ Z.ai upload warning:', err.message);
    }
  }

  async clearStagedMedia(names = null) {
    if (!this.page || this.page.isClosed()) return;
    try {
      for (let i = 0; i < 20; i++) {
        const tagged = await this.page.evaluate((wantNames) => {
          document.querySelectorAll('[data-magnum-zai-rm]').forEach(el => el.removeAttribute('data-magnum-zai-rm'));
          const box = document.querySelector('.messageInputContainer');
          if (!box) return false;
          const form = box.querySelector('form');
          const btns = Array.from(box.querySelectorAll('button')).filter(b => {
            if (b.id === 'upload-file-button' || b.id === 'send-message-button' || b.id === 'model-selector-input-x-preview-l-button') return false;
            if (form && form.contains(b)) {
              const aria = (b.getAttribute('aria-label') || '').toLowerCase();
              const title = (b.getAttribute('title') || '').toLowerCase();
              return /remove|delete|close|clear|حذف/.test(aria + ' ' + title);
            }
            return true;
          });
          if (!wantNames) {
            const b = btns.find(x => /remove|delete|close|clear|حذف/i.test((x.getAttribute('aria-label') || '') + (x.getAttribute('title') || '')));
            if (b) { b.setAttribute('data-magnum-zai-rm', '1'); return true; }
            return false;
          }
          for (const n of wantNames) {
            const el = Array.from(box.querySelectorAll('div, span')).find(e =>
              e.children.length === 0 && (e.textContent || '').trim() === n
            );
            if (!el) continue;
            let scope = el;
            for (let up = 0; up < 5 && scope && scope !== box; up++) {
              const b = Array.from(scope.querySelectorAll('button')).find(x =>
                x.id !== 'upload-file-button' && x.id !== 'send-message-button'
              );
              if (b) { b.setAttribute('data-magnum-zai-rm', '1'); return true; }
              scope = scope.parentElement;
            }
          }
          return false;
        }, names).catch(() => false);
        if (!tagged) break;
        await this.humanClick(this.page.locator('[data-magnum-zai-rm="1"]').first());
        await this.page.evaluate(() => {
          document.querySelectorAll('[data-magnum-zai-rm]').forEach(el => el.removeAttribute('data-magnum-zai-rm'));
        }).catch(() => {});
        await this.page.waitForTimeout(300);
      }
    } catch (e) {
      console.warn('Z.ai clearStagedMedia warning:', e.message);
    }
  }

  async getAuthState() {
    if (!this.page || this.page.isClosed()) return { status: 'closed', url: '' };
    const url = this.page.url() || '';
    if (remoteProvider(url) !== 'zai') {
      const host = URL.canParse(url) ? new URL(url).hostname : '';
      return { status: host === 'accounts.google.com' ? 'login_page' : 'loading', url };
    }
    const pathname = new URL(url).pathname;
    if (pathname === '/auth' || pathname.startsWith('/auth/')) return { status: 'login_page', url };
    const st = await this.extractLiveState({ includeReply: false });
    if (!st) return { status: 'loading', url };
    if (st.captcha) return { status: 'captcha', url };
    if (st.needsLogin) return { status: 'login_page', url };
    if (!st.composerReady) return { status: 'no_input', url };
    return { status: 'ready', url };
  }

  async sendMessage(text, options = {}) {
    if (options.lang) this.lang = options.lang === 'fa' ? 'fa' : 'en';
    if (!this.page || this.page.isClosed()) throw new Error(this.t('closed'));
    this.assertSendTarget?.();
    if (this.isAborted) throw new Error(this.t('cancelled'));
    this.submissionAcknowledged = false;
    this.submissionActive = false;
    this._baseline = null;

    const waitForVerification = async () => {
      const onCaptcha = options.onCaptcha || this._onCaptcha;
      if (typeof onCaptcha !== 'function') {
        const error = new Error('CAPTCHA_REQUIRED');
        error.code = 'CAPTCHA_REQUIRED';
        throw error;
      }
      await this._waitForCaptchaClear(onCaptcha, options.onStatus || null);
    };
    const auth = await this.getAuthState();
    if (auth.status === 'login_page') {
      const error = new Error('ZAI_LOGIN_REQUIRED');
      error.code = 'ZAI_LOGIN_REQUIRED';
      throw error;
    }
    if (auth.status === 'captcha') await waitForVerification();
    this.assertSendTarget?.();

    const effort = normalizeEffort(options.zaiThinking || this.thinkingLevel);
    if (!await this.ensureModelAndEffort(ZAI_MODEL, effort)) throw new Error(this.t('effortFailed', effort));

    this.assertSendTarget?.();
    const pre = await this.readSubmissionState();
    if (!pre) throw this.chatChanged();
    const creating = !this.conversationUrl && !this.firstSubmission?.url;
    this._baseline = {
      ids: new Set(pre.turnIds),
      lastText: pre.bodyText,
      count: pre.turnCount,
      stopVisible: pre.stopVisible
    };

    const input = await this.findInputElement();
    if (!input) throw new Error(this.t('notReady'));

    this.assertSendTarget?.();
    await input.focus();
    this.assertSendTarget?.();
    if (this.isAborted) throw new Error(this.t('cancelled'));
    const filled = await this._fillComposerHuman(input, text);
    if (!filled) {
      throw new Error(this.t('sendFailed'));
    }

    await this.page.waitForTimeout(Math.floor(Math.random() * 450) + 550);

    const sentAfterClick = async () => {
      let state = await this.readSubmissionState();
      if (state?.captcha && !this.isAborted) {
        await waitForVerification();
        state = await this.readSubmissionState();
      }
      if (state?.needsLogin) {
        const error = new Error('ZAI_LOGIN_REQUIRED');
        error.code = 'ZAI_LOGIN_REQUIRED';
        throw error;
      }
      if (!state) return false;
      const created = creating && sameConversation('zai', state.url, this.getConversationCandidate());
      this.submissionAcknowledged = Boolean(created || state.composerSubmitted);
      return this.submissionAcknowledged;
    };
    const beforeSubmit = () => {
      this.assertSendTarget?.();
      if (this.isAborted) throw new Error(this.t('cancelled'));
      if (!this.conversationUrl && !this.firstSubmission && isNewPage('zai', this.page.url())) {
        this.observeFirstSubmission(text);
      }
      this.submissionActive = true;
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
      this.assertSendTarget?.();
      const clicked = await this.clickSendButton(beforeSubmit);
      if (!clicked) {
        await input.focus().catch(() => {});
        beforeSubmit();
        await this.page.keyboard.press('Enter');
      }

      await this.page.waitForTimeout(1150);
      if (await sentAfterClick()) return true;
      if (this.isAborted) throw new Error(this.t('cancelled'));
      // A matched create request may still be settling. A second click could
      // create another conversation before the route or composer has updated.
      const deadline = Date.now() + ROUTE_CONFIRM_MS;
      do {
        await this.page.waitForTimeout(100);
        if (await sentAfterClick()) return true;
        if (this.isAborted) throw new Error(this.t('cancelled'));
      } while (Date.now() < deadline && ((creating && this.firstSubmission?.request) || (this.isSendTarget && !this.isSendTarget())));
      if (this.isSendTarget && !this.isSendTarget()) throw this.chatChanged();
      if (creating && this.firstSubmission?.request) {
        if (this.getConversationCandidate()) throw this.chatChanged();
        break;
      }
    }

    throw new Error(this.t('sendFailed'));
  }

  async extractLiveState({ targetUrl = null, includeReply = true, firstUserId = null, clickStop = false, requireSubmittedComposer = false } = {}) {
    if (!this.page || this.page.isClosed()) return null;
    try {
      return await this.page.evaluate(({ compSel, sendSel, targetUrl, includeReply, firstUserId, clickStop, requireSubmittedComposer }) => {
        if (targetUrl) {
          const expected = new URL(targetUrl);
          if (location.origin !== expected.origin ||
              location.pathname.replace(/\/$/, '') !== expected.pathname.replace(/\/$/, '')) return null;
        }
        const scopeRoot = document.querySelector('#messages-container') || document;
        const firstUser = firstUserId && scopeRoot.querySelector('.user-message');
        if (firstUserId && firstUser?.id !== 'message-' + firstUserId) return null;
        const visible = (el) => {
          if (!el) return false;
          const r = el.getBoundingClientRect();
          if (!r || r.width < 2 || r.height < 2) return false;
          const st = window.getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
        };
        const isTrulyVisibleInViewport = (el) => {
          if (!el) return false;
          let cur = el;
          while (cur && cur.nodeType === 1) {
            if (cur.getAttribute('aria-hidden') === 'true') return false;
            const s = window.getComputedStyle(cur);
            if (s.display === 'none' || s.visibility === 'hidden' || parseFloat(s.opacity) === 0) return false;
            cur = cur.parentElement;
          }
          const r = el.getBoundingClientRect();
          if (!r || r.width < 20 || r.height < 20) return false;
          const vw = window.innerWidth || 1280;
          const vh = window.innerHeight || 800;
          return r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
        };
        const norm = (s) => (s || '').replace(/\u00a0/g, ' ').trim();
        const url = location.href;

        const composer = document.querySelector(compSel);
        const composerReady = !!composer && visible(composer) && !composer.hasAttribute('disabled');
        const send = document.querySelector(sendSel);
        const composerSubmitted = Boolean(composer) && !(composer.value || '').trim() && (!send || send.disabled);

        const onAuthPath = /\/auth(\/|$)/i.test(location.pathname);
        const chatContainer = document.querySelector('#chat-container');
        const guestAttr = chatContainer ? chatContainer.getAttribute('data-guest') : null;
        const hasUserMenu = !!document.querySelector('button[aria-label="Open User Menu"]');
        const signInBtn = Array.from(document.querySelectorAll('button, a')).find(el =>
          visible(el) &&
          !el.closest('#messages-container') &&
          /^(sign in|log in|login|get started)$/i.test((el.innerText || el.textContent || '').trim())
        );
        const needsLogin = onAuthPath || guestAttr === 'true' || (!hasUserMenu && !!signInBtn);

        let captcha = false;
        const captchaSelectors = [
          '#aliyunCaptcha-window-popup.window-show',
          '#aliyunCaptcha-window-popup:not(.window-hidden)',
          '#aliyunCaptcha-window-float.window-show',
          '#aliyunCaptcha-window-float:not(.window-hidden)',
          '#aliyunCaptcha-window-embed',
          '#aliyunCaptcha-mask.mask-show',
          '#aliyunCaptcha-sliding-body',
          '#aliyunCaptcha-img-box',
          '#challenge-stage',
          '#turnstile-wrapper',
          'iframe[src*="challenges.cloudflare.com"]'
        ];
        for (const cs of captchaSelectors) {
          const el = document.querySelector(cs);
          if (el && isTrulyVisibleInViewport(el)) { captcha = true; break; }
        }

        const hasStopRect = (svg) => {
          if (!svg) return false;
          return Array.from(svg.querySelectorAll('rect')).some(r => !r.closest('clipPath, defs'));
        };
        let stopButton = null;
        const form = document.querySelector('.messageInputContainer form') || document;
        for (const b of form.querySelectorAll('button')) {
          if (!visible(b)) continue;
          if (b.id === 'upload-file-button' || b.id === 'model-selector-input-x-preview-l-button') continue;
          const aria = (b.getAttribute('aria-label') || b.getAttribute('title') || '').toLowerCase();
          const id = (b.id || '').toLowerCase();
          if (/stop/i.test(aria) || /stop/i.test(id)) { stopButton = b; break; }
          if (b.id !== 'send-message-button' && hasStopRect(b.querySelector('svg'))) { stopButton = b; break; }
        }

        const assistantEls = includeReply ? Array.from(scopeRoot.querySelectorAll('.chat-assistant')).filter(el =>
          visible(el) && (!firstUser || (firstUser.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING))
        ) : [];
        const turnIds = assistantEls.map(el => {
          const wrap = el.closest('[id^="message-"]');
          return wrap ? wrap.id : '';
        });
        const lastEl = assistantEls.length ? assistantEls[assistantEls.length - 1] : null;
        const turnWrapper = lastEl ? (lastEl.closest('[id^="message-"]') || lastEl.parentElement) : null;
        const lastTurnId = turnWrapper ? (turnWrapper.id || '') : '';

        const finishedMarker = !!(turnWrapper && turnWrapper.querySelector(
          '.copy-response-button, .regenerate-response-button, button[aria-label="Regenerate"]'
        ));

        let thinkingVisible = false;
        if (lastEl) {
          const thoughtWrap = lastEl.querySelector('.not-prose');
          if (thoughtWrap) {
            const btnText = (thoughtWrap.innerText || '').trim();
            const hasSpin = !!thoughtWrap.querySelector('[class*="animate-spin"], [class*="animate-pulse"]');
            if (/^Thinking\b/i.test(btnText) || (hasSpin && !finishedMarker)) {
              thinkingVisible = true;
            }
          }
          if (!finishedMarker && lastEl.querySelector('.animate-pulse, [data-streaming="true"], [class*="streaming"]')) {
            thinkingVisible = true;
          }
        }

        let bodyText = '';
        let hasCodeBlock = false;
        if (lastEl) {
          hasCodeBlock = !!lastEl.querySelector('pre.app-code-pre, .app-code, pre');
          const md = lastEl.querySelector('.chat-markdown') || lastEl.querySelector('#response-content-container');
          if (md) {
            const clone = md.cloneNode(true);
            clone.querySelectorAll('.not-prose, button, .copy-code-button, [data-slot="tooltip-trigger"], [id^="plt-canvas-"]').forEach(n => n.remove());

            const codePres = Array.from(clone.querySelectorAll('pre.app-code-pre, pre'));
            for (const pre of codePres) {
              const card = pre.closest('.relative.my-2') || pre.closest('.app-code') || pre;
              const langEl = card.querySelector('[class*="language-"]');
              let lang = '';
              if (langEl) {
                const m = (langEl.className || '').match(/language-([a-z0-9_-]+)/i);
                if (m) lang = m[1];
              }
              if (!lang) {
                const badge = card.querySelector('.text-xs');
                if (badge && /^[a-z0-9_-]{1,20}$/i.test((badge.textContent || '').trim())) {
                  lang = (badge.textContent || '').trim();
                }
              }
              const codeStr = (pre.innerText || pre.textContent || '').trim();
              const maxRun = (codeStr.match(/`+/g) || []).reduce((m, r) => Math.max(m, r.length), 2);
              const fence = '`'.repeat(Math.max(3, maxRun + 1));
              const fenced = document.createTextNode('\n' + fence + lang + '\n' + codeStr + '\n' + fence + '\n');
              if (card.parentNode) card.parentNode.replaceChild(fenced, card);
            }

            bodyText = norm(clone.innerText || clone.textContent || '');
          }
        }

        const RATE_RE = /you(?:'ve| have) reached|usage limit|rate limit|too many requests|quota(?:.*exhausted)?|out of (?:free )?(?:messages|quota|credits)|limit reached|try again later|upgrade to (?:pro|plus|max)|please wait/i;
        const dialogText = Array.from(document.querySelectorAll('[role="dialog"]'))
          .filter(visible)
          .map(d => norm(d.innerText || ''))
          .join('\n');
        const toastText = Array.from(document.querySelectorAll('[data-slot="notification-viewport"] li, [role="alert"]'))
          .filter(visible)
          .map(t => norm(t.innerText || ''))
          .join('\n');
        const combinedBanner = (dialogText + '\n' + toastText).trim();
        const rateLimit = RATE_RE.test(combinedBanner) || (
          !hasCodeBlock && bodyText.length > 0 && bodyText.length <= 350 &&
          !/"action"\s*:/.test(bodyText) && RATE_RE.test(bodyText)
        );
        const errorText = /error|failed|unable|wrong|quota|limit/i.test(toastText) ? toastText.slice(0, 400) : '';

        // Scope and click in the same browser task so a navigation cannot
        // retarget the action between validating the URL and dispatching it.
        const stopClicked = Boolean(clickStop && stopButton && !stopButton.disabled && !needsLogin && !captcha
          && (!requireSubmittedComposer || composerSubmitted));
        if (stopClicked) stopButton.click();
        return {
          bodyText,
          turnIds,
          turnCount: assistantEls.length,
          lastTurnId,
          stopVisible: Boolean(stopButton),
          stopClicked,
          documentStartedAt: performance.timeOrigin,
          thinkingVisible,
          finishedMarker,
          rateLimit,
          errorText,
          needsLogin,
          captcha,
          composerReady,
          composerSubmitted,
          url
        };
      }, { compSel: COMPOSER_SEL, sendSel: SEND_SEL, targetUrl, includeReply, firstUserId, clickStop, requireSubmittedComposer });
    } catch {
      return null;
    }
  }

  async _waitForCaptchaClear(onCaptcha, onStatus = null) {
    onCaptcha({ active: true, url: this.page.url() });
    let clearCount = 0;
    let ticks = 0;
    while (true) {
      if (this.isAborted) {
        try { onCaptcha({ active: false }); } catch {}
        throw new Error(this.t('cancelled'));
      }
      if (!this.page || this.page.isClosed()) {
        try { onCaptcha({ active: false }); } catch {}
        throw new Error(this.t('closed'));
      }
      await this.page.waitForTimeout(700);
      ticks++;
      if (ticks > 260) {
        onCaptcha({ active: false });
        const e = new Error('CAPTCHA_REQUIRED'); e.code = 'CAPTCHA_REQUIRED'; throw e;
      }
      const st = await this.readSubmissionState();
      if (!st && this.isSendTarget && !this.isSendTarget()) {
        onCaptcha({ active: false });
        throw this.chatChanged();
      }
      if (!st) continue;
      if (st.needsLogin) {
        try { onCaptcha({ active: false }); } catch {}
        const e = new Error('ZAI_LOGIN_REQUIRED'); e.code = 'ZAI_LOGIN_REQUIRED'; throw e;
      }
      if (st.captcha) {
        clearCount = 0;
        if (typeof onStatus === 'function') onStatus(this.t('captchaWaiting'));
      } else {
        clearCount++;
        if (clearCount >= 2) break;
      }
    }
    onCaptcha({ active: false });
    if (typeof onStatus === 'function') onStatus(this.t('captchaResolved'));
    await this.page.waitForTimeout(800);
  }

  isNewReply(state) {
    const baseline = this._baseline;
    if (!baseline) return false;
    if (state.lastTurnId) return !baseline.ids.has(state.lastTurnId);
    return state.turnCount > baseline.count || Boolean(state.bodyText && state.bodyText !== baseline.lastText);
  }

  async waitForCompletion(onProgress, onStatus = null, onRetry = null, onCaptcha = null) {
    if (this.isAborted) throw new Error(this.t('cancelled'));
    if (!this.submissionAcknowledged || !this.submissionActive) throw new Error(this.t('sendFailed'));
    let lastLen = -1;
    let stable = 0;
    let loops = 0;
    let emptyNew = 0;
    let sawRunning = false;
    let sawNewTurn = false;
    let lastEmitted = '';
    let unconfirmedRouteSince = null;

    try {
      while (true) {
        if (this.isAborted) throw new Error(this.t('cancelled'));
        if (!this.page || this.page.isClosed()) throw new Error(this.t('closed'));
        await this.page.waitForTimeout(700);
        if (this.isAborted) throw new Error(this.t('cancelled'));
        loops++;

        if (remoteProvider(this.page.url()) !== 'zai') {
          const error = new Error('ZAI_LOGIN_REQUIRED');
          error.code = 'ZAI_LOGIN_REQUIRED';
          throw error;
        }
        const state = await this.readSubmissionState();
        if (this.isAborted) throw new Error(this.t('cancelled'));
        if (!state) {
          const wrongRoute = this.isSendTarget && !this.isSendTarget();
          if (wrongRoute && (this.conversationUrl || this.firstSubmission?.url)) throw this.chatChanged();
          unconfirmedRouteSince ??= Date.now();
          if (Date.now() - unconfirmedRouteSince >= ROUTE_CONFIRM_MS) throw this.chatChanged();
          continue;
        }
        unconfirmedRouteSince = null;

        if (state.captcha) {
          const captchaCb = onCaptcha || this._onCaptcha;
          if (typeof captchaCb === 'function') {
            await this._waitForCaptchaClear(captchaCb, onStatus);
            loops = 0;
            stable = 0;
            continue;
          }
          const e = new Error('CAPTCHA_REQUIRED'); e.code = 'CAPTCHA_REQUIRED'; throw e;
        }

        if (state.needsLogin) {
          const e = new Error('ZAI_LOGIN_REQUIRED'); e.code = 'ZAI_LOGIN_REQUIRED'; throw e;
        }
        if (state.rateLimit) {
          const e = new Error('ZAI_RATE_LIMIT'); e.code = 'ZAI_RATE_LIMIT'; throw e;
        }

        if (!sameConversation('zai', state.url, this.getConversationCandidate())) {
          if (loops > 150) throw this.chatChanged();
          continue;
        }

        const running = state.stopVisible || state.thinkingVisible;
        if (running) sawRunning = true;

        const isNewTurn = this.isNewReply(state);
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
          const cont = (!this.isSendTarget || this.isSendTarget()) && await this.clickContinueButton();
          if (cont) { sawRunning = true; stable = 0; await this.page.waitForTimeout(1000); continue; }
          if (loops > 150 && !sawRunning) {
            const e = new Error('NO_NEW_RESPONSE: Z.ai never started a new reply.');
            e.code = 'NO_NEW_RESPONSE'; throw e;
          }
          if (loops > 340) {
            const e = new Error('NO_NEW_RESPONSE: Z.ai response could not be located.');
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
          const need = state.finishedMarker ? 1 : 3;
          if (stable >= need) {
            await this.page.waitForTimeout(450);
            const verify = await this.readSubmissionState();
            if (this.isAborted) throw new Error(this.t('cancelled'));
            if (
              verify && sameConversation('zai', verify.url, this.getConversationCandidate()) &&
              !verify.stopVisible &&
              !verify.thinkingVisible &&
              (verify.bodyText || '') === text &&
              this.isNewReply(verify)
            ) {
              this.completeSubmission();
              console.log('✅ Z.ai response finished and verified.');
              return text;
            }
            if (verify && (verify.stopVisible || verify.thinkingVisible)) sawRunning = true;
            stable = 0;
            continue;
          }
        } else {
          emptyNew++;
          stable = 0;
          if (emptyNew > 50) {
            if (state.errorText) throw new Error(this.t('errorPrefix', state.errorText));
            const e = new Error('NO_NEW_RESPONSE: Z.ai started a reply but no content was captured.');
            e.code = 'NO_NEW_RESPONSE'; throw e;
          }
        }

        if (loops > 500) {
          if (text.length > 5) {
            this.completeSubmission();
            return text;
          }
          throw new Error(this.t('timeout'));
        }
      }
    } finally {
      if (!this.isAborted) {
        this.submissionAcknowledged = false;
        this._baseline = null;
      }
    }
  }

  completeSubmission() {
    this.submissionActive = false;
    this.submissionAcknowledged = false;
  }

  async startNewChat() {
    if (!this.page || this.page.isClosed()) return false;
    try {
      const alreadyClean = await this.page.evaluate((compSel) => {
        if (/\/c\//i.test(location.pathname)) return false;
        const hasTurns = document.querySelectorAll('#messages-container .chat-assistant, #messages-container .user-message').length > 0;
        const inp = document.querySelector(compSel);
        const hasText = inp ? (inp.value || '').trim().length > 0 : false;
        return !hasTurns && !hasText;
      }, COMPOSER_SEL).catch(() => false);

      if (alreadyClean) {
        this.resetChat();
        return true;
      }

      for (const btnSel of ['#sidebar-new-chat-button', '#new-chat-button']) {
        const loc = this.page.locator(btnSel).first();
        if (await loc.isVisible({ timeout: 400 }).catch(() => false)) {
          await this.humanClick(loc);
          const deadline = Date.now() + 1500;
          while (Date.now() < deadline) {
            const cleared = await this.page.evaluate(compSel => {
              const input = document.querySelector(compSel);
              return location.pathname === '/' && input && !input.value.trim() &&
                document.querySelectorAll('#messages-container .chat-assistant, #messages-container .user-message').length === 0;
            }, COMPOSER_SEL).catch(() => false);
            if (cleared) {
              this.resetChat();
              return true;
            }
            await this.page.waitForTimeout(80);
          }
        }
      }

      await this.page.goto(ZAI_NEW_CHAT, { waitUntil: 'domcontentloaded', timeout: 25000 });
      await this.page.waitForTimeout(1000);
      this.resetChat();
      return true;
    } catch (e) {
      console.warn('Z.ai startNewChat warning:', e.message);
      return false;
    }
  }

  resetChat() {
    this.dispose();
    this.completeSubmission();
    this._baseline = null;
    this.conversationUrl = null;
    this.firstSubmission = null;
  }

  async getChatUrl() {
    const candidate = this.getConversationCandidate();
    if (!candidate) return null;
    const state = await this.readSubmissionState();
    return sameConversation('zai', state?.url, candidate) ? candidate : null;
  }

  checkConversation(targetUrl, diagnose) {
    return checkConversation(this.page, 'zai', targetUrl, diagnose);
  }
}

module.exports = ZaiDriver;
module.exports.ZAI_URL = ZAI_URL;
module.exports.ZAI_NEW_CHAT = ZAI_NEW_CHAT;
module.exports.ZAI_LOGIN_URL = ZAI_LOGIN_URL;
module.exports.ZAI_MODEL = ZAI_MODEL;
module.exports.ZAI_EFFORT_LEVELS = ZAI_EFFORT_LEVELS;
