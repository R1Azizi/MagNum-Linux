(operation, args) => {
  if (location.origin !== 'https://chat.deepseek.com') return { state: 'unavailable' };

  const conversation = /^\/(?:a\/)?chat\/(?:s\/)?[\w-]+$/;
  const newConversation = /^\/a\/chat\/s\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i;
  const path = location.pathname;
  const freshChat = pathname => pathname === '/' || /^\/a\/chat\/?$/.test(pathname);
  const documentState = window.__magnumDeepSeekDocument ??= (() => {
    const state = { id: crypto.randomUUID(), path: location.pathname, route: 0, gesture: 0, turn: null };
    state.checkRoute = () => {
      if (state.path === location.pathname) return;
      state.path = location.pathname;
      state.route++;
      state.routeMethod = state.historyMethod;
    };
    for (const method of ['pushState', 'replaceState']) {
      const original = history[method];
      history[method] = function (...values) {
        const previous = state.historyMethod;
        state.historyMethod = method;
        try {
          return original.apply(this, values);
        } finally {
          state.checkRoute();
          state.historyMethod = previous;
        }
      };
    }
    window.addEventListener('popstate', state.checkRoute);
    for (const event of ['click', 'keydown']) {
      window.addEventListener(event, event => { if (event.isTrusted) state.gesture++; }, true);
    }
    window.navigation?.addEventListener('currententrychange', state.checkRoute);
    return state;
  })();
  documentState.checkRoute();
  const result = (state, fields = {}) => ({
    state, path, documentId: documentState.id, routeId: String(documentState.route), ...fields
  });
  const sameDocument = args.documentId === documentState.id && Date.now() < Number(args.deadline);
  if (operation !== 'status' && !sameDocument) return result('superseded');
  if (operation === 'fill' &&
      (args.path !== path || args.routeId !== String(documentState.route))) return result('superseded');
  const visible = el => Boolean(el?.getClientRects().length) && getComputedStyle(el).visibility !== 'hidden';
  const buttons = root => [...root.querySelectorAll('button, [role="button"]')].filter(visible);
  const enabled = el => !el.matches('[disabled], [aria-disabled="true"], .ds-button--disabled');
  const input = [...document.querySelectorAll('#chat-input, textarea')].find(visible);
  const dialog = [...document.querySelectorAll('[role="dialog"], .ds-modal, .ds-dialog')].find(visible);
  const challenge = [...document.querySelectorAll('iframe')].some(frame =>
    visible(frame) && frame.clientHeight >= 65 &&
    /captcha|challenges\.cloudflare\.com/i.test(frame.title + ' ' + frame.src));
  if (/^\/(?:sign_in|sign_up|login|reset_password)(?:\/|$)/.test(location.pathname) ||
      [...document.querySelectorAll('input[type="password"]')].some(visible)) {
    return result('sign_in');
  }
  if (challenge && (dialog || !input)) return result('challenge');
  if (!input) return result('loading');
  // Read only the presence of the site's session marker. Its value stays in WebView.
  if (localStorage.getItem('userToken') === null) return result('sign_in');

  const isSend = el => el.matches('.ds-button--primary.ds-button--circle, [aria-label="Send" i]');
  const isStop = el =>
    /^(stop|停止)( generating| response)?$/i.test(el.getAttribute('aria-label') || el.getAttribute('title') || '') ||
    (el.matches('.ds-button--circle') && el.querySelector('svg rect'));
  let controls = [];
  let composer = input.parentElement;
  for (; composer && composer !== document.body; composer = composer.parentElement) {
    controls = buttons(composer).filter(el => isSend(el) || isStop(el));
    if (controls.length) break;
  }
  const stop = controls.find(el => enabled(el) && isStop(el));
  const send = controls.find(el => enabled(el) && el !== stop && isSend(el));
  if (operation === 'status') {
    return result(conversation.test(path) || freshChat(path) ? 'ready' : 'unavailable', { busy: Boolean(stop) });
  }

  const virtualUser = '[data-virtual-list-item-key] .ds-message.d29f3d7d';
  const userSelector = '.ds-user-message, [class*="user-message"], [data-message-author-role="user"], ' + virtualUser;
  const replySelector = '.ds-markdown, [data-message-author-role="assistant"]';
  const users = () => [...document.querySelectorAll(userSelector)].filter(el =>
    visible(el) && !el.parentElement.closest(userSelector));
  const replies = [...document.querySelectorAll(replySelector)].filter(el =>
    visible(el) && !el.parentElement.closest(replySelector) && !el.closest(userSelector + ', [class*="think-content"], [class*="thinking"], .ds-think-block') &&
    (el.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING));
  const readReply = el => el?.innerText.trim() || '';
  const currentTurn = documentState.turn;
  const canAdopt = turn => freshChat(turn.originPath) && !turn.adopted &&
    documentState.route === turn.originRoute + 1 && documentState.gesture === turn.gesture &&
    Date.now() < turn.deadline && conversation.test(documentState.path);
  const pendingRoute = turn => turn.watchCompletion && !turn.user && canAdopt(turn) &&
    documentState.routeMethod === 'pushState' && newConversation.test(documentState.path);

  const watchFreshCompletion = turn => {
    // The SPA sends a root completion for the new session before rendering its user turn.
    // Observe dispatch on this document without changing or replaying the request.
    const xhr = XMLHttpRequest.prototype;
    const originalOpen = xhr.open;
    const originalSend = xhr.send;
    const watched = new WeakSet();
    function open(method, url) {
      const result = originalOpen.apply(this, arguments);
      watched.delete(this);
      if (method === 'POST' && typeof url === 'string') {
        try {
          const target = new URL(url, location.href);
          if (target.origin === location.origin && target.pathname === '/api/v0/chat/completion') watched.add(this);
        } catch {}
      }
      return result;
    }
    function send(body) {
      const result = originalSend.apply(this, arguments);
      if (!watched.delete(this)) return result;
      documentState.checkRoute();
      let payload;
      if (typeof body === 'string' && body.length <= 400000) {
        try { payload = JSON.parse(body); } catch {}
      }
      if (pendingRoute(turn) && !turn.completionPath && payload?.parent_message_id === null &&
          payload.chat_session_id === newConversation.exec(documentState.path)[1] && payload.prompt === turn.prompt) {
        turn.completionPath = documentState.path;
      } else {
        cleanup();
      }
      return result;
    }
    function cleanup() {
      clearTimeout(expiry);
      if (xhr.open === open) xhr.open = originalOpen;
      if (xhr.send === send) xhr.send = originalSend;
      turn.watchCompletion = undefined;
    }
    const expiry = setTimeout(() => {
      turn.observer?.disconnect();
      cleanup();
    }, Math.max(0, turn.deadline - Date.now()));
    xhr.open = open;
    xhr.send = send;
    turn.watchCompletion = cleanup;
  };

  const observe = (turn, duringClick = false) => {
    documentState.checkRoute();
    const current = users().at(-1);
    const content = current?.matches(virtualUser)
      ? current.querySelector('.ds-collapsible-text, .fbb737a4')
      : current;
    const matches = content && !turn.priorUsers.has(current) &&
      [content.innerText, content.textContent].some(value => value?.replace(/\r\n/g, '\n').trim() === turn.prompt.trim());
    const atStart = documentState.route === turn.originRoute && location.pathname === turn.originPath;
    const adoptable = canAdopt(turn);
    const pending = pendingRoute(turn);
    const correlated = pending && turn.completionPath === documentState.path && current?.matches(virtualUser);
    if (!turn.user && matches && documentState.gesture === turn.gesture && Date.now() < turn.deadline &&
        (atStart || (adoptable && duringClick) || correlated)) turn.user = current;
    if (adoptable && matches && current === turn.user) {
      turn.adopted = true;
      turn.path = location.pathname;
      turn.route = documentState.route;
    }
    if (turn.user || (!atStart && !pending) || documentState.gesture !== turn.gesture || Date.now() >= turn.deadline) {
      turn.observer?.disconnect();
      turn.watchCompletion?.();
    }
    return matches && current === turn.user && documentState.route === turn.route && location.pathname === turn.path;
  };
  const ownsReply = turn => turn?.clicked && documentState.gesture === turn.gesture && observe(turn);
  const ownsRequest = turn => turn?.id === args.turnId && turn.owner === args.ownerId && turn.run === args.runId &&
    ((turn.path === args.path && String(turn.route) === args.routeId) ||
      (turn.adopted && turn.originPath === args.path && String(turn.originRoute) === args.routeId));
  const turnResult = (state, turn, fields = {}) => result(state, {
    turnId: turn.id, observed: ownsReply(turn), adopted: turn.adopted, ...fields
  });
  const pendingFields = turn => ({
    turnId: turn.id, observed: false, adopted: false, pendingBinding: true,
    path: documentState.path, routeId: String(documentState.route)
  });

  if (operation === 'fill') {
    if (args.previousTurnId && (currentTurn?.id !== args.previousTurnId ||
        currentTurn.owner !== args.ownerId || currentTurn.run !== args.runId || !ownsReply(currentTurn))) {
      return result('superseded');
    }
    if (!args.turnId || !args.runId || !args.ownerId || !Number.isFinite(Number(args.deadline))) return result('superseded');
    if (stop) return { state: 'busy' };
    if (!controls.length || !(input instanceof HTMLTextAreaElement) || input.disabled || input.readOnly) {
      return { state: 'unavailable', detail: 'The DeepSeek send control could not be found.' };
    }
    if (typeof args.deepThink === 'boolean') {
      const isThinkingControl = el => [el.textContent, el.getAttribute('aria-label'), el.title]
        .some(label => /^(?:deep\s*think(?:\s*\(r1\))?|深度思考(?:\s*\(r1\))?)$/i.test(label?.trim()));
      const thinking = buttons(composer).find(isThinkingControl) ||
        [...document.querySelectorAll('.ds-toggle-button')].find(el => visible(el) && isThinkingControl(el));
      if (!thinking || !enabled(thinking)) {
        return { state: 'thinking_unavailable', detail: 'DeepSeek’s DeepThink control is unavailable on this page.' };
      }
      const pressed = thinking.getAttribute('aria-pressed') ?? thinking.getAttribute('aria-checked');
      const active = pressed === null
        ? /(?:^|[ _-])(?:selected|active|checked)(?:\s|$)/i.test(thinking.className)
        : pressed === 'true';
      if (active !== args.deepThink) {
        if (!args.confirmThinking) thinking.click();
        return { state: 'checking_thinking', detail: 'DeepSeek did not confirm the selected DeepThink setting.' };
      }
    }
    currentTurn?.observer?.disconnect();
    currentTurn?.watchCompletion?.();
    documentState.turn = {
      id: args.turnId, owner: args.ownerId, run: args.runId, prompt: args.prompt.replace(/\r\n/g, '\n'),
      path, originPath: path, route: documentState.route, originRoute: documentState.route,
      priorUsers: new Set(users()), priorReplies: new Set(replies), clicked: false, adopted: false
    };
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, args.prompt);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return turnResult('filled', documentState.turn);
  }

  const turn = currentTurn;
  if (!ownsRequest(turn)) return result('superseded');
  if (turn.clicked) observe(turn);
  if (pendingRoute(turn)) {
    return operation === 'poll' ? result('waiting', pendingFields(turn)) : result('superseded');
  }
  if (documentState.route !== turn.route || location.pathname !== turn.path ||
      (turn.adopted && args.path !== turn.path && operation !== 'poll')) {
    return result('superseded');
  }

  if (operation === 'submit') {
    if (turn.clicked) return turnResult('superseded', turn);
    if (input.value !== turn.prompt || stop) return turnResult('not_submitted', turn);
    if (!send) return turnResult('awaiting_send', turn);
    const callDeadline = Number(args.deadline);
    const turnDeadline = Number(args.turnDeadline);
    turn.deadline = Number.isFinite(turnDeadline) ? turnDeadline : callDeadline;
    if (Date.now() >= Math.min(callDeadline, turn.deadline)) return turnResult('not_submitted', turn);
    turn.clicked = true;
    turn.gesture = documentState.gesture;
    if (freshChat(turn.originPath)) watchFreshCompletion(turn);
    turn.observer = new MutationObserver(() => observe(turn));
    turn.observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    send.click();
    observe(turn, true);
    if (pendingRoute(turn)) return result('clicked', pendingFields(turn));
    // Navigation during click can change the path captured at the start of this evaluation.
    return turnResult('clicked', turn, { path: location.pathname, routeId: String(documentState.route) });
  }

  if (operation === 'stop' || operation === 'stop_status') {
    if (!ownsReply(turn) || Date.now() >= Number(args.deadline)) return turnResult('unconfirmed', turn);
    if (!stop) return turnResult('idle', turn);
    if (operation === 'stop_status') return turnResult('unconfirmed', turn);
    stop.click();
    return turnResult('stop_requested', turn);
  }

  if (!ownsReply(turn)) {
    return turnResult(turn.user ? 'superseded' : 'waiting', turn);
  }
  if (operation === 'verify') return turnResult(stop ? 'busy' : 'verified', turn);

  if (operation === 'poll') {
    const reply = replies.filter(el => !turn.priorReplies.has(el) &&
      Boolean(turn.user.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)).at(-1);
    const text = readReply(reply);
    if (!text) return turnResult('waiting', turn, { busy: Boolean(stop) });
    const blocks = [...reply.querySelectorAll('pre code, pre:not(:has(code))')]
      .map(block => block.textContent.trim()).filter(code => code.startsWith('{'));
    const raw = reply.textContent.trim();
    return turnResult('reply', turn, { text: text.slice(0, 300000),
      ...(raw && raw !== text ? { rawText: raw.slice(0, 300000) } : {}),
      ...(blocks.length === 1 ? { code: blocks[0].slice(0, 300000) } : {}), busy: Boolean(stop) });
  }

  return { state: 'unavailable' };
}
