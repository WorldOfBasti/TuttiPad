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
console.log('Demo PDFs prepared.');
