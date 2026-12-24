import PDFDocument from "pdfkit";
import { createRequire } from "node:module";
import { toBuffer } from "bwip-js/node";
import { sql } from "../db/index.js";

const resolve = createRequire(import.meta.url).resolve;
export async function localLabel(id: string, count: number) {
  const [p] = await sql`select name,barcode,price from products where ms_id=${id}`;
  if (
    !p ||
    !p.barcode ||
    !/^[\x20-\x7e]{1,40}$/.test(p.barcode) ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > 100
  )
    throw Object.assign(new Error("Проверьте штрихкод и количество бирок"), { statusCode: 400 });
  const code = await toBuffer({ bcid: "code128", text: p.barcode, scale: 3, height: 9, paddingwidth: 12 });
  const pdf = new PDFDocument({ autoFirstPage: false, margin: 0 });
  const chunks: Buffer[] = [];
  const ready = new Promise<Buffer>((done, fail) => {
    pdf.on("data", (b) => chunks.push(b));
    pdf.once("end", () => done(Buffer.concat(chunks)));
    pdf.once("error", fail);
  });
  for (const script of ["latin", "cyrillic"])
    pdf.registerFont(script, resolve("@fontsource/roboto/files/roboto-" + script + "-400-normal.woff"));
  // 58 × 40 mm. Separate glyph runs avoid substitution in mixed article names.
  for (let i = 0; i < count; i++) {
    pdf.addPage({ size: [164.41, 113.39], margin: 0 });
    pdf.font("Helvetica-Bold").fontSize(8).text("MANSBAND", 6, 5, { lineBreak: false });
    pdf
      .fontSize(10)
      .text((p.price / 100).toFixed(2) + " RUB", 67, 4, { width: 91, align: "right", lineBreak: false });
    let x = 6,
      y = 18;
    pdf.fontSize(6.6);
    for (const c of p.name) {
      pdf.font(/[А-Яа-яЁё№]/.test(c) ? "cyrillic" : "latin");
      const width = pdf.widthOfString(c);
      if (x + width > 158) {
        x = 6;
        y += 8;
      }
      if (y > 44) break;
      pdf.text(c, x, y, { lineBreak: false });
      x += width;
    }
    pdf.image(code, 5, 55, { width: 154, height: 37 });
    pdf.font("Helvetica").fontSize(8).text(p.barcode, 4, 96, { align: "center", width: 156 });
  }
  pdf.end();
  return ready;
}
