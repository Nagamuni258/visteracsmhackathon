// Google sign-in. The app gets an ID token from Android's account picker; here Google's
// signature, the audience (our client ID), the issuer and the expiry are checked.
// Needs GOOGLE_CLIENT_ID: the *web* client ID of the Google Cloud project.
const { OAuth2Client } = require('google-auth-library');

const client = new OAuth2Client();
const clientId = () => (process.env.GOOGLE_CLIENT_ID || '').trim() || null;

// ADMIN_EMAILS=me@gmail.com,other@gmail.com -> those accounts sign in as admins
const adminEmails = () => (process.env.ADMIN_EMAILS || '').toLowerCase().split(',').map(e => e.trim()).filter(Boolean);

// { sub, email, name, admin }, or null when the token is not valid for this app
async function verify(idToken) {
  let p;
  try {
    p = (await client.verifyIdToken({ idToken, audience: clientId() })).getPayload();
  } catch (e) {
    // Google's keys could not be loaded: not the user's fault, and worth another try
    if (/retrieve verification certificates|fetch failed|ENOTFOUND|ETIMEDOUT/i.test(e.message)) throw e;
    return null;
  }
  if (!p || !p.sub || !p.email || !p.email_verified) return null;
  const email = p.email.toLowerCase();
  // Google vouches for the current owner only of Gmail and Workspace addresses
  const owned = email.endsWith('@gmail.com') || Boolean(p.hd);
  return { sub: p.sub, email, name: String(p.name || '').slice(0, 100), admin: owned && adminEmails().includes(email) };
}

module.exports = { clientId, verify, _client: client };
