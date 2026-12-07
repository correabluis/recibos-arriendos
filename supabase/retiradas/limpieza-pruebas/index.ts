// Uso único (2026-12-05): devuelve al almacenamiento la copia original del PDF de CE-ITA-0074 tomada de Drive,
// después de que un intento de regenerarlo la sobrescribiera. Solo escribe si la huella SHA-256 coincide con la registrada.
import { createClient } from "npm:@supabase/supabase-js@2";
import postgres from "npm:postgres@3.4.4";
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const ID = 10718;
Deno.serve(async () => {
  try {
    const [c] = await sql`select pdf_sha256, pdf_storage_path, pdf_drive_id from tesoreria.comprobante where id = ${ID}`;
    const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
    const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "", refresh_token: s.decrypted_secret, grant_type: "refresh_token" }) });
    const t = await r.json();
    const f = await fetch(`https://www.googleapis.com/drive/v3/files/${c.pdf_drive_id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${t.access_token}` } });
    if (!f.ok) return Response.json({ error: `drive ${f.status}` });
    const bytes = new Uint8Array(await f.arrayBuffer());
    const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map((b) => b.toString(16).padStart(2, "0")).join("");
    if (sha !== c.pdf_sha256) return Response.json({ error: "la huella de Drive no coincide", sha, registrada: c.pdf_sha256 });
    const up = await sb.storage.from("recibos").upload(c.pdf_storage_path, bytes, { contentType: "application/pdf", upsert: true });
    return Response.json({ ok: !up.error, error: up.error?.message ?? null, sha, bytes: bytes.length });
  } catch (e) { return Response.json({ error: String(e) }); }
});
