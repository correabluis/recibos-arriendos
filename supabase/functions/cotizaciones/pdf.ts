// PDF de la oferta firmada por el proponente (cotización). Mismo estilo de los documentos de Administración Constante:
// logo de la sociedad que solicita, cuadro de precios, totales con AIU/IVA y recuadro de firma tipo ISO (verde y negrilla).
import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage } from "npm:pdf-lib@1.17.1";

const MM = 72 / 25.4;
const VERDE = rgb(0x1f / 255, 0x6b / 255, 0x4f / 255);
const GRIS = rgb(0x66 / 255, 0x70 / 255, 0x6c / 255);
const LINEA = rgb(0xc9 / 255, 0xcf / 255, 0xcc / 255);
const TINTA = rgb(0x1d / 255, 0x23 / 255, 0x21 / 255);
const FONDO = rgb(0.95, 0.97, 0.96);
const BLANCO = rgb(1, 1, 1);
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
// deno-lint-ignore no-explicit-any
type J = any;

export const puntos = (n: number | string) => Math.round(Number(n || 0)).toLocaleString("en-US").replace(/,/g, ".");
const cop = (n: number | string) => puntos(n) + " COP";
const cant = (n: number | string) => { const v = Number(n || 0); return Number.isInteger(v) ? puntos(v) : v.toLocaleString("es-CO", { maximumFractionDigits: 3 }); };
export function doc(t: J): string {
  if (!t?.num_doc) return "";
  const tipo: Record<string, string> = { CC: "C.C.", NIT: "NIT", CE: "C.E.", PP: "Pasaporte" };
  let num = /^\d+$/.test(String(t.num_doc)) ? puntos(t.num_doc) : String(t.num_doc);
  if (t.tipo_doc === "NIT" && t.dv != null) num += `-${t.dv}`;
  return `${tipo[t.tipo_doc] ?? t.tipo_doc ?? ""} ${num}`.trim();
}
export function tsBogota(s: string | Date): string {
  const t = new Date(new Date(s).getTime() - 5 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  const h = t.getUTCHours(), h12 = h % 12 || 12;
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ${h12}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())} ${h < 12 ? "a. m." : "p. m."}`;
}
export function fechaHoraLarga(s: string | Date): string {
  const t = new Date(new Date(s).getTime() - 5 * 3600 * 1000);
  const h = t.getUTCHours(), h12 = h % 12 || 12;
  return `${t.getUTCDate()} de ${MESES[t.getUTCMonth()]} de ${t.getUTCFullYear()} a las ${h12}:${String(t.getUTCMinutes()).padStart(2, "0")} ${h < 12 ? "a. m." : "p. m."}`;
}
function partir(texto: string, font: PDFFont, size: number, ancho: number): string[] {
  const out: string[] = [];
  let linea = "";
  for (const pal of String(texto ?? "").split(/\s+/).filter(Boolean)) {
    const prueba = linea ? linea + " " + pal : pal;
    if (font.widthOfTextAtSize(prueba, size) <= ancho || !linea) linea = prueba; else { out.push(linea); linea = pal; }
  }
  out.push(linea);
  return out;
}
const FORMA: Record<string, string> = {
  todo_incluido: "Precios con todo incluido (no cobra IVA aparte)",
  mas_iva: "Precios antes de IVA; se suma el IVA sobre el total",
  aiu: "Precios a costo directo, con Administración, Imprevistos y Utilidad (AIU); IVA sobre la utilidad",
};

// d = respuesta de privado.fn_cot_publica_ver + { proponente_doc, firmado_en, telefono, logo }
export async function generarOferta(d: J): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const s = d.solicitud, o = d.oferta, pr = d.proponente;
  pdf.setTitle(`Oferta ${o.codigo}`);
  pdf.setAuthor(pr.nombre);
  pdf.setProducer("Administración Constante · ERP multiempresa");
  const R = await pdf.embedFont(StandardFonts.Helvetica);
  const B = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 16 * MM;
  let page: PDFPage = pdf.addPage([W, H]);
  const txt = (t: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(t, { x, y, font: f, size, color });
  const der = (t: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(t, { x: x - f.widthOfTextAtSize(t, size), y, font: f, size, color });
  let y = H - M;

  let x0 = M;
  if (d.logo) {
    try {
      const img = d.logo.mime.includes("png") ? await pdf.embedPng(d.logo.bytes) : await pdf.embedJpg(d.logo.bytes);
      const h = 20 * MM, w = h * img.width / img.height;
      page.drawImage(img, { x: M, y: y - h, width: w, height: h });
      x0 = M + w + 5 * MM;
    } catch (_) { /* sin logo */ }
  }
  txt("OFERTA ECONÓMICA", x0, y - 6 * MM, B, 15);
  txt(`Respuesta a la solicitud de cotización ${s.codigo} · ${s.tipo === "materiales" ? "materiales" : "mano de obra"}`, x0, y - 11 * MM, R, 9, GRIS);
  der(o.codigo, W - M, y - 6 * MM, B, 13);
  der(`Medellín, ${fechaHoraLarga(d.firmado_en).replace(/ a las.*/, "")}`, W - M, y - 11 * MM, R, 9, GRIS);
  y -= d.logo ? 24 * MM : 15 * MM;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.2, color: TINTA });
  y -= 7 * MM;

  const campos: [string, string][] = [
    ["Proponente:", `${pr.nombre} · ${doc(pr)}`],
    ["Para:", `${s.sociedad} · NIT ${puntos(s.nit)}${s.dv != null ? "-" + s.dv : ""}`],
    ["Objeto:", s.objeto],
    ["Obra:", s.direccion ? `${s.direccion}, Medellín` : "—"],
    ["Forma de precio:", FORMA[o.forma_precio] ?? "—"],
  ];
  if (o.plazo_dias) campos.push(["Plazo de ejecución:", `${o.plazo_dias} días`]);
  campos.push(["Validez de la oferta:", `${o.validez_dias} días desde su envío`]);
  if (o.forma_pago) campos.push(["Forma de pago propuesta:", o.forma_pago]);
  for (const [et, val] of campos) {
    txt(et, M, y, B, 9.5);
    const fs = partir(val, R, 9.5, W - 2 * M - 40 * MM);
    fs.forEach((f, i) => txt(f, M + 40 * MM, y - i * 4.5 * MM, R, 9.5));
    y -= fs.length * 4.5 * MM + 1.5 * MM;
  }
  y -= 4 * MM;

  const cx = { cod: M, desc: M + 18 * MM, und: M + 96 * MM, cant: M + 104 * MM, vu: M + 132 * MM, val: W - M };
  const enc = () => {
    page.drawRectangle({ x: M, y: y - 2 * MM, width: W - 2 * M, height: 7 * MM, color: VERDE });
    const yy = y + 0.3 * MM;
    txt("CÓDIGO", cx.cod + 1.5 * MM, yy, B, 7.5, BLANCO); txt("DESCRIPCIÓN", cx.desc, yy, B, 7.5, BLANCO); txt("UND", cx.und, yy, B, 7.5, BLANCO);
    der("CANTIDAD", cx.cant + 20 * MM, yy, B, 7.5, BLANCO); der("V. UNITARIO", cx.vu + 22 * MM, yy, B, 7.5, BLANCO); der("VALOR", cx.val - 1.5 * MM, yy, B, 7.5, BLANCO);
    y -= 8 * MM;
  };
  enc();
  let capAnt = "";
  d.renglones.forEach((l: J, n: number) => {
    if (l.capitulo !== capAnt) {
      if (y < 80 * MM) { page = pdf.addPage([W, H]); y = H - M; enc(); }
      txt(String(l.capitulo || "").toUpperCase(), cx.cod + 1.5 * MM, y, B, 7.5, VERDE); y -= 5 * MM; capAnt = l.capitulo;
    }
    const descr = l.descripcion + (l.ubicacion ? ` (${l.ubicacion})` : "") + (l.obs_proponente ? ` — Obs.: ${l.obs_proponente}` : "") + (l.cambia_alcance ? " [cambia el alcance]" : "");
    const ds = partir(descr, R, 8.5, cx.und - cx.desc - 3 * MM);
    const h = ds.length * 3.9 * MM + 2 * MM;
    if (y - h < 80 * MM) { page = pdf.addPage([W, H]); y = H - M; enc(); }
    if (n % 2 === 1) page.drawRectangle({ x: M, y: y - h + 3.2 * MM, width: W - 2 * M, height: h, color: FONDO });
    txt(String(l.codigo || ""), cx.cod + 1.5 * MM, y, R, 8);
    ds.forEach((f, i) => txt(f, cx.desc, y - i * 3.9 * MM, R, 8.5));
    txt(String(l.unidad || ""), cx.und, y, R, 8.5);
    der(cant(l.cantidad), cx.cant + 20 * MM, y, R, 8.5);
    if (l.no_cotiza) der("No cotiza", cx.val - 1.5 * MM, y, R, 8.5, GRIS);
    else {
      der(cop(l.valor_unitario), cx.vu + 22 * MM, y, R, 8.5);
      der(cop(Math.round(Number(l.cantidad) * Number(l.valor_unitario))), cx.val - 1.5 * MM, y, B, 8.5);
    }
    y -= h;
  });
  page.drawLine({ start: { x: M, y: y + 2 * MM }, end: { x: W - M, y: y + 2 * MM }, thickness: 0.6, color: TINTA });
  y -= 4 * MM;
  const tot = (et: string, val: string, bold = false) => { txt(et, cx.cant - 30 * MM, y, bold ? B : R, bold ? 10 : 9); der(val, cx.val - 1.5 * MM, y, bold ? B : R, bold ? 10 : 9); y -= 5.2 * MM; };
  if (o.forma_precio === "aiu") {
    tot("Costo directo", cop(o.directo));
    tot(`Administración (${Number(o.pct_administracion).toLocaleString("es-CO")} %)`, cop(o.administracion));
    tot(`Imprevistos (${Number(o.pct_imprevistos).toLocaleString("es-CO")} %)`, cop(o.imprevistos));
    tot(`Utilidad (${Number(o.pct_utilidad).toLocaleString("es-CO")} %)`, cop(o.utilidad));
    tot(`IVA (${Number(d.iva).toLocaleString("es-CO")} %) sobre la utilidad`, cop(o.iva));
  } else if (o.forma_precio === "mas_iva") {
    tot("Subtotal", cop(o.directo));
    tot(`IVA (${Number(d.iva).toLocaleString("es-CO")} %)`, cop(o.iva));
  }
  tot("VALOR TOTAL DE LA OFERTA", cop(o.total), true);
  y -= 2 * MM;
  const notas = [
    o.observacion ? `Observación del proponente: ${o.observacion}` : "",
    s.condiciones ? `Condiciones de la solicitud: ${s.condiciones}` : "",
    "Prevalece lo diligenciado en este documento sobre cualquier cotización o documento adjunto por el proponente. Esta oferta no obliga a la sociedad a contratar; el contrato nace solo con la adjudicación y la firma del contrato de obra u orden de compra.",
  ].filter(Boolean);
  for (const nt of notas) for (const f of partir(nt, R, 7.5, W - 2 * M)) { if (y < 62 * MM) { page = pdf.addPage([W, H]); y = H - M; } txt(f, M, y, R, 7.5, GRIS); y -= 3.5 * MM; }
  y -= 5 * MM;

  if (y < 55 * MM) { page = pdf.addPage([W, H]); y = H - M; }
  const bw = (W - 2 * M) / 2, bh = 40 * MM, bx = M;
  page.drawRectangle({ x: bx, y: y - bh, width: bw, height: bh, borderColor: LINEA, borderWidth: 0.8 });
  txt("PRESENTADA Y ACEPTADA POR (PROPONENTE)", bx + 3 * MM, y - 5 * MM, B, 7.5, GRIS);
  let yy = y - 10.5 * MM;
  const sello = "FIRMADO ELECTRÓNICAMENTE";
  page.drawRectangle({ x: bx + 3 * MM, y: yy - 1.6 * MM, width: B.widthOfTextAtSize(sello, 7) + 4 * MM, height: 5 * MM, color: VERDE });
  txt(sello, bx + 5 * MM, yy, B, 7, BLANCO);
  yy -= 6 * MM;
  for (const l of partir(pr.nombre, B, 9, bw - 6 * MM)) { txt(l, bx + 3 * MM, yy, B, 9, VERDE); yy -= 4 * MM; }
  txt(doc(pr), bx + 3 * MM, yy, B, 7.5, VERDE); yy -= 3.6 * MM;
  txt(`Fecha y hora: ${tsBogota(d.firmado_en)} (hora Colombia)`, bx + 3 * MM, yy, B, 7.5, VERDE); yy -= 3.6 * MM;
  const medio = `Botón ACEPTO en su enlace personal de cotización${d.telefono ? `, enviado por WhatsApp a ${String(d.telefono).replace(/^\+57(\d{3})(\d{3})(\d{4})$/, "+57 $1 $2 $3")}` : ""} (Administración Constante)`;
  for (const l of partir(`Medio: ${medio}`, R, 7, bw - 6 * MM)) { txt(l, bx + 3 * MM, yy, R, 7); yy -= 3.2 * MM; }
  y -= bh + 5 * MM;
  const pie = "Documento firmado electrónicamente (Ley 527 de 1999 y Decreto 1074 de 2015). El botón ACEPTO en el enlace personal del proponente equivale a su firma; la huella SHA-256 de este PDF queda registrada. " +
    "Oferta irrevocable durante su validez (arts. 845 y 846 del Código de Comercio). Datos personales tratados conforme a la Ley 1581 de 2012.";
  for (const l of partir(pie, R, 7, W - 2 * M)) { txt(l, M, y, R, 7, GRIS); y -= 3.3 * MM; }
  pdf.getPages().forEach((p, i, a) => { const t = `${o.codigo} · página ${i + 1} de ${a.length}`; p.drawText(t, { x: W - M - R.widthOfTextAtSize(t, 7), y: 8 * MM, size: 7, font: R, color: GRIS }); });
  return await pdf.save();
}
