// Función «cuenta-cobro» (2026-12-02, decisión de Luis): cuenta de cobro de los cortes de obra, sin hojas de cálculo.
// Acciones (siempre con boleto de un solo uso de privado.ticket_corte, lo lanza la base):
//  - generar: PDF base de la versión (es el documento que se firma por su huella). También para cortes históricos (2026-12-03).
//  - sellar:  PDF con «Elaborado por» lleno, para que Luis lo apruebe.
//  - enviar:  PDF con «Aprobado por» lleno; se envía al contratista por WhatsApp (botones ACEPTO / NO ESTOY DE ACUERDO).
//  - aceptar: PDF con las tres firmas; se archiva en Drive y queda como soporte de la cuenta por pagar.
// 2026-12-05: contratos con AIU o «más IVA» (nacen de cotizaciones): la liquidación sale de privado.fn_total_version.
// 2026-12-05: anticipos de obra: la cuenta de cobro muestra el anticipo pendiente y lo que se descontará de este corte.
// Solo código: los datos (incluido el texto del medio de firma) salen de la base.
import { createClient } from "npm:@supabase/supabase-js@2";
import postgres from "npm:postgres@3.4.4";
import { generarCuentaCobro, puntos } from "./pdf.ts";
import { subirADrive } from "./drive.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const sinTildes = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w .,$-]/g, "").trim();
const sha256 = async (b: Uint8Array) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b))).map((x) => x.toString(16).padStart(2, "0")).join("");
function celularE164(v?: string | null): string | null {
  const d = String(v || "").replace(/\D/g, "");
  if (d.length === 10 && d.startsWith("3")) return "+57" + d;
  if (d.length === 12 && d.startsWith("573")) return "+" + d;
  return null;
}

// deno-lint-ignore no-explicit-any
async function datos(versionId: number): Promise<any> {
  const [v] = await sql`
    select v.id as version_id, v.version, v.pdf_sha256, c.id as corte_id, c.numero, c.fecha_corte, c.historico, k.id as contrato_id, vk.codigo as contrato,
           k.objeto, k.pct_garantia, o.codigo as obra_codigo, o.nombre_interno as obra, i.codigo as inmueble, i.direccion, i.municipio,
           ep.codigo as soc_codigo, ep.logo, ep.logo_mime, ep.id as entidad_id,
           jsonb_build_object('nombre', ts.nombre_mostrar, 'tipo_doc', ts.tipo_doc, 'num_doc', ts.num_doc, 'dv', ts.dv, 'tipo_persona', ts.tipo_persona) as sociedad,
           jsonb_build_object('id', t.id, 'nombre', t.nombre_mostrar, 'trato', coalesce(t.nombre_trato, t.primer_nombre, t.nombre_mostrar), 'tipo_persona', t.tipo_persona,
                              'tipo_doc', t.tipo_doc, 'num_doc', t.num_doc, 'dv', t.dv) as contratista,
           privado.fn_valor_version(v.id) as bruto, privado.fn_total_version(v.id) as tot
      from obras.corte_version v join obras.corte c on c.id = v.corte_id
      join obras.contrato_obra k on k.id = c.contrato_obra_id join obras.v_contrato_obra vk on vk.id = k.id
      join obras.obra o on o.id = k.obra_id left join maestros.inmueble i on i.id = o.inmueble_id
      join maestros.entidad_propia ep on ep.id = o.entidad_propia_id
      join maestros.tercero ts on ts.id = ep.tercero_id join maestros.tercero t on t.id = k.tercero_id
     where v.id = ${versionId}`;
  if (!v) return null;
  v.lineas = await sql`
    select i.item, i.descripcion, i.unidad, i.valor_unitario, i.cantidad_vigente, l.cantidad, round(l.cantidad * i.valor_unitario)::bigint as valor
      from obras.corte_linea l join obras.v_contrato_item i on i.id = l.contrato_item_id
     where l.corte_version_id = ${versionId} order by i.item`;
  v.firmas = await sql`
    select f.papel, f.respuesta, f.medio, f.firmado_en, f.mensaje_bird_id, t.nombre_mostrar as nombre, t.tipo_doc, t.num_doc, t.dv
      from documentos.firma f join maestros.tercero t on t.id = f.tercero_id where f.corte_version_id = ${versionId} order by f.id`;
  const [e] = await sql`select telefono from obras.corte_envio where corte_version_id = ${versionId} and mensaje_bird_id is not null order by id desc limit 1`;
  v.telefono_contratista = e?.telefono ?? null;
  const [m] = await sql`select valor from maestros.parametro_texto where clave = 'medio_firma_cortes'`;
  v.medio_formulario = m?.valor ?? null;
  // 2026-12-07 (regla de oro, 0063): textos, listas y meses de los PDF
  v.tx = (await sql`select tesoreria.fn_textos_pdf() as t`)[0].t;
  // 2026-12-05: anticipo pendiente del contrato (se descuenta al pagar el corte, después de las retenciones)
  const [a] = await sql`select privado.fn_anticipo_disponible(${v.contrato_id}) as disponible`;
  v.anticipo_pendiente = Number(a?.disponible ?? 0);
  return v;
}

// deno-lint-ignore no-explicit-any
async function guardar(d: any, etapa: string | null, bytes: Uint8Array) {
  const sha = await sha256(bytes);
  const ruta = `cortes/${d.contrato}/C${String(d.numero).padStart(2, "0")}-v${d.version}-${etapa ?? "base"}.pdf`;
  const up = await sb.storage.from("recibos").upload(ruta, bytes, { contentType: "application/pdf", upsert: true });
  if (up.error) throw new Error("No se pudo guardar el PDF: " + up.error.message);
  if (etapa === null) {
    await sql`update obras.corte_version set pdf_sha256 = ${sha} where id = ${d.version_id}`;
  } else {
    await sql`insert into obras.corte_version_archivo (corte_version_id, etapa, sha256, storage_path) values (${d.version_id}, ${etapa}, ${sha}, ${ruta})
              on conflict (corte_version_id, etapa) do update set sha256 = excluded.sha256, storage_path = excluded.storage_path, created_at = now()`;
  }
  return { ruta, sha };
}

// deno-lint-ignore no-explicit-any
const nombreArchivo = (d: any) => `${String(d.fecha_corte).slice(0, 10).replace(/-/g, "")} ${sinTildes(d.contratista.nombre)} corte ${d.contrato}-C${String(d.numero).padStart(2, "0")} $${puntos(d.tot?.total ?? d.bruto)}.pdf`;

// deno-lint-ignore no-explicit-any
async function enviar(d: any, ruta: string) {
  const [dest] = await sql`select valor from maestros.tercero_contacto where tercero_id = ${d.contratista.id} and vigente and tipo = 'celular'
                           order by para_whatsapp desc, principal desc, id limit 1`;
  const para = celularE164(dest?.valor);
  const key = Deno.env.get("BIRD_API_KEY");
  const p = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave in ('whatsapp_remitente','bird_region','plantilla_cuenta_cobro')`).map((r) => [r.clave, r.valor]));
  let error: string | null = null, id: string | null = null;
  const { data: f } = await sb.storage.from("recibos").createSignedUrl(ruta, 7 * 24 * 3600, { download: nombreArchivo(d) });
  if (!para) error = "El contratista no tiene celular de WhatsApp en Terceros";
  else if (!key) error = "Falta BIRD_API_KEY";
  else if (!f?.signedUrl) error = "No se pudo crear el enlace del PDF";
  else if (!p.plantilla_cuenta_cobro) error = "Falta plantilla_cuenta_cobro en maestros.parametro_texto";
  else if (!(await sql`select privado.fn_whatsapp_en_horario() as ok`)[0].ok) error = "fuera_de_horario";
  else {
    const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || p.bird_region || "us1";
    const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": `corte/${d.version_id}/firma` },
      body: JSON.stringify({
        from: p.whatsapp_remitente, to: para, reference: `${d.contrato}-C${String(d.numero).padStart(2, "0")}`,
        tags: [{ name: "tipo", value: "cuenta_cobro_firma" }],
        template: { slug: p.plantilla_cuenta_cobro, language: "es", parameters: {
          header_url: f.signedUrl, header_filename: nombreArchivo(d),
          nombre: String(d.contratista.trato || "").toLowerCase().replace(/^./, (x: string) => x.toUpperCase()),
          corte: `corte N.º ${d.numero} del contrato ${d.contrato}`,
          valor: `${puntos(d.tot?.total ?? d.bruto)} COP`,
          concepto: `${String(d.objeto || "").toLowerCase()}, obra ${d.obra}`.slice(0, 200),
          sociedad: d.sociedad.nombre } },
      }),
    });
    const res = await r.json().catch(() => ({}));
    if (r.ok) id = res.id || "aceptado";
    else error = `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}`;
  }
  await sql`insert into obras.corte_envio (corte_version_id, telefono, mensaje_bird_id, error) values (${d.version_id}, ${para}, ${id}, ${error})`;
  return { id, error };
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  try {
    const { ticket } = await req.json().catch(() => ({}));
    if (!ticket) return json({ error: "Falta ticket" }, 400);
    const [tk] = await sql`delete from privado.ticket_corte where token = ${ticket}::uuid and expira > now() returning corte_version_id, accion`;
    if (!tk) return json({ error: "Boleto no válido o vencido" }, 403);
    const d = await datos(Number(tk.corte_version_id));
    if (!d) return json({ error: "Versión no existe" }, 404);
    const logo = d.logo && d.sociedad.tipo_persona === "juridica" ? { bytes: new Uint8Array(d.logo), mime: d.logo_mime || "image/jpeg" } : null;

    if (tk.accion === "generar") {
      if (d.firmas.length) return json({ error: "La versión ya tiene firmas: el PDF base no se rehace" }, 409);
      const bytes = await generarCuentaCobro(d, logo, { base: true });
      const g = await guardar(d, null, bytes);
      return json({ ok: true, accion: "generar", ...g });
    }
    // deno-lint-ignore no-explicit-any
    const objeto = d.firmas.some((f: any) => f.papel === "contratista" && f.respuesta === "no_de_acuerdo");
    const etapa = tk.accion === "sellar" ? "por_aprobar" : tk.accion === "enviar" ? "aprobado" : objeto ? "no_de_acuerdo" : "aceptado";
    const bytes = await generarCuentaCobro(d, logo, { base: false });
    const g = await guardar(d, etapa, bytes);
    let extra: Record<string, unknown> = {};
    if (tk.accion === "enviar") extra = await enviar(d, g.ruta);
    if (etapa === "aceptado") {
      const driveId = await subirADrive(sql, d.entidad_id, String(d.fecha_corte).slice(0, 10), nombreArchivo(d), bytes);
      if (driveId) {
        await sql`update obras.corte_version_archivo set drive_id = ${driveId} where corte_version_id = ${d.version_id} and etapa = 'aceptado'`;
        await sql`update tesoreria.cuenta_por_pagar set soporte_drive_id = ${driveId} where corte_id = ${d.corte_id} and estado = 'vigente'`;
      }
      extra = { drive: driveId };
    }
    return json({ ok: true, accion: tk.accion, etapa, ...g, ...extra });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
