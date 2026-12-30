import { readFileSync } from "node:fs";
import { join } from "node:path";

const logo = readFileSync(join(__dirname, "pulseshelf-logo.png"));

export function drawPulseShelfLogo(doc: PDFKit.PDFDocument, x: number, y: number, width: number) {
  const height = width * 216 / 780;
  doc.save().roundedRect(x, y, width, height, height / 8).clip();
  doc.image(logo, x, y, { width });
  doc.restore();
}
