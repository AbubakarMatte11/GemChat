// Test double for https://www.gstatic.com/firebasejs/<v>/firebase-auth.js (served by Playwright).
// The signed-in user lives in localStorage so it survives reloads, like real Firebase persistence.
// ID tokens use the mock backend's format: "mock:" + base64url(JSON profile).
const STORAGE_KEY = '__mock_auth_user';

function base64url(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  bytes.forEach((b) => (bin += String.fromCharCode(b)));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toUser(profile) {
  return {
    uid: profile.uid,
    displayName: profile.name,
    email: profile.email,
    photoURL: profile.picture ?? null,
    async getIdToken() {
      window.__mockTokenRequests = (window.__mockTokenRequests || 0) + 1;
      if (window.__MOCK_BAD_TOKEN__) return 'not-a-valid-token';
      return 'mock:' + base64url(JSON.stringify(profile));
    },
  };
}

function load() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? toUser(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

const auth = { currentUser: load() };
const listeners = new Set();

function setUser(profile) {
  if (profile) localStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
  else localStorage.removeItem(STORAGE_KEY);
  auth.currentUser = profile ? toUser(profile) : null;
  listeners.forEach((cb) => cb(auth.currentUser));
}

function nextProfile() {
  const error = window.__MOCK_SIGNIN_ERROR__;
  if (error) {
    const err = new Error('Mock sign-in failure (' + error + ')');
    err.code = error;
    throw err;
  }
  if (!window.__MOCK_NEXT_USER__)
    throw Object.assign(new Error('No mock user'), { code: 'auth/internal-error' });
  return window.__MOCK_NEXT_USER__;
}

export function getAuth() {
  return auth;
}

export function onAuthStateChanged(_auth, callback) {
  listeners.add(callback);
  queueMicrotask(() => callback(auth.currentUser));
  return () => listeners.delete(callback);
}

export class GoogleAuthProvider {
  setCustomParameters() {
    return this;
  }
  addScope() {
    return this;
  }
}

export async function signInWithPopup() {
  window.__mockSignInCalls = (window.__mockSignInCalls || 0) + 1;
  const profile = nextProfile();
  setUser(profile);
  return { user: auth.currentUser };
}

export async function signInWithRedirect() {
  window.__mockSignInCalls = (window.__mockSignInCalls || 0) + 1;
  const profile = nextProfile();
  setUser(profile);
  location.reload();
}

export async function getRedirectResult() {
  return null;
}

export async function signOut() {
  setUser(null);
}
