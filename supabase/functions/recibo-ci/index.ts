// Función «recibo-ci»: genera el PDF del comprobante de ingreso en el momento
// de emitirlo, lo guarda en el almacenamiento privado «recibos» y lo envía por
// WhatsApp (Bird). Solo código: los datos salen de la base.
import { createClient } from "npm:@supabase/supabase-js@2";
import postgres from "npm:postgres@3.4.4";
import { Buffer } from "node:buffer";
import { generarPdf, generarPdfEntrega, puntos, unirSoportes, usarTextos } from "./pdf.ts";
import { archivarEnDrive, reemplazarEnDrive } from "./drive.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

const sinTildes = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\w .,$-]/g, "").trim();
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const MES3 = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];

function celularE164(v?: string | null): string | null {
  const d = String(v || "").replace(/\D/g, "");
  if (d.length === 10 && d.startsWith("3")) return "+57" + d;
  if (d.length === 12 && d.startsWith("573")) return "+" + d;
  return null;
}

function periodoTexto(g: { desde: string; hasta: string }): string {
  const [ay, am, ad] = g.desde.split("-").map(Number);
  const [by, bm, bd] = g.hasta.split("-").map(Number);
  const finMes = new Date(Date.UTC(by, bm, 0)).getUTCDate() === bd;
  if (ad === 1 && finMes && am === bm && ay === by) return `${MESES[am - 1]} de ${ay}`;
  return `${ad} ${MES3[am - 1]} al ${bd} ${MES3[bm - 1]} ${by}`;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));
    // Trae de Bird la imagen o PDF que mandaron por WhatsApp y la deja lista como soporte (pedido creado en la base con token)
    if (body.prepararSoporte) return await prepararSoporte(Number(body.prepararSoporte.id), String(body.prepararSoporte.token || ""));
    let uid: string;
    if (body.ticket) {
      // Recibo emitido por una tarea programada: boleto de un solo uso creado en la base
      const [tk] = await sql`delete from privado.ticket_proceso where token = ${String(body.ticket)} and comprobante_id = ${Number(body.id)} and expira > now() returning solo_pdf`;
      if (!tk) return json({ error: "Boleto no válido o vencido" }, 401);
      const [cc] = await sql`select creado_por from tesoreria.comprobante where id = ${Number(body.id)}`;
      uid = cc.creado_por; body.soloPdf = tk.solo_pdf; delete body.entrega_id;
    } else {
      const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
      const { data: u, error: eu } = await sb.auth.getUser(token);
      if (eu || !u?.user) return json({ error: "Sesión no válida" }, 401);
      uid = u.user.id;
    }
    const [usr] = await sql`select rol, tercero_id from maestros.usuario where user_id = ${uid} and activo`;
    if (body.entrega_id) return await procesarEntrega(Number(body.entrega_id), uid, usr, body);
    const id = Number(body.id);
    if (!id) return json({ error: "Falta el id del comprobante" }, 400);

    const [c] = await sql`select id, creado_por, tercero_id, es_prueba, estado from tesoreria.comprobante where id = ${id} and tipo = 'CI'`;
    if (!usr || !c) return json({ error: "Comprobante no disponible" }, 404);
    if (usr.rol !== "admin" && c.creado_por !== uid) return json({ error: "Sin permiso sobre este comprobante" }, 403);

    const [{ d }] = await sql`select tesoreria.fn_datos_recibo(${id}) as d`;
    const [{ t: textosPdf }] = await sql`select tesoreria.fn_textos_pdf() as t`;
    usarTextos(textosPdf);
    const [logo] = await sql`select logo, logo_mime from maestros.entidad_propia where codigo = ${d.titular.codigo}`;
    const soloComprobante = await generarPdf(d, logo?.logo ? { bytes: new Uint8Array(logo.logo), mime: logo.logo_mime || "image/jpeg" } : null);
    // Regla de Luis (2026-11-24): comprobante y soporte del banco en un mismo archivo
    const soportes = await sql`select contenido, mime, origen, nombre, creado_en from tesoreria.comprobante_soporte where comprobante_id = ${id} order by id`;
    const bytes = await unirSoportes(soloComprobante, soportes, d.codigo);
    const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map((b) => b.toString(16).padStart(2, "0")).join("");

    const fp = String(d.fecha_pago);
    const total = (d.lineas || []).reduce((s: number, l: { valor: number }) => s + Number(l.valor), 0);
    const anulado = d.estado === "anulado";
    const nombreArchivo = `${fp.replace(/-/g, "")} ${sinTildes(d.pagador.nombre)} $${puntos(total)} ${d.codigo}${anulado ? " ANULADO" : ""}.pdf`;
    const ruta = `${d.titular.codigo}/${fp.slice(0, 7)}/${d.codigo}${anulado ? "-ANULADO" : ""}.pdf`;
    const up = await sb.storage.from("recibos").upload(ruta, bytes, { contentType: "application/pdf", upsert: true });
    if (up.error) return json({ error: "No se pudo guardar el PDF: " + up.error.message }, 500);
    if (!anulado) await sql`update tesoreria.comprobante set pdf_storage_path = ${ruta}, pdf_sha256 = ${sha} where id = ${id} and pdf_sha256 is null`;
    // Cola de archivo en Drive: se sube en línea al final (archivarEnDrive); si falla, la tarea horaria la sube
    await sql`insert into tesoreria.comprobante_archivo_pendiente (comprobante_id, anulado, nombre, pdf)
      select ${id}, ${anulado}, ${nombreArchivo}, ${Buffer.from(bytes)}
      where not exists (select 1 from tesoreria.comprobante_archivo a where a.comprobante_id = ${id} and a.anulado = ${anulado})
      on conflict (comprobante_id, anulado) do update set nombre = excluded.nombre, pdf = excluded.pdf, created_at = now()`;
    const { data: firmado } = await sb.storage.from("recibos").createSignedUrl(ruta, 7 * 24 * 3600, { download: nombreArchivo });
    const url = firmado?.signedUrl;
    // Soporte agregado a un recibo ya archivado: el administrador pide reemplazar el archivo de Drive por el combinado
    let reemplazo: unknown = undefined;
    if (body.reemplazarDrive && usr.rol === "admin" && !anulado) reemplazo = await reemplazarEnDrive(sql, id, bytes, nombreArchivo);

    // ---- WhatsApp ----
    let envio: Record<string, unknown> = { estado: "no_enviado" };
    const yaEnviado = (await sql`select 1 from tesoreria.comprobante_envio where comprobante_id = ${id} and mensaje_id is not null limit 1`).length > 0;
    // Contratos administrados por agencia: no se le escribe al arrendatario (regla única en privado.fn_comunicar_arrendatario)
    const conAdministrador = !c.es_prueba && d.contrato?.id &&
      !(await sql`select privado.fn_comunicar_arrendatario(${d.contrato.id}) as ok`)[0].ok;
    // Regla de Luis (2026-11-24): a clientes solo de 7:00 a. m. a 8:00 p. m. (parámetros whatsapp_hora_inicio / _fin).
    // Fuera de ese horario el envío queda en tesoreria.envio_diferido y sale solo en la siguiente llamada dentro del horario.
    const enHorario = (await sql`select privado.fn_whatsapp_en_horario() as ok`)[0].ok;
    const diferir = async (aviso: boolean) => {
      await sql`insert into tesoreria.envio_diferido (comprobante_id, avisar_anulacion) values (${id}, ${aviso}) on conflict do nothing`;
      return { estado: "diferido", motivo: "fuera del horario de envío (7:00 a. m. a 8:00 p. m.); sale automáticamente en la mañana" };
    };
    if (anulado) envio = !body.avisarAnulacion ? { estado: "no_aplica", motivo: "comprobante anulado" }
      : (!c.es_prueba && !enHorario) ? await diferir(true) : await avisarAnulacion(id, c, d, url, nombreArchivo, total);
    else if (conAdministrador) envio = { estado: "no_aplica", motivo: "inmueble administrado por un tercero: no se le escribe al arrendatario" };
    else if (body.soloPdf) envio = { estado: "omitido" };
    else if (yaEnviado && !(body.reenviar && usr.rol === "admin")) envio = { estado: "ya_enviado" };
    else if (!c.es_prueba && !enHorario) envio = await diferir(false);
    else {
      const destId = c.es_prueba ? usr.tercero_id : c.tercero_id;
      const [dest] = await sql`select t.id, t.tipo_persona, t.primer_nombre, t.nombre_mostrar,
          (select valor from maestros.tercero_contacto k where k.tercero_id = t.id and k.vigente and k.tipo = 'celular'
            order by k.para_whatsapp desc, k.principal desc, k.id limit 1) as celular
        from maestros.tercero t where t.id = ${destId}`;
      const para = celularE164(dest?.celular);
      const key = Deno.env.get("BIRD_API_KEY");
      const params = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave in ('whatsapp_remitente','plantilla_ci','bird_region')`).map((r) => [r.clave, r.valor]));
      let error: string | null = null, mensajeId: string | null = null;
      if (!para) error = "El destinatario no tiene celular válido en Terceros";
      else if (!key) error = "Falta la llave de Bird (BIRD_API_KEY) en Supabase";
      else if (!url) error = "No se pudo crear el enlace del PDF";
      else {
        const nombre = dest.tipo_persona === "juridica" ? dest.nombre_mostrar : (dest.primer_nombre || dest.nombre_mostrar).toLowerCase().replace(/^./, (x: string) => x.toUpperCase());
        const inm = (d.lineas?.[0]?.inmueble) || (d.contrato?.inmuebles || [])[0];
        const cubre = d.cobertura?.cubre || [];
        let concepto = String(textosPdf.conceptos.canon).toLowerCase() + (inm ? ` del Inmueble ${inm.direccion}, ${inm.municipio || textosPdf.textos.pdf_ciudad_expedicion}` : "");
        if (cubre.length) concepto += `, periodo ${cubre.map(periodoTexto).join(" y ")}`;
        // Otro ingreso sin contrato (p. ej. un reintegro): el concepto es el de la línea, no un canon (2026-12-04)
        if (!d.contrato?.codigo && d.lineas?.[0]) concepto = String(d.lineas[0].descripcion || textosPdf.conceptos[d.lineas[0].concepto] || "").replace(/^./, (x: string) => x.toLowerCase());
        // Aporte de socio (préstamo a la sociedad): el concepto es el de la línea, no un canon
        const lp = (d.lineas || []).find((l: { concepto?: string }) => l.concepto === "prestamo_socio");
        if (lp) concepto = String(lp.descripcion || textosPdf.conceptos.prestamo_socio || "").replace(/^./, (x: string) => x.toLowerCase());
        // Depósito de garantía (2026-12-06): no es canon; el concepto es el de la línea
        const ld = (d.lineas || []).find((l: { concepto?: string }) => l.concepto === "deposito");
        if (ld && !cubre.length) concepto = String(ld.descripcion || textosPdf.conceptos.deposito || "").replace(/^./, (x: string) => x.toLowerCase());
        if (c.es_prueba) concepto = "PRUEBA (no válido): " + concepto;
        const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || params.bird_region || "us1";
        const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `ci/${id}${body.reenviar ? "/" + Date.now() : ""}` },
          body: JSON.stringify({
            from: params.whatsapp_remitente, to: para, reference: d.codigo,
            tags: [{ name: "tipo", value: "comprobante_ingreso" }],
            template: { slug: params.plantilla_ci, language: "es", parameters: {
              header_url: url, header_filename: nombreArchivo, nombre, numero: d.codigo,
              valor: `${puntos(total)} COP`, concepto, sociedad: d.titular.nombre } },
          }),
        });
        const res = await r.json().catch(() => ({}));
        if (r.ok) mensajeId = res.id || res.message_id || "aceptado";
        else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
      }
      await sql`insert into tesoreria.comprobante_envio (comprobante_id, para_tercero_id, para_ultimos4, enviado_en, mensaje_id, error, es_prueba)
        values (${id}, ${dest?.id ?? null}, ${para ? para.slice(-4) : null}, ${mensajeId ? new Date() : null}, ${mensajeId}, ${error}, ${c.es_prueba}) on conflict do nothing`;
      envio = mensajeId ? { estado: "enviado", para: "****" + para!.slice(-4), a: c.es_prueba ? "quien emitió (prueba)" : ((d.lineas || []).some((l: { concepto?: string }) => l.concepto === "prestamo_socio") ? "socio" : "arrendatario") } : { estado: "error", error };
    }
    // Archivo en Drive en segundo plano (no demora la respuesta); de paso sube lo que haya quedado en cola.
    const drive = (async () => {
      await archivarEnDrive(sql, id, anulado);
      const pend = await sql`select comprobante_id, anulado from tesoreria.comprobante_archivo_pendiente order by created_at limit 5`;
      for (const p of pend) await archivarEnDrive(sql, Number(p.comprobante_id), p.anulado);
      // Envíos que quedaron esperando por horario: salen ahora si ya estamos dentro del horario
      if (enHorario) await sql`select privado.fn_lanzar_envios_diferidos()`.catch(() => {});
    })();
    // @ts-ignore EdgeRuntime existe en Supabase
    if (typeof EdgeRuntime !== "undefined") EdgeRuntime.waitUntil(drive); else await drive;
    return json({ ok: true, codigo: d.codigo, url, archivo: nombreArchivo, envio, soportes: soportes.length, reemplazo });
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});

// ================= Aviso de anulación (decisión de Luis, 2026-11-23) =================
// Al arrendatario: el recibo quedó anulado y por qué (si se le había enviado y se le puede escribir).
// Al administrador: solo si anuló otra persona (p. ej. el cobrador), también en pruebas. En pruebas, el aviso «al arrendatario» va a quien anuló.
const MESES_L = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const fLarga = (s: string) => { const [y, m, dd] = String(s).slice(0, 10).split("-").map(Number); return `${dd} de ${MESES_L[m - 1]} de ${y}`; };
// deno-lint-ignore no-explicit-any
async function avisarAnulacion(id: number, c: any, d: any, url: string | undefined, nombreArchivo: string, total: number) {
  const key = Deno.env.get("BIRD_API_KEY");
  if (!key || !url) return { estado: "error", error: "Falta la llave de Bird o el enlace del PDF" };
  const params = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave in ('whatsapp_remitente','plantilla_entrega','bird_region','tercero_admin_tareas')`).map((r) => [r.clave, r.valor]));
  const [an] = await sql`select c.anulado_por, u.tercero_id, (u.rol = 'admin') as es_admin,
      coalesce(t.nombre_trato, t.primer_nombre, t.nombre_mostrar) as nombre
    from tesoreria.comprobante c left join maestros.usuario u on u.user_id = c.anulado_por
    left join maestros.tercero t on t.id = u.tercero_id where c.id = ${id}`;
  const [adm] = await sql`select t.id from maestros.tercero t where t.codigo = ${params.tercero_admin_tareas}`;
  const contacto = async (terceroId: number) => (await sql`select t.id, t.tipo_persona, coalesce(t.nombre_trato, t.primer_nombre, t.nombre_mostrar) as nombre,
      (select valor from maestros.tercero_contacto k where k.tercero_id = t.id and k.vigente and k.tipo = 'celular'
        order by k.para_whatsapp desc, k.principal desc, k.id limit 1) as celular
    from maestros.tercero t where t.id = ${terceroId}`)[0];
  const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || params.bird_region || "us1";
  const motivo = String(d.motivo_anulacion || "").trim();
  const resumen = `el pago de ${puntos(total)} COP del ${fLarga(d.fecha_pago)}. Motivo de la anulación: ${motivo}`;
  const enviar = async (destId: number, quien: string, asunto: string) => {
    const dest = await contacto(destId);
    const para = celularE164(dest?.celular);
    let mensajeId: string | null = null, error: string | null = null;
    if (!para) error = "Sin celular válido en Terceros";
    else {
      const nombre = dest.tipo_persona === "juridica" ? dest.nombre : String(dest.nombre || "").toLowerCase().replace(/^./, (x: string) => x.toUpperCase());
      const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `an/${id}/${quien}` },
        body: JSON.stringify({
          from: params.whatsapp_remitente, to: para, reference: d.codigo + "-ANULADO",
          tags: [{ name: "tipo", value: "anulacion_comprobante" }],
          template: { slug: params.plantilla_entrega, language: "es", parameters: {
            header_url: url, header_filename: nombreArchivo, nombre,
            documento: `comprobante de ingreso ${d.codigo} ANULADO${c.es_prueba ? " (PRUEBA, no válido)" : ""}`, asunto } },
        }),
      });
      const res = await r.json().catch(() => ({}));
      if (r.ok) mensajeId = res.id || res.message_id || "aceptado";
      else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
    }
    await sql`insert into tesoreria.comprobante_envio (comprobante_id, para_tercero_id, para_ultimos4, enviado_en, mensaje_id, error, es_prueba)
      values (${id}, ${dest?.id ?? null}, ${para ? para.slice(-4) : null}, ${mensajeId ? new Date() : null}, ${mensajeId}, ${error ? "Aviso de anulación: " + error : null}, ${c.es_prueba}) on conflict do nothing`;
    return { quien, estado: mensajeId ? "enviado" : "error", para: para ? "****" + para.slice(-4) : null, error };
  };
  const res: unknown[] = [];
  // Arrendatario
  const comunicar = c.es_prueba || !d.contrato?.id || (await sql`select privado.fn_comunicar_arrendatario(${d.contrato.id}) as ok`)[0].ok;
  const seLeEnvio = (await sql`select 1 from tesoreria.comprobante_envio where comprobante_id = ${id} and mensaje_id is not null and error is null limit 1`).length > 0;
  const yaAvisado = async (tipo: string) => (await sql`select 1 from tesoreria.comprobante_envio where comprobante_id = ${id} and tipo = ${tipo} and mensaje_id is not null limit 1`).length > 0;
  if (comunicar && (seLeEnvio || c.es_prueba) && !(await yaAvisado("anulacion_arrendatario"))) res.push(await enviar(c.es_prueba ? an.tercero_id : c.tercero_id, "arrendatario", resumen));
  // Administrador, si anuló otra persona
  if (an && !an.es_admin && adm && !(await yaAvisado("anulacion_administrador"))) res.push(await enviar(adm.id, "administrador",
    `la anulación que hizo ${an.nombre} del recibo de ${d.pagador?.nombre || ""} por ${puntos(total)} COP del ${fLarga(d.fecha_pago)}. Motivo: ${motivo}`));
  return { estado: "anulacion_avisada", avisos: res };
}

// ================= Comprobante de entrega de efectivo (EN) =================
// deno-lint-ignore no-explicit-any
async function procesarEntrega(id: number, uid: string, usr: any, body: any) {
  if (!usr) return json({ error: "Usuario no autorizado" }, 403);
  const [{ d }] = await sql`select tesoreria.fn_datos_entrega(${id}) as d`;
  usarTextos((await sql`select tesoreria.fn_textos_pdf() as t`)[0].t);
  if (!d) return json({ error: "Entrega no disponible" }, 404);
  if (usr.rol !== "admin" && d.entrega?.id !== usr.tercero_id) return json({ error: "Sin permiso sobre esta entrega" }, 403);
  const [t] = await sql`select confirmado_en from tesoreria.traslado where id = ${id}`;
  d.confirmado_en = t?.confirmado_en ?? null;
  const [logo] = await sql`select logo, logo_mime from maestros.entidad_propia where codigo = ${d.titular.codigo}`;
  const bytes = await generarPdfEntrega(d, logo?.logo ? { bytes: new Uint8Array(logo.logo), mime: logo.logo_mime || "image/jpeg" } : null);
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).map((b) => b.toString(16).padStart(2, "0")).join("");
  const fp = String(d.fecha);
  const anulado = d.estado === "anulado";
  const nombreArchivo = `${fp.replace(/-/g, "")} Entrega ${sinTildes(d.entrega?.nombre || "")} $${puntos(d.valor)} ${d.codigo}${anulado ? " ANULADO" : ""}.pdf`;
  const ruta = `${d.titular.codigo}/${fp.slice(0, 7)}/${d.codigo}${anulado ? "-ANULADO" : ""}${d.confirmado_en ? "-CONFIRMADO" : ""}.pdf`;
  const up = await sb.storage.from("recibos").upload(ruta, bytes, { contentType: "application/pdf", upsert: true });
  if (up.error) return json({ error: "No se pudo guardar el PDF: " + up.error.message }, 500);
  if (!anulado) await sql`update tesoreria.traslado set pdf_storage_path = ${ruta}, pdf_sha256 = ${sha} where id = ${id} and pdf_sha256 is null`;
  const { data: firmado } = await sb.storage.from("recibos").createSignedUrl(ruta, 7 * 24 * 3600, { download: nombreArchivo });
  const url = firmado?.signedUrl;

  let envio: Record<string, unknown> = { estado: "omitido" };
  const yaEnviado = (await sql`select 1 from tesoreria.traslado_envio where traslado_id = ${id} and mensaje_id is not null limit 1`).length > 0;
  if (anulado) envio = { estado: "no_aplica", motivo: "entrega anulada" };
  else if (body.soloPdf) envio = { estado: "omitido" };
  else if (yaEnviado && !(body.reenviar && usr.rol === "admin")) envio = { estado: "ya_enviado" };
  else {
    const destId = d.es_prueba ? usr.tercero_id : d.entrega?.id;
    const [dest] = await sql`select t.id, coalesce(t.nombre_trato, t.primer_nombre, t.nombre_mostrar) as nombre,
        (select valor from maestros.tercero_contacto k where k.tercero_id = t.id and k.vigente and k.tipo = 'celular'
          order by k.para_whatsapp desc, k.principal desc, k.id limit 1) as celular
      from maestros.tercero t where t.id = ${destId}`;
    const para = celularE164(dest?.celular);
    const key = Deno.env.get("BIRD_API_KEY");
    const params = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave in ('whatsapp_remitente','plantilla_entrega','bird_region')`).map((r) => [r.clave, r.valor]));
    let error: string | null = null, mensajeId: string | null = null;
    if (!para) error = "El destinatario no tiene celular válido en Terceros";
    else if (!key) error = "Falta la llave de Bird (BIRD_API_KEY) en Supabase";
    else if (!url) error = "No se pudo crear el enlace del PDF";
    else {
      const nombre = String(dest.nombre || "").toLowerCase().replace(/^./, (x: string) => x.toUpperCase());
      let asunto = `la entrega de ${puntos(d.valor)} COP del efectivo recaudado por cuenta de ${d.titular.nombre}`;
      if (d.es_prueba) asunto = "PRUEBA (no válido): " + asunto;
      const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || params.bird_region || "us1";
      const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `en/${id}${body.reenviar ? "/" + Date.now() : ""}` },
        body: JSON.stringify({
          from: params.whatsapp_remitente, to: para, reference: d.codigo,
          tags: [{ name: "tipo", value: "comprobante_entrega" }],
          template: { slug: params.plantilla_entrega, language: "es", parameters: {
            header_url: url, header_filename: nombreArchivo, nombre, documento: `Comprobante de entrega ${d.codigo}`, asunto } },
        }),
      });
      const res = await r.json().catch(() => ({}));
      if (r.ok) mensajeId = res.id || res.message_id || "aceptado";
      else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
    }
    await sql`insert into tesoreria.traslado_envio (traslado_id, para_tercero_id, para_ultimos4, enviado_en, mensaje_id, error, es_prueba)
      values (${id}, ${dest?.id ?? null}, ${para ? para.slice(-4) : null}, ${mensajeId ? new Date() : null}, ${mensajeId}, ${error}, ${d.es_prueba})`;
    envio = mensajeId ? { estado: "enviado", para: "****" + para!.slice(-4), a: d.es_prueba ? "quien registró (prueba)" : "cobrador" } : { estado: "error", error };
  }
  return json({ ok: true, codigo: d.codigo, url, archivo: nombreArchivo, envio });
}

// ================= Soporte que llegó por WhatsApp (regla de Luis, 2026-11-24) =================
async function prepararSoporte(id: number, token: string) {
  const [p] = await sql`select id, bird_mensaje, bird_media, contenido is not null as listo from tesoreria.soporte_preparado where id = ${id} and token::text = ${token}`;
  if (!p) return json({ error: "Pedido de soporte no válido" }, 401);
  if (p.listo) return json({ ok: true, id, estado: "ya_listo" });
  const key = Deno.env.get("BIRD_API_KEY");
  const fallar = async (e: string) => { await sql`update tesoreria.soporte_preparado set error = ${e.slice(0, 300)} where id = ${id}`; return json({ error: e }, 502); };
  if (!key) return await fallar("Falta la llave de Bird");
  const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || "us1";
  const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages/${p.bird_mensaje}/media/${p.bird_media}`, { headers: { Authorization: `Bearer ${key}` } });
  if (!r.ok) return await fallar(`Bird ${r.status} al bajar el soporte`);
  let mime = (r.headers.get("content-type") || "").split(";")[0].trim();
  let bytes = new Uint8Array(await r.arrayBuffer());
  // Archivos grandes: Bird responde con un enlace temporal
  if (mime.includes("json")) {
    const j = JSON.parse(new TextDecoder().decode(bytes));
    const u = j.url || j.download_url;
    if (!u) return await fallar("Bird no entregó el archivo");
    const r2 = await fetch(u);
    if (!r2.ok) return await fallar(`descarga ${r2.status}`);
    mime = (r2.headers.get("content-type") || "").split(";")[0].trim();
    bytes = new Uint8Array(await r2.arrayBuffer());
  }
  if (mime === "image/jpg") mime = "image/jpeg";
  if (!["image/jpeg", "image/png", "application/pdf"].includes(mime)) return await fallar(`Tipo de archivo no admitido como soporte: ${mime}`);
  await sql`update tesoreria.soporte_preparado set contenido = ${Buffer.from(bytes)}, mime = ${mime}, error = null,
    nombre = ${`soporte-whatsapp-${p.bird_mensaje}.${mime === "application/pdf" ? "pdf" : mime === "image/png" ? "png" : "jpg"}`} where id = ${id}`;
  return json({ ok: true, id, mime, bytes: bytes.length });
}
