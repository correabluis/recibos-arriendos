// Respuesta automática a interesados que escriben desde un anuncio de Meta (clic a WhatsApp).
// La llama el disparador de captura.whatsapp_entrante con el id del mensaje ya guardado y verificado
// por bird-whatsapp-entrante. No confía en nada de lo que llega en la petición: relee el mensaje en la
// base, exige que venga de un anuncio (referral.source_type = 'ad') y responde UNA sola vez por contacto.
import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
// Línea(s) de la empresa en Bird: maestros.parametro_texto.whatsapp_remitente (fase 1 regla de oro, 0056).
// Se relee cada minuto; varias líneas van separadas por coma.
let lineasCache: { v: string[]; t: number } | null = null;
async function lineas(): Promise<string[]> {
  if (lineasCache && Date.now() - lineasCache.t < 60_000) return lineasCache.v;
  const [p] = await sql`select valor from maestros.parametro_texto where clave = 'whatsapp_remitente'`;
  const v = String(p?.valor ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  lineasCache = { v, t: Date.now() };
  return v;
}

async function enviar(linea: string, to: string, contenido: Record<string, unknown>, citar?: string) {
  const llave = Deno.env.get("BIRD_API_KEY");
  if (!llave) return { ok: false, error: "sin_llave" };
  const region = llave.match(/^b[km]_(us1|eu1)_/)?.[1] ?? "us1";
  const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${llave}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      to, from: linea, ...contenido,
      ...(citar ? { in_reply_to_message_id: citar } : {}),
      tags: [{ name: "tipo", value: "interesado_locales" }],
    }),
  });
  const cuerpo = await r.text();
  let id: string | undefined;
  try { id = JSON.parse(cuerpo)?.id; } catch { /* nada */ }
  return r.ok ? { ok: true, id } : { ok: false, error: `${r.status} ${cuerpo.slice(0, 300)}` };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Método no permitido", { status: 405 });
  let capturaId: number;
  try { capturaId = Number((await req.json())?.captura_id); } catch { return new Response("JSON inválido", { status: 400 }); }
  if (!Number.isInteger(capturaId) || capturaId <= 0) return new Response("captura_id inválido", { status: 400 });

  const [ev] = await sql`select id, payload from captura.whatsapp_entrante where id = ${capturaId}`;
  if (!ev) return new Response("no existe", { status: 404 });
  const d = ev.payload?.data ?? {};
  const ref = d.referral ?? {};
  if (ev.payload?.type !== "whatsapp.received" || !(await lineas()).includes(d?.to?.phone_number) || ref.source_type !== "ad") {
    return new Response("no aplica", { status: 200 });
  }
  const telefono: string | null = d?.from?.phone_number ?? null;
  const bsuid: string | null = d?.from?.bsuid ?? null;
  const destino = telefono ?? bsuid;
  if (!destino) return new Response("sin contacto", { status: 200 });

  // Registro idempotente: si el contacto ya existe, no se vuelve a responder.
  const nuevos = await sql`
    insert into arriendos.interesado (telefono, bsuid, nombre_whatsapp, texto_inicial, anuncio_id, anuncio_url, captura_id)
    values (${telefono}, ${bsuid}, ${d?.from?.display_name ?? null}, ${d?.text?.body ?? null},
            ${ref.source_id ?? null}, ${ref.source_url ?? null}, ${ev.id})
    on conflict ((coalesce(telefono, bsuid))) do nothing returning id`;
  if (nuevos.length === 0) return new Response("ya registrado", { status: 200 });
  const interesadoId = nuevos[0].id;

  const [{ texto }] = await sql`select arriendos.fn_texto_respuesta_anuncio() as texto`;
  if (!texto) {
    await sql`update arriendos.interesado set notas = 'Sin oferta vigente: no se respondió', updated_at = now() where id = ${interesadoId}`;
    return new Response("sin oferta", { status: 200 });
  }
  const fotos = await sql`select url from arriendos.anuncio_foto where activa order by orden`;

  const resultados: unknown[] = [];
  resultados.push({ texto: await enviar(d.to.phone_number, destino, { text: { body: texto, preview_url: true } }, d.whatsapp_id) });
  for (const f of fotos) resultados.push({ foto: f.url, ...(await enviar(d.to.phone_number, destino, { image: { url: f.url } })) });

  const todoOk = resultados.every((r: any) => (r.texto ?? r).ok);
  await sql`update arriendos.interesado
            set estado = ${todoOk ? "respondido" : "nuevo"},
                respuesta_enviada_en = ${todoOk ? new Date() : null},
                envio_resultado = ${sql.json(resultados)}, updated_at = now()
            where id = ${interesadoId}`;
  return new Response(todoOk ? "respondido" : "error_envio", { status: 200 });
});
