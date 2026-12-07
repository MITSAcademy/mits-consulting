/**
 * MITS Edge certificate of completion (A4 landscape, pdfkit).
 *
 * Built-in fonts only (Helvetica, Times) so it renders the same on Render with
 * no font downloads. Deliberately plain: logo, wording, number, signature line
 * and a QR code to the public verification page. No seals, no partner logos and
 * no accreditation wording — it is a certificate of completion from MITS Edge.
 */
import fs from 'fs';
import path from 'path';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

const NAVY = '#0A4A7F';
const NAVY_SOFT = '#5C86AD';
const INK = '#1B2430';
const GREY = '#5B6573';
const RULE = '#C9D3DE';

export interface StudentCertificatePdfInput {
  number: string;
  name: string;
  courseTitle: string;
  duration?: string | null;
  // No grade: grading is not defined yet (management, 7 Dec 2026), so the
  // certificate prints no grade line. The DB column is kept for later.
  completedOn: Date;
  verifyUrl: string;
}

/** Printed under the signature line (management decision, 7 Dec 2026). */
export const CERTIFICATE_SIGNATORY = 'Samita Gupta';

export const VERIFY_BASE_URL ='https://mitsedge.com/certificate-verification';

export function verifyUrlFor(number: string): string {
  return `${VERIFY_BASE_URL}?no=${encodeURIComponent(number)}`;
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** "7 December 2026". Uses UTC parts: completedOn is stored as a UTC date. */
export function formatCertificateDate(d: Date): string {
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

let logoCache: Buffer | null | undefined;

/** Finds backend/assets/mits_edge_logo.png from src/lib (ts-jest, tsx) or dist/lib (compiled). */
function loadLogo(): Buffer | null {
  if (logoCache !== undefined) return logoCache;
  let dir = __dirname;
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, 'assets', 'mits_edge_logo.png');
    if (fs.existsSync(candidate)) {
      logoCache = fs.readFileSync(candidate);
      return logoCache;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  console.warn('[certificate-pdf] mits_edge_logo.png not found; using a text wordmark');
  logoCache = null;
  return logoCache;
}

// The standard PDF fonts only carry the Windows-1252 character set. Anything
// outside it is mapped to its unaccented form where one exists ("Ś" -> "S");
// otherwise it becomes "?", which staff will see in the preview and correct.
const CP1252_EXTRA = new Set(
  '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ'.split(''),
);
const FALLBACK: Record<string, string> = { 'ł': 'l', 'Ł': 'L', 'đ': 'd', 'Đ': 'D', 'ı': 'i', 'ħ': 'h', 'Ħ': 'H' };

function isWinAnsi(ch: string): boolean {
  const c = ch.codePointAt(0)!;
  return (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) || CP1252_EXTRA.has(ch);
}

export function toWinAnsi(input: string): string {
  let out = '';
  for (const ch of input.normalize('NFC')) {
    if (isWinAnsi(ch)) { out += ch; continue; }
    if (FALLBACK[ch]) { out += FALLBACK[ch]; continue; }
    const stripped = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
    out += stripped && [...stripped].every(isWinAnsi) ? stripped : '?';
  }
  return out;
}

type Doc = PDFKit.PDFDocument;

/**
 * Picks the largest font size (max..min) at which `text` fits on one line in
 * `maxWidth`. If it still does not fit at `min`, the text is shortened with an
 * ellipsis, so nothing ever overflows the border.
 */
function fitOneLine(
  doc: Doc, text: string, font: string, max: number, min: number, maxWidth: number, spacing = 0,
): { text: string; size: number } {
  doc.font(font);
  for (let size = max; size >= min; size -= 0.5) {
    doc.fontSize(size);
    if (doc.widthOfString(text, { characterSpacing: spacing }) <= maxWidth) return { text, size };
  }
  doc.fontSize(min);
  let t = text;
  while (t.length > 1 && doc.widthOfString(`${t}…`, { characterSpacing: spacing }) > maxWidth) {
    t = t.slice(0, -1);
  }
  return { text: `${t.trimEnd()}…`, size: min };
}

/** Draws one centred line at y and returns its height. */
function centred(
  doc: Doc, text: string, y: number, font: string, size: number, color: string, spacing = 0,
): number {
  doc.font(font).fontSize(size).fillColor(color);
  const w = doc.widthOfString(text, { characterSpacing: spacing });
  doc.text(text, (doc.page.width - w) / 2, y, { lineBreak: false, characterSpacing: spacing });
  return doc.currentLineHeight();
}

export async function buildStudentCertificatePdf(input: StudentCertificatePdfInput): Promise<Buffer> {
  const qr = await QRCode.toBuffer(input.verifyUrl, {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 1,
    width: 300,
    color: { dark: '#0B2E4F', light: '#FFFFFF' },
  });
  const logo = loadLogo();

  const number = toWinAnsi(input.number);
  const name = toWinAnsi(input.name.trim());
  const courseTitle = toWinAnsi(input.courseTitle.trim());
  const duration = input.duration?.trim() ? toWinAnsi(input.duration.trim()) : '';

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      layout: 'landscape',
      margin: 0,
      info: {
        Title: `MITS Edge Certificate of Completion ${number}`,
        Author: 'MITS Edge',
        Subject: `Certificate of completion: ${courseTitle}`,
      },
    });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    try {
      const W = doc.page.width; // 841.89
      const H = doc.page.height; // 595.28

      doc.rect(0, 0, W, H).fill('#FFFFFF');

      // Thin double border.
      doc.lineWidth(2).strokeColor(NAVY).rect(18, 18, W - 36, H - 36).stroke();
      doc.lineWidth(0.6).strokeColor(NAVY_SOFT).rect(26, 26, W - 52, H - 52).stroke();

      // Subtle corner accents just inside the inner border.
      const a = 34;
      const len = 34;
      doc.lineWidth(2.2).strokeColor(NAVY);
      const corners: [number, number, number, number][] = [
        [a, a, 1, 1], [W - a, a, -1, 1], [a, H - a, 1, -1], [W - a, H - a, -1, -1],
      ];
      for (const [x, y, dx, dy] of corners) {
        doc.moveTo(x, y + dy * len).lineTo(x, y).lineTo(x + dx * len, y).stroke();
      }

      // Logo (or a plain wordmark if the asset is missing).
      if (logo) {
        const logoW = 140;
        doc.image(logo, (W - logoW) / 2, 44, { width: logoW });
      } else {
        centred(doc, 'MITS Edge', 70, 'Helvetica-Bold', 26, NAVY);
      }

      centred(doc, 'CERTIFICATE OF COMPLETION', 146, 'Helvetica-Bold', 26, NAVY, 4);
      doc.lineWidth(1.2).strokeColor(NAVY).moveTo(W / 2 - 34, 184).lineTo(W / 2 + 34, 184).stroke();

      centred(doc, 'This is to certify that', 202, 'Helvetica', 13, GREY);

      const nameFit = fitOneLine(doc, name, 'Times-BoldItalic', 38, 16, 620);
      const nameY = 230 + (38 - nameFit.size) / 2;
      centred(doc, nameFit.text, nameY, 'Times-BoldItalic', nameFit.size, INK);

      doc.lineWidth(0.8).strokeColor(RULE).moveTo(W / 2 - 220, 282).lineTo(W / 2 + 220, 282).stroke();

      centred(doc, 'has successfully completed the live online course', 296, 'Helvetica', 13, GREY);

      const titleFit = fitOneLine(doc, courseTitle, 'Helvetica-Bold', 22, 11, 640);
      const titleY = 322 + (22 - titleFit.size) / 2;
      centred(doc, titleFit.text, titleY, 'Helvetica-Bold', titleFit.size, NAVY);

      let y = 362;
      const detail = (text: string) => {
        const f = fitOneLine(doc, text, 'Helvetica', 12, 8, 640);
        centred(doc, f.text, y, 'Helvetica', f.size, INK);
        y += 19;
      };
      if (duration) detail(`Course duration: ${duration}`);
      detail(`Completed on ${formatCertificateDate(input.completedOn)}`);

      // ── Footer ─────────────────────────────────────────────────────────────
      const footerY = 486;

      // Left: number and where to verify it.
      const left = 64;
      doc.font('Helvetica-Bold').fontSize(11).fillColor(INK)
        .text(`Certificate No. ${number}`, left, footerY, { lineBreak: false });
      doc.font('Helvetica').fontSize(9).fillColor(GREY)
        .text('Verify at mitsedge.com/certificate-verification', left, footerY + 17, { lineBreak: false });

      // Centre: signature line with the signatory's printed name (management, 7 Dec 2026:
      // Samita Gupta). No signature image and no stamp.
      const sigY = footerY + 8;
      doc.lineWidth(0.8).strokeColor(INK).moveTo(W / 2 - 95, sigY).lineTo(W / 2 + 95, sigY).stroke();
      centred(doc, CERTIFICATE_SIGNATORY, sigY + 7, 'Helvetica-Bold', 11, INK);
      centred(doc, 'Authorised signatory, MITS Edge', sigY + 23, 'Helvetica', 9.5, GREY);

      // Right: QR code to the verification page.
      const qrSize = 84;
      const qrX = W - 64 - qrSize;
      const qrY = 448;
      doc.image(qr, qrX, qrY, { width: qrSize, height: qrSize });
      doc.font('Helvetica').fontSize(7.5).fillColor(GREY);
      const scan = 'Scan to verify';
      doc.text(scan, qrX + (qrSize - doc.widthOfString(scan)) / 2, qrY + qrSize + 3, { lineBreak: false });

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}
