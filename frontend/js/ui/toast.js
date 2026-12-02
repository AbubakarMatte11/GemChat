import { h } from './dom.js';
import { icon } from './icons.js';

const MAX_TOASTS = 3;
const DEFAULT_DURATION_MS = 5000;

/**
 * Show a transient notification in the polite live region `#toast-region`.
 * @param {string} text
 * @param {{ level?: 'info' | 'error' | 'success', duration?: number }} [opts]
 */
export function showToast(text, { level = 'info', duration = DEFAULT_DURATION_MS } = {}) {
  const region = document.getElementById('toast-region');
  if (!region || !text) return;

  // De-duplicate identical toasts that are still visible.
  for (const existing of region.querySelectorAll('[data-testid="toast"]')) {
    if (existing.dataset.text === text) existing.remove();
  }

  let timer = 0;
  const dismiss = () => {
    clearTimeout(timer);
    toast.classList.add('toast--leaving');
    setTimeout(() => toast.remove(), 200);
  };

  const toast = h(
    'div',
    { class: ['toast', `toast--${level}`], 'data-testid': 'toast', 'data-level': level },
    icon(level === 'error' ? 'alert' : 'sparkles', { size: 18, class: 'toast__icon' }),
    h('p', { class: 'toast__text' }, text),
    h(
      'button',
      {
        type: 'button',
        class: 'icon-button icon-button--sm toast__close',
        'aria-label': 'Dismiss notification',
        onClick: dismiss,
      },
      icon('x', { size: 16 }),
    ),
  );
  toast.dataset.text = text;
  region.appendChild(toast);

  const all = region.querySelectorAll('[data-testid="toast"]');
  for (let i = 0; i < all.length - MAX_TOASTS; i++) all[i].remove();

  const start = () => {
    clearTimeout(timer);
    timer = window.setTimeout(dismiss, duration);
  };
  toast.addEventListener('mouseenter', () => clearTimeout(timer));
  toast.addEventListener('mouseleave', start);
  toast.addEventListener('focusin', () => clearTimeout(timer));
  toast.addEventListener('focusout', start);
  start();
}
