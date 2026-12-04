// 64-bit difference hash (dHash) of an image, as 16 hex chars.
// Near-identical photos (re-uploads, recompressed, slightly resized) get hashes
// a few bits apart; the backend rejects a report whose photo is within 6 bits
// of one already on file.
export async function dHashFromDataUrl(dataUrl) {
  if (typeof document === 'undefined' || !dataUrl || !dataUrl.startsWith('data:image')) return null;
  const img = await new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => resolve(i);
    i.onerror = reject;
    i.src = dataUrl;
  });
  const W = 9, H = 8;
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, W, H);
  const px = ctx.getImageData(0, 0, W, H).data;
  const gray = [];
  for (let i = 0; i < W * H; i++) {
    gray.push(px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114);
  }
  let hex = '';
  for (let y = 0; y < H; y++) {
    let byte = 0;
    for (let x = 0; x < 8; x++) {
      byte = (byte << 1) | (gray[y * W + x] > gray[y * W + x + 1] ? 1 : 0);
    }
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}
