// PDF de la cuenta de cobro de un corte de obra. Firmas en recuadros horizontales tipo ISO
// (Elaborado por / Aprobado por / Aceptado por el contratista), sello verde y negrilla (normas de Luis).
// 2026-12-03: los cortes históricos (cargados del libro) llevan la marca «HISTÓRICO» y la nota de firma por fuera del aplicativo.
// 2026-12-05: contratos con AIU o «más IVA»: los totales muestran A, I, U e IVA (privado.fn_total_version); la garantía va sobre el valor antes de IVA.
// 2026-12-05: anticipos de obra: anticipo pendiente, descuento de este corte y neto a girar.
import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage } from "npm:pdf-lib@1.17.1";

const MM = 72 / 25.4;
const VERDE = rgb(0x1f / 255, 0x6b / 255, 0x4f / 255);
const GRIS = rgb(0x66 / 255, 0x70 / 255, 0x6c / 255);
const LINEA = rgb(0xc9 / 255, 0xcf / 255, 0xcc / 255);
const TINTA = rgb(0x1d / 255, 0x23 / 255, 0x21 / 255);
const NARANJA = rgb(0xb2 / 255, 0x6a / 255, 0);
const ROJO = rgb(0xb3 / 255, 0x26 / 255, 0x1e / 255);
const FONDO = rgb(0.95, 0.97, 0.96);
const BLANCO = rgb(1, 1, 1);
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
// deno-lint-ignore no-explicit-any
type J = any;

export const puntos = (n: number | string) => Math.round(Number(n || 0)).toLocaleString("en-US").replace(/,/g, ".");
const cop = (n: number | string) => { const v = Math.round(Number(n || 0)); return (v < 0 ? "-" : "") + puntos(Math.abs(v)) + " COP"; };
const cant = (n: number | string) => { const v = Number(n || 0); return Number.isInteger(v) ? puntos(v) : v.toLocaleString("es-CO", { maximumFractionDigits: 3 }); };
const pct = (n: number | string) => Number(n || 0).toLocaleString("es-CO", { maximumFractionDigits: 2 });
function doc(t: J): string {
  if (!t?.num_doc) return "";
  const tipo: Record<string, string> = { CC: "C.C.", NIT: "NIT", CE: "C.E.", PP: "Pasaporte" };
  let num = /^\d+$/.test(String(t.num_doc)) ? puntos(t.num_doc) : String(t.num_doc);
  if (t.tipo_doc === "NIT" && t.dv != null) num += `-${t.dv}`;
  return `${tipo[t.tipo_doc] ?? t.tipo_doc ?? ""} ${num}`.trim();
}
function tsBogota(s: string | Date): string {
  const t = new Date(new Date(s).getTime() - 5 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  const h = t.getUTCHours(), h12 = h % 12 || 12;
  return `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ${h12}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())} ${h < 12 ? "a. m." : "p. m."}`;
}
const fechaLarga = (s: string) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return `${d} de ${MESES[m - 1]} de ${y}`; };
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
const telTxt = (t?: string | null) => t ? t.replace(/^\+57(\d{3})(\d{3})(\d{4})$/, "+57 $1 $2 $3") : "su celular registrado";

export async function generarCuentaCobro(d: J, logo: { bytes: Uint8Array; mime: string } | null, o: { base: boolean }): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const codigo = `${d.contrato}-C${String(d.numero).padStart(2, "0")}`;
  pdf.setTitle(`Cuenta de cobro ${codigo}`);
  pdf.setAuthor(d.contratista.nombre);
  pdf.setProducer("Cortes de obra (Supabase)");
  const R = await pdf.embedFont(StandardFonts.Helvetica);
  const B = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 16 * MM;
  let page: PDFPage = pdf.addPage([W, H]);
  const txt = (s: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(s, { x, y, font: f, size, color });
  const der = (s: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(s, { x: x - f.widthOfTextAtSize(s, size), y, font: f, size, color });
  let y = H - M;

  let x0 = M;
  if (logo) {
    const img = logo.mime.includes("png") ? await pdf.embedPng(logo.bytes) : await pdf.embedJpg(logo.bytes);
    const h = 20 * MM, w = h * img.width / img.height;
    page.drawImage(img, { x: M, y: y - h, width: w, height: h });
    x0 = M + w + 5 * MM;
  }
  txt("CUENTA DE COBRO", x0, y - 6 * MM, B, 15);
  txt(`Corte N.º ${d.numero} · contrato ${d.contrato}${d.version > 1 ? ` · versión ${d.version}` : ""}${d.historico ? " · HISTÓRICO" : ""}`, x0, y - 11 * MM, R, 9, GRIS);
  der(codigo, W - M, y - 6 * MM, B, 13);
  der(`Medellín, ${fechaLarga(d.fecha_corte)}`, W - M, y - 11 * MM, R, 9, GRIS);
  y -= logo ? 24 * MM : 15 * MM;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.2, color: TINTA });
  y -= 7 * MM;

  const t = d.tot || { forma_precio: null, directo: d.bruto, subtotal: d.bruto, iva: 0, total: d.bruto, garantia: Math.round(Number(d.bruto) * Number(d.pct_garantia || 0) / 100) };
  const campos: [string, string][] = [
    ["Cobra:", `${d.contratista.nombre} · ${doc(d.contratista)}`],
    ["A:", `${d.sociedad.nombre} · ${doc(d.sociedad)}`],
    ["Contrato:", `${d.contrato} · ${d.objeto || ""}`],
    ["Obra:", `${d.obra}${d.inmueble ? ` (${d.inmueble} - ${d.direccion}, ${d.municipio})` : ""}`],
    ["Fecha del corte:", fechaLarga(d.fecha_corte)],
  ];
  if (t.forma_precio === "aiu") campos.push(["Forma de precio:", `Precios a costo directo con AIU (A ${pct(t.pct_administracion)} %, I ${pct(t.pct_imprevistos)} %, U ${pct(t.pct_utilidad)} %); IVA sobre la utilidad`]);
  else if (t.forma_precio === "mas_iva") campos.push(["Forma de precio:", "Precios antes de IVA; IVA sobre el valor del corte"]);
  for (const [et, val] of campos) {
    txt(et, M, y, B, 9.5);
    const fs = partir(val, R, 9.5, W - 2 * M - 34 * MM);
    fs.forEach((f, i) => txt(f, M + 34 * MM, y - i * 4.5 * MM, R, 9.5));
    y -= fs.length * 4.5 * MM + 1.5 * MM;
  }
  y -= 4 * MM;

  const cx = { item: M, desc: M + 12 * MM, und: M + 92 * MM, cant: M + 98 * MM, vu: M + 128 * MM, val: W - M };
  const enc = () => {
    page.drawRectangle({ x: M, y: y - 2 * MM, width: W - 2 * M, height: 7 * MM, color: VERDE });
    const yy = y + 0.3 * MM;
    txt("ÍTEM", cx.item + 1.5 * MM, yy, B, 7.5, BLANCO); txt("DESCRIPCIÓN", cx.desc, yy, B, 7.5, BLANCO); txt("UND", cx.und, yy, B, 7.5, BLANCO);
    der("CANTIDAD", cx.cant + 20 * MM, yy, B, 7.5, BLANCO); der("V. UNITARIO", cx.vu + 22 * MM, yy, B, 7.5, BLANCO); der("VALOR", cx.val - 1.5 * MM, yy, B, 7.5, BLANCO);
    y -= 8 * MM;
  };
  enc();
  d.lineas.forEach((l: J, n: number) => {
    const ds = partir(l.descripcion, R, 8.5, cx.und - cx.desc - 3 * MM);
    const h = ds.length * 3.9 * MM + 2 * MM;
    if (y - h < 95 * MM) { page = pdf.addPage([W, H]); y = H - M; enc(); }
    if (n % 2 === 1) page.drawRectangle({ x: M, y: y - h + 3.2 * MM, width: W - 2 * M, height: h, color: FONDO });
    txt(String(l.item), cx.item + 1.5 * MM, y, R, 8.5);
    ds.forEach((f, i) => txt(f, cx.desc, y - i * 3.9 * MM, R, 8.5));
    txt(String(l.unidad || ""), cx.und, y, R, 8.5);
    der(cant(l.cantidad), cx.cant + 20 * MM, y, R, 8.5);
    der(cop(l.valor_unitario), cx.vu + 22 * MM, y, R, 8.5);
    der(cop(l.valor), cx.val - 1.5 * MM, y, B, 8.5);
    y -= h;
  });
  page.drawLine({ start: { x: M, y: y + 2 * MM }, end: { x: W - M, y: y + 2 * MM }, thickness: 0.6, color: TINTA });
  y -= 4 * MM;
  const garantia = Number(t.garantia || 0);
  const tot = (et: string, val: string, bold = false) => { txt(et, cx.cant - 30 * MM, y, bold ? B : R, bold ? 10 : 9); der(val, cx.val - 1.5 * MM, y, bold ? B : R, bold ? 10 : 9); y -= 5.2 * MM; };
  if (t.forma_precio === "aiu") {
    tot("Costo directo", cop(t.directo));
    tot(`Administración (${pct(t.pct_administracion)} %)`, cop(t.administracion));
    tot(`Imprevistos (${pct(t.pct_imprevistos)} %)`, cop(t.imprevistos));
    tot(`Utilidad (${pct(t.pct_utilidad)} %)`, cop(t.utilidad));
    tot("Valor antes de IVA", cop(t.subtotal));
    tot(`IVA (${pct(t.tarifa_iva)} %) sobre la utilidad`, cop(t.iva));
  } else if (t.forma_precio === "mas_iva") {
    tot("Valor antes de IVA", cop(t.subtotal));
    tot(`IVA (${pct(t.tarifa_iva)} %)`, cop(t.iva));
  }
  tot("Valor del corte", cop(t.total), !garantia);
  if (garantia) {
    tot(`Retención de garantía (${pct(d.pct_garantia)} %${t.iva ? " sobre el valor antes de IVA" : ""})`, cop(-garantia));
    tot("Valor a pagar", cop(Number(t.total) - garantia), true);
  }
  // Anticipo (2026-12-05): el pendiente se descuenta de cada corte hasta agotarlo, después de las retenciones de ley.
  const pendiente = d.historico ? 0 : Number(d.anticipo_pendiente || 0);
  if (pendiente > 0) {
    const aPagar = Number(t.total) - garantia, desc = Math.min(pendiente, aPagar);
    y -= 1 * MM;
    tot("Anticipo pendiente del contrato", cop(pendiente));
    tot("Menos descuento de anticipo en este corte", cop(-desc));
    tot("Neto a girar (antes de retenciones)", cop(aPagar - desc), true);
    if (pendiente > desc) tot("Anticipo que queda por descontar", cop(pendiente - desc));
  }
  y -= 1 * MM;
  const notaRet = pendiente > 0
    ? "Las retenciones de ley (retención en la fuente, ICA) se liquidan al momento del pago y se restan antes del descuento del anticipo; si el anticipo cubre todo el corte, no hay giro y queda un comprobante de ajuste."
    : "Las retenciones de ley (retención en la fuente, ICA) se liquidan en el comprobante de egreso al momento del pago.";
  for (const f of partir(notaRet, R, 7.5, W - 2 * M)) { txt(f, M, y, R, 7.5, GRIS); y -= 3.5 * MM; }
  y -= 5 * MM;

  if (y < 60 * MM) { page = pdf.addPage([W, H]); y = H - M; }
  const f = (papel: string) => o.base ? undefined : d.firmas.find((x: J) => x.papel === papel);
  const el = f("elaboro"), ap = f("aprobo"), co = f("contratista");
  const medioForm = d.medio_formulario || "Aplicativo «Administración Constante», pestaña «Cortes de obra». Usuario verificado con código enviado a su correo";
  const hist = d.historico ? "Corte histórico: firmado por fuera del aplicativo" : null;
  const cajas: { cab: string; firma?: J; nombre: string; doc: string; medio: string; pend: string; rojo?: boolean }[] = [
    { cab: "ELABORADO POR", firma: el, nombre: el?.nombre ?? "", doc: el ? doc(el) : "", medio: medioForm, pend: hist ?? "Pendiente: lo firma el encargado de la obra" },
    { cab: "APROBADO POR", firma: ap, nombre: ap?.nombre ?? "", doc: ap ? doc(ap) : "", medio: medioForm, pend: hist ?? "Pendiente de aprobación" },
    { cab: "ACEPTADO POR (CONTRATISTA)", firma: co, nombre: d.contratista.nombre, doc: doc(d.contratista),
      medio: co ? `Botón ${co.respuesta === "acepto" ? "ACEPTO" : "NO ESTOY DE ACUERDO"} por WhatsApp desde ${telTxt(d.telefono_contratista)} (ref. Bird ${co.mensaje_bird_id})` : "",
      pend: hist ?? "Pendiente de aceptación por WhatsApp", rojo: co?.respuesta === "no_de_acuerdo" },
  ];
  const bw = (W - 2 * M - 8 * MM) / 3, bh = 46 * MM;
  cajas.forEach((c, i) => {
    const bx = M + i * (bw + 4 * MM);
    page.drawRectangle({ x: bx, y: y - bh, width: bw, height: bh, borderColor: LINEA, borderWidth: 0.8 });
    txt(c.cab, bx + 3 * MM, y - 5 * MM, B, 7.5, GRIS);
    let yy = y - 10.5 * MM;
    if (c.firma) {
      const sello = c.rojo ? "NO ESTÁ DE ACUERDO" : "FIRMADO ELECTRÓNICAMENTE";
      const sw = B.widthOfTextAtSize(sello, 7) + 4 * MM;
      page.drawRectangle({ x: bx + 3 * MM, y: yy - 1.6 * MM, width: sw, height: 5 * MM, color: c.rojo ? ROJO : VERDE });
      txt(sello, bx + 5 * MM, yy, B, 7, BLANCO);
      yy -= 6 * MM;
      for (const l of partir(c.nombre, B, 9, bw - 6 * MM)) { txt(l, bx + 3 * MM, yy, B, 9, c.rojo ? ROJO : VERDE); yy -= 4 * MM; }
      if (c.doc) { txt(c.doc, bx + 3 * MM, yy, B, 7.5, c.rojo ? ROJO : VERDE); yy -= 3.6 * MM; }
      for (const l of partir(`Fecha y hora: ${tsBogota(c.firma.firmado_en)} (hora Colombia)`, B, 7.5, bw - 6 * MM)) { txt(l, bx + 3 * MM, yy, B, 7.5, c.rojo ? ROJO : VERDE); yy -= 3.4 * MM; }
      for (const l of partir(`Medio: ${c.medio}`, R, 7, bw - 6 * MM)) { txt(l, bx + 3 * MM, yy, R, 7); yy -= 3.2 * MM; }
    } else {
      if (c.nombre) { for (const l of partir(c.nombre, B, 9, bw - 6 * MM)) { txt(l, bx + 3 * MM, yy, B, 9); yy -= 4 * MM; } }
      if (c.doc) { txt(c.doc, bx + 3 * MM, yy, R, 7.5); yy -= 4 * MM; }
      for (const l of partir(c.pend, R, 7.5, bw - 6 * MM)) { txt(l, bx + 3 * MM, yy, R, 7.5, hist ? GRIS : NARANJA); yy -= 3.4 * MM; }
    }
  });
  y -= bh + 5 * MM;
  const pie = "Documento firmado electrónicamente (Ley 527 de 1999 y Decreto 1074 de 2015). La respuesta ACEPTO desde el celular registrado del contratista equivale a su firma. " +
    "Los datos personales se tratan para la gestión de pagos a contratistas (Ley 1581 de 2012).";
  for (const l of partir(pie, R, 7, W - 2 * M)) { txt(l, M, y, R, 7, GRIS); y -= 3.3 * MM; }
  pdf.getPages().forEach((p, i, a) => p.drawText(`${codigo} · página ${i + 1} de ${a.length}`, { x: W - M - R.widthOfTextAtSize(`${codigo} · página ${i + 1} de ${a.length}`, 7), y: 8 * MM, size: 7, font: R, color: GRIS }));
  return await pdf.save();
}
