// Respaldo del archivo en Drive: sube lo que quedó en tesoreria.comprobante_archivo_pendiente
// cuando la subida en línea (recibo-ci / comprobante-ce) falló. La lanza pg_cron
// (privado.fn_lanzar_archivo_drive) solo si hay filas con más de 15 minutos. No gasta tokens.
import postgres from "npm:postgres@3.4.4";
import { archivarEnDrive } from "./drive.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2 });
const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "método" }, 405);
  let body: any = {};
  try { body = await req.json(); } catch { /* vacío */ }
  const ticket = String(body.ticket ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(ticket)) return json({ error: "sin ticket" }, 401);
  const [t] = await sql`delete from privado.ticket_archivo where token = ${ticket} and expira > now() returning token`;
  if (!t) return json({ error: "ticket inválido" }, 401);

  const filas = await sql`select comprobante_id, anulado from tesoreria.comprobante_archivo_pendiente
    where created_at < now() - interval '15 minutes' order by created_at limit 10`;
  const res: any[] = [];
  for (const f of filas) {
    const id = await archivarEnDrive(sql, Number(f.comprobante_id), f.anulado);
    res.push({ comprobante_id: f.comprobante_id, anulado: f.anulado, drive_id: id });
  }
  return json({ ok: true, procesadas: res.length, res });
});
