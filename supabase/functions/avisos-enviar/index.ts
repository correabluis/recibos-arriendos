// Función «avisos-enviar» (2026-12-07, decisión de Luis): envía SOLO los avisos que Luis aprobó en la pantalla «Avisos».
// Las reglas (Ley 2300, Ley 1581, cobro jurídico, agencia, modo prueba) viven en la base: privado.fn_avisos_tomar decide qué
// sale y a quién. En modo prueba todo llega a Luis («PRUEBA» delante del nombre o del asunto).
// 0115 (2026-12-08): canal correo (Gmail del buzón de la empresa, bandeja captura.correo_saliente, con adjuntos del storage)
// y WhatsApp con documento: si el aviso trae «ruta» (PDF en el bucket estados-cuenta), va como encabezado de la plantilla.
import postgres from "npm:postgres@3.4.4";
import { createClient } from "npm:@supabase/supabase-js@2";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

type Aviso = {
  id: number; tipo: string; canal: string; para: string; llave: string; plantilla: string; prueba: boolean;
  correo_saliente_id: number | null; parametros: Record<string, string>;
};

// ---------- Gmail ----------
async function tokenGoogle(secreto: string): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = ${secreto}`;
  if (!s) throw new Error(`Falta el permiso de Google del buzón (${secreto})`);
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Google no dio acceso al buzón: ${j.error_description || j.error || r.status}`);
  return j.access_token;
}
const b64 = (u: Uint8Array) => { let s = ""; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
const enc = (t: string) => b64(new TextEncoder().encode(t));
const cabecera = (t: string) => /^[\x20-\x7e]*$/.test(t) ? t : `=?UTF-8?B?${enc(t)}?=`;
const lineas76 = (s: string) => s.replace(/.{1,76}/g, "$&\r\n");

async function enviarCorreo(a: Aviso): Promise<{ id?: string; error?: string }> {
  const [cs] = await sql`select cs.*, b.direccion, b.secreto_vault, coalesce(t.nombre_mostrar, '') as remitente
    from captura.correo_saliente cs join captura.buzon b on b.id = cs.buzon_id
    left join maestros.entidad_propia ep on ep.id = cs.entidad_propia_id left join maestros.tercero t on t.id = ep.tercero_id
    where cs.id = ${a.correo_saliente_id}`;
  if (!cs) return { error: "No existe el correo en la bandeja de salida" };
  if (cs.estado !== "aprobado") return { error: `El correo está «${cs.estado}», no aprobado` };
  await sql`update captura.correo_saliente set estado = 'enviando', intentos = intentos + 1, error = null where id = ${cs.id}`;
  try {
    const para: string[] = a.prueba ? [a.para] : cs.para;
    const asunto = (a.prueba ? "PRUEBA · " : "") + cs.asunto;
    const cuerpo = (a.prueba ? `<p style="color:#a33"><b>Modo prueba:</b> en modo real este correo iría a ${cs.para.join(", ")}.</p>` : "") + cs.cuerpo_html;
    const limite = "lim_" + crypto.randomUUID().replace(/-/g, "");
    const partes: string[] = [
      `From: ${cabecera(cs.remitente)} <${cs.direccion}>`, `To: ${para.join(", ")}`,
      ...(cs.cc?.length && !a.prueba ? [`Cc: ${cs.cc.join(", ")}`] : []),
      `Subject: ${cabecera(asunto)}`, "MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${limite}"`, "",
      `--${limite}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", lineas76(enc(cuerpo)),
    ];
    for (const ad of (cs.adjuntos ?? []) as Array<{ nombre: string; bucket?: string; storage_path?: string; mime?: string }>) {
      if (!ad.storage_path) throw new Error(`Adjunto sin archivo: ${ad.nombre}`);
      const { data, error } = await sb.storage.from(ad.bucket ?? "estados-cuenta").download(ad.storage_path);
      if (error || !data) throw new Error(`No se pudo leer el adjunto ${ad.nombre}: ${error?.message ?? ""}`);
      partes.push(`--${limite}`, `Content-Type: ${ad.mime ?? "application/pdf"}; name="${cabecera(ad.nombre)}"`,
        `Content-Disposition: attachment; filename="${cabecera(ad.nombre)}"`, "Content-Transfer-Encoding: base64", "",
        lineas76(b64(new Uint8Array(await data.arrayBuffer()))));
    }
    partes.push(`--${limite}--`, "");
    const raw = enc(partes.join("\r\n")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const tk = await tokenGoogle(cs.secreto_vault);
    const r = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" }, body: JSON.stringify({ raw }) });
    const res = await r.json().catch(() => ({}));
    if (!r.ok || !res.id) throw new Error(`Gmail ${r.status}: ${(res?.error?.message || JSON.stringify(res)).toString().slice(0, 300)}`);
    await sql`update captura.correo_saliente set estado = 'enviado', enviado_en = now(), gmail_message_id = ${res.id},
              enviado_a = ${para}, modo = ${a.prueba ? "prueba" : "real"} where id = ${cs.id}`;
    return { id: res.id };
  } catch (e) {
    const error = String((e as Error).message || e).slice(0, 500);
    await sql`update captura.correo_saliente set estado = 'error', error = ${error} where id = ${cs.id}`;
    return { error };
  }
}

// ---------- WhatsApp (Bird) ----------
async function enviarWhatsapp(a: Aviso, key: string | undefined, region: string, remitente: string): Promise<{ id?: string; error?: string }> {
  if (!key) return { error: "Falta BIRD_API_KEY" };
  const parametros: Record<string, string> = { ...a.parametros };
  if (a.prueba && parametros.nombre) parametros.nombre = `PRUEBA ${parametros.nombre}`;
  // Documento del storage como encabezado de la plantilla (estado de cuenta): enlace firmado de 1 hora
  if (parametros.ruta) {
    const { data: f } = await sb.storage.from("estados-cuenta").createSignedUrl(parametros.ruta, 3600);
    if (!f?.signedUrl) return { error: "No se pudo crear el enlace del PDF" };
    parametros.header_url = f.signedUrl; parametros.header_filename = parametros.archivo || "documento.pdf";
    delete parametros.ruta; delete parametros.archivo;
  }
  const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": a.llave },
    body: JSON.stringify({
      from: remitente, to: a.para, reference: `aviso-${a.id}${a.prueba ? "-prueba" : ""}`,
      tags: [{ name: "tipo", value: `aviso_${a.tipo}` }],
      template: { slug: a.plantilla, language: "es", parameters: parametros },
    }),
  });
  const res = await r.json().catch(() => ({}));
  return r.ok ? { id: res.id || res.message_id || "aceptado" }
    : { error: `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}` };
}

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

  const lote = (await sql`select privado.fn_avisos_tomar(20) as l`)[0].l as Aviso[];
  const salida: unknown[] = [];
  for (const a of lote) {
    let r: { id?: string; error?: string };
    try {
      r = a.canal === "correo" ? await enviarCorreo(a) : await enviarWhatsapp(a, key, region, p.whatsapp_remitente);
    } catch (e) {
      r = { error: String((e as Error).message || e) };
    }
    await sql`select privado.fn_aviso_resultado(${a.id}, ${r.id ?? null}, ${r.error ?? null})`;
    salida.push({ id: a.id, canal: a.canal, ok: !!r.id, error: r.error ?? null });
  }
  return json({ resultado: "ok", enviados: salida });
});
