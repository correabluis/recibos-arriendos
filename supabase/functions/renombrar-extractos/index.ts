// Función «renombrar-extractos» (2026-12-04, pedido de Luis): pone a los extractos ya archivados en Drive el nombre
// «AAAAMM <código de la cuenta>.pdf», el mismo que usa extractos-gmail. Tres pasos, lanzados con boleto de un solo uso:
//   inventario: busca las carpetas «N. Extractos bancarios» y anota cada archivo en captura.extracto_renombre;
//   revisar:    abre cada PDF (claves = documentos de los titulares), lee cuenta y periodo y propone el nombre;
//   renombrar:  cambia el nombre solo de los que quedaron «listo».
// Cuentas, claves y códigos salen de la base; no se mueve ni se borra nada.
import postgres from "npm:postgres@3.4.4";
import * as mupdf from "npm:mupdf@1.26.4";
import { renglones, type Linea } from "./bancolombia.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const CARPETA = /^\d+\.\s*extractos bancarios$/i;

async function token(): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }) });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  return t.access_token;
}
// deno-lint-ignore no-explicit-any
async function api(tk: string, url: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(url, { ...init, headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${j?.error?.message ?? ""}`.trim());
  return j;
}
// deno-lint-ignore no-explicit-any
async function todos(tk: string, q: string, campos: string): Promise<any[]> {
  const out = []; let page = "";
  do {
    const j = await api(tk, `${DRIVE}?q=${encodeURIComponent(q)}&fields=nextPageToken,files(${campos})&pageSize=1000&supportsAllDrives=true&includeItemsFromAllDrives=true${page ? `&pageToken=${page}` : ""}`);
    out.push(...(j.files ?? [])); page = j.nextPageToken ?? "";
  } while (page);
  return out;
}
async function ruta(tk: string, id: string): Promise<string> {
  const partes: string[] = [];
  let actual = id;
  for (let i = 0; i < 8 && actual; i++) {
    const f = await api(tk, `${DRIVE}/${actual}?fields=name,parents&supportsAllDrives=true`).catch(() => null);
    if (!f) break;
    partes.unshift(f.name); actual = f.parents?.[0];
  }
  return partes.join(" / ");
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  try {
    const { ticket, paso, lote } = await req.json().catch(() => ({}));
    const [ok] = await sql`delete from privado.ticket_extractos_gmail where token = ${String(ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!ok) return json({ error: "Boleto no válido o vencido" }, 403);
    const tk = await token();

    if (paso === "inventario") {
      const carpetas = (await todos(tk, "mimeType = 'application/vnd.google-apps.folder' and name contains 'extractos' and trashed = false", "id,name"))
        .filter((c) => CARPETA.test(c.name.trim()));
      let n = 0;
      for (const c of carpetas) {
        const r = await ruta(tk, c.id);
        if (!/1\. Compa/i.test(r)) continue;
        for (const f of await todos(tk, `'${c.id}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`, "id,name,mimeType")) {
          await sql`insert into captura.extracto_renombre (drive_id, carpeta_id, carpeta_ruta, nombre_actual, mime) values (${f.id}, ${c.id}, ${r}, ${f.name}, ${f.mimeType})
            on conflict (drive_id) do update set nombre_actual = excluded.nombre_actual, carpeta_ruta = excluded.carpeta_ruta`;
          n++;
        }
      }
      return json({ ok: true, carpetas: carpetas.length, archivos: n });
    }

    if (paso === "revisar") {
      const claves = (await sql`select distinct x from (select t.num_doc x from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id
        union select t.num_doc || t.dv from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id where t.dv is not null) z where x is not null`).map((r) => r.x as string);
      const cuentas = await sql`select id, codigo from maestros.cuenta where tipo in ('ahorros','corriente')`;
      const filas = await sql`select drive_id, nombre_actual, mime from captura.extracto_renombre where estado = 'por_revisar' order by carpeta_ruta, nombre_actual limit ${Number(lote) || 10}`;
      const res: Record<string, number> = {};
      for (const f of filas) {
        let estado = "no_reconocido", motivo: string | null = null, cuenta: number | null = null, periodo: string | null = null, nuevo: string | null = null;
        try {
          if (f.mime !== "application/pdf") { motivo = `No es PDF (${f.mime})`; }
          else {
            const r = await fetch(`${DRIVE}/${f.drive_id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${tk}` } });
            if (!r.ok) throw new Error(`descarga ${r.status}`);
            const doc = mupdf.Document.openDocument(new Uint8Array(await r.arrayBuffer()), "application/pdf") as mupdf.PDFDocument;
            if (doc.needsPassword() && !claves.some((c) => doc.authenticatePassword(c) > 0)) { motivo = "No abrió con ningún documento de los titulares"; }
            else {
              const j = JSON.parse(doc.loadPage(0).toStructuredText("preserve-whitespace").asJSON());
              // deno-lint-ignore no-explicit-any
              const ls: Linea[] = j.blocks.flatMap((b: any) => (b.lines ?? []).map((l: any) => ({ x: l.x, y: l.y, text: l.text })));
              const plano = renglones(ls).join("\n");
              const num = plano.match(/N[ÚU]MERO\s+(\d{6,})/i)?.[1];
              const h = plano.match(/HASTA:\s*(\d{4})\/(\d\d)\/\d\d/);
              if (!num || !h) motivo = "Formato no reconocido (solo se leen extractos de Bancolombia)";
              else {
                const c = cuentas.filter((x) => x.codigo.slice(-4) === num.slice(-4));
                periodo = `${h[1]}-${h[2]}-01`;
                if (c.length !== 1) { estado = "sin_cuenta"; motivo = `Cuenta terminada en ${num.slice(-4)} ${c.length ? "repetida" : "no está en la base"}`; }
                else { cuenta = c[0].id; nuevo = `${h[1]}${h[2]} ${c[0].codigo}.pdf`; estado = nuevo === f.nombre_actual ? "ya_correcto" : "listo"; }
              }
            }
          }
        } catch (e) { estado = "error"; motivo = String((e as Error)?.message || e).slice(0, 300); }
        await sql`update captura.extracto_renombre set estado = ${estado}, motivo = ${motivo}, cuenta_id = ${cuenta}, periodo = ${periodo}, nombre_nuevo = ${nuevo}, revisado_en = now() where drive_id = ${f.drive_id}`;
        res[estado] = (res[estado] ?? 0) + 1;
      }
      // Dos archivos de la misma cuenta y mes en la misma carpeta: no se renombra ninguno
      await sql`update captura.extracto_renombre r set estado = 'duplicado', motivo = 'Hay otro archivo de la misma cuenta y mes en la carpeta'
        where estado in ('listo','ya_correcto') and exists (select 1 from captura.extracto_renombre o where o.carpeta_id = r.carpeta_id and o.drive_id <> r.drive_id
          and o.nombre_nuevo = r.nombre_nuevo and o.estado in ('listo','ya_correcto','duplicado'))`;
      const [{ faltan }] = await sql`select count(*)::int faltan from captura.extracto_renombre where estado = 'por_revisar'`;
      return json({ ok: true, revisados: filas.length, res, faltan });
    }

    if (paso === "renombrar") {
      const filas = await sql`select drive_id, nombre_nuevo from captura.extracto_renombre where estado = 'listo' limit 200`;
      let n = 0;
      for (const f of filas) {
        try {
          await api(tk, `${DRIVE}/${f.drive_id}?supportsAllDrives=true&fields=id,name`, { method: "PATCH", body: JSON.stringify({ name: f.nombre_nuevo }) });
          await sql`update captura.extracto_renombre set estado = 'renombrado' where drive_id = ${f.drive_id}`; n++;
        } catch (e) {
          await sql`update captura.extracto_renombre set estado = 'error', motivo = ${String((e as Error)?.message || e).slice(0, 300)} where drive_id = ${f.drive_id}`;
        }
      }
      return json({ ok: true, renombrados: n });
    }
    return json({ error: "paso debe ser inventario, revisar o renombrar" }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
