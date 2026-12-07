// Función «docs-legales-drive» (2026-12-04, decisión de Luis): documentos legales en DOBLE VÍA.
// 1) Sube a Drive lo que se cargó desde el aplicativo (sin drive_file_id), en la carpeta de su tipo, con el nombre estándar.
// 2) Trae de Drive la versión más reciente de cada documento legal de las sociedades. Solo descarga lo nuevo.
// Carpetas y reglas salen de la base (regla de oro): documentos.carpeta_drive_entidad y documentos.tipo_documento_legal.
import postgres from "npm:postgres@3.4.4";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const API = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";
const MIMES = new Set(["application/pdf", "image/jpeg", "image/png", "image/webp"]);
const EXT: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };
const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const sinTildes = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "");

let tokenCache: { t: string; vence: number } | null = null;
async function token(): Promise<string> {
  if (tokenCache && tokenCache.vence > Date.now() + 60_000) return tokenCache.t;
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  if (!s) throw new Error("Falta el permiso de Google (google_refresh_token)");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }),
  });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  tokenCache = { t: t.access_token, vence: Date.now() + (t.expires_in ?? 3000) * 1000 };
  return tokenCache.t;
}
type F = { id: string; name: string; mimeType: string; modifiedTime: string; size?: string };
const cacheHijos = new Map<string, F[]>();
async function hijos(padre: string): Promise<F[]> {
  if (cacheHijos.has(padre)) return cacheHijos.get(padre)!;
  const tk = await token();
  const out: F[] = [];
  let page = "";
  do {
    const q = `'${padre}' in parents and trashed = false`;
    const r = await fetch(`${API}?q=${encodeURIComponent(q)}&fields=nextPageToken,files(id,name,mimeType,modifiedTime,size)&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${page ? "&pageToken=" + page : ""}`,
      { headers: { Authorization: `Bearer ${tk}` } });
    if (!r.ok) throw new Error(`listar ${padre}: ${r.status}`);
    const j = await r.json();
    out.push(...j.files);
    page = j.nextPageToken || "";
  } while (page);
  cacheHijos.set(padre, out);
  return out;
}
async function carpeta(raiz: string, ruta: string[], crear = false): Promise<string | null> {
  let actual = raiz;
  for (const seg of ruta) {
    let h = (await hijos(actual)).find((f) => f.mimeType === FOLDER && norm(f.name) === norm(seg));
    if (!h) {
      if (!crear) return null;
      const r = await fetch(`${API}?supportsAllDrives=true&fields=id,name,mimeType,modifiedTime`, {
        method: "POST", headers: { Authorization: `Bearer ${await token()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: seg, mimeType: FOLDER, parents: [actual] }),
      });
      if (!r.ok) throw new Error(`crear carpeta ${seg}: ${r.status}`);
      h = await r.json() as F;
      cacheHijos.get(actual)?.push(h);
    }
    actual = h.id;
  }
  return actual;
}
async function subir(dir: string, nombre: string, mime: string, bytes: Uint8Array): Promise<string> {
  const b = "lim" + crypto.randomUUID();
  const meta = JSON.stringify({ name: nombre, parents: [dir], mimeType: mime });
  const cuerpo = new Blob([`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: ${mime}\r\n\r\n`, bytes, `\r\n--${b}--`]);
  const r = await fetch(`${UPLOAD}?uploadType=multipart&supportsAllDrives=true&fields=id,size`, {
    method: "POST", headers: { Authorization: `Bearer ${await token()}`, "Content-Type": `multipart/related; boundary=${b}` }, body: cuerpo,
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`subir ${nombre}: ${j.error?.message ?? r.status}`);
  if (Number(j.size) !== bytes.length) throw new Error(`subir ${nombre}: tamaño distinto (${j.size} vs ${bytes.length})`);
  return j.id;
}
const fechaDe = (f: F) => {
  const m = f.name.match(/^(\d{4})(\d{2})(\d{2})/);
  if (m) { const d = `${m[1]}-${m[2]}-${m[3]}`; if (!isNaN(Date.parse(d))) return d; }
  return new Date(Date.parse(f.modifiedTime) - 5 * 3600e3).toISOString().slice(0, 10);
};

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  const { ticket } = await req.json().catch(() => ({}));
  if (!ticket) return json({ error: "Falta ticket" }, 400);
  const tkr = await sql`delete from privado.ticket_docs_legales where token = ${ticket}::uuid and expira > now() returning token`.catch(() => []);
  if (!tkr.length) return json({ error: "Ticket inválido o vencido" }, 403);
  const log: Record<string, unknown>[] = [];
  try {
    // ---- 1) Del aplicativo a Drive ----
    const porSubir = await sql`select d.id, d.tipo, d.nombre_archivo, d.mime, d.archivo, e.codigo,
        coalesce(t.ruta_subida, t.ruta) as ruta, t.del_representante, c.drive_folder_id, r.drive_folder_id as rep_folder
      from documentos.documento_legal d
      join maestros.entidad_propia e on e.id = d.entidad_propia_id
      join documentos.tipo_documento_legal t on t.codigo = d.tipo
      left join documentos.carpeta_drive_entidad c on c.entidad_propia_id = d.entidad_propia_id
      left join documentos.carpeta_drive_entidad r on r.entidad_propia_id = c.representante_entidad_id
      where d.drive_file_id is null and not d.anulado and coalesce(d.origen, 'app') <> 'drive'
      order by d.id limit 5`;
    for (const d of porSubir) {
      try {
        const raiz = d.del_representante ? d.rep_folder : d.drive_folder_id;
        if (!raiz) throw new Error("La sociedad no tiene carpeta raíz en Drive");
        if (!d.ruta) throw new Error("El tipo de documento no tiene carpeta en Drive");
        const dir = await carpeta(raiz, d.ruta, true);
        const id = await subir(dir!, d.nombre_archivo, d.mime, new Uint8Array(d.archivo));
        await sql`update documentos.documento_legal set drive_file_id = ${id}, drive_error = null where id = ${d.id}`;
        log.push({ soc: d.codigo, tipo: d.tipo, estado: "subido_a_drive", archivo: d.nombre_archivo });
      } catch (e) {
        const m = String((e as Error)?.message || e);
        await sql`update documentos.documento_legal set drive_error = ${m} where id = ${d.id}`;
        log.push({ soc: d.codigo, tipo: d.tipo, estado: "error_subida", error: m });
      }
    }
    cacheHijos.clear();

    // ---- 2) De Drive al aplicativo ----
    const ents = await sql`select c.entidad_propia_id, c.drive_folder_id, c.representante_entidad_id, r.drive_folder_id as rep_folder,
        e.codigo, t.nombre_mostrar, t.tipo_persona
      from documentos.carpeta_drive_entidad c join maestros.entidad_propia e on e.id = c.entidad_propia_id and e.activa
      join maestros.tercero t on t.id = e.tercero_id
      left join documentos.carpeta_drive_entidad r on r.entidad_propia_id = c.representante_entidad_id
      where t.tipo_persona = 'juridica'`;
    const tipos = await sql`select codigo, nombre, ruta, filtro, excluir, del_representante from documentos.tipo_documento_legal where activo and ruta is not null`;
    const hoy = new Date(Date.now() - 5 * 3600e3).toISOString().slice(0, 10);
    let descargas = 0, pendiente = false;
    recorrido: for (const e of ents) for (const t of tipos) {
      const raiz = t.del_representante ? e.rep_folder : e.drive_folder_id;
      if (!raiz) { log.push({ soc: e.codigo, tipo: t.codigo, estado: "sin_carpeta_raiz" }); continue; }
      const dir = await carpeta(raiz, t.ruta);
      if (!dir) { log.push({ soc: e.codigo, tipo: t.codigo, estado: "sin_carpeta", ruta: t.ruta.join(" / ") }); continue; }
      const fil = t.filtro ? new RegExp(t.filtro, "i") : null, exc = t.excluir ? new RegExp(t.excluir, "i") : null;
      const cands = (await hijos(dir)).filter((f) => MIMES.has(f.mimeType) && (!fil || fil.test(norm(f.name))) && !(exc && exc.test(norm(f.name))) && fechaDe(f) <= hoy)
        .sort((a, b) => fechaDe(b).localeCompare(fechaDe(a)) || b.modifiedTime.localeCompare(a.modifiedTime));
      const f = cands[0];
      if (!f) { log.push({ soc: e.codigo, tipo: t.codigo, estado: "sin_archivo" }); continue; }
      const [ya] = await sql`select id from documentos.documento_legal where drive_file_id = ${f.id} and entidad_propia_id = ${e.entidad_propia_id} and tipo = ${t.codigo} and not anulado`;
      if (ya) { log.push({ soc: e.codigo, tipo: t.codigo, estado: "al_dia", archivo: f.name }); continue; }
      // El archivo que el aplicativo subió para otra sociedad (p. ej. la cédula del representante) no se duplica con descarga: se copia la fila
      const [mismoArchivo] = await sql`select id, fecha_documento, nombre_archivo, mime, archivo, tamano, sha256 from documentos.documento_legal where drive_file_id = ${f.id} and tipo = ${t.codigo} and not anulado limit 1`;
      if (descargas >= 3) { pendiente = true; break recorrido; }
      if (Number(f.size || 0) > 10485760) { log.push({ soc: e.codigo, tipo: t.codigo, estado: "muy_grande", archivo: f.name }); continue; }
      let bytes: Uint8Array;
      if (mismoArchivo) bytes = new Uint8Array(mismoArchivo.archivo);
      else {
        const r = await fetch(`${API}/${f.id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${await token()}` } });
        if (!r.ok) { log.push({ soc: e.codigo, tipo: t.codigo, estado: `descarga_${r.status}`, archivo: f.name }); continue; }
        bytes = new Uint8Array(await r.arrayBuffer());
        descargas++;
      }
      const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map((b) => b.toString(16).padStart(2, "0")).join("");
      const [igual] = await sql`select id from documentos.documento_legal where entidad_propia_id = ${e.entidad_propia_id} and sha256 = ${sha} and not anulado`;
      if (igual) {
        await sql`update documentos.documento_legal set drive_file_id = coalesce(drive_file_id, ${f.id}) where id = ${igual.id}`;
        log.push({ soc: e.codigo, tipo: t.codigo, estado: "ya_estaba", archivo: f.name }); continue;
      }
      const fecha = fechaDe(f);
      const nombre = sinTildes(`${fecha.replace(/-/g, "")} ${t.nombre} ${e.nombre_mostrar}`).replace(/\.+$/, "") + "." + EXT[f.mimeType];
      await sql`insert into documentos.documento_legal (entidad_propia_id, tipo, fecha_documento, descripcion, nombre_archivo, mime, archivo, tamano, sha256, drive_file_id, origen, subido_por)
        values (${e.entidad_propia_id}, ${t.codigo}, ${fecha}, ${"Drive: " + f.name}, ${nombre}, ${f.mimeType}, ${bytes}, ${bytes.length}, ${sha}, ${f.id}, 'drive', null)`;
      log.push({ soc: e.codigo, tipo: t.codigo, estado: "nuevo", archivo: f.name, fecha });
    }
    await sql`insert into documentos.sync_docs_legales_log (resultado) values (${sql.json({ pendiente, log })})`;
    const [quedan] = await sql`select count(*)::int n from documentos.documento_legal where drive_file_id is null and not anulado and coalesce(origen,'app') <> 'drive' and drive_error is null`;
    if (pendiente || quedan.n > 0) await sql`select privado.fn_lanzar_docs_legales_drive()`;
    return json({ ok: true, pendiente, log });
  } catch (err) {
    console.error(err);
    await sql`insert into documentos.sync_docs_legales_log (resultado) values (${sql.json({ error: String((err as Error)?.message || err), log })})`.catch(() => {});
    return json({ error: String((err as Error)?.message || err) }, 500);
  }
});
