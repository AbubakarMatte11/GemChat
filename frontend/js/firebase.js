/**
 * Firebase initialisation and auth helpers.
 *
 * Only a small subset of the SDK is used (initializeApp, getAuth, onAuthStateChanged,
 * GoogleAuthProvider, signInWithPopup, signInWithRedirect, getRedirectResult, signOut and
 * User#getIdToken). The ID token is never cached by the app: callers always ask the SDK,
 * which refreshes it automatically.
 */

import { initializeApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  getAuth,
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
} from 'firebase/auth';
import { config } from './config.js';

const app = initializeApp(config.firebase);
export const auth = getAuth(app);

/** Resolve with the initial auth state (user or null). */
export function waitForInitialUser() {
  return new Promise((resolve) => {
    let settled = false;
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      if (settled) return;
      settled = true;
      resolve(user);
      queueMicrotask(() => unsubscribe?.());
    });
  });
}

/** Subscribe to auth state changes. */
export const onUserChanged = (callback) => onAuthStateChanged(auth, callback);

/** Fresh ID token for the current user (the SDK refreshes it when needed). */
export function getIdToken(forceRefresh = false) {
  const user = auth.currentUser;
  if (!user)
    return Promise.reject(Object.assign(new Error('Not signed in'), { code: 'unauthorized' }));
  return user.getIdToken(forceRefresh);
}

/**
 * Errors that mean "popups can't work here": fall back to the redirect flow. Popup is always
 * tried first — redirect sign-in breaks in browsers that partition third-party storage
 * (Safari, newer Chrome) when authDomain differs from the app's domain.
 */
const REDIRECT_FALLBACK_CODES = new Set([
  'auth/popup-blocked',
  'auth/operation-not-supported-in-this-environment',
]);

/**
 * Start Google sign-in. Resolves with the user for the popup flow, or null when the page is
 * navigating away for the redirect fallback.
 */
export async function signInWithGoogle() {
  const provider = new GoogleAuthProvider();
  try {
    const result = await signInWithPopup(auth, provider);
    return result?.user ?? null;
  } catch (error) {
    if (REDIRECT_FALLBACK_CODES.has(error?.code)) {
      await signInWithRedirect(auth, provider);
      return null;
    }
    throw error;
  }
}

/** Surface errors from a completed redirect sign-in (resolves null when there was none). */
export const completeRedirectSignIn = () => getRedirectResult(auth);

export const signOutUser = () => signOut(auth);

const IGNORED_CODES = new Set(['auth/popup-closed-by-user', 'auth/cancelled-popup-request']);

/** Errors the user caused deliberately (closing the popup) are not shown. */
export const isIgnorableAuthError = (error) => IGNORED_CODES.has(error?.code);

const MESSAGES = {
  'auth/network-request-failed': 'Network error. Check your connection and try again.',
  'auth/too-many-requests': 'Too many attempts. Please wait a moment and try again.',
  'auth/user-disabled': 'This account has been disabled.',
  'auth/unauthorized-domain': 'Sign-in is not enabled for this domain.',
  'auth/operation-not-allowed': 'Google sign-in is not enabled for this project.',
  'auth/internal-error': 'Something went wrong while signing in. Please try again.',
};

/** Human-readable message for an auth error. */
export function describeAuthError(error) {
  return MESSAGES[error?.code] || 'Sign-in failed. Please try again.';
}
