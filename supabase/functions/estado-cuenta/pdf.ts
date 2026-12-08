// PDF del estado de cuenta (botón «Ver estado de cuenta» por WhatsApp). Solo código: los datos llegan armados desde index.ts.
import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage } from "npm:pdf-lib@1.17.1";

const AZUL = rgb(0x1f / 255, 0x3a / 255, 0x5f / 255);
const VERDE = rgb(0x1b / 255, 0x7f / 255, 0x3b / 255);
const GRIS = rgb(0.4, 0.4, 0.4);
const LINEA = rgb(0.8, 0.8, 0.8);
const FONDO = rgb(0.97, 0.97, 0.97);
const CREMA = rgb(1, 0.965, 0.878);
const CELESTE = rgb(0.933, 0.949, 0.969);
const BLANCO = rgb(1, 1, 1);
const NEGRO = rgb(0.11, 0.11, 0.11);
const ROJO = rgb(0.7, 0.15, 0.1);

// deno-lint-ignore no-explicit-any
type J = any;
export const puntos = (n: number) => Math.round(Math.abs(Number(n || 0))).toLocaleString("en-US").replace(/,/g, ".");
export const cop = (n: number) => (n < 0 ? "-" : "") + puntos(n) + " COP";
export const saldoTxt = (n: number) => puntos(n) + " COP" + (n < 0 ? " a favor" : "");

function partir(t: string, f: PDFFont, size: number, w: number): string[] {
  const out: string[] = []; let cur = "";
  for (const p of String(t).split(" ")) {
    const prueba = cur ? cur + " " + p : p;
    if (f.widthOfTextAtSize(prueba, size) <= w) cur = prueba; else { if (cur) out.push(cur); cur = p; }
  }
  if (cur) out.push(cur);
  return out.length ? out : [""];
}

export async function generarEstadoCuenta(d: J, logo?: { bytes: Uint8Array; mime: string } | null): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(`Estado de cuenta ${d.contrato.codigo}`);
  pdf.setAuthor(d.arrendador.nombre);
  const R = await pdf.embedFont(StandardFonts.Helvetica);
  const B = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 46, AN = W - 2 * M;
  let page: PDFPage = pdf.addPage([W, H]);
  let y = H - 40;
  const paginas: PDFPage[] = [page];
  const txt = (s: string, x: number, yy: number, o: { f?: PDFFont; size?: number; color?: J } = {}) =>
    page.drawText(s, { x, y: yy, font: o.f ?? R, size: o.size ?? 8.5, color: o.color ?? NEGRO });
  const der = (s: string, xr: number, yy: number, o: { f?: PDFFont; size?: number; color?: J } = {}) =>
    txt(s, xr - (o.f ?? R).widthOfTextAtSize(s, o.size ?? 8.5), yy, o);
  const nueva = () => { page = pdf.addPage([W, H]); paginas.push(page); y = H - 40; };

  // Encabezado
  let xT = M;
  if (logo && d.arrendador.juridica) {
    const img = logo.mime.includes("png") ? await pdf.embedPng(logo.bytes) : await pdf.embedJpg(logo.bytes);
    const s = 74 / Math.max(img.width, img.height);
    page.drawImage(img, { x: M, y: y - 74 + 8, width: img.width * s, height: img.height * s });
    xT = M + 86;
  }
  txt("ESTADO DE CUENTA", xT, y - 6, { f: B, size: 15, color: AZUL });
  txt("Contrato de arrendamiento", xT, y - 20);
  txt(d.arrendador.nombre + (d.arrendador.doc ? " · " + d.arrendador.doc : ""), xT, y - 36, { f: B });
  txt(`Corte: ${d.corteTxt} · Movimientos ${d.periodoTxt}`, xT, y - 48);
  y -= 82;

  // Datos
  const filasDatos: [string, string][] = [
    ["Arrendatario", d.arrendatario.nombre + (d.arrendatario.doc ? " · " + d.arrendatario.doc : "")],
    ["Inmueble", d.inmuebles],
    ["Contrato", d.contratoTxt],
  ];
  for (const [k, v] of filasDatos) {
    const lin = partir(v, R, 8.5, AN - 100);
    const h = 6 + lin.length * 11;
    page.drawRectangle({ x: M, y: y - h, width: 92, height: h, color: CELESTE, borderColor: LINEA, borderWidth: 0.5 });
    page.drawRectangle({ x: M + 92, y: y - h, width: AN - 92, height: h, borderColor: LINEA, borderWidth: 0.5 });
    txt(k, M + 5, y - 12, { f: B });
    lin.forEach((l, i) => txt(l, M + 98, y - 12 - i * 11));
    y -= h;
  }
  y -= 10;

  // Saldo
  page.drawRectangle({ x: M, y: y - 28, width: AN, height: 28, color: CREMA, borderColor: AZUL, borderWidth: 1 });
  txt(d.saldo < 0 ? "SALDO A FAVOR DEL ARRENDATARIO AL CORTE" : "SALDO A CARGO DEL ARRENDATARIO AL CORTE", M + 8, y - 18, { f: B, size: 9 });
  der(saldoTxt(d.saldo), M + AN - 8, y - 19, { f: B, size: 13 });
  y -= 42;

  // Antigüedad del saldo pendiente al corte (solo si hay pendientes)
  if (d.acuerdoTxt) {
    for (const l of partir(d.acuerdoTxt, R, 8.5, AN)) { txt(l, M, y); y -= 11; }
    y -= 6;
  }
  if (d.tramos && d.pendientes.length) {
    txt(d.acuerdoTxt ? "Antigüedad de las cuotas vencidas al corte" : "Antigüedad del saldo pendiente al corte", M, y, { f: B, size: 9 }); y -= 6;
    const tr: [string, number][] = [["0 a 30 días", d.tramos.d0_30], ["31 a 60 días", d.tramos.d31_60], ["61 a 90 días", d.tramos.d61_90], ["Más de 90 días", d.tramos.d90]];
    const cwT = AN / tr.length;
    tr.forEach(([t, v], i) => {
      const x = M + i * cwT;
      page.drawRectangle({ x, y: y - 30, width: cwT, height: 30, color: i % 2 ? BLANCO : FONDO, borderColor: LINEA, borderWidth: 0.5 });
      txt(t, x + 6, y - 11, { size: 7.8, color: GRIS });
      der(cop(v), x + cwT - 6, y - 24, { f: B, size: 9, color: i === 3 && v > 0 ? ROJO : NEGRO });
    });
    y -= 46;
  }
  if (d.acuerdoTxt && d.porVencer > 0) {
    txt(`Cuotas del acuerdo por vencer (${d.cuotasPorVencer}):`, M, y, { f: B, size: 9 });
    der(cop(d.porVencer), M + AN, y, { f: B, size: 9 });
    y -= 18;
  }

  // Pendientes
  if (d.pendientes.length) {
    txt(d.acuerdoTxt ? "Cuotas vencidas del acuerdo" : "Valores pendientes", M, y, { f: B, size: 9 }); y -= 6;
    const cw = [AN - 270, 90, 100, 80];
    const enc = ["Concepto", "Vencimiento", "Pendiente", "Días de mora"];
    page.drawRectangle({ x: M, y: y - 15, width: AN, height: 15, color: CELESTE });
    let x = M; enc.forEach((e, i) => { if (i >= 2) der(e, x + cw[i] - 5, y - 11, { f: B }); else txt(e, x + 5, y - 11, { f: B }); x += cw[i]; });
    y -= 15;
    for (const p of d.pendientes) {
      x = M;
      page.drawRectangle({ x: M, y: y - 14, width: AN, height: 14, borderColor: LINEA, borderWidth: 0.4 });
      txt(p.concepto, x + 5, y - 10); x += cw[0];
      txt(p.vence, x + 5, y - 10); x += cw[1];
      der(cop(p.valor), x + cw[2] - 5, y - 10); x += cw[2];
      der(String(p.dias), x + cw[3] - 5, y - 10);
      y -= 14;
    }
    y -= 12;
  }

  // Movimientos
  txt(`Movimientos (${d.periodoTxt})`, M, y, { f: B, size: 9 }); y -= 6;
  const cw = [56, AN - 56 - 78 - 78 - 96, 78, 78, 96];
  const encab = () => {
    page.drawRectangle({ x: M, y: y - 14, width: AN, height: 14, color: AZUL });
    let x = M;
    ["Fecha", "Descripción", "Cargo", "Abono", "Saldo"].forEach((e, i) => {
      if (i >= 2) der(e, x + cw[i] - 4, y - 10, { f: B, size: 7.8, color: BLANCO }); else txt(e, x + 4, y - 10, { f: B, size: 7.8, color: BLANCO });
      x += cw[i];
    });
    y -= 14;
  };
  encab();
  const filas = [{ fecha: "", desc: d.saldoAnteriorTxt, cargo: null, abono: null, saldo: d.saldoAnterior }, ...d.filas];
  filas.forEach((f: J, n: number) => {
    const lin = partir(f.desc, R, 7.8, cw[1] - 8);
    const h = 4 + lin.length * 9.5;
    if (y - h < 60) { nueva(); encab(); }
    if (n % 2 === 1) page.drawRectangle({ x: M, y: y - h, width: AN, height: h, color: FONDO });
    page.drawLine({ start: { x: M, y: y - h }, end: { x: M + AN, y: y - h }, thickness: 0.3, color: LINEA });
    let x = M; const yy = y - 9.5;
    txt(f.fecha, x + 4, yy, { size: 7.8 }); x += cw[0];
    lin.forEach((l, i) => txt(l, x + 4, yy - i * 9.5, { size: 7.8 })); x += cw[1];
    if (f.cargo) der(cop(f.cargo), x + cw[2] - 4, yy, { size: 7.8 }); x += cw[2];
    if (f.abono) der(cop(f.abono), x + cw[3] - 4, yy, { size: 7.8 }); x += cw[3];
    der(saldoTxt(f.saldo), x + cw[4] - 4, yy, { size: 7.8 });
    y -= h;
  });
  y -= 8;
  if (d.redondeo) {
    if (y < 70) nueva();
    txt(`El saldo incluye ${cop(d.redondeo)} de ajustes por redondeo del cambio de sistema.`, M, y, { size: 7.5, color: GRIS }); y -= 12;
  }

  // Cierre
  // Textos del pie y de la firma: vienen de la base ya con las marcas reemplazadas (d.textos, ver index.ts)
  const pie = partir(d.textos.pie, R, 8.5, AN);
  const firma = [
    ["ELABORADO POR", B, NEGRO],
    ["FIRMADO ELECTRÓNICAMENTE", B, VERDE],
    [d.textos.elaborado, B, VERDE],
    [d.textos.generado, B, VERDE],
  ] as [string, PDFFont, J][];
  const lineasFirma = firma.flatMap(([t, f, c]) => partir(t, f, 8, AN - 16).map((l) => [l, f, c] as [string, PDFFont, J]));
  const alto = pie.length * 11 + 10 + lineasFirma.length * 10.5 + 14 + 30;
  if (y - alto < 50) nueva();
  pie.forEach((l) => { txt(l, M, y); y -= 11; });
  y -= 8;
  const hF = lineasFirma.length * 10.5 + 10;
  page.drawRectangle({ x: M, y: y - hF, width: AN, height: hF, borderColor: VERDE, borderWidth: 0.9 });
  lineasFirma.forEach(([l, f, c], i) => txt(l, M + 8, y - 12 - i * 10.5, { f, size: 8, color: c }));
  y -= hF + 10;
  partir(d.textos.privacidad, R, 7, AN)
    .forEach((l) => { txt(l, M, y, { size: 7, color: GRIS }); y -= 9; });

  paginas.forEach((p, i) => {
    p.drawText(`${d.arrendador.nombre} · Estado de cuenta ${d.contrato.codigo} · corte ${d.corteTxt}`, { x: M, y: 24, size: 7, font: R, color: GRIS });
    const s = `Página ${i + 1} de ${paginas.length}`;
    p.drawText(s, { x: W - M - R.widthOfTextAtSize(s, 7), y: 24, size: 7, font: R, color: GRIS });
  });
  return await pdf.save();
}
