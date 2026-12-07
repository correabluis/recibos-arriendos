// Función «avisos-enviar» (2026-12-07, decisión de Luis): envía por WhatsApp (Bird) SOLO los avisos
// que Luis aprobó en la pantalla «Avisos». Las reglas (Ley 2300, Ley 1581, cobro jurídico, agencia,
// modo prueba) viven en la base: privado.fn_avisos_tomar decide qué sale y a qué número.
// En modo prueba todo llega al celular de Luis con «PRUEBA» delante del nombre.
import postgres from "npm:postgres@3.4.4";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  const { ticket } = await req.json().catch(() => ({}));
  if (!ticket) return json({ error: "Falta ticket" }, 400);
  const tk = await sql`delete from privado.ticket_avisos where token = ${ticket}::uuid and expira > now() returning token`.catch(() => []);
  if (!tk.length) return json({ error: "Ticket inválido o vencido" }, 403);

  const key = Deno.env.get("BIRD_API_KEY");
  const p = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto
    where clave in ('whatsapp_remitente','bird_region')`).map((r) => [r.clave, r.valor]));
  const region = String(key || "").match(/^b[km]_(\w+?)_/)?.[1] || p.bird_region || "us1";

  const lote = (await sql`select privado.fn_avisos_tomar(20) as l`)[0].l as Array<{
    id: number; tipo: string; para: string; llave: string; plantilla: string; prueba: boolean; parametros: Record<string, string>;
  }>;
  const salida: unknown[] = [];
  for (const a of lote) {
    let mensaje: string | null = null, error: string | null = null;
    try {
      if (!key) throw new Error("Falta BIRD_API_KEY");
      const parametros = { ...a.parametros };
      if (a.prueba && parametros.nombre) parametros.nombre = `PRUEBA ${parametros.nombre}`;
      const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": a.llave },
        body: JSON.stringify({
          from: p.whatsapp_remitente, to: a.para, reference: `aviso-${a.id}${a.prueba ? "-prueba" : ""}`,
          tags: [{ name: "tipo", value: `aviso_${a.tipo}` }],
          template: { slug: a.plantilla, language: "es", parameters: parametros },
        }),
      });
      const res = await r.json().catch(() => ({}));
      if (r.ok) mensaje = res.id || res.message_id || "aceptado";
      else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
    } catch (e) {
      error = String((e as Error).message || e);
    }
    await sql`select privado.fn_aviso_resultado(${a.id}, ${mensaje}, ${error})`;
    salida.push({ id: a.id, ok: !!mensaje, error });
  }
  return json({ resultado: "ok", enviados: salida });
});
