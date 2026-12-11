// PDF de la ORDEN DE COMPRA de materiales (Luis 2026-12-11, opción A; SQL 0238/0239).
// Membrete de la sociedad que compra, proveedor, renglones con los precios de su oferta, totales, condiciones
// y recuadro de firma electrónica de quien la emite. Textos en maestros.parametro_texto (pdf_oc_*) vía tesoreria.fn_textos_pdf().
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

const cop = (n: number | string) => puntos(n) + " COP";
const vu = (n: number | string) => { const v = Number(n || 0); return (Number.isInteger(v) ? puntos(v) : v.toLocaleString("es-CO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })) + " COP"; };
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
 * d = { oc: {codigo, oferta_codigo, cotizacion_proveedor, cotizacion_proveedor_fecha, solicitud_codigo, objeto, forma_precio, tarifa_iva, subtotal, iva, total, plazo_entrega_dias, forma_pago, observacion},
 *       obra: {direccion, municipio}, soc: membrete {razon_social, tipo_doc, num_doc, dv, direccion, telefono, correo},
 *       logo: {bytes, mime} | null, proveedor: {nombre, tipo_doc, num_doc, dv},
 *       renglones: [{codigo, descripcion, unidad, cantidad, valor_unitario, valor, capitulo}],
 *       firmante: {nombre, tipo_doc, num_doc}, firmado_en, tx: tesoreria.fn_textos_pdf() }
 */
export async function generarOrdenCompra(d: J): Promise<Uint8Array> {
  const tx = d.tx;
  const T = (k: string): string => { const v = tx?.textos?.[k]; if (v == null) throw new Error(`Falta el texto «${k}» en maestros.parametro_texto`); return v; };
  const oc = d.oc, soc = d.soc, pr = d.proveedor;
  const app = T("nombre_aplicativo");
  const lugar = d.obra?.municipio ?? T("pdf_ciudad_expedicion");
  const obra = d.obra?.direccion ? `${d.obra.direccion}, ${lugar}` : lugar;
  const nit = doc(soc, tx);

  const pdf = await PDFDocument.create();
  pdf.setTitle(`${T("pdf_oc_titulo")} ${oc.codigo} · ${pr.nombre}`);
  pdf.setAuthor(soc.razon_social);
  pdf.setProducer(T("pdf_ot_productor").replace("{app}", app));
  const R = await pdf.embedFont(StandardFonts.Helvetica);
  const B = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 16 * MM, PIE = 18 * MM;
  let page: PDFPage = pdf.addPage([W, H]);
  const txt = (t: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(t, { x, y, font: f, size, color });
  const der = (t: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(t, { x: x - f.widthOfTextAtSize(t, size), y, font: f, size, color });
  let y = H - M;
  const nueva = () => { page = pdf.addPage([W, H]); y = H - M; };

  // ---- Membrete de la sociedad que compra ----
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
  const lineasMemb = [nit, soc.direccion, [String(soc.telefono || "").replace(/^\+57(\d{3})(\d{3})(\d{4})$/, "+57 $1 $2 $3"), soc.correo].filter(Boolean).join(" · ")].filter(Boolean);
  for (const l of lineasMemb) for (const f of partir(l, R, 8.5, anchoMemb)) { txt(f, x0, ym, R, 8.5, GRIS); ym -= 3.8 * MM; }
  der(T("pdf_oc_titulo"), W - M, y - 5 * MM, B, 12.5, VERDE);
  der(oc.codigo, W - M, y - 10.5 * MM, B, 11);
  der(`${lugar}, ${fechaHoraLarga(d.firmado_en, tx.meses).replace(/ a las.*/, "")}`, W - M, y - 15 * MM, R, 8.5, GRIS);
  y = Math.min(y - altoLogo, ym) - 3 * MM;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.2, color: TINTA });
  y -= 7 * MM;

  // ---- Proveedor y datos ----
  // La orden sale de la oferta del proveedor (Luis 2026-12-11, 0243): cita su cotización, no nuestro código interno
  const suCot = oc.cotizacion_proveedor || oc.oferta_codigo;
  const fechaCot = (f: unknown) => { const x = f instanceof Date ? f.toISOString().slice(0, 10) : String(f).slice(0, 10); const [a, m, d2] = x.split("-"); return `${d2}/${m}/${a}`; };
  const campos: [string, string][] = [
    ["Proveedor:", `${pr.nombre}${doc(pr, tx) ? " · " + doc(pr, tx) : ""}`],
    ["Objeto:", oc.objeto],
    ["Obra y entrega:", obra],
    ["Según su cotización:", `${suCot}${oc.cotizacion_proveedor_fecha ? " del " + fechaCot(oc.cotizacion_proveedor_fecha) : ""} (nuestra solicitud ${oc.solicitud_codigo})`],
    ["Forma de precio:", tx.listas?.forma_precio?.[oc.forma_precio] ?? oc.forma_precio],
  ];
  if (oc.plazo_entrega_dias) campos.push(["Plazo de entrega:", `${oc.plazo_entrega_dias} días`]);
  if (oc.forma_pago) campos.push(["Forma de pago:", oc.forma_pago]);
  for (const [et, val] of campos) {
    txt(et, M, y, B, 9.5);
    const fs = partir(val, R, 9.5, W - 2 * M - 42 * MM);
    fs.forEach((f, i) => txt(f, M + 42 * MM, y - i * 4.5 * MM, R, 9.5));
    y -= fs.length * 4.5 * MM + 1.5 * MM;
  }
  y -= 2 * MM;
  for (const f of partir(llenar(T("pdf_oc_intro"), { sociedad: soc.razon_social, oferta: suCot, direccion: obra }), R, 9.5, W - 2 * M)) { txt(f, M, y, R, 9.5); y -= 4.5 * MM; }
  y -= 4 * MM;

  // ---- Renglones con precios ----
  const cx = { n: M, desc: M + 8 * MM, und: M + 98 * MM, cant: M + 122 * MM, vu: M + 152 * MM, val: W - M - 1.5 * MM };
  const enc = () => {
    page.drawRectangle({ x: M, y: y - 2 * MM, width: W - 2 * M, height: 7 * MM, color: VERDE });
    const yy = y + 0.3 * MM;
    txt("#", cx.n + 1.5 * MM, yy, B, 7.5, BLANCO); txt("DESCRIPCIÓN", cx.desc, yy, B, 7.5, BLANCO); txt("UND", cx.und, yy, B, 7.5, BLANCO);
    der("CANTIDAD", cx.cant, yy, B, 7.5, BLANCO); der("V. UNITARIO", cx.vu, yy, B, 7.5, BLANCO); der("VALOR", cx.val, yy, B, 7.5, BLANCO);
    y -= 8 * MM;
  };
  enc();
  let capAnt = "";
  d.renglones.forEach((l: J, n: number) => {
    if (l.capitulo && l.capitulo !== capAnt) {
      if (y < PIE + 30 * MM) { nueva(); enc(); }
      txt(String(l.capitulo).toUpperCase(), cx.desc, y, B, 7.5, VERDE); y -= 5 * MM; capAnt = l.capitulo;
    }
    // Desde 0243 la descripción es la del proveedor en su oferta (marca, referencia); nuestro código queda como referencia
    const ds = partir(String(l.descripcion), R, 8.5, cx.und - cx.desc - 3 * MM);
    const ref = l.codigo ? `Ref. ${l.codigo}` : "";
    const h = ds.length * 3.9 * MM + (ref ? 3.4 * MM : 0) + 2 * MM;
    if (y - h < PIE + 25 * MM) { nueva(); enc(); }
    if (n % 2 === 1) page.drawRectangle({ x: M, y: y - h + 3.2 * MM, width: W - 2 * M, height: h, color: FONDO });
    txt(String(n + 1), cx.n + 1.5 * MM, y, R, 8);
    ds.forEach((f, i) => txt(f, cx.desc, y - i * 3.9 * MM, R, 8.5));
    if (ref) txt(ref, cx.desc, y - ds.length * 3.9 * MM, R, 7, GRIS);
    txt(String(l.unidad || ""), cx.und, y, R, 8.5);
    der(cant(l.cantidad), cx.cant, y, R, 8.5);
    der(vu(l.valor_unitario), cx.vu, y, R, 8.5);
    der(cop(l.valor), cx.val, y, B, 8.5);
    y -= h;
  });
  page.drawLine({ start: { x: M, y: y + 2 * MM }, end: { x: W - M, y: y + 2 * MM }, thickness: 0.6, color: TINTA });
  y -= 4 * MM;
  if (y < PIE + 25 * MM) nueva();
  const tot = (et: string, val: string, bold = false) => { txt(et, cx.cant - 40 * MM, y, bold ? B : R, bold ? 10 : 9); der(val, cx.val, y, bold ? B : R, bold ? 10 : 9); y -= 5.2 * MM; };
  if (oc.forma_precio === "mas_iva") {
    tot("Subtotal", cop(oc.subtotal));
    tot(`IVA (${Number(oc.tarifa_iva).toLocaleString("es-CO")} %)`, cop(oc.iva));
  }
  tot("VALOR TOTAL DE LA ORDEN", cop(oc.total), true);
  y -= 3 * MM;

  // ---- Condiciones ----
  const bloque = (titulo: string, texto: string, size = 8.5) => {
    if (!texto) return;
    const ls = partir(texto, R, size, W - 2 * M);
    if (y - (ls.length + 1) * 4 * MM < PIE) nueva();
    txt(titulo, M, y, B, 9); y -= 4.5 * MM;
    for (const f of ls) { if (y < PIE) nueva(); txt(f, M, y, R, size); y -= 4 * MM; }
    y -= 2.5 * MM;
  };
  bloque("Condiciones", llenar(T("pdf_oc_condiciones"), { sociedad: soc.razon_social, nit, codigo: oc.codigo, direccion: obra }));
  bloque("Observación", oc.observacion || "");

  // ---- Firma de quien emite ----
  // El pie legal va a la derecha del recuadro (misma página, nunca suelto en una hoja aparte).
  const bh = 34 * MM, bw = (W - 2 * M) / 2;
  const pieX = M + bw + 6 * MM, pieW = W - M - pieX;
  const pieL = partir(T("pdf_oc_pie"), R, 7, pieW);
  const alto = Math.max(bh, pieL.length * 3.3 * MM + 4 * MM);
  if (y - alto < PIE) nueva();
  { let yp = y - 4 * MM; for (const l of pieL) { txt(l, pieX, yp, R, 7, GRIS); yp -= 3.3 * MM; } }
  page.drawRectangle({ x: M, y: y - bh, width: bw, height: bh, borderColor: LINEA, borderWidth: 0.8 });
  txt(`EMITE, POR ${soc.razon_social}`.toUpperCase().slice(0, 60), M + 3 * MM, y - 5 * MM, B, 7.5, GRIS);
  let yy = y - 10.5 * MM;
  const sello = "FIRMADO ELECTRÓNICAMENTE";
  page.drawRectangle({ x: M + 3 * MM, y: yy - 1.6 * MM, width: B.widthOfTextAtSize(sello, 7) + 4 * MM, height: 5 * MM, color: VERDE });
  txt(sello, M + 5 * MM, yy, B, 7, BLANCO); yy -= 6 * MM;
  txt(d.firmante.nombre, M + 3 * MM, yy, B, 9, VERDE); yy -= 4 * MM;
  txt(doc(d.firmante, tx), M + 3 * MM, yy, B, 7.5, VERDE); yy -= 3.6 * MM;
  txt(`Fecha y hora: ${tsBogota(d.firmado_en)} (hora Colombia)`, M + 3 * MM, yy, B, 7.5, VERDE); yy -= 3.6 * MM;
  for (const l of partir(`Medio: ${T("pdf_oc_medio").replace("{app}", app)}`, R, 7, bw - 6 * MM)) { txt(l, M + 3 * MM, yy, R, 7); yy -= 3.2 * MM; }
  y -= alto + 5 * MM;

  const marca = `${oc.codigo} · ${pr.nombre}`;
  pdf.getPages().forEach((p, i, a) => {
    const t = `${marca} · página ${i + 1} de ${a.length}`;
    p.drawText(t, { x: W - M - R.widthOfTextAtSize(t, 7), y: 7 * MM, size: 7, font: R, color: GRIS });
  });
  return await pdf.save();
}
