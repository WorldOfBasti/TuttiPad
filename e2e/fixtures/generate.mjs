import { writeFile } from 'node:fs/promises';

// Tiny, original three-page PDF; no external document or font downloads in tests.
const objs = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R 5 0 R 7 0 R] /Count 3 >>',
];
for (let i = 0; i < 3; i++) {
  const colors = ['0.1 0.35 0.65', '0.1 0.55 0.3', '0.65 0.25 0.15'];
  const stream = `${colors[i]} rg 40 470 515 300 re f\nBT /F1 30 Tf 0 0 0 rg 55 410 Td (TuttiPad - Page ${i + 1}) Tj ET\nBT /F1 16 Tf 55 370 Td (Offline reading test) Tj ET\n`;
  objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 9 0 R >> >> /Contents ${4 + i * 2} 0 R >>`);
  objs.push(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}endstream`);
}
objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
function buildPDF() {
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 0; i < objs.length; i++) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${objs[i]}\nendobj\n`;
  }
  function trailer(xref) {
    return `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
      offsets.slice(1).map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('') +
      `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  }
  return { pdf, trailer };
}
const { pdf, trailer } = buildPDF();
const length = Buffer.byteLength(pdf);
await writeFile(new URL('./demo.pdf', import.meta.url), pdf + trailer(length));
// Add whitespace before the cross-reference table, keeping the visible pages
// identical. This varies transfer volume without increasing rendering complexity.
for (const mib of [1, 5]) {
  const bytes = mib * 1024 * 1024;
  const xref = bytes - Buffer.byteLength(trailer(bytes));
  const file = pdf + ' '.repeat(xref - length - 1) + '\n' + trailer(xref);
  if (Buffer.byteLength(file) !== bytes) throw new Error('Unexpected test file size.');
  await writeFile(new URL(`./demo-${mib}MiB.pdf`, import.meta.url), file);
}
// A real image on a later page lets a test hold back the rest of the PDF.
// With whitespace padding alone, the parser may read every byte looking for tokens.
const pixels = '0'.repeat(1024 * 1024);
const paint = 'q 515 0 0 515 40 270 cm /Scan Do Q\n';
objs[6] = objs[6].replace('/Font << /F1 9 0 R >>', '/XObject << /Scan 10 0 R >>');
objs[7] = `<< /Length ${paint.length} >>\nstream\n${paint}endstream`;
objs.push(`<< /Type /XObject /Subtype /Image /Width 1024 /Height 1024 /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`);
const scan = buildPDF();
await writeFile(new URL('./scan.pdf', import.meta.url), scan.pdf + scan.trailer(scan.pdf.length));
console.log('Demo PDFs prepared.');
