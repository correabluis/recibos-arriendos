// Función «cotizaciones» (Luis 2026-12-05). Una sola puerta para:
//  - El proponente (sin usuario), con su clave personal: ver, guardar, adjuntar, proponer, firmar, pdf.
//  - El aplicativo (usuario con sesión): enviar, invitar/reenviar, subir documento de una oferta, ver PDF.
// Solo código: plantilla, dirección de la página y textos salen de la base (maestros.parametro_texto).
// 2026-12-10 (Luis, opción B, SQL 0232/0233): al enviar se genera por proponente el PDF de la SOLICITUD con el membrete de la
// sociedad y su RUT anexo (siempre), firmado por quien pulsa «Enviar» (documentos.firma), archivado en Drive
// (inmueble › 12. Obra › 1. Cotizaciones › SC-xxx) y enviado por WhatsApp. El proponente puede responder en el enlace
// o subir su propia cotización («documento»); la oferta firmada y el documento propio también se archivan en Drive.
// 2026-12-10 (Luis, B2 opción B, SQL 0237): «Leer con IA» propone los precios de una cotización en formato propio; el usuario confirma.
// 2026-12-11 (Luis, opción A, SQL 0238/0239): «Emitir orden de compra» adjudica materiales con la regla del umbral; cada orden sale en PDF
// firmado por quien la emite, se archiva en Drive (carpeta de la solicitud) y se envía al proveedor por WhatsApp cuando Meta apruebe la plantilla.
import { createClient } from "npm:@supabase/supabase-js@2";
import postgres from "npm:postgres@3.4.4";
import Anthropic from "npm:@anthropic-ai/sdk@1.18.0";
import { generarOferta, fechaHoraLarga, puntos } from "./pdf.ts";
import { generarSolicitud } from "./pdf_solicitud.ts";
import { generarOrdenCompra } from "./pdf_oc.ts";
import { accessToken, ruta as rutaDrive, subir as subirDrive, nombreDrive } from "./drive.ts";
import { leerCotizacion, revisar, type Contexto } from "./ia.ts";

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
async function enviarWhatsApp(ofertaId: number, token: string, usuario: string | null, pdf: { id: number; ruta: string } | null = null) {
  const [o] = await sql`
    select o.id, vo.codigo, vs.codigo as solicitud, vs.objeto, vs.fecha_limite, vs.tipo, t.id as tercero_id,
           coalesce(t.nombre_trato, t.nombre_mostrar) as nombre, ts.nombre_mostrar as sociedad, i.direccion,
           coalesce(i.municipio, (select valor from maestros.parametro_texto where clave = 'pdf_ciudad_expedicion')) as municipio
      from obras.oferta o join obras.v_oferta vo on vo.id = o.id join obras.v_solicitud_cotizacion vs on vs.id = o.solicitud_id
      join obras.obra ob on ob.id = vs.obra_id left join maestros.inmueble i on i.id = ob.inmueble_id
      join maestros.entidad_propia ep on ep.id = ob.entidad_propia_id join maestros.tercero ts on ts.id = ep.tercero_id
      join maestros.tercero t on t.id = o.tercero_id where o.id = ${ofertaId}`;
  const p = await textos(["whatsapp_remitente", "bird_region", "plantilla_cotizacion", "plantilla_cotizacion_pdf", "url_cotizar", "cot_detalle_materiales", "cot_detalle_mano_obra"]);
  // Con PDF y plantilla aprobada por Meta, el PDF (con el RUT) va como documento del mensaje; si no, la plantilla de siempre.
  const conPdf = !!(pdf && p.plantilla_cotizacion_pdf);
  const urlPdf = conPdf ? await enlaceFirmado(pdf!.ruta, undefined, 7 * 24 * 3600) : null;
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
        template: { slug: conPdf ? p.plantilla_cotizacion_pdf : p.plantilla_cotizacion, language: "es", parameters: {
          nombre: o.nombre, sociedad: o.sociedad, objeto: String(o.objeto).replace(/^./, (x: string) => x.toLowerCase()).slice(0, 200),
          codigo: o.solicitud, direccion: o.direccion ? `${o.direccion}, ${o.municipio}` : o.municipio,
          fecha_limite: fechaHoraLarga(o.fecha_limite, tx.meses), button_url: token,
          ...(conPdf ? { header_url: urlPdf, detalle: o.tipo === "materiales" ? p.cot_detalle_materiales : p.cot_detalle_mano_obra } : {}) } },
      }),
    });
    const res = await r.json().catch(() => ({}));
    if (r.ok) id = res.id || "aceptado";
    else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
  }
  await sql`insert into obras.oferta_envio (oferta_id, telefono, mensaje_bird_id, error, enviado_por, solicitud_pdf_id)
            values (${ofertaId}, ${para}, ${id}, ${error}, ${usuario}, ${pdf?.id ?? null})`;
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
const enlaceFirmado = async (ruta: string, nombre?: string, segundos = 3600) =>
  (await sb.storage.from("recibos").createSignedUrl(ruta, segundos, nombre ? { download: nombre } : undefined)).data?.signedUrl ?? null;
const aBase64 = (b: Uint8Array) => { let s = ""; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const fechaArchivo = (d: Date) => new Date(d.getTime() - 5 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "");
const llenar = (t: string, v: Record<string, string>) => String(t || "").replace(/\{(\w+)\}/g, (m, k) => (k in v ? v[k] : m));

// ---------- Drive: carpeta de la solicitud (inmueble › subcarpetas › «SC-xxx objeto») ----------
async function carpetaSolicitud(solicitudId: number): Promise<string> {
  const [s] = await sql`select s.drive_carpeta_id, ob.drive_carpeta_id as raiz, vs.codigo, s.objeto
                          from obras.solicitud_cotizacion s join obras.v_solicitud_cotizacion vs on vs.id = s.id
                          join obras.obra ob on ob.id = s.obra_id where s.id = ${solicitudId}`;
  if (s.drive_carpeta_id) return s.drive_carpeta_id;
  if (!s.raiz) throw new Error("La obra no tiene carpeta de Drive");
  const p = await textos(["drive_cot_subcarpetas", "drive_cot_carpeta_solicitud"]);
  const nombre = nombreDrive(llenar(p.drive_cot_carpeta_solicitud, { codigo: s.codigo, objeto: String(s.objeto).split(/[:·]/)[0] }), 90);
  const id = await rutaDrive(await accessToken(sql), s.raiz, [...String(p.drive_cot_subcarpetas || "").split("|"), nombre]);
  await sql`update obras.solicitud_cotizacion set drive_carpeta_id = ${id} where id = ${solicitudId} and drive_carpeta_id is null`;
  return id;
}
/** Archiva un archivo de la solicitud en Drive. Devuelve { drive_id } o { drive_error } (nunca detiene el envío). */
async function archivar(solicitudId: number, nombre: string, bytes: Uint8Array, mime: string) {
  try {
    const carpeta = await carpetaSolicitud(solicitudId);
    return { drive_id: await subirDrive(await accessToken(sql), carpeta, nombreDrive(nombre, 180), bytes, mime), drive_error: null };
  } catch (e) {
    console.error("archivar", e);
    return { drive_id: null, drive_error: limpiaErr(e).slice(0, 300) };
  }
}

// ---------- PDF de la solicitud para un proponente (membrete + RUT anexo + firma de quien envía) ----------
// deno-lint-ignore no-explicit-any
async function pdfSolicitud(ofertaId: number, token: string, userId: string, vista = false): Promise<any> {
  const [d] = await sql`
    select s.id as solicitud_id, vs.codigo, s.tipo, s.objeto, s.condiciones, s.fecha_limite, s.validez_dias, i.direccion, i.municipio,
           m.razon_social, m.tipo_doc, m.num_doc, m.dv, m.direccion as soc_direccion, m.telefono, m.correo,
           m.rut_documento_id, m.rut_fecha::text as rut_fecha, ep.logo, ep.logo_mime, vo.codigo as oferta_codigo,
           t.nombre_mostrar as prop_nombre, t.tipo_doc as prop_tipo_doc, t.num_doc as prop_num_doc, t.dv as prop_dv
      from obras.oferta o join obras.v_oferta vo on vo.id = o.id
      join obras.solicitud_cotizacion s on s.id = o.solicitud_id join obras.v_solicitud_cotizacion vs on vs.id = s.id
      join obras.obra ob on ob.id = s.obra_id left join maestros.inmueble i on i.id = ob.inmueble_id
      join maestros.entidad_propia ep on ep.id = ob.entidad_propia_id join privado.v_sociedad_membrete m on m.entidad_id = ep.id
      join maestros.tercero t on t.id = o.tercero_id where o.id = ${ofertaId}`;
  const [rut] = await sql`select archivo from documentos.documento_legal where id = ${d.rut_documento_id} and not anulado`;
  const [f] = await sql`select t.nombre_mostrar as nombre, t.tipo_doc, t.num_doc from maestros.usuario u join maestros.tercero t on t.id = u.tercero_id
                         where u.user_id = ${userId} and u.activo`;
  if (!f) throw new Error("Su usuario no tiene tercero: no puede firmar la solicitud");
  const renglones = await sql`
    select coalesce(a.codigo, m.codigo) as codigo, coalesce(a.descripcion, m.descripcion) as descripcion,
           coalesce(a.especificacion, m.especificacion) as especificacion, coalesce(a.unidad, m.unidad) as unidad,
           oi.ubicacion, x.cantidad, x.observacion, c.codigo || ' ' || c.nombre as capitulo
      from obras.solicitud_cotizacion_item x left join obras.obra_item oi on oi.id = x.obra_item_id
      left join obras.actividad a on a.id = oi.actividad_id left join obras.insumo m on m.id = x.insumo_id
      join obras.capitulo c on c.id = coalesce(a.capitulo_id, x.capitulo_id)
     where x.solicitud_id = ${d.solicitud_id} order by c.orden, x.orden`;
  const p = await textos(["url_cotizar", "cot_detalle_materiales", "cot_detalle_mano_obra", "drive_cot_archivo_solicitud"]);
  const [{ ahora }] = await sql`select now() as ahora`;
  const bytes = await generarSolicitud({
    s: { codigo: d.codigo, tipo: d.tipo, objeto: d.objeto, condiciones: d.condiciones, fecha_limite: d.fecha_limite, validez_dias: d.validez_dias, direccion: d.direccion, municipio: d.municipio },
    soc: { razon_social: d.razon_social, tipo_doc: d.tipo_doc, num_doc: d.num_doc, dv: d.dv, direccion: d.soc_direccion, telefono: d.telefono, correo: d.correo, rut_fecha: d.rut_fecha },
    logo: d.logo ? { bytes: new Uint8Array(d.logo), mime: d.logo_mime || "image/png" } : null,
    proponente: { nombre: d.prop_nombre, tipo_doc: d.prop_tipo_doc, num_doc: d.prop_num_doc, dv: d.prop_dv },
    renglones, firmante: f, firmado_en: ahora, enlace: vista ? "(enlace personal del proveedor)" : (p.url_cotizar || "") + token, rut: rut ? new Uint8Array(rut.archivo) : null,
    tx: { ...(await textosPdf()), detalle_materiales: p.cot_detalle_materiales, detalle_mano_obra: p.cot_detalle_mano_obra },
  });
  if (vista) return { bytes, nombre: `Vista previa ${d.oferta_codigo}.pdf` };
  const ruta = `cotizaciones/${d.oferta_codigo}/solicitud-${Date.now()}.pdf`;
  await subirArchivo(ruta, aBase64(bytes), "application/pdf");
  const nombre = llenar(p.drive_cot_archivo_solicitud, { fecha: fechaArchivo(new Date(ahora)), codigo: d.oferta_codigo, proponente: d.prop_nombre });
  const drive = await archivar(d.solicitud_id, nombre, bytes, "application/pdf");
  return { ruta, sha256: await sha256(bytes), ...drive };
}

// ---------- Orden de compra (0238/0239): PDF firmado, Drive y WhatsApp ----------
// deno-lint-ignore no-explicit-any
async function pdfOrdenCompra(ocId: number, userId: string, rpc: (fn: string, p: unknown) => Promise<any>) {
  const [d] = await sql`
    select v.codigo, v.oferta_codigo, v.cotizacion_proveedor, v.cotizacion_proveedor_fecha, v.solicitud_codigo, v.solicitud_id, s.objeto, v.forma_precio, v.tarifa_iva, v.subtotal, v.iva, v.total,
           v.plazo_entrega_dias, v.forma_pago, v.observacion, v.pdf_sha256, i.direccion, i.municipio,
           m.razon_social, m.tipo_doc, m.num_doc, m.dv, m.direccion as soc_direccion, m.telefono, m.correo, ep.logo, ep.logo_mime,
           t.nombre_mostrar as prov_nombre, t.tipo_doc as prov_tipo_doc, t.num_doc as prov_num_doc, t.dv as prov_dv
      from obras.v_orden_compra v join obras.solicitud_cotizacion s on s.id = v.solicitud_id
      join obras.obra ob on ob.id = v.obra_id left join maestros.inmueble i on i.id = ob.inmueble_id
      join maestros.entidad_propia ep on ep.id = v.entidad_propia_id join privado.v_sociedad_membrete m on m.entidad_id = ep.id
      join maestros.tercero t on t.id = v.tercero_id where v.id = ${ocId}`;
  if (!d) throw new Error("La orden de compra no existe");
  if (d.pdf_sha256) throw new Error("La orden de compra ya tiene su PDF firmado");
  const [f] = await sql`select t.nombre_mostrar as nombre, t.tipo_doc, t.num_doc from maestros.usuario u join maestros.tercero t on t.id = u.tercero_id
                         where u.user_id = ${userId} and u.activo`;
  if (!f) throw new Error("Su usuario no tiene tercero: no puede firmar la orden de compra");
  const renglones = await sql`
    select coalesce(a.codigo, m.codigo) as codigo, x.descripcion, x.unidad, x.cantidad, x.valor_unitario, x.valor, x.observacion,
           c.codigo || ' ' || c.nombre as capitulo
      from obras.orden_compra_item x left join obras.capitulo c on c.id = x.capitulo_id
      left join obras.insumo m on m.id = x.insumo_id left join obras.obra_item oi on oi.id = x.obra_item_id
      left join obras.actividad a on a.id = oi.actividad_id
     where x.orden_compra_id = ${ocId} order by c.orden nulls last, x.orden`;
  const [{ ahora }] = await sql`select now() as ahora`;
  const bytes = await generarOrdenCompra({
    oc: d, obra: { direccion: d.direccion, municipio: d.municipio },
    soc: { razon_social: d.razon_social, tipo_doc: d.tipo_doc, num_doc: d.num_doc, dv: d.dv, direccion: d.soc_direccion, telefono: d.telefono, correo: d.correo },
    logo: d.logo ? { bytes: new Uint8Array(d.logo), mime: d.logo_mime || "image/png" } : null,
    proveedor: { nombre: d.prov_nombre, tipo_doc: d.prov_tipo_doc, num_doc: d.prov_num_doc, dv: d.prov_dv },
    renglones, firmante: f, firmado_en: ahora, tx: await textosPdf(),
  });
  const ruta = `ordenes_compra/${d.codigo}/oc-firmada-${Date.now()}.pdf`;
  await subirArchivo(ruta, aBase64(bytes), "application/pdf");
  const p = await textos(["drive_oc_archivo"]);
  const nombre = llenar(p.drive_oc_archivo || "{fecha} {codigo} Orden de compra {proveedor}.pdf",
    { fecha: fechaArchivo(new Date(ahora)), codigo: d.codigo, proveedor: d.prov_nombre, total: puntos(d.total) });
  const drive = await archivar(d.solicitud_id, nombre, bytes, "application/pdf");
  const huella = await sha256(bytes);
  await rpc("pg_orden_compra_registrar_pdf", { orden_compra_id: ocId, pdf_path: ruta, sha256: huella, drive_id: drive.drive_id });
  return { ruta, sha256: huella, ...drive, nombre: `${d.codigo} ${d.prov_nombre}.pdf` };
}

async function enviarOrdenCompra(ocId: number, usuario: string) {
  const [o] = await sql`select v.codigo, v.total, v.pdf_path, v.tercero_id, coalesce(t.nombre_trato, t.nombre_mostrar) as nombre, ts.nombre_mostrar as sociedad
                          from obras.v_orden_compra v join maestros.tercero t on t.id = v.tercero_id
                          join maestros.entidad_propia ep on ep.id = v.entidad_propia_id join maestros.tercero ts on ts.id = ep.tercero_id
                         where v.id = ${ocId} and v.estado <> 'anulada'`;
  if (!o) throw new Error("La orden de compra no existe o está anulada");
  if (!o.pdf_path) throw new Error("La orden de compra aún no tiene su PDF firmado");
  const p = await textos(["whatsapp_remitente", "bird_region", "plantilla_orden_compra"]);
  const [dest] = await sql`select valor from maestros.tercero_contacto where tercero_id = ${o.tercero_id} and vigente and tipo = 'celular'
                           order by para_whatsapp desc, principal desc, id limit 1`;
  const para = celularE164(dest?.valor);
  const urlPdf = await enlaceFirmado(o.pdf_path, `${o.codigo}.pdf`, 7 * 24 * 3600);
  const key = Deno.env.get("BIRD_API_KEY");
  let error: string | null = null, id: string | null = null;
  if (!para) error = "El proveedor no tiene celular en Terceros";
  else if (!p.plantilla_orden_compra) error = "La plantilla de WhatsApp de la orden de compra aún no está aprobada";
  else if (!key) error = "Falta BIRD_API_KEY";
  else if (!(await sql`select privado.fn_whatsapp_en_horario() as ok`)[0].ok) error = "fuera_de_horario";
  else {
    const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || p.bird_region || "us1";
    const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `orden_compra/${ocId}/${Date.now()}` },
      body: JSON.stringify({
        from: p.whatsapp_remitente, to: para, reference: o.codigo, tags: [{ name: "tipo", value: "orden_compra" }],
        template: { slug: p.plantilla_orden_compra, language: "es", parameters: {
          nombre: o.nombre, sociedad: o.sociedad, codigo: o.codigo, total: puntos(o.total) + " COP", header_url: urlPdf } },
      }),
    });
    const res = await r.json().catch(() => ({}));
    if (r.ok) id = res.id || "aceptado";
    else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
  }
  await sql`insert into obras.orden_compra_envio (orden_compra_id, telefono, mensaje_bird_id, error, enviado_por) values (${ocId}, ${para}, ${id}, ${error}, ${usuario})`;
  if (id) await sql`update obras.orden_compra set enviada_en = now() where id = ${ocId}`;
  return { orden_compra_id: ocId, codigo: o.codigo, proveedor: o.nombre, telefono: para, enviado: !!id, error,
    texto: `Hola, ${o.nombre}. ${o.sociedad} le envía la orden de compra ${o.codigo} por ${puntos(o.total)} COP, firmada electrónicamente. Descárguela aquí (enlace válido 7 días): ${urlPdf}` };
}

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
    // Oferta firmada también a Drive, en la carpeta de la solicitud
    try {
      const [o] = await sql`select o.id, o.solicitud_id, t.nombre_mostrar, vo.codigo, vo.total from obras.oferta o join obras.v_oferta vo on vo.id = o.id
                             join maestros.tercero t on t.id = o.tercero_id where o.id = privado.fn_cot_oferta_por_token(${t})`;
      const { data } = await sb.storage.from("recibos").download(out.ruta);
      if (data) {
        const p = await textos(["drive_cot_archivo_oferta"]);
        const nombre = llenar(p.drive_cot_archivo_oferta, { fecha: fechaArchivo(new Date()), codigo: o.codigo, proponente: o.nombre_mostrar, total: puntos(o.total) });
        const dr = await archivar(o.solicitud_id, nombre, new Uint8Array(await data.arrayBuffer()), "application/pdf");
        if (dr.drive_id) await sql`update obras.oferta set pdf_drive_id = ${dr.drive_id} where id = ${o.id}`;
      }
    } catch (e) { console.error("oferta a Drive", e); }
    return json({ ok: true, codigo: out.codigo, pdf: await enlaceFirmado(out.ruta, out.nombre) });
  }
  if (a === "solicitud") {
    // PDF de la solicitud que recibió este proponente (membrete y RUT de la sociedad anexo)
    const [o] = await sql`select sp.pdf_path, vo.codigo from obras.oferta_solicitud_pdf sp join obras.v_oferta vo on vo.id = sp.oferta_id
                           where sp.oferta_id = privado.fn_cot_oferta_por_token(${t}) order by sp.id desc limit 1`;
    if (!o?.pdf_path) return json({ error: "Esta solicitud no tiene PDF" }, 404);
    return json({ pdf: await enlaceFirmado(o.pdf_path, `Solicitud ${o.codigo} con RUT.pdf`) });
  }
  if (a === "documento") {
    // «Subir mi cotización»: el proponente entrega su propia cotización (PDF o imagen) y la acepta como su oferta
    const tipo = String(b.tipo || ""); if (!TIPOS_ADJ[tipo]) return json({ error: "Solo PDF, JPG o PNG" }, 400);
    const [{ r }] = await sql`select privado.fn_cot_publica_ver(${t}) as r`;
    if (r?.error) return json(r, 403);
    const bytes = Uint8Array.from(atob(String(b.base64 || "")), (c) => c.charCodeAt(0));
    const ext = TIPOS_ADJ[tipo];
    const ruta = await subirArchivo(`cotizaciones/${r.oferta.codigo}/cotizacion-propia-${Date.now()}.${ext}`, String(b.base64 || ""), tipo);
    const huella = await sha256(bytes);
    const [{ f }] = await sql`select privado.fn_cot_publica_documento(${t}, ${ruta}, ${huella}, ${String(b.observacion || "")}) as f`;
    const p = await textos(["drive_cot_archivo_documento"]);
    const [o] = await sql`select o.id, o.solicitud_id, t.nombre_mostrar from obras.oferta o join maestros.tercero t on t.id = o.tercero_id
                           where o.id = privado.fn_cot_oferta_por_token(${t})`;
    const nombre = llenar(p.drive_cot_archivo_documento, { fecha: fechaArchivo(new Date()), codigo: r.oferta.codigo, proponente: o.nombre_mostrar, ext });
    const dr = await archivar(o.solicitud_id, nombre, bytes, tipo);
    if (dr.drive_id) await sql`update obras.oferta set documento_drive_id = ${dr.drive_id} where id = ${o.id}`;
    return json({ ok: true, codigo: f.codigo });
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
    for (const of of r.ofertas) {
      if (!of.token) continue;
      // PDF de la solicitud con RUT anexo, firmado por quien envía; si algo falla se informa y se envía el enlace igual
      let pdf: { id: number; ruta: string } | null = null, errPdf: string | null = null, errDrive: string | null = null;
      try {
        const x = await pdfSolicitud(of.oferta_id, of.token, u.user.id);
        const reg = await rpc("pg_cotizacion_registrar_pdf", { oferta_id: of.oferta_id, pdf_path: x.ruta, sha256: x.sha256, drive_id: x.drive_id, drive_error: x.drive_error });
        pdf = { id: reg.id, ruta: x.ruta }; errDrive = x.drive_error;
      } catch (e) { console.error("pdfSolicitud", e); errPdf = limpiaErr(e); }
      envios.push({ ...(await enviarWhatsApp(of.oferta_id, of.token, u.user.id, pdf)), pdf: !!pdf, error_pdf: errPdf, error_drive: errDrive });
    }
    return json({ codigo: r.codigo, envios });
  }
  if (a === "invitar") {
    const r = await rpc("pg_cotizacion_invitar", b);
    if (!r.token) return json({ oferta_id: r.oferta_id, enviado: false, error: "Oferta por documento: digite la cotización del proponente" });
    let pdf: { id: number; ruta: string } | null = null, errPdf: string | null = null;
    const [en] = await sql`select s.enviada_en from obras.oferta o join obras.solicitud_cotizacion s on s.id = o.solicitud_id where o.id = ${r.oferta_id}`;
    if (en?.enviada_en) {
      try {
        const x = await pdfSolicitud(r.oferta_id, r.token, u.user.id);
        const reg = await rpc("pg_cotizacion_registrar_pdf", { oferta_id: r.oferta_id, pdf_path: x.ruta, sha256: x.sha256, drive_id: x.drive_id, drive_error: x.drive_error });
        pdf = { id: reg.id, ruta: x.ruta };
      } catch (e) { console.error("pdfSolicitud", e); errPdf = limpiaErr(e); }
    }
    return json({ ...(await enviarWhatsApp(r.oferta_id, r.token, u.user.id, pdf)), pdf: !!pdf, error_pdf: errPdf });
  }
  if (a === "recibida") {
    // Cotización que el proveedor mandó por fuera (WhatsApp o correo): se registra sin enviarle nada.
    // Archivo con su huella, copia en Drive y constancia de recibido firmada por el usuario (Ley 527/1999).
    const solicitudId = Number(b.solicitud_id), terceroId = Number(b.tercero_id);
    const tipo = String(b.tipo || ""); if (!TIPOS_ADJ[tipo]) return json({ error: "Solo PDF, JPG o PNG" }, 400);
    await rpc("pg_cotizacion_detalle", { id: solicitudId });
    const [t] = await sql`select nombre_mostrar from maestros.tercero where id = ${terceroId}`;
    if (!t) return json({ error: "Escoja el proveedor" }, 400);
    const [ya] = await sql`select 1 from obras.oferta where solicitud_id = ${solicitudId} and tercero_id = ${terceroId} and estado = 'vigente'
                            and not (canal = 'documento' and documento_path is null and digitada_en is null)`;
    if (ya) return json({ error: "Ese proveedor ya tiene una oferta con cotización en esta solicitud." }, 400);
    const [s] = await sql`select codigo from obras.v_solicitud_cotizacion where id = ${solicitudId}`;
    const bytes = Uint8Array.from(atob(String(b.base64 || "")), (c) => c.charCodeAt(0));
    const ruta = await subirArchivo(`cotizaciones/${s.codigo}/recibida-${terceroId}-${Date.now()}.${TIPOS_ADJ[tipo]}`, String(b.base64 || ""), tipo);
    const p = await textos(["drive_cot_archivo_documento"]);
    const nombre = llenar(p.drive_cot_archivo_documento, { fecha: fechaArchivo(new Date()), codigo: s.codigo, proponente: t.nombre_mostrar, ext: TIPOS_ADJ[tipo] });
    const dr = await archivar(solicitudId, nombre, bytes, tipo);
    const r = await rpc("pg_cotizacion_recibida", { solicitud_id: solicitudId, tercero_id: terceroId, documento_path: ruta, sha256: await sha256(bytes), drive_id: dr.drive_id });
    return json({ ...r, error_drive: dr.drive_error });
  }
  if (a === "subir_documento") {
    const ofertaId = Number(b.oferta_id); await puedeOferta(ofertaId);
    const tipo = String(b.tipo || ""); if (!TIPOS_ADJ[tipo]) return json({ error: "Solo PDF, JPG o PNG" }, 400);
    const [o] = await sql`select codigo from obras.v_oferta where id = ${ofertaId}`;
    const ruta = await subirArchivo(`cotizaciones/${o.codigo}/documento-proponente-${Date.now()}.${TIPOS_ADJ[tipo]}`, String(b.base64 || ""), tipo);
    return json({ documento_path: ruta });
  }
  if (a === "leer_ia") {
    // Propuesta de precios leída con IA (0237). No guarda precios: los devuelve para que el usuario los revise y guarde.
    const ctx = await rpc("pg_oferta_lectura_ia_contexto", { oferta_id: Number(b.oferta_id) }) as Contexto & { oferta_id: number; documento_path: string };
    const { data: f, error: ef } = await sb.storage.from("recibos").download(ctx.documento_path);
    if (ef || !f) return json({ error: "No se pudo abrir el archivo de la cotización" }, 400);
    const bytes = new Uint8Array(await f.arrayBuffer());
    const ext = ctx.documento_path.split(".").pop()!.toLowerCase();
    const mime = ({ pdf: "application/pdf", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png" } as Record<string, string>)[ext];
    if (!mime) return json({ error: "Solo se leen PDF, JPG o PNG" }, 400);
    const huella = await sha256(bytes);
    const p = await textos(["ia_cot_modelo", "ia_cot_esfuerzo", "ia_cot_respaldo", "ia_cot_max_tokens", "ia_cot_instrucciones"]);
    if (!p.ia_cot_modelo || !p.ia_cot_instrucciones) return json({ error: "Faltan los parámetros de la IA (SQL 0237)" }, 400);
    const [trm] = await sql`select valor from tesoreria.parametro where clave = 'ia_cop_por_usd_estimado' and vigente_desde <= current_date order by vigente_desde desc limit 1`;
    const cop = (usd: number | null) => usd == null || !trm ? null : Math.round(usd * Number(trm.valor));
    // El mismo archivo ya leído con el mismo modelo no se paga otra vez (salvo «Leer de nuevo»)
    if (!b.repetir) {
      const [ya] = await sql`select id, resultado, costo_usd, creado_en from obras.oferta_lectura_ia where oferta_id = ${ctx.oferta_id}
                              and documento_sha256 = ${huella} and modelo = ${p.ia_cot_modelo} and resultado is not null order by id desc limit 1`;
      if (ya) return json({ lectura_id: ya.id, reutilizada: true, leida_en: ya.creado_en, propuesta: ya.resultado, revision: revisar(ctx, ya.resultado), costo_cop: 0 });
    }
    const key = Deno.env.get("ANTHROPIC_API_KEY");
    if (!key) return json({ error: "Falta la clave de la IA (secreto ANTHROPIC_API_KEY en Supabase)." }, 400);
    const par = { modelo: p.ia_cot_modelo, esfuerzo: p.ia_cot_esfuerzo || "medium", respaldo: p.ia_cot_respaldo || "",
      max_tokens: Number(p.ia_cot_max_tokens) || 16000, instrucciones: p.ia_cot_instrucciones };
    try {
      const x = await leerCotizacion(key, par, ctx, mime, aBase64(bytes));
      const clave = (k: string) => `ia_usd_mtok_${k}_${x.modelo_respuesta.replace(/[^a-z0-9]+/gi, "_").toLowerCase()}`;
      const pr = Object.fromEntries((await sql`select distinct on (clave) clave, valor from tesoreria.parametro
                  where clave in (${clave("entrada")}, ${clave("salida")}) and vigente_desde <= current_date order by clave, vigente_desde desc`).map((r) => [r.clave, Number(r.valor)]));
      const usd = pr[clave("entrada")] != null && pr[clave("salida")] != null
        ? (x.tokens_entrada * pr[clave("entrada")] + x.tokens_salida * pr[clave("salida")]) / 1e6 : null;
      const [l] = await sql`insert into obras.oferta_lectura_ia (oferta_id, documento_path, documento_sha256, modelo, modelo_respuesta, tokens_entrada, tokens_salida, costo_usd, resultado, solicitado_por)
                             values (${ctx.oferta_id}, ${ctx.documento_path}, ${huella}, ${par.modelo}, ${x.modelo_respuesta}, ${x.tokens_entrada}, ${x.tokens_salida}, ${usd}, ${sql.json(x.resultado)}, ${u.user.id})
                             returning id, creado_en`;
      return json({ lectura_id: l.id, reutilizada: false, leida_en: l.creado_en, propuesta: x.resultado, revision: revisar(ctx, x.resultado),
        modelo: x.modelo_respuesta, costo_usd: usd, costo_cop: cop(usd) });
    } catch (e) {
      const m = e instanceof Anthropic.APIError ? `IA ${e.status ?? ""}: ${limpiaErr(e)}` : limpiaErr(e);
      await sql`insert into obras.oferta_lectura_ia (oferta_id, documento_path, documento_sha256, modelo, error, solicitado_por)
                values (${ctx.oferta_id}, ${ctx.documento_path}, ${huella}, ${par.modelo}, ${m.slice(0, 500)}, ${u.user.id})`;
      return json({ error: m }, 400);
    }
  }
  if (a === "emitir_oc") {
    // Adjudica con la regla del umbral (o la asignación que el usuario cambió, con motivo) y emite una orden por proveedor
    const r = await rpc("pg_orden_compra_emitir", { solicitud_id: b.solicitud_id, asignacion: b.asignacion ?? undefined,
      motivo_cambio: b.motivo_cambio ?? undefined, observacion: b.observacion ?? undefined });
    const ordenes = [];
    for (const oc of r.ordenes) {
      let pdf = false, errPdf: string | null = null, errDrive: string | null = null, envio = null;
      try { const x = await pdfOrdenCompra(oc.id, u.user.id, rpc); pdf = true; errDrive = x.drive_error; }
      catch (e) { console.error("pdfOrdenCompra", e); errPdf = limpiaErr(e); }
      if (pdf) { try { envio = await enviarOrdenCompra(oc.id, u.user.id); } catch (e) { envio = { enviado: false, error: limpiaErr(e) }; } }
      ordenes.push({ ...oc, pdf, error_pdf: errPdf, error_drive: errDrive, envio });
    }
    return json({ mensaje: r.mensaje, adjudicacion_id: r.adjudicacion_id, ordenes });
  }
  if (a === "oc_pdf" || a === "oc_enviar") {
    const ocId = Number(b.orden_compra_id);
    const [oc] = await sql`select oc.pdf_path, f.solicitud_id, v.codigo, v.proveedor from obras.orden_compra oc join obras.oferta f on f.id = oc.oferta_id
                            join obras.v_orden_compra v on v.id = oc.id where oc.id = ${ocId}`;
    if (!oc) return json({ error: "La orden de compra no existe" }, 404);
    await rpc("pg_ordenes_compra_lista", { solicitud_id: oc.solicitud_id });   // permiso sobre la obra
    if (a === "oc_pdf" && oc.pdf_path) return json({ url: await enlaceFirmado(oc.pdf_path, `${oc.codigo} ${oc.proveedor}.pdf`) });
    const [us] = await sql`select rol from maestros.usuario where user_id = ${u.user.id} and activo`;
    if (us?.rol !== "admin") return json({ error: "Solo el administrador firma y envía órdenes de compra" }, 403);
    if (a === "oc_pdf") {
      const x = await pdfOrdenCompra(ocId, u.user.id, rpc);
      return json({ url: await enlaceFirmado(x.ruta, x.nombre), error_drive: x.drive_error });
    }
    return json(await enviarOrdenCompra(ocId, u.user.id));
  }
  if (a === "vista_solicitud") {
    // Vista previa del PDF de la solicitud (no firma, no guarda, no envía)
    const ofertaId = Number(b.oferta_id); await puedeOferta(ofertaId);
    const x = await pdfSolicitud(ofertaId, "", u.user.id, true) as { bytes: Uint8Array; nombre: string };
    return json({ nombre: x.nombre, base64: aBase64(x.bytes) });
  }
  if (a === "ver_archivo") {
    const ofertaId = Number(b.oferta_id); await puedeOferta(ofertaId);
    const [o] = await sql`select o.pdf_path, o.documento_path, vo.codigo from obras.oferta o join obras.v_oferta vo on vo.id = o.id where o.id = ${ofertaId}`;
    const [sp] = await sql`select pdf_path from obras.oferta_solicitud_pdf where oferta_id = ${ofertaId} order by id desc limit 1`;
    const ruta = b.cual === "documento" ? o.documento_path : b.cual === "solicitud" ? sp?.pdf_path : o.pdf_path;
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
    if (["enviar", "invitar", "recibida", "subir_documento", "ver_archivo", "vista_solicitud", "leer_ia", "emitir_oc", "oc_pdf", "oc_enviar"].includes(a)) return await interno(a, jwt, b);
    return await publico(a, String(b.t || ""), b);
  } catch (e) {
    console.error(e);
    return json({ error: limpiaErr(e) }, 400);
  }
});
