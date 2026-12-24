// Sends a report to a road department's API: the PDF plus the facts as JSON. Which address
// and key to use comes from the server settings (GOVERNMENT_API_*); the department has to
// provide them.
const TIMEOUT_MS = 60 * 1000;

const config = () => ({
  enabled: process.env.GOVERNMENT_API_AUTO_UPLOAD_ENABLED === 'true',
  url: process.env.GOVERNMENT_API_URL || '',
  key: process.env.GOVERNMENT_API_KEY || ''
});
const isConfigured = () => { const c = config(); return c.enabled && !!c.url && !!c.key; };

// Resolves to { ok, reference } or { ok: false, retry, error }. `retry`: worth trying later.
async function uploadReport(pdf, metadata) {
  const { url, key } = config();
  const form = new FormData();
  form.append('report', new Blob([pdf], { type: 'application/pdf' }), `RoadBump-${String(metadata.pinId).replace(/[^\w-]/g, '')}.pdf`);
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      // The same report always has the same key, so a repeated send need not be filed twice
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', 'Idempotency-Key': `roadbump-${metadata.pinId}` },
      body: form,
      redirect: 'error', // never hand the key to another address
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (e) {
    return { ok: false, retry: true, error: e.name === 'TimeoutError' ? 'No answer within a minute' : 'Could not be reached' };
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) return { ok: false, retry: res.status === 408 || res.status === 429 || res.status >= 500, error: `Refused with status ${res.status}` };
  let body = {};
  try { body = JSON.parse(text) || {}; } catch { /* some answer in plain text */ }
  const reference = body.reference ?? body.complaintId ?? body.ticketId ?? body.id ?? null;
  return { ok: true, reference: reference === null ? null : String(reference).slice(0, 64) };
}

module.exports = { isConfigured, uploadReport };
