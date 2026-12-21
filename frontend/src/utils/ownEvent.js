// The live feed identifies the sending phone only as sha256(salt + deviceId)
export async function isOwnEvent(source, deviceId) {
  if (!source || !source.salt || !source.hash) return false;
  try {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source.salt + deviceId));
    return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('') === source.hash;
  } catch {
    return false;
  }
}
