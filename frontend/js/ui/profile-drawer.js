import { byTestId, prefersReducedMotion, setHidden, setText } from './dom.js';
import { createAvatar } from './avatar.js';
import { getThemePreference, setThemePreference } from './theme.js';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Profile & settings drawer (modal dialog): identity, theme selector and sign-out.
 * Escape closes it, focus is trapped inside and returned to the trigger on close.
 *
 * @param {{ drawer: HTMLElement, backdrop: HTMLElement, appRoot: HTMLElement, onSignOut: () => Promise<void> | void }} deps
 */
export function createProfileDrawer({ drawer, backdrop, appRoot, onSignOut }) {
  const avatarSlot = /** @type {HTMLElement} */ (drawer.querySelector('#profile-avatar'));
  const nameEl = byTestId(drawer, 'profile-name');
  const emailEl = byTestId(drawer, 'profile-email');
  const themeSelect = /** @type {HTMLSelectElement} */ (byTestId(drawer, 'theme-select'));
  const signOutButton = /** @type {HTMLButtonElement} */ (byTestId(drawer, 'sign-out'));
  const closeButton = byTestId(drawer, 'profile-close');

  /** @type {HTMLElement | null} */
  let returnFocusTo = null;
  let closeTimer = 0;

  themeSelect.addEventListener('change', () => setThemePreference(themeSelect.value));
  closeButton.addEventListener('click', () => close());
  backdrop.addEventListener('click', () => close());
  signOutButton.addEventListener('click', async () => {
    signOutButton.disabled = true;
    signOutButton.setAttribute('aria-busy', 'true');
    try {
      await onSignOut();
    } finally {
      signOutButton.disabled = false;
      signOutButton.removeAttribute('aria-busy');
    }
  });

  drawer.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = [...drawer.querySelectorAll(FOCUSABLE)].filter(
      (el) => !(/** @type {HTMLElement} */ (el).hidden),
    );
    if (focusables.length === 0) return;
    const first = /** @type {HTMLElement} */ (focusables[0]);
    const last = /** @type {HTMLElement} */ (focusables[focusables.length - 1]);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  });

  function isOpen() {
    return !drawer.hidden && drawer.classList.contains('is-open');
  }

  /**
   * @param {{ uid: string, name: string, email: string | null, picture: string | null }} me
   * @param {HTMLElement} [trigger]
   */
  function open(me, trigger) {
    clearTimeout(closeTimer);
    returnFocusTo = trigger || /** @type {HTMLElement | null} */ (document.activeElement);
    avatarSlot.replaceChildren(createAvatar(me, { size: 'xl' }));
    setText(nameEl, me?.name || 'You');
    setText(emailEl, me?.email || '');
    themeSelect.value = getThemePreference();
    setHidden(backdrop, false);
    setHidden(drawer, false);
    appRoot.inert = true;
    appRoot.setAttribute('aria-hidden', 'true');
    // Next frame so the transition runs.
    requestAnimationFrame(() => {
      drawer.classList.add('is-open');
      backdrop.classList.add('is-open');
    });
    closeButton.focus();
  }

  function close() {
    if (drawer.hidden) return;
    drawer.classList.remove('is-open');
    backdrop.classList.remove('is-open');
    appRoot.inert = false;
    appRoot.removeAttribute('aria-hidden');
    const finish = () => {
      setHidden(drawer, true);
      setHidden(backdrop, true);
    };
    if (prefersReducedMotion()) finish();
    else closeTimer = window.setTimeout(finish, 220);
    if (returnFocusTo?.isConnected) returnFocusTo.focus();
    returnFocusTo = null;
  }

  return { open, close, isOpen };
}
