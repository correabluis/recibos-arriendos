// Función «soporte-drive» (2026-12-02, decisión de Luis): al aprobar un soporte de la pestaña «Soportes»,
// sube el documento de cobro (foto o PDF tal cual) a Drive: «Egresos <año>» > «MM. Egresos <mes>» > «1. Documento de cobro».
// Nombre: «AAAAMMDD Proveedor número $valor.ext» (el documento de cobro conserva su propio número; nunca se renombra al pagarse).
// Boleto de un solo uso de privado.ticket_soporte (lo lanza la base). Solo código: los datos salen de la base.
import postgres from "npm:postgres@3.4.4";
import { subirADrive } from "./drive.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const sinTildes = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\w .,$-]/g, "").replace(/\s+/g, " ").trim();
const puntos = (n: number | string) => Math.round(Number(n || 0)).toLocaleString("en-US").replace(/,/g, ".");
const EXT: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic" };

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  try {
    const { ticket } = await req.json().catch(() => ({}));
    if (!ticket) return json({ error: "Falta ticket" }, 400);
    const [tk] = await sql`delete from privado.ticket_soporte where token = ${ticket}::uuid and expira > now() returning documento_id`;
    if (!tk) return json({ error: "Boleto no válido o vencido" }, 403);
    const [d] = await sql`
      select d.id, d.archivo, d.mime, d.entidad_propia_id, d.cuenta_por_pagar_id, d.drive_id,
             x.fecha_documento, x.numero, x.subtotal + x.iva + x.impoconsumo as total, x.soporte_drive_id, t.nombre_mostrar as proveedor
        from captura.documento_entrante d join tesoreria.cuenta_por_pagar x on x.id = d.cuenta_por_pagar_id
        join maestros.tercero t on t.id = d.tercero_id
       where d.id = ${tk.documento_id} and d.estado = 'aprobado'`;
    if (!d) return json({ error: "Soporte no aprobado" }, 404);
    if (d.drive_id) return json({ ok: true, drive: d.drive_id, ya: true });
    const fecha = String(d.fecha_documento instanceof Date ? d.fecha_documento.toISOString() : d.fecha_documento).slice(0, 10);
    const ext = EXT[d.mime] || "bin";
    const nombre = `${fecha.replace(/-/g, "")} ${sinTildes(d.proveedor)}${d.numero ? " " + sinTildes(d.numero) : ""} $${puntos(d.total)}.${ext}`;
    const driveId = await subirADrive(sql, d.entidad_propia_id, fecha, nombre, new Uint8Array(d.archivo), d.mime);
    if (!driveId) return json({ error: "No se pudo subir a Drive" }, 502);
    await sql`update captura.documento_entrante set drive_id = ${driveId} where id = ${d.id}`;
    if (!d.soporte_drive_id) await sql`update tesoreria.cuenta_por_pagar set soporte_drive_id = ${driveId} where id = ${d.cuenta_por_pagar_id} and soporte_drive_id is null`;
    return json({ ok: true, drive: driveId, nombre });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
