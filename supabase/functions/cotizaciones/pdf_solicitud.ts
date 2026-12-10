// PDF de la SOLICITUD de cotización que recibe cada proponente (Luis 2026-12-10, opción B).
// Membrete completo de la sociedad que solicita, renglones sin precios, cómo responder (enlace o su propio formato),
// recuadro de firma de quien envía y, SIEMPRE, el RUT de la sociedad anexo al final (regla de Luis).
// Todos los textos salen de maestros.parametro_texto (pdf_sc_*, cot_detalle_*) vía tesoreria.fn_textos_pdf().
import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage } from "npm:pdf-lib@1.17.1";
import { doc, puntos, fechaHoraLarga, tsBogota } from "./pdf.ts";

const MM = 72 / 25.4;
const VERDE = rgb(0x1f / 255, 0x6b / 255, 0x4f / 255);
const GRIS = rgb(0x66 / 255, 0x70 / 255, 0x6c / 255);
const LINEA = rgb(0xc9 / 255, 0xcf / 255, 0xcc / 255);
const TINTA = rgb(0x1d / 255, 0x23 / 255, 0x21 / 255);
const FONDO = rgb(0.95, 0.97, 0.96);
const BLANCO = rgb(1, 1, 1);
// deno-lint-ignore no-explicit-any
type J = any;

const cant = (n: number | string) => { const v = Number(n || 0); return Number.isInteger(v) ? puntos(v) : v.toLocaleString("es-CO", { maximumFractionDigits: 3 }); };
function partir(texto: string, font: PDFFont, size: number, ancho: number): string[] {
  const out: string[] = [];
  for (const parrafo of String(texto ?? "").split(/\n/)) {
    let linea = "";
    for (const pal of parrafo.split(/\s+/).filter(Boolean)) {
      const prueba = linea ? linea + " " + pal : pal;
      if (font.widthOfTextAtSize(prueba, size) <= ancho || !linea) linea = prueba; else { out.push(linea); linea = pal; }
    }
    out.push(linea);
  }
  return out;
}
const llenar = (t: string, v: Record<string, string>) => t.replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));

/**
 * d = { s: solicitud {codigo, tipo, objeto, condiciones, fecha_limite, validez_dias, direccion, municipio},
 *       soc: membrete {razon_social, tipo_doc, num_doc, dv, direccion, telefono, correo, rut_fecha},
 *       logo: {bytes, mime} | null, proponente: {nombre, tipo_doc, num_doc, dv}, oferta_codigo,
 *       renglones: [{codigo, descripcion, especificacion, unidad, cantidad, capitulo, ubicacion, observacion}],
 *       firmante: {nombre, tipo_doc, num_doc}, firmado_en, enlace, rut: Uint8Array, tx: tesoreria.fn_textos_pdf() }
 */
export async function generarSolicitud(d: J): Promise<Uint8Array> {
  const tx = d.tx;
  const T = (k: string): string => { const v = tx?.textos?.[k]; if (v == null) throw new Error(`Falta el texto «${k}» en maestros.parametro_texto`); return v; };
  if (!d.rut?.length) throw new Error(T("pdf_sc_sin_rut"));
  const s = d.s, soc = d.soc, pr = d.proponente;
  const app = T("nombre_aplicativo");
  const lugar = s.municipio ?? T("pdf_ciudad_expedicion");
  const obra = s.direccion ? `${s.direccion}, ${lugar}` : lugar;
  const detalle = s.tipo === "materiales" ? (tx.detalle_materiales ?? "") : (tx.detalle_mano_obra ?? "");

  const pdf = await PDFDocument.create();
  pdf.setTitle(`${T("pdf_sc_titulo")} ${s.codigo} · ${pr.nombre}`);
  pdf.setAuthor(soc.razon_social);
  pdf.setProducer(T("pdf_ot_productor").replace("{app}", app));
  const R = await pdf.embedFont(StandardFonts.Helvetica);
  const B = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 16 * MM, PIE = 18 * MM;
  let page: PDFPage = pdf.addPage([W, H]);
  const txt = (t: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(t, { x, y, font: f, size, color });
  const der = (t: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(t, { x: x - f.widthOfTextAtSize(t, size), y, font: f, size, color });
  const nueva = () => { page = pdf.addPage([W, H]); y = H - M; };
  let y = H - M;

  // ---- Membrete de la sociedad que solicita ----
  let x0 = M, altoLogo = 0;
  if (d.logo) {
    try {
      const img = d.logo.mime.includes("png") ? await pdf.embedPng(d.logo.bytes) : await pdf.embedJpg(d.logo.bytes);
      const h = 20 * MM, w = Math.min(h * img.width / img.height, 45 * MM);
      page.drawImage(img, { x: M, y: y - h, width: w, height: w * img.height / img.width });
      x0 = M + w + 5 * MM; altoLogo = h;
    } catch (_) { /* sin logo */ }
  }
  const anchoMemb = W - M - x0 - 48 * MM;
  let ym = y - 4 * MM;
  for (const l of partir(soc.razon_social, B, 11, anchoMemb)) { txt(l, x0, ym, B, 11); ym -= 4.6 * MM; }
  const lineasMemb = [doc(soc, tx), soc.direccion, [String(soc.telefono || "").replace(/^\+57(\d{3})(\d{3})(\d{4})$/, "+57 $1 $2 $3"), soc.correo].filter(Boolean).join(" · ")].filter(Boolean);
  for (const l of lineasMemb) for (const f of partir(l, R, 8.5, anchoMemb)) { txt(f, x0, ym, R, 8.5, GRIS); ym -= 3.8 * MM; }
  der(T("pdf_sc_titulo"), W - M, y - 5 * MM, B, 12.5, VERDE);
  der(s.codigo, W - M, y - 10.5 * MM, B, 11);
  der(`${lugar}, ${fechaHoraLarga(d.firmado_en, tx.meses).replace(/ a las.*/, "")}`, W - M, y - 15 * MM, R, 8.5, GRIS);
  y = Math.min(y - altoLogo, ym) - 3 * MM;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.2, color: TINTA });
  y -= 7 * MM;

  // ---- Destinatario y datos ----
  const campos: [string, string][] = [
    ["Señores:", `${pr.nombre}${doc(pr, tx) ? " · " + doc(pr, tx) : ""}`],
    ["Objeto:", s.objeto],
    ["Obra:", obra],
    ["Recibimos ofertas hasta:", fechaHoraLarga(s.fecha_limite, tx.meses)],
    ["Validez pedida:", `${s.validez_dias} días`],
  ];
  for (const [et, val] of campos) {
    txt(et, M, y, B, 9.5);
    const fs = partir(val, R, 9.5, W - 2 * M - 42 * MM);
    fs.forEach((f, i) => txt(f, M + 42 * MM, y - i * 4.5 * MM, R, 9.5));
    y -= fs.length * 4.5 * MM + 1.5 * MM;
  }
  y -= 2 * MM;
  for (const f of partir(llenar(T("pdf_sc_intro"), { sociedad: soc.razon_social, detalle, direccion: obra }), R, 9.5, W - 2 * M)) { txt(f, M, y, R, 9.5); y -= 4.5 * MM; }
  y -= 4 * MM;

  // ---- Renglones (sin precios) ----
  const cx = { n: M, cod: M + 8 * MM, desc: M + 26 * MM, und: W - M - 42 * MM, cant: W - M - 1.5 * MM };
  const enc = () => {
    page.drawRectangle({ x: M, y: y - 2 * MM, width: W - 2 * M, height: 7 * MM, color: VERDE });
    const yy = y + 0.3 * MM;
    txt("#", cx.n + 1.5 * MM, yy, B, 7.5, BLANCO); txt("CÓDIGO", cx.cod, yy, B, 7.5, BLANCO); txt("DESCRIPCIÓN", cx.desc, yy, B, 7.5, BLANCO);
    txt("UND", cx.und, yy, B, 7.5, BLANCO); der("CANTIDAD", cx.cant, yy, B, 7.5, BLANCO);
    y -= 8 * MM;
  };
  enc();
  let capAnt = "";
  d.renglones.forEach((l: J, n: number) => {
    if (l.capitulo !== capAnt) {
      if (y < PIE + 20 * MM) { nueva(); enc(); }
      txt(String(l.capitulo || "").toUpperCase(), cx.cod, y, B, 7.5, VERDE); y -= 5 * MM; capAnt = l.capitulo;
    }
    const descr = [l.descripcion, l.especificacion, l.ubicacion ? `Ubicación: ${l.ubicacion}` : "", l.observacion ? `Obs.: ${l.observacion}` : ""].filter(Boolean).join(" — ");
    const ds = partir(descr, R, 8.5, cx.und - cx.desc - 3 * MM);
    const h = ds.length * 3.9 * MM + 2 * MM;
    if (y - h < PIE + 10 * MM) { nueva(); enc(); }
    if (n % 2 === 1) page.drawRectangle({ x: M, y: y - h + 3.2 * MM, width: W - 2 * M, height: h, color: FONDO });
    txt(String(n + 1), cx.n + 1.5 * MM, y, R, 8);
    txt(String(l.codigo || ""), cx.cod, y, R, 8);
    ds.forEach((f, i) => txt(f, cx.desc, y - i * 3.9 * MM, R, 8.5));
    txt(String(l.unidad || ""), cx.und, y, R, 8.5);
    der(cant(l.cantidad), cx.cant, y, B, 8.5);
    y -= h;
  });
  page.drawLine({ start: { x: M, y: y + 2 * MM }, end: { x: W - M, y: y + 2 * MM }, thickness: 0.6, color: TINTA });
  y -= 5 * MM;

  // ---- Condiciones, cómo responder y anexo ----
  const bloque = (titulo: string, texto: string, size = 8.5) => {
    if (!texto) return;
    const ls = partir(texto, R, size, W - 2 * M);
    if (y - (ls.length + 1) * 4 * MM < PIE) nueva();
    txt(titulo, M, y, B, 9); y -= 4.5 * MM;
    for (const f of ls) { if (y < PIE) nueva(); txt(f, M, y, R, size); y -= 4 * MM; }
    y -= 2.5 * MM;
  };
  bloque("Condiciones", s.condiciones);
  bloque("Cómo responder", llenar(T("pdf_sc_como_responder"), { enlace: d.enlace }));
  bloque("Anexo", llenar(T("pdf_sc_anexo"), { sociedad: soc.razon_social, fecha: fechaHoraLarga(soc.rut_fecha + "T17:00:00Z", tx.meses).replace(/ a las.*/, "") }));

  // ---- Firma de quien envía ----
  const bh = 34 * MM, bw = (W - 2 * M) / 2;
  if (y - bh < PIE) nueva();
  page.drawRectangle({ x: M, y: y - bh, width: bw, height: bh, borderColor: LINEA, borderWidth: 0.8 });
  txt(`SOLICITA, POR ${soc.razon_social}`.toUpperCase().slice(0, 60), M + 3 * MM, y - 5 * MM, B, 7.5, GRIS);
  let yy = y - 10.5 * MM;
  const sello = "FIRMADO ELECTRÓNICAMENTE";
  page.drawRectangle({ x: M + 3 * MM, y: yy - 1.6 * MM, width: B.widthOfTextAtSize(sello, 7) + 4 * MM, height: 5 * MM, color: VERDE });
  txt(sello, M + 5 * MM, yy, B, 7, BLANCO); yy -= 6 * MM;
  txt(d.firmante.nombre, M + 3 * MM, yy, B, 9, VERDE); yy -= 4 * MM;
  txt(doc(d.firmante, tx), M + 3 * MM, yy, B, 7.5, VERDE); yy -= 3.6 * MM;
  txt(`Fecha y hora: ${tsBogota(d.firmado_en)} (hora Colombia)`, M + 3 * MM, yy, B, 7.5, VERDE); yy -= 3.6 * MM;
  for (const l of partir(`Medio: ${T("pdf_sc_medio").replace("{app}", app)}`, R, 7, bw - 6 * MM)) { txt(l, M + 3 * MM, yy, R, 7); yy -= 3.2 * MM; }
  y -= bh + 5 * MM;
  for (const l of partir(T("pdf_sc_pie"), R, 7, W - 2 * M)) { if (y < 12 * MM) nueva(); txt(l, M, y, R, 7, GRIS); y -= 3.3 * MM; }

  // ---- RUT anexo (siempre) ----
  const nPropias = pdf.getPageCount();
  const rut = await PDFDocument.load(d.rut, { ignoreEncryption: true });
  const copias = await pdf.copyPages(rut, rut.getPageIndices());
  for (const p of copias) pdf.addPage(p);

  const marca = `${s.codigo} · ${pr.nombre}`;
  pdf.getPages().forEach((p, i, a) => {
    const t = `${marca} · página ${i + 1} de ${a.length}${i >= nPropias ? " · Anexo RUT" : ""}`;
    const { width } = p.getSize();
    p.drawText(t, { x: width - M - R.widthOfTextAtSize(t, 7), y: 7 * MM, size: 7, font: R, color: GRIS });
  });
  return await pdf.save();
}
