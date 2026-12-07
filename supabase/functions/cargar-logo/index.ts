// Función «cargar-logo» (2026-12-02): copia a maestros.entidad_propia.logo el archivo de Drive de logo_drive_id,
// solo en las sociedades que aún no tienen logo. 2026-12-03: también copia a obras.obra.foto la foto de foto_drive_id.
// Boleto de un solo uso (privado.ticket_logo). Solo código.
import postgres from "npm:postgres@3.4.4";
import { Buffer } from "node:buffer";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

async function accessToken(): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  if (!s) throw new Error("Sin permiso de Google guardado");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }),
  });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  return t.access_token;
}

async function bajar(tok: string, id: string, max: number) {
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${tok}` } });
  if (!r.ok) return { error: `Drive ${r.status}` };
  const mime = (r.headers.get("content-type") || "image/jpeg").split(";")[0];
  const b = new Uint8Array(await r.arrayBuffer());
  if (!/^image\/(jpeg|png|webp)$/.test(mime) || b.length < 500 || b.length > max) return { error: `archivo no válido (${mime}, ${b.length} bytes)` };
  return { mime, b };
}

Deno.serve(async (req) => {
  try {
    const { ticket } = await req.json().catch(() => ({}));
    const [tk] = await sql`delete from privado.ticket_logo where token = ${String(ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!tk) return json({ error: "Boleto no válido o vencido" }, 403);
    const tok = await accessToken();
    const out = [];
    for (const e of await sql`select id, codigo, logo_drive_id from maestros.entidad_propia where logo is null and logo_drive_id is not null`) {
      const x = await bajar(tok, e.logo_drive_id, 2_000_000);
      if (x.error) { out.push({ codigo: e.codigo, error: x.error }); continue; }
      await sql`update maestros.entidad_propia set logo = ${Buffer.from(x.b!)}, logo_mime = ${x.mime} where id = ${e.id} and logo is null`;
      out.push({ codigo: e.codigo, bytes: x.b!.length, mime: x.mime });
    }
    for (const o of await sql`select id, codigo, foto_drive_id from obras.obra where foto is null and foto_drive_id is not null`) {
      const x = await bajar(tok, o.foto_drive_id, 900_000);
      if (x.error) { out.push({ obra: o.codigo, error: x.error }); continue; }
      await sql`update obras.obra set foto = ${Buffer.from(x.b!)}, foto_mime = ${x.mime}, foto_actualizada = now() where id = ${o.id} and foto is null`;
      out.push({ obra: o.codigo, bytes: x.b!.length, mime: x.mime });
    }
    return json({ ok: true, out });
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
