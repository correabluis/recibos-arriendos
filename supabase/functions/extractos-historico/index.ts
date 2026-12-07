// Cargue histórico de extractos guardados en Drive (Luis, 2026-12-04). Se lanza con boleto (privado.fn_lanzar_edge).
// modo «leer»: guarda el texto de las dos primeras páginas de cada PDF de captura.extracto_drive (para clasificar con SQL).
// modo «cargar_bancolombia»: cuentas Bancolombia (tesoreria.fn_cargar_extracto valida saldos y empalme).
// modo «cargar_tarjeta»: tarjetas de crédito Davivienda, compra por compra (tesoreria.extracto_tarjeta*).
// modo «renombrar»: pone «AAAAMM CÓDIGO.pdf» a todo extracto cargado (cuentas y créditos) que no lo tenga; las tarjetas
//   (2026-12-05) llevan además el plástico de ese mes: «AAAAMM CÓDIGO ÚLTIMOS4.pdf» (tesoreria.extracto_tarjeta.ultimos4).
// modo «leer_completo» (ruta): guarda el texto de todas las páginas, renglón por renglón, de los PDF de esa carpeta.
// modo «probar_tarjeta» (drive_id): lee un extracto de tarjeta y devuelve lo leído, sin guardar.
// Lo cargado se renombra si el nombre no tiene la codificación.
import postgres from "npm:postgres@3.4.4";
import * as mupdf from "npm:mupdf@1.26.4";
import { leerBancolombia, renglones, type Linea } from "./bancolombia.ts";
import { guardarTarjeta, textos } from "./tarjeta.ts";
import { leerDavivienda } from "./davivienda.ts";
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const DRIVE = "https://www.googleapis.com/drive/v3/files";
async function token(): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "", refresh_token: s.decrypted_secret, grant_type: "refresh_token" }) });
  const t = await r.json(); if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`); return t.access_token;
}
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
async function bajar(tk: string, id: string): Promise<Uint8Array> {
  const r = await fetch(`${DRIVE}/${id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${tk}` } });
  if (!r.ok) throw new Error(`Drive ${r.status}`); return new Uint8Array(await r.arrayBuffer());
}
async function claves(): Promise<string[]> {
  const docs = await sql`select distinct t.num_doc, t.dv from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id where t.num_doc is not null`;
  return [...new Set(docs.flatMap((d) => [d.num_doc, d.dv != null ? `${d.num_doc}${d.dv}` : null, String(d.num_doc).slice(-4)]).filter(Boolean))] as string[];
}
function abrir(pdf: Uint8Array, cl: string[]): mupdf.PDFDocument {
  const doc = mupdf.Document.openDocument(pdf, "application/pdf") as mupdf.PDFDocument;
  if (doc.needsPassword() && !cl.some((c) => doc.authenticatePassword(c) > 0)) { doc.destroy(); throw new Error("No abrió con los documentos de los titulares"); }
  return doc;
}
type Arch = { drive_id: string; nombre: string; carpeta_id: string };
const per = (p: unknown) => String(p instanceof Date ? p.toISOString() : p).slice(0, 10);
async function renombrar(tk: string, f: { drive_id: string; nombre: string; carpeta_id: string }, nuevo: string): Promise<string> {
  if (f.nombre === nuevo) return "";
  const q = encodeURIComponent(`'${f.carpeta_id}' in parents and name = '${esc(nuevo)}' and trashed = false`);
  const ya = (await (await fetch(`${DRIVE}?q=${q}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: { Authorization: `Bearer ${tk}` } })).json()).files?.[0]?.id;
  if (ya) return ` Ya hay otro archivo llamado ${nuevo} en la carpeta.`;
  const pr = await fetch(`${DRIVE}/${f.drive_id}?supportsAllDrives=true`, { method: "PATCH", headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: nuevo }) });
  if (!pr.ok) return ` No se pudo renombrar (Drive ${pr.status}).`;
  await sql`update captura.extracto_drive set nombre_original = coalesce(nombre_original, nombre), nombre = ${nuevo} where drive_id = ${f.drive_id}`;
  return ` Renombrado a ${nuevo}.`;
}
async function leer(tk: string) {
  const cl = await claves();
  const pend = await sql`select drive_id from captura.extracto_drive where leido_en is null and mime = 'application/pdf' order by coalesce(tamano, 0) limit 20`;
  const inicio = Date.now(); let leidos = 0, errores = 0;
  for (const f of pend) {
    if (Date.now() - inicio > 110000) break;
    let doc: mupdf.PDFDocument | null = null;
    try {
      doc = abrir(await bajar(tk, f.drive_id), cl);
      const n = doc.countPages(); let texto = "";
      for (let i = 0; i < Math.min(n, 2); i++) { const pg = doc.loadPage(i); const st = pg.toStructuredText("preserve-whitespace"); texto += st.asText() + "\n"; st.destroy(); pg.destroy(); }
      await sql`update captura.extracto_drive set texto = ${texto.slice(0, 12000)}, paginas = ${n}, leido_en = now(), error = null where drive_id = ${f.drive_id}`; leidos++;
    } catch (e) { errores++; await sql`update captura.extracto_drive set leido_en = now(), error = ${String((e as Error)?.message || e).slice(0, 300)} where drive_id = ${f.drive_id}`; }
    finally { try { doc?.destroy(); } catch { /* */ } }
  }
  const [{ n }] = await sql`select count(*)::int n from captura.extracto_drive where leido_en is null and mime = 'application/pdf'`;
  return { leidos, errores, quedan: n };
}
async function cargar(tk: string, tipos: string[]) {
  const cl = await claves();
  const pend = await sql`select d.drive_id, d.nombre, d.carpeta_id, d.periodo, c.id cuenta_id, c.codigo, c.tipo from captura.extracto_drive d join maestros.cuenta c on c.id = d.cuenta_id
    where d.estado_carga = 'por_cargar' and c.tipo = any(${tipos}) order by c.codigo, d.periodo limit 15`;
  const inicio = Date.now(); const res: Record<string, number> = {};
  for (const f of pend) {
    if (Date.now() - inicio > 110000) break;
    let doc: mupdf.PDFDocument | null = null;
    try {
      doc = abrir(await bajar(tk, f.drive_id), cl);
      const periodo = per(f.periodo); let estado = "", motivo = "", sufijo = "";
      if (f.tipo === "tarjeta_credito") {
        const r = await guardarTarjeta(sql, f.cuenta_id, periodo, f.drive_id, doc);
        estado = r.estado; sufijo = ` ${r.ex.ultimos4}`;
        motivo = r.estado === "cargado" ? `${r.movimientos} compras (el cuadre contra el extracto lo calcula tesoreria.v_extracto_tarjeta_cuadre).` : "";
      } else {
        const paginas: string[][] = [];
        for (let i = 0; i < doc.countPages(); i++) {
          const pg = doc.loadPage(i); const st = pg.toStructuredText("preserve-whitespace"); const j = JSON.parse(st.asJSON()); st.destroy(); pg.destroy();
          // deno-lint-ignore no-explicit-any
          paginas.push(renglones(j.blocks.flatMap((b: any) => (b.lines ?? []).map((l: any) => ({ x: l.x, y: l.y, text: l.text }))) as Linea[]));
        }
        const ext = leerBancolombia(paginas);
        if (ext.hasta.slice(0, 7) !== periodo.slice(0, 7)) throw new Error(`El periodo del PDF (${ext.hasta}) no es ${periodo.slice(0, 7)}`);
        const [{ r }] = await sql`select tesoreria.fn_cargar_extracto(${sql.json({ cuenta_id: f.cuenta_id, periodo, ...ext, drive_id: f.drive_id })}) as r`;
        estado = r.estado;
        motivo = r.estado === "cargado" ? `${r.movimientos} movimientos; ${r.con_comprobante} con comprobante, ${r.notas_bancarias} notas bancarias, ${r.pendientes} pendientes.` : "";
      }
      motivo += await renombrar(tk, f as unknown as Arch, `${periodo.slice(0, 4)}${periodo.slice(5, 7)} ${f.codigo}${sufijo}.pdf`);
      await sql`update captura.extracto_drive set estado_carga = ${estado}, motivo_carga = ${motivo} where drive_id = ${f.drive_id}`;
      res[estado] = (res[estado] ?? 0) + 1;
    } catch (e) {
      res.error = (res.error ?? 0) + 1;
      await sql`update captura.extracto_drive set estado_carga = 'error', motivo_carga = ${String((e as Error)?.message || e).slice(0, 300)} where drive_id = ${f.drive_id}`;
    } finally { try { doc?.destroy(); } catch { /* */ } }
  }
  const [{ n }] = await sql`select count(*)::int n from captura.extracto_drive d join maestros.cuenta c on c.id = d.cuenta_id where d.estado_carga = 'por_cargar' and c.tipo = any(${tipos})`;
  return { ...res, quedan: n };
}
async function leerCompleto(tk: string, ruta: string) {
  const cl = await claves();
  const pend = await sql`select drive_id from captura.extracto_drive where ruta = ${ruta} and mime = 'application/pdf' and coalesce(paginas, 0) > 0 and not texto like '%' || chr(12) || '%' order by nombre limit 12`;
  let leidos = 0;
  for (const f of pend) {
    const doc = abrir(await bajar(tk, f.drive_id), cl);
    try {
      const pags: string[] = [];
      for (let i = 0; i < doc.countPages(); i++) {
        const pg = doc.loadPage(i); const st = pg.toStructuredText("preserve-whitespace"); const j = JSON.parse(st.asJSON()); st.destroy(); pg.destroy();
        // deno-lint-ignore no-explicit-any
        pags.push(renglones(j.blocks.flatMap((b: any) => (b.lines ?? []).map((l: any) => ({ x: l.x, y: l.y, text: l.text }))) as Linea[]).join("\n"));
      }
      await sql`update captura.extracto_drive set texto = ${pags.join("\n\f\n").slice(0, 150000)} where drive_id = ${f.drive_id}`; leidos++;
    } finally { doc.destroy(); }
  }
  return { leidos };
}
async function renombrarCargados(tk: string) {
  // Tarjetas: el plástico de ese mes sale del extracto cargado (tesoreria.extracto_tarjeta.ultimos4)
  const pend = await sql`select * from (select d.drive_id, d.nombre, d.carpeta_id, to_char(d.periodo, 'YYYYMM') || ' ' || coalesce(o.codigo, c.codigo)
        || coalesce(case when c.tipo = 'tarjeta_credito' then ' ' || (select x.ultimos4 from tesoreria.extracto_tarjeta x where x.drive_id = d.drive_id and x.cuenta_id = c.id and x.ultimos4 is not null limit 1) end, '') || '.pdf' nuevo
      from captura.extracto_drive d left join maestros.obligacion_financiera o on o.id = d.obligacion_id left join maestros.cuenta c on c.id = d.cuenta_id
      where d.estado_carga = 'cargado' and d.periodo is not null and coalesce(o.codigo, c.codigo) is not null) z
    where z.nombre <> z.nuevo`;
  const res: string[] = [];
  for (const f of pend) res.push(`${f.nombre}:${(await renombrar(tk, f as unknown as Arch, f.nuevo)) || " sin cambio."}`);
  return { renombrados: res };
}
async function probar(tk: string, driveId: string) {
  const doc = abrir(await bajar(tk, driveId), await claves());
  try { const { plano, filas } = textos(doc); const ex = leerDavivienda(plano, filas);
    let dentro = false; const sec: string[] = [];
    for (const x of filas) { if (/Detalle de movimientos del mes/i.test(x)) dentro = true; if (/Movimientos meses anteriores/i.test(x)) dentro = false; if (dentro || /\*{4}/.test(x)) sec.push(x.replace(/\s{2,}/g, ' | ')); }
    return { n: ex.movimientos.length, compras_mes: ex.compras_mes, seccion: sec.slice(0, 220) };
  } finally { doc.destroy(); }
}
Deno.serve(async (req) => {
  try {
    const body = await req.json().catch(() => ({}));
    const [ok] = await sql`delete from privado.ticket_extractos_gmail where token = ${String(body.ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!ok) return json({ error: "Boleto no válido" }, 403);
    const tk = await token();
    if (body.modo === "cargar_bancolombia") return json({ ok: true, ...(await cargar(tk, ["ahorros", "corriente"])) });
    if (body.modo === "cargar_tarjeta") return json({ ok: true, ...(await cargar(tk, ["tarjeta_credito"])) });
    if (body.modo === "leer_completo") return json({ ok: true, ...(await leerCompleto(tk, String(body.ruta))) });
    if (body.modo === "renombrar") return json({ ok: true, ...(await renombrarCargados(tk)) });
    if (body.modo === "probar_tarjeta") return json({ ok: true, ...(await probar(tk, String(body.drive_id))) });
    return json({ ok: true, ...(await leer(tk)) });
  } catch (e) { return json({ error: String((e as Error)?.message || e) }, 500); }
});
