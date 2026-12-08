// Función «comprobante-ce»: genera el PDF del comprobante de egreso en el momento de emitirlo
// (formulario «Pagos», decisión de Luis 2026-11-28), lo guarda, lo archiva en Drive y, con el
// botón «Enviar al proveedor», lo envía por WhatsApp (Bird). Solo código: los datos salen de la base.
// 2026-11-29: también la llama el lector de la carpeta «Pagos» (leer-pagos) con un boleto de un solo uso
// (privado.ticket_proceso), para que el PDF y el archivo en Drive queden listos sin abrir el formulario.
// Con boleto nunca se envía nada al proveedor: eso sigue siendo solo con el botón.
import { createClient } from "npm:@supabase/supabase-js@2";
import postgres from "npm:postgres@3.4.4";
import { Buffer } from "node:buffer";
import { generarPdfEgreso, puntos, unirSoportes, usarTextos } from "./pdf.ts";
import { accessToken, archivarEnDrive, papelera } from "./drive.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const sinTildes = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w .,$-]/g, "").trim();
function celularE164(v?: string | null): string | null {
  const d = String(v || "").replace(/\D/g, "");
  if (d.length === 10 && d.startsWith("3")) return "+57" + d;
  if (d.length === 12 && d.startsWith("573")) return "+" + d;
  return null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    const id = Number(body.id);
    if (!id) return json({ error: "Falta el id del comprobante" }, 400);
    let uid: string;
    if (body.ticket) {
      const [tk] = await sql`delete from privado.ticket_proceso where token = ${String(body.ticket)}::uuid and comprobante_id = ${id} and expira > now() returning solo_pdf`;
      if (!tk) return json({ error: "Boleto no válido o vencido" }, 401);
      const [cc] = await sql`select creado_por from tesoreria.comprobante where id = ${id} and tipo = 'CE'`;
      if (!cc) return json({ error: "Comprobante de egreso no disponible" }, 404);
      uid = cc.creado_por;
      delete body.enviarProveedor; delete body.reenviar;
    } else {
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: u, error: eu } = await sb.auth.getUser(token);
      if (eu || !u?.user) return json({ error: "Sesión no válida" }, 401);
      uid = u.user.id;
    }
    const [usr] = await sql`select rol, tercero_id from maestros.usuario where user_id = ${uid} and activo`;
    return await procesarEgreso(id, uid, usr, body);
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});

// ================= Comprobante de egreso (formulario «Pagos», decisión de Luis 2026-11-28) =================
// El PDF nace en el momento del pago; se archiva en Drive al instante. Al proveedor solo se le envía con el botón
// «Enviar al proveedor» (body.enviarProveedor); en pruebas el mensaje va a quien emitió.
// deno-lint-ignore no-explicit-any
async function procesarEgreso(id: number, uid: string, usr: any, body: any) {
  if (!usr || usr.rol !== "admin") return json({ error: "Solo el administrador maneja comprobantes de egreso" }, 403);
  const [{ d }] = await sql`select tesoreria.fn_datos_egreso(${id}) as d`;
  if (!d) return json({ error: "Comprobante de egreso no disponible" }, 404);
  usarTextos((await sql`select tesoreria.fn_textos_pdf() as t`)[0].t);
  const [logo] = await sql`select logo, logo_mime from maestros.entidad_propia where codigo = ${d.titular.codigo}`;
  const soloComprobante = await generarPdfEgreso(d, logo?.logo ? { bytes: new Uint8Array(logo.logo), mime: logo.logo_mime || "image/jpeg" } : null);
  await anexarDocumentosDrive(id);
  const soportes = await sql`select contenido, mime, origen, nombre, creado_en from tesoreria.comprobante_soporte where comprobante_id = ${id} order by id`;
  const bytes = await unirSoportes(soloComprobante, soportes, d.codigo);
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map((b) => b.toString(16).padStart(2, "0")).join("");
  const fp = String(d.fecha_pago);
  const total = (d.lineas || []).reduce((s: number, l: { valor: number }) => s + Number(l.valor), 0);
  const anulado = d.estado === "anulado";
  const nombreArchivo = `${fp.replace(/-/g, "")} ${sinTildes(d.beneficiario.nombre)} $${puntos(total)} ${d.codigo}${anulado ? " ANULADO" : ""}.pdf`;
  const ruta = `${d.titular.codigo}/${fp.slice(0, 7)}/${d.codigo}${anulado ? "-ANULADO" : ""}.pdf`;
  const up = await sb.storage.from("recibos").upload(ruta, bytes, { contentType: "application/pdf", upsert: true });
  if (up.error) return json({ error: "No se pudo guardar el PDF: " + up.error.message }, 500);
  // «rehacer» (2026-12-05): el PDF se vuelve a generar con el mismo contenido económico y mejor detalle (p. ej. el anticipo
  // descontado); reemplaza la huella y el archivo de Drive. Solo con boleto del sistema o sesión de administrador.
  const rehacer = !!body.rehacer && !anulado;
  // Cambiar el PDF ya registrado solo se permite al rehacer: la base guarda la huella y el archivo anteriores en
  // tesoreria.comprobante_pdf_historial (privado.fn_comprobante_inmutable, permiso de la transacción tesoreria.rehacer_pdf).
  // deno-lint-ignore no-explicit-any
  if (!anulado) await sql.begin(async (tx: any) => {
    if (rehacer) await tx`select set_config('tesoreria.rehacer_pdf', 'on', true)`;
    await tx`update tesoreria.comprobante set pdf_storage_path = ${ruta}, pdf_sha256 = ${sha} where id = ${id} and (pdf_sha256 is null or ${rehacer})`;
  });
  // Firma RECIBIDO llegó después de archivar: el PDF firmado reemplaza al de Drive (decisión de Luis 2026-12-02)
  const [fr] = await sql`select firmado_en from documentos.firma where comprobante_id = ${id} and papel = 'recibido' limit 1`;
  const [ar] = await sql`select drive_id, archivado_en from tesoreria.comprobante_archivo where comprobante_id = ${id} and not anulado`;
  const refirmar = !anulado && !!ar && (rehacer || (!!fr && new Date(ar.archivado_en) < new Date(fr.firmado_en)));
  if (refirmar) await sql`delete from tesoreria.comprobante_archivo where comprobante_id = ${id} and not anulado`;
  await sql`insert into tesoreria.comprobante_archivo_pendiente (comprobante_id, anulado, nombre, pdf)
    select ${id}, ${anulado}, ${nombreArchivo}, ${Buffer.from(bytes)}
    where not exists (select 1 from tesoreria.comprobante_archivo a where a.comprobante_id = ${id} and a.anulado = ${anulado})
    on conflict (comprobante_id, anulado) do update set nombre = excluded.nombre, pdf = excluded.pdf, created_at = now()`;
  const { data: firmado } = await sb.storage.from("recibos").createSignedUrl(ruta, 7 * 24 * 3600, { download: nombreArchivo });
  const url = firmado?.signedUrl;
  // Drive al instante (se espera, para devolver el enlace al formulario)
  const driveId = await archivarEnDrive(sql, id, anulado);
  if (refirmar && driveId && driveId !== ar.drive_id) {
    // deno-lint-ignore no-explicit-any
    await sql.begin(async (tx: any) => {
      await tx`select set_config('tesoreria.rehacer_pdf', 'on', true)`;
      await tx`update tesoreria.comprobante set pdf_drive_id = ${driveId} where id = ${id}`;
    });
    const tkd = await accessToken(sql).catch(() => null);
    if (tkd) await papelera(tkd, ar.drive_id).catch(() => {});
  }
  const [arch] = await sql`select drive_id from tesoreria.comprobante_archivo where comprobante_id = ${id} and anulado = ${anulado}`;

  let envio: Record<string, unknown> = { estado: "sin_enviar" };
  const yaEnviado = (await sql`select 1 from tesoreria.comprobante_envio where comprobante_id = ${id} and mensaje_id is not null limit 1`).length > 0;
  if (anulado) envio = { estado: "no_aplica" };
  else if (yaEnviado && !body.reenviar) envio = { estado: "ya_enviado" };
  else if (body.enviarProveedor) {
    const destId = d.es_prueba ? usr.tercero_id : d.beneficiario.id;
    const [dest] = await sql`select t.id, t.tipo_persona, coalesce(t.nombre_trato, t.primer_nombre, t.nombre_mostrar) as nombre, t.nombre_mostrar,
        (select valor from maestros.tercero_contacto k where k.tercero_id = t.id and k.vigente and k.tipo = 'celular'
          order by k.para_whatsapp desc, k.principal desc, k.id limit 1) as celular
      from maestros.tercero t where t.id = ${destId}`;
    const para = celularE164(dest?.celular);
    const key = Deno.env.get("BIRD_API_KEY");
    const params = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave in ('whatsapp_remitente','plantilla_entrega','plantilla_ce_firma','bird_region')`).map((r) => [r.clave, r.valor]));
    let error: string | null = null, mensajeId: string | null = null;
    if (!para) error = "El proveedor no tiene celular de WhatsApp en Terceros";
    else if (!key) error = "Falta la llave de Bird (BIRD_API_KEY) en Supabase";
    else if (!url) error = "No se pudo crear el enlace del PDF";
    else if (!(await sql`select privado.fn_whatsapp_en_horario() as ok`)[0].ok) error = "Fuera del horario de envío (7:00 a. m. a 8:00 p. m.)";
    else {
      const nombre = dest.tipo_persona === "juridica" ? dest.nombre_mostrar : String(dest.nombre || "").toLowerCase().replace(/^./, (x: string) => x.toUpperCase());
      const docs = (d.lineas || []).map((l: { numero?: string }) => l.numero).filter(Boolean).join(", ");
      let asunto = `el pago de ${puntos(total)} COP que ${d.titular.nombre} le hizo el ${fp}` + (docs ? ` (${docs})` : "");
      if (d.es_prueba) asunto = "PRUEBA (no válido): " + asunto;
      const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || params.bird_region || "us1";
      const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `ce/${id}${body.reenviar ? "/" + Date.now() : ""}` },
        body: JSON.stringify({
          from: params.whatsapp_remitente, to: para, reference: d.codigo,
          tags: [{ name: "tipo", value: "comprobante_egreso" }],
          // Pago en efectivo: plantilla con botón RECIBIDO (la respuesta es la firma del beneficiario)
          template: d.requiere_firma && !d.recibido && params.plantilla_ce_firma
            ? { slug: params.plantilla_ce_firma, language: "es", parameters: {
                header_url: url, header_filename: nombreArchivo, nombre, numero: d.codigo, valor: `${puntos(total)} COP`,
                concepto: (d.lineas || []).map((l: { detalle?: string; descripcion?: string }) => l.detalle || l.descripcion).filter(Boolean).join("; ").slice(0, 180) || "el pago",
                sociedad: d.titular.nombre } }
            : { slug: params.plantilla_entrega, language: "es", parameters: {
                header_url: url, header_filename: nombreArchivo, nombre, documento: `Comprobante de egreso ${d.codigo}`, asunto } },
        }),
      });
      const res = await r.json().catch(() => ({}));
      if (r.ok) mensajeId = res.id || res.message_id || "aceptado";
      else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
    }
    await sql`insert into tesoreria.comprobante_envio (comprobante_id, para_tercero_id, para_ultimos4, enviado_en, mensaje_id, error, es_prueba, tipo)
      values (${id}, ${dest?.id ?? null}, ${para ? para.slice(-4) : null}, ${mensajeId ? new Date() : null}, ${mensajeId}, ${error}, ${d.es_prueba},
              ${d.requiere_firma && !d.recibido ? "firma_recibido" : "recibo"}) on conflict do nothing`;
    envio = mensajeId ? { estado: "enviado", para: "****" + para!.slice(-4), a: d.es_prueba ? "quien emitió (prueba)" : "proveedor" } : { estado: "error", error };
  }
  return json({ ok: true, codigo: d.codigo, url, archivo: nombreArchivo, drive: arch?.drive_id ? `https://drive.google.com/file/d/${arch.drive_id}/view` : null,
    drive_pendiente: !arch?.drive_id && !driveId, envio, soportes: soportes.length });
}

// Documento de la cuenta por pagar archivado en Drive (factura, recibo, foto del soporte): se guarda como soporte del
// comprobante para que el PDF lo lleve después del CE (Luis 2026-12-08: «cada CE lleva su soporte»). Si el mismo archivo
// ya es soporte (misma huella), no se duplica. Formatos admitidos: los del check de tesoreria.comprobante_soporte.
async function anexarDocumentosDrive(id: number) {
  const docs = await sql`select distinct x.soporte_drive_id as fid from tesoreria.comprobante_linea l
      join tesoreria.cuenta_por_pagar x on x.id = l.cuenta_por_pagar_id
     where l.comprobante_id = ${id} and x.soporte_drive_id is not null
       and not exists (select 1 from tesoreria.comprobante_soporte s where s.comprobante_id = ${id} and s.origen_ref = 'drive:' || x.soporte_drive_id)`;
  if (!docs.length) return;
  const tk = await accessToken(sql).catch(() => null);
  if (!tk) return;
  for (const { fid } of docs) {
    try {
      const api = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fid)}`;
      const m = await fetch(`${api}?fields=name,mimeType&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${tk}` } });
      if (!m.ok) { console.error("soporte Drive", fid, m.status); continue; }
      const meta = await m.json();
      const r = await fetch(`${api}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${tk}` } });
      if (!r.ok) { console.error("soporte Drive", fid, r.status); continue; }
      const b = new Uint8Array(await r.arrayBuffer());
      const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b))).map((x) => x.toString(16).padStart(2, "0")).join("");
      await sql`insert into tesoreria.comprobante_soporte (comprobante_id, contenido, mime, origen, origen_ref, nombre, sha256)
        values (${id}, ${Buffer.from(b)}, ${meta.mimeType}, 'drive', ${"drive:" + fid}, ${meta.name}, ${sha})
        on conflict (comprobante_id, sha256) do nothing`;
    } catch (e) {
      console.error("soporte Drive", fid, String((e as Error)?.message || e));
    }
  }
}
