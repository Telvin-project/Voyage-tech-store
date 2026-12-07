const FIREBASE_PROJECT_ID = 'voyage-tech';
const FIREBASE_WEB_API_KEY = 'AIzaSyCx62LqwvuS6otNEqxSHyla01H8m2UQ9ns';

function send(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

async function requireAdminIdToken(req) {
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  if (!token) {
    const error = new Error('Sign in is required.');
    error.status = 401;
    throw error;
  }

  const response = await fetch(
    'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_WEB_API_KEY,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken: token }),
      signal: AbortSignal.timeout(12000)
    }
  );
  const data = await response.json().catch(() => ({}));
  const user = Array.isArray(data.users) ? data.users[0] : null;
  if (!response.ok || !user) {
    const error = new Error('Your sign-in session is invalid or expired. Please sign in again.');
    error.status = 401;
    throw error;
  }
  if (String(user.email || '').toLowerCase() !== 'voyagestyles@gmail.com') {
    const error = new Error('Administrator access is required.');
    error.status = 403;
    throw error;
  }
  return { token, user };
}

function firestoreUrl(path) {
  return 'https://firestore.googleapis.com/v1/projects/' +
    FIREBASE_PROJECT_ID + '/databases/(default)/documents/' + path;
}

async function firestoreRequest(path, token, options = {}) {
  const response = await fetch(firestoreUrl(path), {
    ...options,
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json',
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(20000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error?.message || ('Firestore request failed (HTTP ' + response.status + ').'));
    error.status = response.status === 401 ? 401 : response.status === 403 ? 403 : 502;
    throw error;
  }
  return data;
}

function firestoreString(value) {
  return value && typeof value.stringValue === 'string' ? value.stringValue : '';
}

module.exports = { send, requireAdminIdToken, firestoreUrl, firestoreRequest, firestoreString };
