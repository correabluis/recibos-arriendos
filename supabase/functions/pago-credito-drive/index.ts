// Función «pago-credito-drive» (0042, pedido de Luis 2026-12-07): sube a Drive el comprobante de un pago de crédito
// registrado en «Saldos y vencimientos» > Créditos > «Registrar pago».
// Carpeta: Egresos <año> > «<m>. Egresos <mes>» > «4. Pagos de créditos»; si la empresa no tiene carpeta de egresos,
// «6. Extractos bancarios» <año> > «Pagos de créditos». Nombre: «AAAAMMDD <código> pago <valor> COP.<ext>». Tabla: tesoreria.credito_pago (0050) + credito_pago_archivo.
// Boleto de un solo uso de privado.ticket_pago_credito (lo lanza la base). Solo código: los datos salen de la base.
import postgres from "npm:postgres@3.4.4";
import { subirADrive } from "./drive.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const puntos = (n: number | string) => Math.round(Number(n || 0)).toLocaleString("en-US").replace(/,/g, ".");
const EXT: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" };

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  try {
    const { ticket } = await req.json().catch(() => ({}));
    if (!ticket) return json({ error: "Falta ticket" }, 400);
    const [tk] = await sql`delete from privado.ticket_pago_credito where token = ${ticket}::uuid and expira > now() returning pago_id`;
    if (!tk) return json({ error: "Boleto no válido o vencido" }, 403);
    const [d] = await sql`
      select p.id, to_char(p.fecha_hora, 'YYYY-MM-DD') as fecha, p.valor, p.drive_id, o.codigo, o.entidad_propia_id, a.contenido, a.mime
        from tesoreria.credito_pago p
        join maestros.obligacion_financiera o on o.id = p.obligacion_id
        join tesoreria.credito_pago_archivo a on a.pago_id = p.id
       where p.id = ${tk.pago_id}`;
    if (!d) return json({ error: "Pago sin comprobante" }, 404);
    if (d.drive_id) return json({ ok: true, drive: d.drive_id, ya: true });
    const fecha = String(d.fecha instanceof Date ? d.fecha.toISOString() : d.fecha).slice(0, 10);
    const nombre = `${fecha.replace(/-/g, "")} ${d.codigo} pago ${puntos(d.valor)} COP.${EXT[d.mime] || "bin"}`;
    const driveId = await subirADrive(sql, d.entidad_propia_id, fecha, nombre, new Uint8Array(d.contenido), d.mime);
    if (!driveId) return json({ error: "No se pudo subir a Drive" }, 502);
    await sql`update tesoreria.credito_pago set drive_id = ${driveId} where id = ${d.id} and drive_id is null`;
    return json({ ok: true, drive: driveId, nombre });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
