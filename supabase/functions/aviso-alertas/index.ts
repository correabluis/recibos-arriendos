// Función «aviso-alertas» (2026-12-02, decisión de Luis): le manda a Luis por WhatsApp, a las 7:02 a. m.,
// SOLO las alertas nuevas de calidad.v_alerta (cánones, incrementos y calidad de datos).
// Reemplaza las tareas de Claude «Revisión diaria de cánones» y «Control de datos nocturno».
// Solo código: destinatario, remitente y plantilla salen de la base (regla de oro).
import postgres from "npm:postgres@3.4.4";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const SEV: Record<string, number> = { alta: 1, media: 2, baja: 3 };

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  const { ticket } = await req.json().catch(() => ({}));
  if (!ticket) return json({ error: "Falta ticket" }, 400);
  const tk = await sql`delete from privado.ticket_alertas where token = ${ticket}::uuid and expira > now() returning token`.catch(() => []);
  if (!tk.length) return json({ error: "Ticket inválido o vencido" }, 403);

  const vigentes = await sql`select clave, severidad, regla, referencia from calidad.v_alerta`;
  // Las que ya no están se olvidan: si vuelven a aparecer, se avisan otra vez.
  const claves = vigentes.map((a) => a.clave);
  await sql`delete from calidad.alerta_notificada where not (clave = any(${claves}::text[]))`;
  const avisadas = new Set((await sql`select clave from calidad.alerta_notificada`).map((r) => r.clave));
  const nuevas = vigentes.filter((a) => !avisadas.has(a.clave)).sort((a, b) => (SEV[a.severidad] ?? 9) - (SEV[b.severidad] ?? 9));
  if (!nuevas.length) return json({ resultado: "sin_nuevas" });

  // Resumen en una sola línea (WhatsApp no admite saltos de línea en las variables).
  let resumen = "";
  let n = 0;
  for (const a of nuevas) {
    const item = `${a.referencia}: ${a.regla.toLowerCase()} (${a.severidad})`;
    if ((resumen + "; " + item).length > 850) break;
    resumen = resumen ? resumen + "; " + item : item;
    n++;
  }
  if (n < nuevas.length) resumen += `; y ${nuevas.length - n} más`;

  const p = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto
    where clave in ('whatsapp_remitente','bird_region','plantilla_alertas','tercero_admin_tareas')`).map((r) => [r.clave, r.valor]));
  const [dest] = await sql`select t.nombre_trato, t.primer_nombre, c.valor from maestros.tercero t
    join maestros.tercero_contacto c on c.tercero_id = t.id and c.tipo = 'celular' and coalesce(c.vigente, true)
    where t.codigo = ${p.tercero_admin_tareas} order by c.para_whatsapp desc nulls last, c.principal desc nulls last limit 1`;
  let error: string | null = null, id: string | null = null;
  const key = Deno.env.get("BIRD_API_KEY");
  if (!key) error = "Falta BIRD_API_KEY";
  else if (!dest?.valor) error = "El administrador no tiene celular vigente";
  else {
    let tel = String(dest.valor).replace(/\D/g, "");
    if (tel.length === 10 && tel.startsWith("3")) tel = "57" + tel;
    const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || p.bird_region || "us1";
    const hoy = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
    const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `alertas/${hoy}/${nuevas.length}` },
      body: JSON.stringify({
        from: p.whatsapp_remitente, to: "+" + tel, reference: `alertas-${hoy}`,
        tags: [{ name: "tipo", value: "alertas_sistema" }],
        template: { slug: p.plantilla_alertas, language: "es", components: [{ type: "body", parameters: [
          { name: "nombre", type: "text", text: dest.nombre_trato || dest.primer_nombre || "Luis" },
          { name: "cantidad", type: "text", text: String(nuevas.length) },
          { name: "resumen", type: "text", text: resumen },
        ] }] },
      }),
    });
    const res = await r.json().catch(() => ({}));
    if (r.ok) id = res.id || "aceptado";
    else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
  }
  await sql`insert into calidad.aviso_alertas_log (cantidad, mensaje_bird_id, error) values (${nuevas.length}, ${id}, ${error})`;
  if (error) return json({ resultado: "error", error }, 500);
  for (const a of nuevas) await sql`insert into calidad.alerta_notificada (clave, mensaje_bird_id) values (${a.clave}, ${id}) on conflict do nothing`;
  return json({ resultado: "enviado", cantidad: nuevas.length, id });
});
