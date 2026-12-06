// Generador del PDF del comprobante de egreso (CE). Solo código: los datos
// llegan en el JSON de tesoreria.fn_datos_egreso(id).
// 2026-12-05: anexo «Relación del corte» ítem por ítem en los pagos de cortes de obra (opción 1 de Luis).
import { PDFDocument, StandardFonts, rgb, degrees, PDFFont, PDFPage } from "npm:pdf-lib@1.17.1";

const MM = 72 / 25.4;
const VERDE = rgb(0x1f / 255, 0x6b / 255, 0x4f / 255);
const GRIS = rgb(0x66 / 255, 0x70 / 255, 0x6c / 255);
const LINEA = rgb(0xc9 / 255, 0xcf / 255, 0xcc / 255);
const TINTA = rgb(0x1d / 255, 0x23 / 255, 0x21 / 255);
const ROJO = rgb(0xb3 / 255, 0x26 / 255, 0x1e / 255);
const NARANJA = rgb(0xb2 / 255, 0x6a / 255, 0);
const BLANCO = rgb(1, 1, 1);

const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const MES3 = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

// deno-lint-ignore no-explicit-any
type J = any;

// ---- Textos y listas de la base (tesoreria.fn_textos_pdf; regla de Luis: ninguna lista ni texto de negocio en el código) ----
let CFG: J = null;
export function usarTextos(cfg: J) { CFG = cfg; }
// Valor de una lista del catálogo (maestros.catalogo, nombre para documentos)
function lista(nombre: string, codigo: string): string {
  const v = CFG?.listas?.[nombre]?.[String(codigo ?? "").toLowerCase()];
  if (v === undefined || v === null) throw new Error(`Falta «${codigo}» en la lista «${nombre}» de maestros.catalogo`);
  return v;
}
// Texto de maestros.parametro_texto con sus marcas {clave} reemplazadas
function texto(clave: string, vars: Record<string, string> = {}): string {
  const t = CFG?.textos?.[clave];
  if (t === undefined || t === null) throw new Error(`Falta el texto «${clave}» en maestros.parametro_texto`);
  return plantilla(t, vars);
}
function plantilla(t: string, vars: Record<string, string>): string {
  return String(t).replace(/\{(\w+)\}/g, (_m, k) => vars[k] ?? "");
}

export const puntos = (n: number | string) => Math.round(Number(n || 0)).toLocaleString("en-US").replace(/,/g, ".");
export const cop = (n: number | string) => { const v = Math.round(Number(n || 0)); return (v < 0 ? "-" : "") + puntos(Math.abs(v)) + " COP"; };

function doc(t: J): string {
  if (!t || !t.num_doc) return "";
  let num = /^\d+$/.test(String(t.num_doc)) ? puntos(t.num_doc) : String(t.num_doc);
  if (t.tipo_doc === "NIT" && t.dv !== null && t.dv !== undefined) num += `-${t.dv}`;
  return `${t.tipo_doc ? lista("tipo_documento", t.tipo_doc) : ""} ${num}`.trim();
}

const ymd = (s: string) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return { y, m, d }; };
const fechaLarga = (s: string) => { const { y, m, d } = ymd(s); return `${d} de ${MESES[m - 1]} de ${y}`; };

// Fecha y hora en Bogotá (UTC-5, sin horario de verano)
function bogota(s: string) {
  const t = new Date(new Date(s).getTime() - 5 * 3600 * 1000);
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), h: t.getUTCHours(), mi: t.getUTCMinutes(), s: t.getUTCSeconds() };
}
function tsBogota(s: string): string {
  const b = bogota(s);
  const h12 = b.h % 12 || 12;
  const p = (n: number) => String(n).padStart(2, "0");
  return `${b.y}-${p(b.m)}-${p(b.d)} ${h12}:${p(b.mi)}:${p(b.s)} ${b.h < 12 ? "a. m." : "p. m."}`;
}

export function aparato(ua?: string | null): string {
  if (!ua) return "";
  const u = ua.toLowerCase();
  let so = "aparato no identificado";
  if (u.includes("iphone")) so = "celular iPhone";
  else if (u.includes("ipad")) so = "tableta iPad";
  else if (u.includes("android")) so = u.includes("mobile") ? "celular Android" : "tableta Android";
  else if (u.includes("windows")) so = "computador Windows";
  else if (u.includes("mac os") || u.includes("macintosh")) so = "computador Mac";
  else if (u.includes("linux")) so = "computador Linux";
  let nav = "";
  if (u.includes("edg/")) nav = "Edge";
  else if (u.includes("samsungbrowser")) nav = "Samsung Internet";
  else if (u.includes("crios") || (u.includes("chrome/") && !u.includes("chromium"))) nav = "Chrome";
  else if (u.includes("fxios") || u.includes("firefox/")) nav = "Firefox";
  else if (u.includes("safari/")) nav = "Safari";
  return nav ? `${so} (${nav})` : so;
}

// ---- número en letras ----
const U = ["", "UN", "DOS", "TRES", "CUATRO", "CINCO", "SEIS", "SIETE", "OCHO", "NUEVE", "DIEZ", "ONCE", "DOCE", "TRECE", "CATORCE", "QUINCE", "DIECISÉIS", "DIECISIETE", "DIECIOCHO", "DIECINUEVE", "VEINTE", "VEINTIÚN", "VEINTIDÓS", "VEINTITRÉS", "VEINTICUATRO", "VEINTICINCO", "VEINTISÉIS", "VEINTISIETE", "VEINTIOCHO", "VEINTINUEVE"];
const D = ["", "", "", "TREINTA", "CUARENTA", "CINCUENTA", "SESENTA", "SETENTA", "OCHENTA", "NOVENTA"];
const C = ["", "CIENTO", "DOSCIENTOS", "TRESCIENTOS", "CUATROCIENTOS", "QUINIENTOS", "SEISCIENTOS", "SETECIENTOS", "OCHOCIENTOS", "NOVECIENTOS"];
function cientos(n: number): string {
  if (n === 100) return "CIEN";
  const c = Math.floor(n / 100), r = n % 100;
  let dec: string;
  if (r < 30) dec = U[r]; else { const d = Math.floor(r / 10), u = r % 10; dec = D[d] + (u ? " Y " + U[u] : ""); }
  return [C[c], dec].filter(Boolean).join(" ");
}
export function letras(n: number): string {
  n = Math.round(n);
  if (n === 0) return "CERO";
  const millones = Math.floor(n / 1e6), resto = n % 1e6, miles = Math.floor(resto / 1000), unidades = resto % 1000;
  const p: string[] = [];
  if (millones) p.push(millones === 1 ? "UN MILLÓN" : letras(millones) + " MILLONES");
  if (miles) p.push(miles === 1 ? "MIL" : cientos(miles) + " MIL");
  if (unidades) p.push(cientos(unidades));
  let t = p.join(" ");
  if (!unidades && !miles && millones) t += " DE";
  return t;
}

function partir(texto: string, font: PDFFont, size: number, ancho: number): string[] {
  const out: string[] = [];
  for (const parr of String(texto ?? "").split("\n")) {
    let linea = "";
    for (const pal of parr.split(/\s+/).filter(Boolean)) {
      const prueba = linea ? linea + " " + pal : pal;
      if (font.widthOfTextAtSize(prueba, size) <= ancho || !linea) linea = prueba;
      else { out.push(linea); linea = pal; }
    }
    out.push(linea);
  }
  return out;
}

// ================= Soporte del banco (regla de Luis, 2026-11-24) =================
// El comprobante y el soporte del pago van en un mismo archivo: las páginas del soporte se agregan
// después del comprobante (imagen, PDF del banco o texto de la alerta).
export async function unirSoportes(base: Uint8Array, soportes: J[], codigo: string): Promise<Uint8Array> {
  if (!soportes?.length) return base;
  const pdf = await PDFDocument.load(base);
  const R = await pdf.embedFont(StandardFonts.Helvetica);
  const B = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 18 * MM;
  const cabeza = (page: PDFPage, s: J, n: number) => {
    page.drawText(`SOPORTE DEL PAGO ${soportes.length > 1 ? n + " " : ""}· ${codigo}`, { x: M, y: H - M, size: 11, font: B, color: TINTA });
    const o = [s.origen ? lista("origen_soporte", s.origen) : "", s.creado_en ? `registrado el ${tsBogota(s.creado_en)} (hora Colombia)` : ""].filter(Boolean).join(" · ");
    if (o) page.drawText(o.charAt(0).toUpperCase() + o.slice(1), { x: M, y: H - M - 5 * MM, size: 8.5, font: R, color: GRIS });
    page.drawLine({ start: { x: M, y: H - M - 8 * MM }, end: { x: W - M, y: H - M - 8 * MM }, thickness: 0.8, color: TINTA });
    return H - M - 12 * MM;
  };
  let n = 0;
  for (const s of soportes) {
    n++;
    const bytes = new Uint8Array(s.contenido);
    if (s.mime === "image/jpeg" || s.mime === "image/png") {
      const img = s.mime === "image/png" ? await pdf.embedPng(bytes) : await pdf.embedJpg(bytes);
      const page = pdf.addPage([W, H]);
      const top = cabeza(page, s, n);
      const maxW = W - 2 * M, maxH = top - M;
      const k = Math.min(maxW / img.width, maxH / img.height, 1.5);
      const w = img.width * k, h = img.height * k;
      page.drawImage(img, { x: (W - w) / 2, y: top - h, width: w, height: h });
    } else if (s.mime === "application/pdf") {
      try {
        const src = await PDFDocument.load(bytes, { ignoreEncryption: true });
        const pags = await pdf.copyPages(src, src.getPageIndices());
        pags.forEach((p) => pdf.addPage(p));
      } catch (_e) {
        // PDF del banco que no se deja copiar: va incrustado como adjunto dentro del mismo archivo
        await pdf.attach(bytes, s.nombre || `soporte-${codigo}-${n}.pdf`, { mimeType: "application/pdf", description: `Soporte del pago ${codigo}` });
        const page = pdf.addPage([W, H]);
        const top = cabeza(page, s, n);
        page.drawText("El soporte del banco va adjunto dentro de este mismo archivo PDF (panel de adjuntos del lector).", { x: M, y: top - 4 * MM, size: 9.5, font: R, color: TINTA });
      }
    } else {
      const page = pdf.addPage([W, H]);
      let y = cabeza(page, s, n) - 4 * MM;
      const texto = new TextDecoder().decode(bytes).replace(/[^\u0000-ÿ\n]/g, "");
      for (const l of partir(texto, R, 9.5, W - 2 * M)) {
        if (y < M) break;
        page.drawText(l, { x: M, y, size: 9.5, font: R, color: TINTA });
        y -= 4.6 * MM;
      }
    }
  }
  return await pdf.save();
}

// ================= Comprobante de egreso (CE) =================
// Datos: tesoreria.fn_datos_egreso(id). Formulario «Pagos» (decisión de Luis, 2026-11-28): el CE nace en el momento del pago.

function producto(c: J): string {
  if (!c) return "";
  if (c.tipo === "caja") return `${lista("tipo_producto", "caja")} ${c.codigo}`;
  return `${lista("tipo_producto", c.tipo)} ${c.banco || ""} ****${c.ultimos4 || String(c.codigo || "").replace(/\D/g, "").slice(-4)}`.replace(/\s+/g, " ").trim();
}

export async function generarPdfEgreso(d: J, logo?: { bytes: Uint8Array; mime: string } | null): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(d.codigo);
  pdf.setAuthor(d.titular.nombre);
  pdf.setProducer("Pagos (Supabase)");
  const page: PDFPage = pdf.addPage([612, 792]);
  const R = await pdf.embedFont(StandardFonts.Helvetica);
  const B = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 18 * MM;
  const txt = (s: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(s, { x, y, font: f, size, color });
  const der = (s: string, x: number, y: number, f: PDFFont, size: number, color = TINTA) => page.drawText(s, { x: x - f.widthOfTextAtSize(s, size), y, font: f, size, color });
  let y = H - M;
  const tit = d.titular;
  const esSoc = tit.tipo_persona === "juridica";
  let x0 = M;
  const conLogo = !!(logo && esSoc);
  if (conLogo) {
    const img = logo!.mime.includes("png") ? await pdf.embedPng(logo!.bytes) : await pdf.embedJpg(logo!.bytes);
    const h = 22 * MM, w = h * img.width / img.height;
    page.drawImage(img, { x: M, y: y - h, width: w, height: h });
    x0 = M + w + 5 * MM;
  }
  if (d.es_prueba) der("COMPROBANTE DE PRUEBA · SIN VALIDEZ", W - M, H - M + 3 * MM, B, 9, NARANJA);
  txt(tit.nombre, x0, y - 6 * MM, B, 15);
  txt(`${doc(tit)} · COMPROBANTE DE EGRESO`, x0, y - 11 * MM, R, 8.5, GRIS);
  der(d.codigo, W - M, y - 6 * MM, B, 15);
  const cb = bogota(d.creado_en);
  der(`${texto("pdf_ciudad_expedicion")}, ${cb.d} de ${MESES[cb.m - 1]} de ${cb.y}`, W - M, y - 11 * MM, R, 8.5, GRIS);
  y -= conLogo ? 26 * MM : 15 * MM;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1.2, color: TINTA });
  y -= 8 * MM;

  const lineas: J[] = d.lineas || [];
  const total = lineas.reduce((s, l) => s + Number(l.valor), 0);
  let forma = lista("medio_pago", d.medio);
  if (d.medio === "pagado_por_tercero" && d.pagador) {
    forma = texto("pdf_ce_pagado_por_tercero", { pagador: d.pagador.nombre, doc: doc(d.pagador), titular: tit.nombre,
      con_cuenta: d.cuenta_pagador ? `, con su ${producto(d.cuenta_pagador)}` : "" });
  } else if (d.cuenta) forma += ` desde la ${producto(d.cuenta)}`;
  const campos: [string, string][] = [
    ["Fecha del pago:", fechaLarga(d.fecha_pago)],
    ["Pagado a:", d.beneficiario.nombre],
    ["Cédula o NIT:", doc(d.beneficiario)],
    ["Forma de pago:", forma],
  ];
  if (d.cuenta_destino) campos.push(["Cuenta de destino:", `${producto(d.cuenta_destino)} del beneficiario` + (d.cuenta_destino.verificacion ? " (verificada)" : "")]);
  if (d.referencia) campos.push(["Referencia:", d.referencia]);
  const obras = [...new Map(lineas.filter((l) => l.obra).map((l) => [l.obra.codigo, l])).values()];
  for (const l of obras) {
    const o = l.obra;
    campos.push(["Obra:", `${o.nombre} (${o.inmueble} - ${o.direccion}, ${o.municipio || texto("pdf_ciudad_expedicion")}${o.matricula ? ", matrícula " + o.matricula : ""})` +
      (l.capitulo ? ` · Capítulo ${l.capitulo}` : "") + (l.capitulo_nota ? ` · ${l.capitulo_nota}` : "")]);
  }
  if (d.observacion) campos.push(["Observaciones:", d.observacion]);
  for (const [et, val] of campos) {
    txt(et, M, y, B, 9.5);
    const fs = partir(String(val ?? ""), R, 9.5, W - 2 * M - 42 * MM);
    fs.forEach((f, i) => txt(f, M + 42 * MM, y - i * 4.6 * MM, R, 9.5));
    y -= Math.max(1, fs.length) * 4.6 * MM + 1.6 * MM;
  }
  y -= 4 * MM;

  // ---- documentos que se pagan ----
  const cx = [M, M + 78 * MM, M + 104 * MM, M + 132 * MM, W - M];
  txt("DOCUMENTO", cx[0], y, B, 8, GRIS); txt("FECHA", cx[1], y, B, 8, GRIS);
  der("VALOR", cx[2] + 22 * MM, y, B, 8, GRIS); der("PAGADO ANTES", cx[3] + 22 * MM, y, B, 8, GRIS); der("ESTE PAGO", cx[4], y, B, 8, GRIS);
  y -= 2.5 * MM;
  page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.6, color: TINTA });
  y -= 5 * MM;
  for (const l of lineas) {
    const nom = `${lista("tipo_cxp", l.tipo)} ${l.numero || ""}${l.fp ? " (" + l.fp + ")" : ""}`;
    const fn = partir(nom, R, 9, cx[1] - cx[0] - 3 * MM);
    fn.forEach((f, i) => txt(f, cx[0], y - i * 4.2 * MM, R, 9));
    txt(String(l.fecha || ""), cx[1], y, R, 9);
    der(cop(l.neto), cx[2] + 22 * MM, y, R, 9); der(cop(l.pagado_antes), cx[3] + 22 * MM, y, R, 9); der(cop(l.valor), cx[4], y, B, 9);
    y -= Math.max(1, fn.length) * 4.2 * MM;
    const det = partir(String(l.detalle || ""), R, 7.5, W - 2 * M - 10 * MM).slice(0, 2);
    det.forEach((f, i) => txt(f, cx[0] + 3 * MM, y - i * 3.4 * MM, R, 7.5, GRIS));
    y -= det.length * 3.4 * MM;
    if (l.corte) { txt(`Relación completa del corte N.º ${l.corte.numero} (${(l.corte.items || []).length} ítem(s)) en el anexo «Relación del corte», a continuación.`, cx[0] + 3 * MM, y, R, 7.5, VERDE); y -= 3.4 * MM; }
    // Anticipo de obra descontado de este corte (pedido de Luis 2026-12-05): explica por qué «Este pago» es menor que el valor
    if (Number(l.anticipo || 0) > 0) {
      txt("Menos el anticipo de obra ya girado, que se descuenta de este corte", cx[0] + 3 * MM, y, B, 7.5);
      der(cop(-l.anticipo), cx[4], y, B, 7.5);
      y -= 3.4 * MM;
      const saldoAnt = String(l.anticipo_detalle || "").match(/Anticipo pendiente.*$/)?.[0];
      if (saldoAnt) { txt(saldoAnt, cx[0] + 3 * MM, y, R, 7.5, GRIS); y -= 3.4 * MM; }
    }
    y -= 2.5 * MM;
  }
  page.drawLine({ start: { x: M, y: y + MM }, end: { x: W - M, y: y + MM }, thickness: 0.6, color: LINEA });
  y -= 4 * MM;
  const base = lineas.reduce((s, l) => s + Number(l.base || 0), 0), iva = lineas.reduce((s, l) => s + Number(l.iva || 0), 0);
  const inc = lineas.reduce((s, l) => s + Number(l.inc || 0), 0);
  const ret = lineas.reduce((s, l) => s + Number(l.retencion || 0), 0);
  const ant = lineas.reduce((s, l) => s + Number(l.anticipo || 0), 0);
  const tot = (et: string, val: string, bold = false) => { txt(et, cx[1], y, bold ? B : R, bold ? 9.5 : 9); der(val, cx[4], y, bold ? B : R, bold ? 9.5 : 9); y -= 5.2 * MM; };
  const unaCompleta = lineas.every((l) => Number(l.pagado_antes) === 0 &&
    (Number(l.valor) + Number(l.anticipo || 0) === Number(l.neto) || Number(l.valor) + Number(l.retencion || 0) + Number(l.anticipo || 0) === Number(l.neto)));
  const conceptos = [...new Set(lineas.filter((l) => Number(l.retencion || 0) > 0).map((l) => l.retencion_concepto).filter(Boolean))];
  const etRet = conceptos.length === 1 ? `Retención en la fuente (${conceptos[0]})` : "Retención en la fuente";
  if (unaCompleta) {
    tot(inc ? "Valor antes de impuestos" : "Valor antes de IVA", cop(base));
    if (iva) tot("IVA", cop(iva));
    if (inc) tot("Impuesto nacional al consumo", cop(inc));
  }
  if (ret) tot(etRet, cop(-ret));
  if (ant) tot("Descuento del anticipo de obra", cop(-ant));
  tot("NETO PAGADO", cop(total), true);
  y -= 3 * MM;
  txt(`Son: ${letras(total)} PESOS M/CTE.`, M, y, R, 9);
  y -= 8 * MM;

  // ---- firmas ----
  const el = d.elaboro || {};
  const bw = (W - 2 * M - 8 * MM) / 3, bh = 42 * MM;
  const ap = aparato(d.firma_user_agent);
  const app = texto("nombre_aplicativo");
  const ua = String(d.firma_user_agent || "");
  const navegador = /mozilla|applewebkit|android|iphone/i.test(ua);
  // Un CE emitido por una tarea (tesoreria.fn_emitir_ce_tarea) no trae navegador: se dice quién lo registró (corrige «aparato no identificado»)
  const medioForm = ua.startsWith("Tarea") ? texto("pdf_medio_tarea", { ua })
    : (ua && !navegador) ? texto("pdf_medio_admin", { ua })
    : texto("pdf_ce_medio_formulario", { app, aparato: ap ? ` desde ${ap}` : "" });
  const porBanco = ["transferencia", "consignacion", "pse"].includes(d.medio) || (d.medio === "pagado_por_tercero" && ["ahorros", "corriente"].includes(d.cuenta_pagador?.tipo));
  const aprobMedio = d.medio === "pagado_por_tercero" && d.cuenta_pagador ? `Pagó con su ${producto(d.cuenta_pagador)}` + (d.referencia ? ` (${d.referencia})` : "")
    : d.cuenta ? `Pago desde la ${producto(d.cuenta)}` : medioForm;
  const cajas: [string, string, string, string | null, string][] = [
    // Soporte subido en la pestaña «Soportes» por otra persona (encargado): ella elabora, el administrador aprueba (decisión 2026-12-02)
    d.soporte ? ["ELABORADO POR", d.soporte.nombre || "", doc(d.soporte), tsBogota(d.soporte.subido_en),
        texto("pdf_ce_medio_soportes", { app })]
      : ["ELABORADO POR", el.nombre || "", doc(el), tsBogota(d.creado_en), medioForm],
    ["APROBADO POR", el.nombre || "", doc(el), tsBogota(d.creado_en), aprobMedio],
    // Firma del beneficiario por WhatsApp (botón RECIBIDO), registrada en documentos.firma (decisión de Luis 2026-12-02)
    d.recibido ? ["RECIBIDO POR", d.beneficiario.nombre, doc(d.beneficiario), tsBogota(d.recibido.firmado_en),
        texto("pdf_ce_recibido_whatsapp", { telefono: String(d.recibido.telefono || "").replace(/^\+57(\d{3})(\d{3})(\d{4})$/, "+57 $1 $2 $3"), ref: String(d.recibido.mensaje ?? "") })]
    : ["RECIBIDO POR", d.beneficiario.nombre, doc(d.beneficiario), null,
      porBanco ? texto("pdf_ce_sin_firma_banco")
        : d.requiere_firma ? texto("pdf_ce_firma_pendiente")
        : texto("pdf_ce_sin_firma_tarjeta")],
  ];
  cajas.forEach(([cab, nom, dc, cuando, mf], i) => {
    const bx = M + i * (bw + 4 * MM);
    page.drawRectangle({ x: bx, y: y - bh, width: bw, height: bh, borderColor: LINEA, borderWidth: 0.8 });
    txt(cab, bx + 3 * MM, y - 5 * MM, B, 7.5, GRIS);
    let yy = y - 10.5 * MM;
    if (cuando) {
      const sello = "FIRMADO ELECTRÓNICAMENTE";
      const sw = B.widthOfTextAtSize(sello, 7) + 4 * MM;
      page.drawRectangle({ x: bx + 3 * MM, y: yy - 1.6 * MM, width: sw, height: 5 * MM, color: VERDE });
      txt(sello, bx + 5 * MM, yy, B, 7, BLANCO);
      yy -= 6 * MM;
      for (const f of partir(nom, B, 9, bw - 6 * MM)) { txt(f, bx + 3 * MM, yy, B, 9, VERDE); yy -= 4 * MM; }
    } else {
      for (const f of partir(nom, B, 9, bw - 6 * MM)) { txt(f, bx + 3 * MM, yy, B, 9); yy -= 4 * MM; }
    }
    yy -= 0.5 * MM;
    if (dc) { txt(dc, bx + 3 * MM, yy, R, 7.5); yy -= 3.6 * MM; }
    if (cuando) { for (const f of partir(`Fecha y hora: ${cuando} (hora Colombia)`, R, 7.5, bw - 6 * MM)) { txt(f, bx + 3 * MM, yy, R, 7.5); yy -= 3.4 * MM; } }
    for (const f of partir(`Medio: ${mf}`, R, 7.5, bw - 6 * MM)) { txt(f, bx + 3 * MM, yy, R, 7.5); yy -= 3.4 * MM; }
  });
  y -= bh + 6 * MM;
  const pie = texto("pdf_ce_pie");
  for (const f of partir(pie, R, 7.5, W - 2 * M)) { txt(f, M, y, R, 7.5, GRIS); y -= 3.6 * MM; }
  if (d.estado === "anulado") {
    const t = "ANULADO", size = 110, w = B.widthOfTextAtSize(t, size);
    const a = 35 * Math.PI / 180;
    page.drawText(t, { x: W / 2 - (w / 2) * Math.cos(a), y: H / 2 - (w / 2) * Math.sin(a), size, font: B, color: rgb(0.75, 0.1, 0.1), opacity: 0.25, rotate: degrees(35) });
    txt(`ANULADO el ${tsBogota(d.anulado_en)} (hora Colombia).`, M, M + 8 * MM, B, 9, ROJO);
    partir(`Motivo: ${d.motivo_anulacion || ""}`, R, 9, W - 2 * M).forEach((f, i) => txt(f, M, M + 3.5 * MM - i * 4.2 * MM, R, 9, ROJO));
  }
  const conCorte = lineas.filter((l) => l.corte);
  if (conCorte.length) anexoCortes(pdf, d, conCorte, R, B);
  return await pdf.save();
}

// Anexo «Relación del corte» (Luis 2026-12-05, opción 1): ítem por ítem, aunque ocupe varias páginas,
// con la liquidación hasta el neto pagado. Va después de la hoja del comprobante (las firmas no se mueven).
function anexoCortes(pdf: PDFDocument, d: J, lineas: J[], R: PDFFont, B: PDFFont) {
  const W = 612, H = 792, M = 18 * MM;
  let page: PDFPage;
  let y = H - M;
  const txt = (s: string, x: number, yy: number, f: PDFFont, size: number, color = TINTA) => page.drawText(s, { x, y: yy, font: f, size, color });
  const der = (s: string, x: number, yy: number, f: PDFFont, size: number, color = TINTA) => page.drawText(s, { x: x - f.widthOfTextAtSize(s, size), y: yy, font: f, size, color });
  const cant = (n: number | string) => { const v = Number(n || 0); return Number.isInteger(v) ? puntos(v) : v.toLocaleString("es-CO", { maximumFractionDigits: 3 }); };
  const pct = (n: number | string) => Number(n || 0).toLocaleString("es-CO", { maximumFractionDigits: 2 });
  const nueva = () => {
    page = pdf.addPage([W, H]); y = H - M;
    if (d.estado === "anulado") {
      const t = "ANULADO", size = 110, w = B.widthOfTextAtSize(t, size), a = 35 * Math.PI / 180;
      page.drawText(t, { x: W / 2 - (w / 2) * Math.cos(a), y: H / 2 - (w / 2) * Math.sin(a), size, font: B, color: rgb(0.75, 0.1, 0.1), opacity: 0.25, rotate: degrees(35) });
    }
    txt("RELACIÓN DEL CORTE", M, y, B, 13);
    der(`Anexo del ${d.codigo}`, W - M, y, B, 11);
    y -= 5 * MM;
    txt(`${d.titular.nombre} · pagado a ${d.beneficiario.nombre} (${doc(d.beneficiario)})`, M, y, R, 8.5, GRIS);
    y -= 3 * MM;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 1, color: TINTA });
    y -= 7 * MM;
  };
  const cx = { item: M, desc: M + 12 * MM, und: M + 96 * MM, cant: M + 106 * MM, vu: M + 140 * MM, val: W - M };
  const enc = () => {
    page.drawRectangle({ x: M, y: y - 2 * MM, width: W - 2 * M, height: 7 * MM, color: VERDE });
    const yy = y + 0.3 * MM;
    txt("ÍTEM", cx.item + 1.5 * MM, yy, B, 7.5, BLANCO); txt("DESCRIPCIÓN", cx.desc, yy, B, 7.5, BLANCO); txt("UND", cx.und, yy, B, 7.5, BLANCO);
    der("CANTIDAD", cx.cant + 18 * MM, yy, B, 7.5, BLANCO); der("V. UNITARIO", cx.vu + 10 * MM, yy, B, 7.5, BLANCO); der("VALOR", cx.val - 1.5 * MM, yy, B, 7.5, BLANCO);
    y -= 8 * MM;
  };
  nueva();
  for (const l of lineas) {
    const c = l.corte, t = c.tot || {};
    if (y < 70 * MM) nueva();
    const campos: [string, string][] = [
      ["Contrato:", `${c.contrato} · ${c.objeto || ""}`],
      ["Corte:", `N.º ${c.numero}${c.version > 1 ? ` (versión ${c.version})` : ""} · cuenta de cobro ${l.numero}`],
      ["Período:", c.anterior ? `del ${fechaLarga(c.anterior)} (corte anterior) al ${fechaLarga(c.fecha)}` : `hasta el ${fechaLarga(c.fecha)} (primer corte)`],
    ];
    if (c.acepto) campos.push(["Aceptado por:", `${d.beneficiario.nombre}, botón ACEPTO por WhatsApp el ${tsBogota(c.acepto)} (hora Colombia)`]);
    for (const [et, val] of campos) {
      txt(et, M, y, B, 9);
      const fs = partir(val, R, 9, W - 2 * M - 30 * MM);
      fs.forEach((f, i) => txt(f, M + 30 * MM, y - i * 4.3 * MM, R, 9));
      y -= fs.length * 4.3 * MM + 1.2 * MM;
    }
    y -= 3 * MM;
    enc();
    (c.items || []).forEach((it: J, n: number) => {
      const ds = partir(String(it.descripcion || ""), R, 8.5, cx.und - cx.desc - 3 * MM);
      const h = ds.length * 3.9 * MM + 2 * MM;
      if (y - h < 25 * MM) { nueva(); enc(); }
      if (n % 2 === 1) page.drawRectangle({ x: M, y: y - h + 3.2 * MM, width: W - 2 * M, height: h, color: rgb(0.95, 0.97, 0.96) });
      txt(String(it.item ?? ""), cx.item + 1.5 * MM, y, R, 8.5);
      ds.forEach((f, i) => txt(f, cx.desc, y - i * 3.9 * MM, R, 8.5));
      txt(String(it.unidad || ""), cx.und, y, R, 8.5);
      der(cant(it.cantidad), cx.cant + 18 * MM, y, R, 8.5);
      der(cop(it.vu), cx.vu + 10 * MM, y, R, 8.5);
      der(cop(it.valor), cx.val - 1.5 * MM, y, B, 8.5);
      y -= h;
    });
    page.drawLine({ start: { x: M, y: y + 2 * MM }, end: { x: W - M, y: y + 2 * MM }, thickness: 0.6, color: TINTA });
    y -= 4 * MM;
    if (y < 60 * MM) nueva();
    const tot = (et: string, val: string, bold = false) => { txt(et, cx.und - 40 * MM, y, bold ? B : R, bold ? 9.5 : 9); der(val, cx.val - 1.5 * MM, y, bold ? B : R, bold ? 9.5 : 9); y -= 5 * MM; };
    if (t.forma_precio === "aiu") {
      tot("Costo directo", cop(t.directo));
      tot("Administración, imprevistos y utilidad", cop(Number(t.administracion) + Number(t.imprevistos) + Number(t.utilidad)));
      tot("IVA sobre la utilidad", cop(t.iva));
    } else if (t.forma_precio === "mas_iva") { tot("Valor antes de IVA", cop(t.subtotal)); tot("IVA", cop(t.iva)); }
    tot("Valor del corte", cop(t.total ?? l.neto));
    if (Number(t.garantia || 0)) tot(`Retención de garantía (${pct(c.pct_garantia)} %)`, cop(-t.garantia));
    if (Number(l.retencion || 0)) tot(`Retención en la fuente${l.retencion_concepto ? ` (${l.retencion_concepto})` : ""}`, cop(-l.retencion));
    if (Number(l.anticipo || 0)) tot("Descuento del anticipo de obra", cop(-l.anticipo));
    if (Number(l.pagado_antes || 0)) tot("Pagado antes", cop(-l.pagado_antes));
    tot(`Pagado con el ${d.codigo}`, cop(l.valor), true);
    y -= 2 * MM;
    const acum = `Acumulado del contrato con este corte: ${cop(c.acumulado)} de ${cop(c.valor_contrato)}` +
      (Number(c.valor_contrato) > 0 ? ` (${pct(100 * Number(c.acumulado) / Number(c.valor_contrato))} %)` : "") + ".";
    for (const f of partir(acum, R, 8, W - 2 * M)) { txt(f, M, y, R, 8, GRIS); y -= 3.6 * MM; }
    y -= 6 * MM;
  }
  // Numeración propia del anexo: después pueden venir los soportes del pago (unirSoportes)
  const anexo = pdf.getPages().slice(1), n0 = anexo.length;
  anexo.forEach((p, i) => { const t = `${d.codigo} · relación del corte, hoja ${i + 1} de ${n0}`;
    p.drawText(t, { x: W - M - R.widthOfTextAtSize(t, 7), y: 8 * MM, size: 7, font: R, color: GRIS }); });
}
