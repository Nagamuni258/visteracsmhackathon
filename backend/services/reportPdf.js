const PDFDocument = require('pdfkit');

const TYPE_NAMES = { pothole: 'Pothole', 'speed-breaker': 'Speed breaker', 'metal-plate': 'Metal plate' };
const SOURCE_NAMES = { camera_citizen: 'Photo report', map_drop: 'Added on the map', quick_report: 'Quick report', vehicle_sensor: 'Phone sensors', background_service: 'Phone sensors' };

// One-page hazard report. It is public, so it never contains who reported it, and it
// does not claim to come from any authority.
function writeReportPdf(pin, stream) {
  const doc = new PDFDocument({ margin: 50, info: { Title: `RoadBump hazard ${pin.id}` } });
  doc.pipe(stream);

  doc.fontSize(20).fillColor('#C2410C').text('Road hazard report');
  doc.fontSize(10).fillColor('#4B5563').text('Reported by users of RoadBump, an independent app. Not an official document.');
  doc.moveDown(1.2);

  const lat = Number(pin.latitude), lng = Number(pin.longitude);
  const rows = [
    ['Hazard', TYPE_NAMES[pin.type] || 'Hazard'],
    ['Severity', pin.severity || 'Not rated'],
    ['Location', `${lat.toFixed(6)}, ${lng.toFixed(6)}`],
    ['Reported', pin.createdAt],
    ['Status', pin.status],
    ['Confirmed / disputed', `${pin.confirmations || 0} / ${pin.rejections || 0}`],
    ['Reports merged', pin.reportCount || 1],
    ['How it was reported', SOURCE_NAMES[pin.source] || 'App'],
    ['Report number', pin.id]
  ];
  if (pin.description && !pin.contentHidden) rows.push(['Note', pin.description]);
  for (const [k, v] of rows) {
    doc.fontSize(11).fillColor('#6B7280').text(`${k}: `, { continued: true }).fillColor('#111827').text(String(v ?? ''));
    doc.moveDown(0.3);
  }
  doc.moveDown(0.4).fillColor('#1D4ED8').text('Open in Google Maps', { link: `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`, underline: true });

  // PDFKit reads JPEG and PNG
  const photo = !pin.contentHidden && /^data:image\/(?:jpeg|png);base64,(.+)$/.exec(pin.photoUrl || '');
  if (photo) {
    try {
      doc.moveDown(1).image(Buffer.from(photo[1], 'base64'), { fit: [495, 320] });
    } catch { /* unreadable image: the report is still useful without it */ }
  }
  doc.end();
}

function reportPdfBuffer(pin) {
  return new Promise((resolve, reject) => {
    const { PassThrough } = require('stream');
    const out = new PassThrough();
    const chunks = [];
    out.on('data', c => chunks.push(c)).on('end', () => resolve(Buffer.concat(chunks))).on('error', reject);
    writeReportPdf(pin, out);
  });
}

module.exports = { writeReportPdf, reportPdfBuffer };
