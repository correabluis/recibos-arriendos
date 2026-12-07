// Función «bandeja-drive» (Luis, 2026-12-07): cada 5 minutos (pg_cron → privado.fn_lanzar_si_libre('bandeja'))
// lee la carpeta oficial de entrada de Drive («0. Bandeja» y sus subcarpetas con código de empresa), saca el texto
// de cada archivo (PDF con mupdf y las claves de los titulares; imágenes y PDF escaneados con el OCR de Drive) y
// le pregunta a la base qué hacer (privado.fn_bandeja_registrar). La base decide tipo, empresa, carpeta y nombre;
// aquí solo se ejecuta en Drive: mover y renombrar, dejar en «Por revisar» o mandar a la papelera una copia verificada.
// Solo código: rutas, tipos, reglas y patrones salen de la base (captura.bandeja_*, maestros.parametro_texto).
// Nunca se mueve ni se borra un archivo nativo de Google ni uno protegido (0090): la base responde «nada».
// v2 (0092): si la base encuentra el comprobante ya emitido, responde «junto_a» (PDF del comprobante) y el soporte se archiva
// en la misma carpeta; cada corrida primero recruza lo que está por revisar (privado.fn_bandeja_recruzar). PDF con poco texto
// (escaneados o hechos de imágenes): se suma el texto del OCR de Drive.
// v3: el OCR de un PDF que ya trae algo de texto solo devuelve ese texto; por eso se dibujan las páginas como imagen (mupdf)
// y se pasa por el OCR la imagen de cada una (caso: recibo del hipotecario hecho en Word con pantallazos pegados).
import postgres from "npm:postgres@3.4.4";
import * as mupdf from "npm:mupdf@1.26.4";
import { Buffer } from "node:buffer";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const API = "https://www.googleapis.com/drive/v3/files";
const CARPETA = "application/vnd.google-apps.folder";
const MAX_BYTES = 25 * 1024 * 1024;        // más grande: se registra sin texto y queda por revisar
const MAX_CONTENIDO = 8 * 1024 * 1024;     // hasta aquí se guarda el archivo en comprobante_entrante (pagos)
const MAX_ARCHIVOS = 10, PLAZO_MS = 110000;
const OCR_SI_MENOS_DE = 300;              // caracteres (sin espacios) del PDF por debajo de los cuales se suma el OCR
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
type Archivo = { id: string; name: string; mimeType: string; size?: string; md5Checksum?: string; createdTime?: string; parents?: string[] };

async function accessToken(): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  if (!s) throw new Error("Falta el permiso de Google (google-auth)");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }),
  });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  return t.access_token;
}

async function g(tk: string, url: string, init: RequestInit = {}) {
  const r = await fetch(url, { ...init, headers: { Authorization: `Bearer ${tk}`, ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`Drive ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r;
}
const CAMPOS = "id,name,mimeType,size,md5Checksum,createdTime,parents";
async function listar(tk: string, q: string): Promise<Archivo[]> {
  const out: Archivo[] = []; let page = "";
  do {
    const j = await (await g(tk, `${API}?q=${encodeURIComponent(q)}&fields=nextPageToken,files(${CAMPOS})&orderBy=createdTime&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true${page ? `&pageToken=${page}` : ""}`)).json();
    out.push(...(j.files ?? [])); page = j.nextPageToken ?? "";
  } while (page);
  return out;
}

// ---- Carpetas: ruta de la base → id de Drive. «#NN. Nombre» = carpeta cuyo número inicial es NN (02 = 2); si no existe se crea.
// Un año (4 dígitos) que no exista también se crea. Cualquier otra carpeta tiene que existir (si no, el archivo queda por revisar).
const cache = new Map<string, string>();
async function crear(tk: string, padre: string, nombre: string): Promise<string> {
  const j = await (await g(tk, `${API}?supportsAllDrives=true&fields=id`, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: nombre, mimeType: CARPETA, parents: [padre] }) })).json();
  return j.id;
}
async function carpeta(tk: string, ruta: string): Promise<string> {
  let padre = "root", camino = "";
  for (const seg of ruta.split("/").map((s) => s.trim()).filter(Boolean)) {
    camino += "/" + seg;
    const ya = cache.get(camino);
    if (ya) { padre = ya; continue; }
    const hijas = await listar(tk, `'${padre}' in parents and mimeType = '${CARPETA}' and trashed = false`);
    let id: string | undefined;
    const num = seg.match(/^#(\d+)\.\s*(.+)$/);
    if (num) {
      const n = Number(num[1]);
      id = hijas.find((h) => { const m = h.name.match(/^0*(\d+)\s*\./); return m && Number(m[1]) === n; })?.id;
      if (!id) {
        const conCero = hijas.some((h) => /^0\d\s*\./.test(h.name));
        id = await crear(tk, padre, `${conCero ? String(n).padStart(2, "0") : n}. ${num[2]}`);
      }
    } else {
      id = hijas.find((h) => h.name.trim().toLowerCase() === seg.toLowerCase())?.id;
      if (!id && /^\d{4}$/.test(seg)) id = await crear(tk, padre, seg);
      if (!id) throw new Error(`No existe la carpeta «${camino.slice(1)}» en Mi unidad`);
    }
    cache.set(camino, id); padre = id;
  }
  return padre;
}

// ---- Texto
async function claves(): Promise<string[]> {
  const docs = await sql`select distinct t.num_doc, t.dv from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id where t.num_doc is not null`;
  return [...new Set(docs.flatMap((d) => [d.num_doc, d.dv != null ? `${d.num_doc}${d.dv}` : null, String(d.num_doc).slice(-4)]).filter(Boolean))] as string[];
}
// Mismo texto que guardan los lectores de extractos (dos primeras páginas, asText): así la huella de texto compara bien.
function textoPdf(pdf: Uint8Array, cl: string[]): string {
  const doc = mupdf.Document.openDocument(pdf, "application/pdf") as mupdf.PDFDocument;
  try {
    if (doc.needsPassword() && !cl.some((c) => doc.authenticatePassword(c) > 0)) return "";
    let t = "";
    for (let i = 0; i < Math.min(doc.countPages(), 2); i++) {
      const pg = doc.loadPage(i); const st = pg.toStructuredText("preserve-whitespace"); t += st.asText() + "\n"; st.destroy(); pg.destroy();
    }
    return t;
  } finally { doc.destroy(); }
}
// OCR de Drive: copia temporal como documento de Google, se exporta el texto y se borra la copia.
async function ocr(tk: string, id: string, temporal: string): Promise<string> {
  const c = await (await g(tk, `${API}/${id}/copy?ocrLanguage=es&fields=id&supportsAllDrives=true`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: `ocr-${id}`, mimeType: "application/vnd.google-apps.document", parents: [temporal] }),
  })).json();
  try { return await (await g(tk, `${API}/${c.id}/export?mimeType=text/plain`)).text(); }
  finally { await fetch(`${API}/${c.id}?supportsAllDrives=true`, { method: "DELETE", headers: { Authorization: `Bearer ${tk}` } }).catch(() => {}); }
}

// OCR de las páginas del PDF dibujadas como imagen (para PDF con imágenes pegadas que el OCR de Drive no lee)
async function ocrPaginas(tk: string, pdf: Uint8Array, cl: string[], temporal: string): Promise<string> {
  const doc = mupdf.Document.openDocument(pdf, "application/pdf") as mupdf.PDFDocument;
  const pngs: Uint8Array[] = [];
  try {
    if (doc.needsPassword() && !cl.some((c) => doc.authenticatePassword(c) > 0)) return "";
    for (let i = 0; i < Math.min(doc.countPages(), 2); i++) {
      const pg = doc.loadPage(i); const px = pg.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true);
      pngs.push(px.asPNG()); px.destroy(); pg.destroy();
    }
  } finally { doc.destroy(); }
  let texto = "";
  for (const png of pngs) {
    const lim = "lim" + crypto.randomUUID().replace(/-/g, ""), enc = new TextEncoder();
    const cab = enc.encode(`--${lim}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: "ocr-pagina", mimeType: "application/vnd.google-apps.document", parents: [temporal] })}\r\n--${lim}\r\nContent-Type: image/png\r\n\r\n`);
    const pie = enc.encode(`\r\n--${lim}--`);
    const body = new Uint8Array(cab.length + png.length + pie.length); body.set(cab); body.set(png, cab.length); body.set(pie, cab.length + png.length);
    const c = await (await g(tk, "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&ocrLanguage=es&supportsAllDrives=true&fields=id",
      { method: "POST", headers: { "Content-Type": `multipart/related; boundary=${lim}` }, body })).json();
    try { texto += (await (await g(tk, `${API}/${c.id}/export?mimeType=text/plain`)).text()) + "\n"; }
    finally { await fetch(`${API}/${c.id}?supportsAllDrives=true`, { method: "DELETE", headers: { Authorization: `Bearer ${tk}` } }).catch(() => {}); }
  }
  return texto;
}

// ---- Acciones en Drive
async function nombreLibre(tk: string, destino: string, nombre: string, propio: string): Promise<string> {
  const punto = nombre.lastIndexOf("."), base = punto > 0 ? nombre.slice(0, punto) : nombre, ext = punto > 0 ? nombre.slice(punto) : "";
  for (let i = 1; i < 50; i++) {
    const n = i === 1 ? nombre : `${base} (${i})${ext}`;
    const ya = await listar(tk, `'${destino}' in parents and name = '${esc(n)}' and trashed = false`);
    if (!ya.some((f) => f.id !== propio)) return n;
  }
  throw new Error(`Demasiados archivos llamados «${nombre}» en la carpeta`);
}
async function mover(tk: string, f: Archivo, destino: string, nombre?: string) {
  const quitar = (f.parents ?? []).filter((p) => p !== destino).join(",");
  const body = nombre ? JSON.stringify({ name: await nombreLibre(tk, destino, nombre, f.id) }) : "{}";
  await g(tk, `${API}/${f.id}?addParents=${destino}${quitar ? `&removeParents=${quitar}` : ""}&supportsAllDrives=true&fields=id`,
    { method: "PATCH", headers: { "Content-Type": "application/json" }, body });
}

Deno.serve(async (req) => {
  const inicio = Date.now();
  try {
    const body = await req.json().catch(() => ({}));
    const [tkOk] = await sql`delete from privado.ticket_lector where token = ${String(body.ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!tkOk) return json({ error: "Boleto no válido o vencido" }, 401);
    const p = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave in ('bandeja_ruta', 'bandeja_por_revisar')`).map((r) => [r.clave, r.valor]));
    if (!p.bandeja_ruta || !p.bandeja_por_revisar) return json({ error: "Faltan bandeja_ruta / bandeja_por_revisar en maestros.parametro_texto" }, 500);
    const codigos = new Set((await sql`select upper(codigo) c from maestros.entidad_propia where codigo is not null`).map((r) => r.c as string));
    const tk = await accessToken();
    const bandeja = await carpeta(tk, p.bandeja_ruta);
    const revisar = await carpeta(tk, `${p.bandeja_ruta}/${p.bandeja_por_revisar}`).catch(() => crear(tk, bandeja, p.bandeja_por_revisar));

    // 1. Qué leer: archivos sueltos de la bandeja, los de subcarpetas con código de empresa, y los que Luis reasignó desde el app.
    const pend: { f: Archivo; empresa: string | null }[] = [];
    const sueltos = await listar(tk, `'${bandeja}' in parents and trashed = false and not name contains 'ocr-'`);
    for (const f of sueltos) {
      if (f.mimeType !== CARPETA) { pend.push({ f, empresa: null }); continue; }
      const cod = f.name.trim().toUpperCase();
      if (f.id === revisar || !codigos.has(cod)) continue;
      for (const h of await listar(tk, `'${f.id}' in parents and trashed = false and mimeType != '${CARPETA}' and not name contains 'ocr-'`)) pend.push({ f: h, empresa: cod });
    }
    await sql`select privado.fn_bandeja_recruzar()`;
    const reasignados = await sql`select drive_id, carpeta_empresa from captura.bandeja_archivo where estado = 'reintentar' and anulado_en is null order by id limit ${MAX_ARCHIVOS}`;
    for (const r of reasignados) {
      if (pend.some((x) => x.f.id === r.drive_id)) continue;
      try { pend.push({ f: await (await g(tk, `${API}/${r.drive_id}?fields=${CAMPOS}&supportsAllDrives=true`)).json(), empresa: r.carpeta_empresa }); } catch { /* ya no existe: queda en la lista del app */ }
    }
    // Lo ya resuelto que sigue en la bandeja (protegidos, nativos de Google) no se vuelve a descargar
    const vistos = new Set((await sql`select drive_id from captura.bandeja_archivo where drive_id = any(${sql.array(pend.map((x) => x.f.id))}::text[]) and estado not in ('nuevo', 'reintentar', 'error')`).map((r) => r.drive_id as string));

    const cl = await claves();
    const res: unknown[] = []; let leidos = 0;
    for (const { f, empresa } of pend) {
      if (leidos >= MAX_ARCHIVOS || Date.now() - inicio > PLAZO_MS) break;
      if (vistos.has(f.id)) continue;
      leidos++;
      let id: number | null = null;
      try {
        let texto = "", contenido: Uint8Array | null = null;
        const nativo = f.mimeType.startsWith("application/vnd.google-apps.");
        const tamano = Number(f.size ?? 0);
        if (!nativo && tamano <= MAX_BYTES) {
          const bytes = new Uint8Array(await (await g(tk, `${API}/${f.id}?alt=media&supportsAllDrives=true`)).arrayBuffer());
          if (bytes.length <= MAX_CONTENIDO) contenido = bytes;
          if (f.mimeType === "application/pdf") { try { texto = textoPdf(bytes, cl); } catch { texto = ""; } }
          if (f.mimeType.startsWith("image/")) {
            try { texto = await ocr(tk, f.id, revisar); } catch { /* sin texto: la base lo deja por revisar */ }
          } else if (f.mimeType === "application/pdf" && texto.replace(/\s/g, "").length < OCR_SI_MENOS_DE) {
            try { texto = `${texto}\n${texto.replace(/\s/g, "").length ? await ocrPaginas(tk, bytes, cl, revisar) : await ocr(tk, f.id, revisar)}`; } catch { /* se queda con el texto del PDF */ }
          }
          if (f.mimeType.startsWith("text/")) texto = new TextDecoder().decode(bytes);
        }
        const [{ r }] = await sql`select privado.fn_bandeja_registrar(${sql.json({ drive_id: f.id, nombre: f.name, mime: f.mimeType, tamano: f.size ?? null,
          md5: f.md5Checksum ?? null, texto: texto.slice(0, 150000), carpeta_empresa: empresa, creado: f.createdTime ?? null })}, ${contenido ? Buffer.from(contenido) : null}) as r`;
        id = r.id ?? null;
        if (r.accion === "mover") {
          // Junto al comprobante ya emitido: la carpeta donde está su PDF
          const destino = r.junto_a
            ? (await (await g(tk, `${API}/${r.junto_a}?fields=parents&supportsAllDrives=true`)).json()).parents?.[0]
            : await carpeta(tk, r.ruta);
          if (!destino) throw new Error(`No se encontró la carpeta del ${r.comprobante ?? "comprobante"}`);
          await mover(tk, f, destino, r.nombre);
          await sql`select privado.fn_bandeja_archivado(${id}, 'movido', ${destino}, null)`;
        } else if (r.accion === "revisar") {
          if (!(f.parents ?? []).includes(revisar)) await mover(tk, f, revisar);
          await sql`select privado.fn_bandeja_archivado(${id}, 'revisar', ${revisar}, null)`;
        } else if (r.accion === "papelera") {
          // Solo copias verificadas por la base (misma huella o mismo texto que algo ya archivado o cargado). Recuperable 30 días.
          await g(tk, `${API}/${f.id}?supportsAllDrives=true&fields=id`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) });
          await sql`select privado.fn_bandeja_archivado(${id}, 'papelera', null, null)`;
        }
        res.push({ archivo: f.name, estado: r.estado, accion: r.accion, tipo: r.tipo ?? null, empresa: r.empresa ?? null, destino: r.ruta ?? (r.comprobante ? `junto a ${r.comprobante}` : null), nombre: r.nombre ?? null });
      } catch (e) {
        const msg = String((e as Error)?.message || e).slice(0, 500);
        // Se deja donde está para reintentar en la siguiente corrida; si la carpeta no existe, a «Por revisar»
        if (id) {
          await sql`select privado.fn_bandeja_archivado(${id}, 'error', null, ${msg})`.catch(() => {});
          if (/No existe la carpeta/.test(msg)) {
            await mover(tk, f, revisar).catch(() => {});
            await sql`update captura.bandeja_archivo set estado = 'por_revisar', motivo = ${msg} where id = ${id}`.catch(() => {});
          }
        }
        res.push({ archivo: f.name, error: msg });
      }
    }
    return json({ ok: true, pendientes: pend.length - vistos.size, leidos, res });
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
