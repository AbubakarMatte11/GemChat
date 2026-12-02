/**
 * Login page: Google sign-in (popup, falling back to redirect), inline errors, and redirect to
 * the app once signed in.
 */

import {
  completeRedirectSignIn,
  describeAuthError,
  isIgnorableAuthError,
  onUserChanged,
  signInWithGoogle,
} from '../firebase.js';
import { byTestId, setHidden, setText } from '../ui/dom.js';
import { watchTheme } from '../ui/theme.js';

watchTheme();

const button = /** @type {HTMLButtonElement} */ (byTestId(document, 'google-signin-button'));
const label = /** @type {HTMLElement} */ (button.querySelector('.google-button__label'));
const errorBox = byTestId(document, 'login-error');
const errorText = /** @type {HTMLElement} */ (errorBox.querySelector('.login-error__text'));
const defaultLabel = label.textContent || 'Continue with Google';
let redirecting = false;

function setLoading(loading) {
  button.disabled = loading;
  button.classList.toggle('is-loading', loading);
  button.setAttribute('aria-busy', String(loading));
  setText(label, loading ? 'Signing in…' : defaultLabel);
}

function showError(message) {
  setText(errorText, message);
  setHidden(errorBox, !message);
}

onUserChanged((user) => {
  if (user && !redirecting) {
    redirecting = true;
    setLoading(true);
    window.location.replace('/');
  }
});

// Message left by the app when it signed the user out (e.g. expired session).
try {
  const reason = sessionStorage.getItem('gemchat.signedOutReason');
  if (reason) {
    sessionStorage.removeItem('gemchat.signedOutReason');
    showError(reason);
  }
} catch {
  /* storage unavailable */
}

completeRedirectSignIn().catch((error) => {
  if (!isIgnorableAuthError(error)) showError(describeAuthError(error));
});

button.addEventListener('click', async () => {
  showError('');
  setLoading(true);
  try {
    const user = await signInWithGoogle();
    // Popup flow: go to the app. Redirect flow (null): the page is already navigating away.
    if (user && !redirecting) {
      redirecting = true;
      window.location.replace('/');
    }
  } catch (error) {
    setLoading(false);
    if (!isIgnorableAuthError(error)) showError(describeAuthError(error));
  }
});
