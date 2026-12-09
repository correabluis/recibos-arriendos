// PDF de la conciliación bancaria de un mes (v2: enlaces a cada documento y al extracto, 0151). Solo código: datos y textos llegan en el JSON de
// privado.fn_conciliacion_pdf_datos (textos pdf_cb_* de maestros.parametro_texto, meses de captura.mes_nombre).
import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage, PDFString } from "npm:pdf-lib@1.17.1";

const MM = 72 / 25.4;
const VERDE = rgb(0x1f / 255, 0x6b / 255, 0x4f / 255);
const GRIS = rgb(0x66 / 255, 0x70 / 255, 0x6c / 255);
const LINEA = rgb(0xc9 / 255, 0xcf / 255, 0xcc / 255);
const TINTA = rgb(0x1d / 255, 0x23 / 255, 0x21 / 255);
const ROJO = rgb(0xb3 / 255, 0x26 / 255, 0x1e / 255);
const NARANJA = rgb(0xb2 / 255, 0x6a / 255, 0);
const FONDO = rgb(0xf3 / 255, 0xf6 / 255, 0xf4 / 255);
const AZUL = rgb(0x1a / 255, 0x56 / 255, 0xa8 / 255);

// deno-lint-ignore no-explicit-any
type J = any;

// Helvetica estándar solo dibuja WinAnsi: se cambian los signos que no tiene.
const EXTRA = new Set([..."€…•–—‘’“”™ŠšŒœŽžŸ"]);
const limpio = (s: unknown) => String(s ?? "").replace(/[−‒]/g, "-").replace(/\s+/g, " ")
  .split("").map((c) => (c.charCodeAt(0) <= 0xff && c.charCodeAt(0) >= 0x20) || EXTRA.has(c) ? c : "?").join("");
const puntos = (n: number | string) => Math.round(Number(n || 0)).toLocaleString("en-US").replace(/,/g, ".");
const cop = (n: number | string) => { const v = Math.round(Number(n || 0)); return (v < 0 ? "-" : "") + puntos(Math.abs(v)) + " COP"; };
const plantilla = (t: string, v: Record<string, string>) => String(t ?? "").replace(/\{(\w+)\}/g, (_m, k) => v[k] ?? "");

function bogota(s: string) {
  const t = new Date(new Date(s).getTime() - 5 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  const h = t.getUTCHours(), h12 = h % 12 || 12;
  return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate(), txt: `${t.getUTCFullYear()}-${p(t.getUTCMonth() + 1)}-${p(t.getUTCDate())} ${h12}:${p(t.getUTCMinutes())} ${h < 12 ? "a. m." : "p. m."}` };
}
const fecha = (s: string) => { const [y, m, d] = String(s).slice(0, 10).split("-"); return `${d}/${m}/${y}`; };

function partir(texto: string, font: PDFFont, size: number, ancho: number): string[] {
  const out: string[] = [];
  for (const parr of limpio(texto).split("\n")) {
    let linea = "";
    for (const pal of parr.split(" ").filter(Boolean)) {
      const prueba = linea ? linea + " " + pal : pal;
      if (font.widthOfTextAtSize(prueba, size) <= ancho || !linea) linea = prueba;
      else { out.push(linea); linea = pal; }
    }
    out.push(linea);
  }
  return out;
}
function docId(e: J): string {
  if (!e?.num_doc) return "";
  let n = /^\d+$/.test(String(e.num_doc)) ? puntos(e.num_doc) : String(e.num_doc);
  if (e.tipo_doc === "NIT" && e.dv !== null && e.dv !== undefined) n += `-${e.dv}`;
  return `${e.tipo_doc || ""} ${n}`.trim();
}

export async function generarPdfConciliacion(d: J, logo?: { bytes: Uint8Array; mime: string } | null): Promise<Uint8Array> {
  const T = d.textos || {};
  const x = d.extracto, cu = d.cuenta, emp = d.empresa;
  const mesTxt = `${String(x.mes_nombre || "").replace(/^./, (c: string) => c.toUpperCase())} ${x.anio}`;
  const pdf = await PDFDocument.create();
  pdf.setTitle(limpio(`${T.pdf_cb_titulo || "Conciliación"} ${cu.nombre} ${mesTxt}`));
  pdf.setAuthor(limpio(emp.nombre));
  pdf.setProducer(limpio(T.nombre_aplicativo || ""));
  const R = await pdf.embedFont(StandardFonts.Helvetica);
  const B = await pdf.embedFont(StandardFonts.HelveticaBold);
  const W = 612, H = 792, M = 16 * MM, PIE = 22 * MM;
  let page: PDFPage = pdf.addPage([W, H]);
  let y = H - M;
  const txt = (s: string, x0: number, y0: number, f: PDFFont, size: number, color = TINTA) => page.drawText(limpio(s), { x: x0, y: y0, font: f, size, color });
  const der = (s: string, x1: number, y0: number, f: PDFFont, size: number, color = TINTA) => { const t = limpio(s); page.drawText(t, { x: x1 - f.widthOfTextAtSize(t, size), y: y0, font: f, size, color }); };
  const linea = (y0: number, grosor = 0.6, color = LINEA) => page.drawLine({ start: { x: M, y: y0 }, end: { x: W - M, y: y0 }, thickness: grosor, color });
  // Enlace (anotación URI) sobre un rectángulo de la página actual
  const enlace = (x1: number, y1: number, w: number, h: number, url: string) => {
    const a = pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "Link", Rect: [x1, y1, x1 + w, y1 + h], Border: [0, 0, 0],
      A: { Type: "Action", S: "URI", URI: PDFString.of(url) } }));
    page.node.addAnnot(a);
  };
  // Texto azul con enlace; alineado a la derecha si der = true
  const txtLink = (s: string, x1: number, y0: number, f: PDFFont, size: number, url: string, aDer = false) => {
    const t = limpio(s), w = f.widthOfTextAtSize(t, size), xi = aDer ? x1 - w : x1;
    page.drawText(t, { x: xi, y: y0, font: f, size, color: AZUL });
    page.drawLine({ start: { x: xi, y: y0 - 1 }, end: { x: xi + w, y: y0 - 1 }, thickness: 0.4, color: AZUL });
    enlace(xi, y0 - 2, w, size + 2, url);
  };

  // ---- encabezado ----
  let x0 = M;
  if (logo) {
    try {
      const img = logo.mime.includes("png") ? await pdf.embedPng(logo.bytes) : await pdf.embedJpg(logo.bytes);
      const h = 18 * MM, w = h * img.width / img.height;
      page.drawImage(img, { x: M, y: y - h, width: w, height: h });
      x0 = M + w + 5 * MM;
    } catch { /* sin logo */ }
  }
  txt(emp.nombre, x0, y - 6 * MM, B, 13);
  txt(docId(emp), x0, y - 11 * MM, R, 8.5, GRIS);
  der(T.pdf_cb_titulo || "", W - M, y - 6 * MM, B, 13, VERDE);
  der(mesTxt + (d.pdf.version > 1 ? ` · versión ${d.pdf.version}` : ""), W - M, y - 11 * MM, R, 9, GRIS);
  if (x.url) txtLink(T.pdf_cb_ver_extracto || "Extracto", W - M, y - 15.5 * MM, R, 8.5, x.url, true);
  y -= logo ? 22 * MM : (x.url ? 19 * MM : 15 * MM);
  linea(y, 1.2, TINTA);
  y -= 7 * MM;

  // ---- cuenta ----
  const campos: [string, string][] = [
    ["Cuenta:", `${cu.nombre} · ${cu.titular}`],
    ["Periodo del extracto:", `${fecha(x.desde)} al ${fecha(x.hasta)}`],
  ];
  for (const [et, val] of campos) {
    txt(et, M, y, B, 9.5);
    partir(val, R, 9.5, W - 2 * M - 42 * MM).forEach((f, i) => txt(f, M + 42 * MM, y - i * 4.4 * MM, R, 9.5));
    y -= 5.4 * MM;
  }
  if (d.pdf.motivo === "actualizacion") {
    y -= 1 * MM;
    for (const f of partir(plantilla(T.pdf_cb_actualizacion, { n: String(d.pdf.version), fecha: d.pdf.creado_en ? bogota(d.pdf.creado_en).txt : "" }), R, 8.5, W - 2 * M)) {
      txt(f, M, y, R, 8.5, NARANJA); y -= 4 * MM;
    }
  } else if (d.pdf.version > 1 && x.reabierto_en) {
    y -= 1 * MM;
    for (const f of partir(plantilla(T.pdf_cb_reapertura, { n: String(d.pdf.version), fecha: bogota(x.reabierto_en).txt, motivo: x.motivo_reapertura || "" }), R, 8.5, W - 2 * M)) {
      txt(f, M, y, R, 8.5, NARANJA); y -= 4 * MM;
    }
  }
  y -= 3 * MM;

  // ---- resumen: saldo anterior + entradas - salidas = saldo final ----
  const movs: J[] = d.movimientos || [];
  const ent = movs.filter((m) => Number(m.valor) > 0).reduce((s, m) => s + Number(m.valor), 0);
  const sal = movs.filter((m) => Number(m.valor) < 0).reduce((s, m) => s - Number(m.valor), 0);
  const calc = Number(x.saldo_anterior || 0) + ent - sal;
  const dif = Math.round(Number(x.saldo_final || 0) - calc);
  const filas: [string, string, boolean?][] = [
    ["Saldo anterior según extracto", cop(x.saldo_anterior)],
    [`Más: entradas del mes (${movs.filter((m) => Number(m.valor) > 0).length})`, cop(ent)],
    [`Menos: salidas del mes (${movs.filter((m) => Number(m.valor) < 0).length})`, cop(-sal)],
    ["Saldo final calculado", cop(calc), true],
    ["Saldo final según extracto", cop(x.saldo_final), true],
    ["Diferencia", dif === 0 ? "0 COP · cuadra" : cop(dif), true],
  ];
  const altoCaja = filas.length * 5.2 * MM + 4 * MM;
  page.drawRectangle({ x: M, y: y - altoCaja + 4 * MM, width: W - 2 * M, height: altoCaja, color: FONDO });
  for (const [et, val, neg] of filas) {
    txt(et, M + 4 * MM, y, neg ? B : R, 9.5);
    der(val, W - M - 4 * MM, y, neg ? B : R, 9.5, et === "Diferencia" && dif !== 0 ? ROJO : TINTA);
    y -= 5.2 * MM;
  }
  y -= 4 * MM;

  // ---- cómo quedó conciliado ----
  const cuenta = (t: string) => movs.filter((m) => (m.documentos || []).some((p: J) => p.tipo === t)).length;
  const res: string[] = [
    `${movs.length} movimiento(s) del extracto, todos conciliados al cerrar.`,
    `Con comprobante (CE, CI, HE, HI): ${cuenta("comprobante")} · Traslados entre cuentas: ${cuenta("traslado")} · Notas bancarias: ${cuenta("nota_bancaria")} · Explicados sin soporte: ${cuenta("explicado_sin_soporte")}.`,
  ];
  for (const n of d.notas || []) res.push(`${n.clase}: ${n.n} movimiento(s), ${cop(n.valor)}.`);
  for (const r of res) for (const f of partir(r, R, 9, W - 2 * M)) { txt(f, M, y, R, 9); y -= 4.4 * MM; }
  y -= 4 * MM;

  // ---- tablas con salto de página ----
  const nuevaPagina = () => { page = pdf.addPage([W, H]); y = H - M; der(`${cu.nombre} · ${mesTxt}`, W - M, y, R, 8, GRIS); y -= 8 * MM; };
  const espacio = (alto: number) => { if (y - alto < M + PIE) nuevaPagina(); };
  const titulo = (s: string) => { espacio(14 * MM); txt(s, M, y, B, 10.5, VERDE); y -= 3 * MM; linea(y, 0.8, TINTA); y -= 4.6 * MM; };

  // Detalle de movimientos
  titulo("MOVIMIENTOS DEL EXTRACTO Y CON QUÉ SE CONCILIARON");
  const c = [M, M + 18 * MM, M + 92 * MM, M + 122 * MM];
  const cab = () => { txt("FECHA", c[0], y, B, 7.5, GRIS); txt("DESCRIPCIÓN DEL BANCO", c[1], y, B, 7.5, GRIS); der("VALOR", c[2] + 26 * MM, y, B, 7.5, GRIS); txt("CONCILIADO CON", c[3], y, B, 7.5, GRIS); y -= 4.4 * MM; };
  cab();
  if (!movs.length) { txt("El extracto no tiene movimientos en el mes.", M, y, R, 9, GRIS); y -= 5 * MM; }
  for (const m of movs) {
    const desc = partir(m.descripcion || "", R, 8.5, c[2] - c[1] - 2 * MM);
    // Cada documento con su enlace (PDF del comprobante en Drive); si ninguno tiene, enlace al extracto
    const docs: { t: string; url?: string }[] = (m.documentos || []).map((p: J) => ({ t: p.texto + (p.automatica ? " (automática)" : ""), url: p.url || undefined }));
    if (!docs.some((q) => q.url) && x.url) docs.push({ t: T.pdf_cb_en_extracto || "extracto", url: x.url });
    const dl = docs.flatMap((q) => partir(q.t, R, 8.5, W - M - c[3]).map((t) => ({ t, url: q.url })));
    const n = Math.max(desc.length, dl.length, 1);
    if (y - n * 3.9 * MM < M + PIE) { nuevaPagina(); cab(); }
    txt(fecha(m.fecha), c[0], y, R, 8.5);
    desc.forEach((f, i) => txt(f, c[1], y - i * 3.9 * MM, R, 8.5));
    der(cop(m.valor), c[2] + 26 * MM, y, B, 8.5, Number(m.valor) < 0 ? ROJO : VERDE);
    dl.forEach((f, i) => f.url ? txtLink(f.t, c[3], y - i * 3.9 * MM, R, 8.5, f.url) : txt(f.t, c[3], y - i * 3.9 * MM, R, 8.5));
    y -= (n - 1) * 3.9 * MM + 1.6 * MM;
    page.drawLine({ start: { x: M, y }, end: { x: W - M, y }, thickness: 0.3, color: LINEA });
    y -= 3.6 * MM;
  }
  if (movs.length && T.pdf_cb_nota_links) {
    for (const f of partir(T.pdf_cb_nota_links, R, 7.5, W - 2 * M)) { espacio(4 * MM); txt(f, M, y, R, 7.5, GRIS); y -= 3.4 * MM; }
  }
  y -= 4 * MM;

  // Documentos en tránsito
  titulo("DOCUMENTOS EN LIBROS QUE EL EXTRACTO NO MUESTRA (EN TRÁNSITO)");
  const tr: J[] = d.transito || [];
  for (const f of partir(tr.length ? T.pdf_cb_transito : T.pdf_cb_sin_transito, R, 8.5, W - 2 * M)) { espacio(5 * MM); txt(f, M, y, R, 8.5, GRIS); y -= 3.9 * MM; }
  y -= 2 * MM;
  for (const t of tr) {
    espacio(5 * MM);
    txt(fecha(t.fecha), M, y, R, 8.5);
    txt(`${t.documento}${t.tercero ? " · " + t.tercero : ""}`.slice(0, 90), M + 18 * MM, y, R, 8.5);
    der(Number(t.entrada) ? cop(t.entrada) : cop(-Number(t.salida)), W - M, y, B, 8.5, Number(t.entrada) ? VERDE : ROJO);
    y -= 4.4 * MM;
  }

  // ---- pie en cada página ----
  const cierre = plantilla(T.pdf_cb_cierre, { app: T.nombre_aplicativo || "", usuario: x.conciliado_por || "el usuario", fecha: x.conciliado_en ? bogota(x.conciliado_en).txt : "" });
  const pies = [...partir(cierre, R, 7.5, W - 2 * M), ...partir(T.pdf_cb_pie, R, 7.5, W - 2 * M)];
  const paginas = pdf.getPages();
  paginas.forEach((p, i) => {
    page = p;
    let yp = M + PIE - 6 * MM;
    p.drawLine({ start: { x: M, y: yp + 4 * MM }, end: { x: W - M, y: yp + 4 * MM }, thickness: 0.5, color: LINEA });
    for (const f of pies) { txt(f, M, yp, R, 7.5, GRIS); yp -= 3.4 * MM; }
    der(`Página ${i + 1} de ${paginas.length}`, W - M, M - 4 * MM, R, 7.5, GRIS);
  });
  return await pdf.save();
}
