import { byTestId, setHidden, setText } from './dom.js';
import { STORAGE_KEYS } from '../config.js';
import { MAX_MESSAGE_LENGTH } from '../state/messages.js';

const COUNTER_THRESHOLD = MAX_MESSAGE_LENGTH - 500;
const TYPING_THROTTLE_MS = 2000;
const TYPING_IDLE_MS = 3000;
const MAX_LINES = 6;

/**
 * Message composer: auto-growing textarea, Enter to send (Shift+Enter for a newline, IME
 * safe), character counter, typing notifications and the "@buddy" tip.
 *
 * @param {{
 *   root: HTMLElement,
 *   onSend: (peerId: string, text: string) => void,
 *   onTyping: (peerId: string, isTyping: boolean) => void,
 * }} deps
 */
export function createComposer({ root, onSend, onTyping }) {
  const form = /** @type {HTMLFormElement} */ (root.querySelector('form'));
  const input = /** @type {HTMLTextAreaElement} */ (byTestId(root, 'composer-input'));
  const sendButton = /** @type {HTMLButtonElement} */ (byTestId(root, 'send-button'));
  const counter = byTestId(root, 'char-counter');
  const tip = byTestId(root, 'buddy-tip');
  const tipDismiss = byTestId(root, 'buddy-tip-dismiss');

  /** @type {string | null} */
  let peerId = null;
  let isBuddyChat = false;
  let typingActive = false;
  let lastTypingSentAt = 0;
  let idleTimer = 0;
  const drafts = new Map();

  const tipDismissed = () => {
    try {
      return localStorage.getItem(STORAGE_KEYS.buddyTipDismissed) === '1';
    } catch {
      return false;
    }
  };

  tipDismiss.addEventListener('click', () => {
    try {
      localStorage.setItem(STORAGE_KEYS.buddyTipDismissed, '1');
    } catch {
      /* ignore */
    }
    setHidden(tip, true);
    input.focus();
  });

  function autosize() {
    input.style.height = 'auto';
    const styles = getComputedStyle(input);
    const lineHeight = parseFloat(styles.lineHeight) || 22;
    const padding = parseFloat(styles.paddingTop) + parseFloat(styles.paddingBottom);
    const max = lineHeight * MAX_LINES + padding;
    const next = Math.min(input.scrollHeight, max);
    input.style.height = `${next}px`;
    input.style.overflowY = input.scrollHeight > max ? 'auto' : 'hidden';
  }

  function updateControls() {
    const length = input.value.length;
    const trimmed = input.value.trim().length;
    const tooLong = trimmed > MAX_MESSAGE_LENGTH;
    sendButton.disabled = trimmed === 0 || tooLong;
    const showCounter = length >= COUNTER_THRESHOLD;
    setHidden(counter, !showCounter);
    if (showCounter) {
      setText(counter, `${length.toLocaleString()} / ${MAX_MESSAGE_LENGTH.toLocaleString()}`);
      counter.classList.toggle('char-counter--over', tooLong);
      counter.setAttribute(
        'aria-label',
        tooLong
          ? `${length - MAX_MESSAGE_LENGTH} characters over the limit`
          : `${MAX_MESSAGE_LENGTH - length} characters left`,
      );
    }
    input.setAttribute('aria-invalid', String(tooLong));
  }

  function stopTyping() {
    clearTimeout(idleTimer);
    if (typingActive && peerId && !isBuddyChat) onTyping(peerId, false);
    typingActive = false;
    lastTypingSentAt = 0;
  }

  function noteTyping() {
    if (!peerId || isBuddyChat) return;
    if (!input.value.trim()) {
      stopTyping();
      return;
    }
    const now = Date.now();
    if (now - lastTypingSentAt >= TYPING_THROTTLE_MS) {
      lastTypingSentAt = now;
      typingActive = true;
      onTyping(peerId, true);
    }
    clearTimeout(idleTimer);
    idleTimer = window.setTimeout(stopTyping, TYPING_IDLE_MS);
  }

  function submit() {
    if (!peerId) return;
    const text = input.value.trim();
    if (!text || text.length > MAX_MESSAGE_LENGTH) return;
    stopTyping();
    onSend(peerId, text);
    input.value = '';
    drafts.delete(peerId);
    autosize();
    updateControls();
    input.focus();
  }

  input.addEventListener('input', () => {
    autosize();
    updateControls();
    noteTyping();
  });

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey)
      return;
    // Don't send while an IME composition is in progress (e.g. Japanese/Chinese input).
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    submit();
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    submit();
  });

  return {
    /**
     * Switch to another conversation (keeps per-conversation drafts).
     * @param {{ uid: string, name?: string, isBot?: boolean } | null} peer
     */
    setPeer(peer, { isBuddy = false } = {}) {
      if (peerId === (peer?.uid ?? null)) return;
      stopTyping();
      if (peerId) {
        if (input.value) drafts.set(peerId, input.value);
        else drafts.delete(peerId);
      }
      peerId = peer?.uid ?? null;
      isBuddyChat = isBuddy;
      input.value = (peerId && drafts.get(peerId)) || '';
      const placeholder = isBuddy ? 'Ask Buddy anything…' : `Message ${peer?.name || ''}`.trim();
      input.placeholder = placeholder;
      input.setAttribute('aria-label', placeholder);
      setHidden(tip, isBuddy || tipDismissed());
      autosize();
      updateControls();
    },
    /** Insert text (e.g. a suggestion) and focus. */
    setText(text) {
      input.value = text;
      autosize();
      updateControls();
      input.focus();
      input.setSelectionRange(text.length, text.length);
    },
    focus() {
      input.focus({ preventScroll: true });
    },
    stopTyping,
  };
}
