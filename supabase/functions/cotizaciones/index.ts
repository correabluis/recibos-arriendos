// Función «cotizaciones» (Luis 2026-12-05). Una sola puerta para:
//  - El proponente (sin usuario), con su clave personal: ver, guardar, adjuntar, proponer, firmar, pdf.
//  - El aplicativo (usuario con sesión): enviar, invitar/reenviar, subir documento de una oferta, ver PDF.
// Solo código: plantilla, dirección de la página y textos salen de la base (maestros.parametro_texto).
import { createClient } from "npm:@supabase/supabase-js@2";
import postgres from "npm:postgres@3.4.4";
import { generarOferta, fechaHoraLarga, puntos } from "./pdf.ts";

const URL_SB = Deno.env.get("SUPABASE_URL")!;
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2 });
const sb = createClient(URL_SB, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, apikey, x-client-info", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json", ...CORS } });
const sha256 = async (b: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b))).map((x) => x.toString(16).padStart(2, "0")).join("");
const limpiaErr = (e: unknown) => String((e as Error)?.message || e).replace(/^.*?ERROR:\s*/, "").slice(0, 400);
const TIPOS_ADJ: Record<string, string> = { "application/pdf": "pdf", "image/jpeg": "jpg", "image/png": "png" };

function celularE164(v?: string | null): string | null {
  const d = String(v || "").replace(/\D/g, "");
  if (d.length === 10 && d.startsWith("3")) return "+57" + d;
  if (d.length === 12 && d.startsWith("573")) return "+" + d;
  return null;
}
// 2026-12-07 (regla de oro, 0063): textos, listas y meses de los documentos
// deno-lint-ignore no-explicit-any
async function textosPdf(): Promise<any> {
  const [{ t }] = await sql`select tesoreria.fn_textos_pdf() as t`;
  if (!Array.isArray(t?.meses) || t.meses.length !== 12) throw new Error("Faltan los nombres de los meses (captura.mes_nombre)");
  return t;
}
async function textos(claves: string[]) {
  return Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave = any(${claves})`).map((r) => [r.clave, r.valor]));
}

// ---------- WhatsApp: envía el enlace personal de una oferta ----------
async function enviarWhatsApp(ofertaId: number, token: string, usuario: string | null) {
  const [o] = await sql`
    select o.id, vo.codigo, vs.codigo as solicitud, vs.objeto, vs.fecha_limite, t.id as tercero_id,
           coalesce(t.nombre_trato, t.nombre_mostrar) as nombre, ts.nombre_mostrar as sociedad, i.direccion,
           coalesce(i.municipio, (select valor from maestros.parametro_texto where clave = 'pdf_ciudad_expedicion')) as municipio
      from obras.oferta o join obras.v_oferta vo on vo.id = o.id join obras.v_solicitud_cotizacion vs on vs.id = o.solicitud_id
      join obras.obra ob on ob.id = vs.obra_id left join maestros.inmueble i on i.id = ob.inmueble_id
      join maestros.entidad_propia ep on ep.id = ob.entidad_propia_id join maestros.tercero ts on ts.id = ep.tercero_id
      join maestros.tercero t on t.id = o.tercero_id where o.id = ${ofertaId}`;
  const p = await textos(["whatsapp_remitente", "bird_region", "plantilla_cotizacion", "url_cotizar"]);
  const enlace = (p.url_cotizar || "") + token;
  const tx = await textosPdf();
  const [dest] = await sql`select valor from maestros.tercero_contacto where tercero_id = ${o.tercero_id} and vigente and tipo = 'celular'
                           order by para_whatsapp desc, principal desc, id limit 1`;
  const para = celularE164(dest?.valor);
  const key = Deno.env.get("BIRD_API_KEY");
  let error: string | null = null, id: string | null = null;
  if (!para) error = "El proponente no tiene celular en Terceros";
  else if (!key) error = "Falta BIRD_API_KEY";
  else if (!p.plantilla_cotizacion) error = "Falta plantilla_cotizacion en maestros.parametro_texto";
  else if (!(await sql`select privado.fn_whatsapp_en_horario() as ok`)[0].ok) error = "fuera_de_horario";
  else {
    const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || p.bird_region || "us1";
    const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `cotizacion/${ofertaId}/${token.slice(0, 8)}` },
      body: JSON.stringify({
        from: p.whatsapp_remitente, to: para, reference: o.codigo, tags: [{ name: "tipo", value: "solicitud_cotizacion" }],
        template: { slug: p.plantilla_cotizacion, language: "es", parameters: {
          nombre: o.nombre, sociedad: o.sociedad, objeto: String(o.objeto).replace(/^./, (x: string) => x.toLowerCase()).slice(0, 200),
          codigo: o.solicitud, direccion: o.direccion ? `${o.direccion}, ${o.municipio}` : o.municipio,
          fecha_limite: fechaHoraLarga(o.fecha_limite, tx.meses), button_url: token } },
      }),
    });
    const res = await r.json().catch(() => ({}));
    if (r.ok) id = res.id || "aceptado";
    else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
  }
  await sql`insert into obras.oferta_envio (oferta_id, telefono, mensaje_bird_id, error, enviado_por) values (${ofertaId}, ${para}, ${id}, ${error}, ${usuario})`;
  return { oferta_id: ofertaId, codigo: o.codigo, proponente: o.nombre, telefono: para, enviado: !!id, error, enlace,
    texto: `Hola, ${o.nombre}. ${o.sociedad} le solicita cotización de ${String(o.objeto).toLowerCase()} (${o.solicitud}). Recibimos su oferta hasta el ${fechaHoraLarga(o.fecha_limite, tx.meses)}. Ingrese aquí: ${enlace}` };
}

async function subirArchivo(ruta: string, b64: string, tipo: string) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  if (bytes.length > 10 * 1024 * 1024) throw new Error("El archivo supera 10 MB");
  const up = await sb.storage.from("recibos").upload(ruta, bytes, { contentType: tipo, upsert: true });
  if (up.error) throw new Error("No se pudo guardar el archivo: " + up.error.message);
  return ruta;
}
const enlaceFirmado = async (ruta: string, nombre?: string) =>
  (await sb.storage.from("recibos").createSignedUrl(ruta, 3600, nombre ? { download: nombre } : undefined)).data?.signedUrl ?? null;

// ---------- Lado del proponente ----------
async function publico(a: string, t: string, b: Record<string, unknown>) {
  if (!t || t.length < 20) return json({ error: "enlace_invalido" }, 403);
  if (a === "ver") {
    const [{ r }] = await sql`select privado.fn_cot_publica_ver(${t}) as r`;
    return json(r, r?.error ? 403 : 200);
  }
  if (a === "guardar") {
    await sql`select privado.fn_cot_publica_guardar(${t}, ${sql.json(b.datos as object)})`;
    return json({ ok: true });
  }
  if (a === "proponer") {
    const [{ r }] = await sql`select privado.fn_cot_publica_proponer(${t}, ${sql.json(b.datos as object)}) as r`;
    return json(r);
  }
  if (a === "adjunto") {
    const tipo = String(b.tipo || ""); if (!TIPOS_ADJ[tipo]) return json({ error: "Solo PDF, JPG o PNG" }, 400);
    const [{ r }] = await sql`select privado.fn_cot_publica_ver(${t}) as r`;
    if (r?.error) return json(r, 403);
    const ruta = await subirArchivo(`cotizaciones/${r.oferta.codigo}/adjunto-proponente-${Date.now()}.${TIPOS_ADJ[tipo]}`, String(b.base64 || ""), tipo);
    await sql`select privado.fn_cot_publica_guardar(${t}, ${sql.json({ ...(b.datos as object || {}), documento_path: ruta })})`;
    return json({ ok: true });
  }
  if (a === "firmar") {
    const out = await sql.begin(async (tx) => {
      const [{ r }] = await tx`select privado.fn_cot_publica_ver(${t}) as r`;
      if (r?.error) throw new Error("Enlace no válido");
      const [x] = await tx`select now() as ahora, o.id, t.tipo_doc, t.num_doc, t.dv, ep.logo, ep.logo_mime, ts.tipo_persona,
                                  (select telefono from obras.oferta_envio e where e.oferta_id = o.id and e.mensaje_bird_id is not null order by e.id desc limit 1) as telefono
                             from obras.oferta o join maestros.tercero t on t.id = o.tercero_id
                             join obras.solicitud_cotizacion s on s.id = o.solicitud_id join obras.obra ob on ob.id = s.obra_id
                             join maestros.entidad_propia ep on ep.id = ob.entidad_propia_id join maestros.tercero ts on ts.id = ep.tercero_id
                            where o.id = privado.fn_cot_oferta_por_token(${t}) for update of o`;
      r.proponente = { ...r.proponente, tipo_doc: x.tipo_doc, num_doc: x.num_doc, dv: x.dv };
      const bytes = await generarOferta({ ...r, firmado_en: x.ahora, telefono: x.telefono, tx: await textosPdf(),
        logo: x.logo && x.tipo_persona === "juridica" ? { bytes: new Uint8Array(x.logo), mime: x.logo_mime || "image/jpeg" } : null });
      const ruta = `cotizaciones/${r.oferta.codigo}/oferta-firmada-${Date.now()}.pdf`;
      await subirArchivo(ruta, btoa(Array.from(bytes, (c) => String.fromCharCode(c)).join("")), "application/pdf");
      const [{ f }] = await tx`select privado.fn_cot_publica_firmar(${t}, ${await sha256(bytes)}, ${ruta}) as f`;
      return { ...f, ruta, nombre: `Oferta ${r.oferta.codigo} ${puntos(r.oferta.total)} COP.pdf` };
    });
    return json({ ok: true, codigo: out.codigo, pdf: await enlaceFirmado(out.ruta, out.nombre) });
  }
  if (a === "pdf") {
    const [o] = await sql`select o.pdf_path, vo.codigo from obras.oferta o join obras.v_oferta vo on vo.id = o.id where o.id = privado.fn_cot_oferta_por_token(${t})`;
    if (!o?.pdf_path) return json({ error: "Aún no ha firmado" }, 404);
    return json({ pdf: await enlaceFirmado(o.pdf_path, `Oferta ${o.codigo}.pdf`) });
  }
  return json({ error: "Acción no válida" }, 400);
}

// ---------- Lado del aplicativo (con sesión) ----------
async function interno(a: string, jwt: string, b: Record<string, unknown>) {
  const us = createClient(URL_SB, Deno.env.get("SUPABASE_ANON_KEY")!, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${jwt}` } } });
  const { data: u } = await sb.auth.getUser(jwt);
  if (!u?.user) return json({ error: "Sesión no válida" }, 401);
  const rpc = async (fn: string, p: unknown) => { const { data, error } = await us.rpc(fn, { p }); if (error) throw new Error(error.message); return data; };
  // ¿Puede ver la solicitud de esta oferta? (la base lo decide con sus permisos)
  const puedeOferta = async (ofertaId: number) => {
    const [o] = await sql`select solicitud_id from obras.oferta where id = ${ofertaId}`;
    if (!o) throw new Error("La oferta no existe");
    await rpc("pg_cotizacion_detalle", { id: o.solicitud_id });
  };
  if (a === "enviar") {
    const r = await rpc("pg_cotizacion_enviar", { id: b.id });
    const envios = [];
    for (const of of r.ofertas) if (of.token) envios.push(await enviarWhatsApp(of.oferta_id, of.token, u.user.id));
    return json({ codigo: r.codigo, envios });
  }
  if (a === "invitar") {
    const r = await rpc("pg_cotizacion_invitar", b);
    return json(r.token ? await enviarWhatsApp(r.oferta_id, r.token, u.user.id) : { oferta_id: r.oferta_id, enviado: false, error: "Oferta por documento: digite la cotización del proponente" });
  }
  if (a === "subir_documento") {
    const ofertaId = Number(b.oferta_id); await puedeOferta(ofertaId);
    const tipo = String(b.tipo || ""); if (!TIPOS_ADJ[tipo]) return json({ error: "Solo PDF, JPG o PNG" }, 400);
    const [o] = await sql`select codigo from obras.v_oferta where id = ${ofertaId}`;
    const ruta = await subirArchivo(`cotizaciones/${o.codigo}/documento-proponente-${Date.now()}.${TIPOS_ADJ[tipo]}`, String(b.base64 || ""), tipo);
    return json({ documento_path: ruta });
  }
  if (a === "ver_archivo") {
    const ofertaId = Number(b.oferta_id); await puedeOferta(ofertaId);
    const [o] = await sql`select o.pdf_path, o.documento_path, vo.codigo from obras.oferta o join obras.v_oferta vo on vo.id = o.id where o.id = ${ofertaId}`;
    const ruta = b.cual === "documento" ? o.documento_path : o.pdf_path;
    if (!ruta) return json({ error: "No hay archivo" }, 404);
    return json({ url: await enlaceFirmado(ruta) });
  }
  return json({ error: "Acción no válida" }, 400);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  try {
    const b = await req.json().catch(() => ({})) as Record<string, unknown>;
    const a = String(b.accion || "");
    const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    if (["enviar", "invitar", "subir_documento", "ver_archivo"].includes(a)) return await interno(a, jwt, b);
    return await publico(a, String(b.t || ""), b);
  } catch (e) {
    console.error(e);
    return json({ error: limpiaErr(e) }, 400);
  }
});
