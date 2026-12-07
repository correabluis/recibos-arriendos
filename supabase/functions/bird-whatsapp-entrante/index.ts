// Receptor de mensajes de WhatsApp de Bird (evento whatsapp.received).
// Solo procesa las líneas de la empresa (parametro_texto.whatsapp_remitente). Verifica la firma (Standard Webhooks),
// guarda el evento tal como llega, lo procesa en la base y, si hay respuesta y llave de Bird, contesta.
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

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}
function bytesToB64(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
function igualSeguro(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function firmaValida(body: string, h: Headers, secreto: string): Promise<boolean> {
  const id = h.get("webhook-id");
  const ts = h.get("webhook-timestamp");
  const firmas = h.get("webhook-signature");
  if (!id || !ts || !firmas) return false;
  const ahora = Math.floor(Date.now() / 1000);
  if (Math.abs(ahora - Number(ts)) > 300) return false;
  const llave = await crypto.subtle.importKey(
    "raw", b64ToBytes(secreto.replace(/^whsec_/, "")),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const esperada = bytesToB64(
    await crypto.subtle.sign("HMAC", llave, new TextEncoder().encode(`${id}.${ts}.${body}`)),
  );
  return firmas.split(" ").some((f) => {
    const [ver, sig] = f.split(",");
    return ver === "v1" && sig !== undefined && igualSeguro(sig, esperada);
  });
}

async function responder(linea: string, telefono: string, texto: string, citar: string | undefined) {
  const llave = Deno.env.get("BIRD_API_KEY");
  if (!llave) return "sin_llave";
  const region = llave.match(/^b[km]_(us1|eu1)_/)?.[1] ?? "us1";
  const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${llave}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      to: telefono, from: linea, text: { body: texto },
      ...(citar ? { in_reply_to_message_id: citar } : {}),
      tags: [{ name: "flujo", value: "autorizacion-datos" }],
    }),
  });
  return r.ok ? "enviada" : `error_${r.status}`;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Método no permitido", { status: 405 });
  const secreto = Deno.env.get("BIRD_WEBHOOK_SECRET");
  if (!secreto) return new Response("Receptor sin configurar", { status: 503 });

  const body = await req.text();
  if (!(await firmaValida(body, req.headers, secreto))) {
    return new Response("Firma inválida", { status: 401 });
  }

  let ev: any;
  try { ev = JSON.parse(body); } catch { return new Response("JSON inválido", { status: 400 }); }
  const d = ev?.data ?? {};
  // Solo mensajes entrantes a las líneas de la empresa; lo demás se confirma y se descarta sin guardar.
  // Si la línea no está configurada en la base se responde 503 para que Bird reintente (no se pierde la firma).
  const misLineas = await lineas();
  if (!misLineas.length) return new Response("Línea sin configurar", { status: 503 });
  if (ev?.type !== "whatsapp.received" || !misLineas.includes(d?.to?.phone_number)) {
    return new Response("ok", { status: 200 });
  }

  const webhookId = req.headers.get("webhook-id")!;
  const filas = await sql`
    insert into captura.whatsapp_entrante (webhook_id, mensaje_bird_id, telefono_origen, payload)
    values (${webhookId}, ${d.whatsapp_id ?? null}, ${d?.from?.phone_number ?? null}, ${sql.json(ev)})
    on conflict (webhook_id) do nothing returning id`;
  if (filas.length === 0) return new Response("ok (repetido)", { status: 200 });

  const [{ r }] = await sql`select captura.fn_procesar_whatsapp(${filas[0].id}) as r`;
  let envio = "sin_respuesta";
  if (r?.responder && r?.telefono) {
    envio = await responder(d.to.phone_number, r.telefono, r.responder, d.whatsapp_id);
  }
  await sql`update captura.whatsapp_entrante
            set detalle = coalesce(detalle, '{}'::jsonb) || ${sql.json({ envio_respuesta: envio })}
            where id = ${filas[0].id}`;
  return new Response("ok", { status: 200 });
});
