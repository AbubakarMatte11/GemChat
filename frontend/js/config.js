/**
 * Runtime configuration.
 *
 * Override per deployment (or in tests) by defining, before any module loads:
 *   <script>window.GEMCHAT_CONFIG = { apiBaseUrl: 'https://api.example.com', firebase: { … } };</script>
 *
 * The Firebase web config values are public identifiers (not secrets); access control is
 * enforced by the backend and Firebase security rules.
 */

const DEFAULT_FIREBASE = Object.freeze({
  apiKey: 'AIzaSyB9IS0K1AAo6h1esjUwh2b7SoHrsf78sgU',
  authDomain: 'whatsapp-clone-danish.firebaseapp.com',
  projectId: 'whatsapp-clone-danish',
  storageBucket: 'whatsapp-clone-danish.firebasestorage.app',
  messagingSenderId: '362571063307',
  appId: '1:362571063307:web:ebd9967fb94f34a991a70e',
  measurementId: 'G-BM2DYV92PK',
});

function defaultApiBaseUrl() {
  const host = window.location.hostname;
  return host === 'localhost' || host === '127.0.0.1'
    ? 'http://localhost:3001'
    : 'https://gemchat-backend.onrender.com';
}

const override = /** @type {{ apiBaseUrl?: string, firebase?: object }} */ (
  window.GEMCHAT_CONFIG || {}
);

export const config = Object.freeze({
  apiBaseUrl: String(override.apiBaseUrl || defaultApiBaseUrl()).replace(/\/+$/, ''),
  firebase: Object.freeze({ ...DEFAULT_FIREBASE, ...(override.firebase || {}) }),
});

/** Storage keys (namespaced). */
export const STORAGE_KEYS = Object.freeze({
  theme: 'gemchat.theme',
  buddyTipDismissed: 'gemchat.buddyTipDismissed',
});
