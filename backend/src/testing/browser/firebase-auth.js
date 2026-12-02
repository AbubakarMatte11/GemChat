// Local stand-in for https://www.gstatic.com/firebasejs/<v>/firebase-auth.js.
// The mock server serves it in place of the real SDK, so the app runs with no Google account.
// ID tokens use the mock backend's format: "mock:" + base64url(JSON profile).
//
// The signed-in user is kept per tab (sessionStorage), so two tabs can be two different users.
// A user seeded into localStorage (the e2e suite does this) is picked up by tabs with no user.
const STORAGE_KEY = '__mock_auth_user';

const DEMO_USERS = [
  { uid: 'alice', name: 'Alice Johnson', email: 'alice@example.com', picture: null },
  { uid: 'bob', name: 'Bob Smith', email: 'bob@example.com', picture: null },
  { uid: 'carol', name: 'Carol Diaz', email: 'carol@example.com', picture: null },
];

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
    const raw = sessionStorage.getItem(STORAGE_KEY) || localStorage.getItem(STORAGE_KEY);
    return raw ? toUser(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

const auth = { currentUser: load() };
const listeners = new Set();

function setUser(profile) {
  if (profile) {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(profile));
  } else {
    sessionStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(STORAGE_KEY);
  }
  auth.currentUser = profile ? toUser(profile) : null;
  listeners.forEach((cb) => cb(auth.currentUser));
}

/** Small accessible dialog that lets a developer choose who to sign in as. */
function pickUser() {
  return new Promise((resolve, reject) => {
    const dialog = document.createElement('dialog');
    dialog.setAttribute('aria-labelledby', 'mock-signin-title');
    dialog.style.cssText =
      'border:none;border-radius:16px;padding:24px;max-width:340px;width:calc(100% - 32px);' +
      'font:15px/1.4 system-ui,sans-serif;color:#1b1d2e;box-shadow:0 20px 60px rgba(0,0,0,.3)';

    const title = document.createElement('h2');
    title.id = 'mock-signin-title';
    title.textContent = 'Local demo sign-in';
    title.style.cssText = 'margin:0 0 4px;font-size:18px';
    const hint = document.createElement('p');
    hint.textContent = 'Mock mode: pick a user. Use another tab to sign in as someone else.';
    hint.style.cssText = 'margin:0 0 16px;color:#555a70;font-size:13px';
    dialog.append(title, hint);

    let settled = false;
    const finish = (profile) => {
      settled = true;
      dialog.close();
      dialog.remove();
      resolve(profile);
    };

    for (const user of DEMO_USERS) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.mockUser = user.uid;
      button.textContent = `${user.name} (${user.email})`;
      button.style.cssText =
        'display:block;width:100%;margin:0 0 8px;padding:10px 12px;border-radius:10px;' +
        'border:1px solid #d6d8e6;background:#fff;color:#1b1d2e;font:inherit;text-align:left;cursor:pointer';
      button.addEventListener('click', () => finish(user));
      dialog.append(button);
    }

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.style.cssText =
      'margin-top:8px;padding:8px 12px;border:none;background:none;color:#4f46e5;font:inherit;cursor:pointer';
    cancel.addEventListener('click', () => dialog.close());
    dialog.append(cancel);

    dialog.addEventListener('close', () => {
      if (settled) return;
      dialog.remove();
      reject(Object.assign(new Error('Sign-in cancelled'), { code: 'auth/popup-closed-by-user' }));
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

async function nextProfile() {
  const error = window.__MOCK_SIGNIN_ERROR__;
  if (error) {
    const err = new Error('Mock sign-in failure (' + error + ')');
    err.code = error;
    throw err;
  }
  return window.__MOCK_NEXT_USER__ || pickUser();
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
  setUser(await nextProfile());
  return { user: auth.currentUser };
}

export async function signInWithRedirect() {
  window.__mockSignInCalls = (window.__mockSignInCalls || 0) + 1;
  setUser(await nextProfile());
  location.reload();
}

export async function getRedirectResult() {
  return null;
}

export async function signOut() {
  setUser(null);
}
