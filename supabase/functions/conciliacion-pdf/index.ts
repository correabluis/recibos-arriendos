// Función «conciliacion-pdf» (regla de Luis 2026-12-09): cuando se cierra la conciliación bancaria de un mes,
// genera su PDF y lo guarda en Drive, en la carpeta de egresos del mes de la empresa
// («Egresos <año>» > «<mes>» > subcarpeta del parámetro conciliacion_drive_subcarpeta).
// La lanza la base (privado.fn_lanzar_conciliacion_pdf) con un boleto de un solo uso, al pasar el extracto a
// 'conciliado' y desde la tarea de respaldo. Solo código: datos, carpetas, nombres y textos salen de la base
// (privado.fn_conciliacion_pdf_datos). La conciliación solo empareja; este PDF es su soporte (criterio 9).
import { createClient } from "npm:@supabase/supabase-js@2";
import postgres from "npm:postgres@3.4.4";
import { generarPdfConciliacion } from "./pdf.ts";
import { subirConciliacion } from "./drive.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  const { ticket } = await req.json().catch(() => ({}));
  if (!ticket) return json({ error: "Falta el boleto" }, 400);
  const [tk] = await sql`delete from privado.ticket_conciliacion_pdf where token = ${String(ticket)}::uuid and expira > now() returning conciliacion_pdf_id`;
  if (!tk) return json({ error: "Boleto no válido o vencido" }, 403);
  const id = Number(tk.conciliacion_pdf_id);
  const [fila] = await sql`select estado from tesoreria.conciliacion_pdf where id = ${id}`;
  if (!fila) return json({ error: "No existe" }, 404);
  if (fila.estado === "archivado") return json({ ok: true, ya: true });
  try {
    const [{ d }] = await sql`select privado.fn_conciliacion_pdf_datos(${id}) as d`;
    const [logo] = await sql`select logo, logo_mime from maestros.entidad_propia where codigo = ${d.empresa.codigo}`;
    const bytes = await generarPdfConciliacion(d, logo?.logo ? { bytes: new Uint8Array(logo.logo), mime: logo.logo_mime || "image/jpeg" } : null);
    const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map((b) => b.toString(16).padStart(2, "0")).join("");
    const up = await sb.storage.from("recibos").upload(d.drive.storage, bytes, { contentType: "application/pdf", upsert: true });
    if (up.error) throw new Error("No se pudo guardar el PDF: " + up.error.message);
    await sql`update tesoreria.conciliacion_pdf set nombre = ${d.drive.nombre}, storage_path = ${d.drive.storage}, sha256 = ${sha},
                generado_en = now(), intentos = intentos + 1 where id = ${id}`;
    if (!d.drive.raiz && !d.drive.contable) throw new Error(`Falta registrar la carpeta «Egresos ${d.extracto.anio}» de ${d.empresa.codigo} en tesoreria.carpeta_egresos_drive`);
    const r = await subirConciliacion(sql, d.drive, bytes);
    await sql`update tesoreria.conciliacion_pdf set estado = 'archivado', drive_id = ${r.id}, drive_carpeta_id = ${r.carpeta}, error = null where id = ${id}`;
    return json({ ok: true, drive: r.id, nombre: d.drive.nombre });
  } catch (e) {
    const msg = String((e as Error)?.message || e).slice(0, 500);
    console.error("conciliacion-pdf", id, msg);
    await sql`update tesoreria.conciliacion_pdf set estado = 'error', error = ${msg},
                intentos = case when generado_en is null or generado_en < now() - interval '1 minute' then intentos + 1 else intentos end
              where id = ${id}`.catch(() => {});
    return json({ error: msg }, 500);
  }
});
