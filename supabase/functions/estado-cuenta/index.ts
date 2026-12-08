// Función «estado-cuenta»: atiende el botón «Ver estado de cuenta» del recordatorio de cobro por WhatsApp.
// Paso 1 (botón de la plantilla): manda un menú con tres periodos por cada contrato del celular.
// Paso 2 (botón ec:<periodo>:<contrato>): genera el PDF y lo manda al mismo celular.
// Solo responde a celulares registrados como arrendatarios del contrato (Ley 1581 de 2012). Solo código: los datos salen de la base.
// Modo «app» (0114, 2026-12-08): el aplicativo pide el estado de cuenta de un contrato con un rango de fechas.
// El permiso lo decide la base (public.pg_estado_cuenta_permiso con el token del usuario); cada PDF queda registrado.
import { createClient } from "npm:@supabase/supabase-js@2";
import postgres from "npm:postgres@3.4.4";
import { generarEstadoCuenta } from "./pdf.ts";
import { calcular, fe } from "./calc.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const PERIODOS: Record<string, string> = { "6m": "Últimos 6 meses", "12m": "Último año", "todo": "Todo el contrato" };

function bogota(d = new Date()) {
  const t = new Date(d.getTime() - 5 * 3600 * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  const h = t.getUTCHours(), h12 = h % 12 || 12;
  return { fecha: t.toISOString().slice(0, 10), ts: `${t.toISOString().slice(0, 10)} ${h12}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())} ${h < 12 ? "a. m." : "p. m."}` };
}
// 2026-12-07 (regla de oro, 0063): nombres de los tipos de documento desde maestros.catalogo (tesoreria.fn_textos_pdf)
function docTxt(t: { tipo_doc?: string; num_doc?: string; dv?: number | null }, tipo: Record<string, string>) {
  if (!t?.num_doc) return "";
  const n = /^\d+$/.test(t.num_doc) ? Number(t.num_doc).toLocaleString("en-US").replace(/,/g, ".") : t.num_doc;
  return `${tipo[(t.tipo_doc ?? "").toLowerCase()] ?? t.tipo_doc ?? ""} ${n}${t.tipo_doc === "NIT" && t.dv != null ? "-" + t.dv : ""}`.trim();
}

async function bird(body: Record<string, unknown>, idem: string): Promise<{ id?: string; error?: string }> {
  const key = Deno.env.get("BIRD_API_KEY");
  if (!key) return { error: "Falta BIRD_API_KEY" };
  const p = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave in ('whatsapp_remitente','bird_region')`).map((r) => [r.clave, r.valor]));
  const region = String(key).match(/^b[km]_(\w+?)_/)?.[1] || p.bird_region || "us1";
  const r = await fetch(`https://${region}.platform.bird.com/v1/whatsapp/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "Idempotency-Key": idem },
    body: JSON.stringify({ from: String(p.whatsapp_remitente ?? "").split(",")[0].trim(), tags: [{ name: "tipo", value: "estado_cuenta" }], ...body }),
  });
  const res = await r.json().catch(() => ({}));
  return r.ok ? { id: res.id || "aceptado" } : { error: `Bird ${r.status}: ${(res?.detail || res?.message || res?.title || JSON.stringify(res)).toString().slice(0, 300)}` };
}

// Línea de WhatsApp para mostrar: «+57XXXYYYZZZZ» → «+57 XXX YYY ZZZZ» (si hay varias, la primera)
function lineaTxt(v: string): string {
  const n = String(v).split(",")[0].trim();
  const m = n.match(/^\+57(\d{3})(\d{3})(\d{4})$/);
  return m ? `+57 ${m[1]} ${m[2]} ${m[3]}` : n;
}
const marcas = (t: string, v: Record<string, string>) => t.replace(/\{(\w+)\}/g, (x, k) => v[k] ?? x);
const TEXTOS = ["pdf_ec_pie_efectivo", "pdf_ec_pie_sin_efectivo", "pdf_ec_elaborado", "pdf_ec_generado", "pdf_ec_privacidad", "whatsapp_remitente", "pdf_ciudad_expedicion"];
const TEXTOS_APP = ["pdf_ec_generado_app", "pdf_ec_privacidad_app"]; // 0114: solo los exige el modo aplicativo

async function datosPdf(contratoId: number, periodo: string, rango?: { desde: string | null; hasta: string }, app = false) {
  // Textos, línea, ciudad y tope salen de la base (fase 1 regla de oro, 0056). Si falta uno, no se genera el PDF.
  const claves = app ? [...TEXTOS, ...TEXTOS_APP] : TEXTOS;
  const tx = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave = any(${claves})`).map((r) => [r.clave, r.valor]));
  const falta = claves.filter((k) => !tx[k]);
  if (falta.length) throw new Error(`Faltan textos en maestros.parametro_texto: ${falta.join(", ")}`);
  const [{ tope }] = await sql`select privado.fn_parametro('tope_ajuste_al_peso', current_date) as tope`;
  if (tope == null) throw new Error("Falta tope_ajuste_al_peso en tesoreria.parametro");
  // Quién recibe efectivo: responsables de las cajas marcadas de la sociedad arrendadora
  const [rec] = await sql`select string_agg(distinct t.nombre_mostrar, ' o ') as nombres
    from arriendos.contrato_parte p join maestros.entidad_propia e on e.tercero_id = p.tercero_id
    join maestros.cuenta c on c.entidad_propia_id = e.id and c.recibe_efectivo_arrendatarios and c.fecha_cierre is null
    join maestros.tercero t on t.id = c.responsable_tercero_id
    where p.contrato_id = ${contratoId} and p.rol = 'arrendador'`;
  const [k] = await sql`select k.id, k.codigo, k.fecha_inicio, k.dia_pago, k.estado_cuenta_desde from arriendos.contrato k where k.id = ${contratoId}`;
  const partes = await sql`select p.rol, t.tipo_persona, t.tipo_doc, t.num_doc, t.dv, t.nombre_mostrar, e.codigo as ep, e.logo, e.logo_mime
    from arriendos.contrato_parte p join maestros.tercero t on t.id = p.tercero_id left join maestros.entidad_propia e on e.tercero_id = t.id
    where p.contrato_id = ${contratoId} and p.rol in ('arrendador','arrendatario') order by p.rol, t.id`;
  const arr = partes.find((p) => p.rol === "arrendador"), inq = partes.filter((p) => p.rol === "arrendatario");
  const [{ td }] = await sql`select tesoreria.fn_textos_pdf()->'listas'->'tipo_documento' as td`;
  const tiposDoc: Record<string, string> = td ?? {};
  const inm = await sql`select i.codigo, i.direccion, coalesce(i.municipio, ${tx.pdf_ciudad_expedicion}) as municipio from arriendos.contrato_inmueble ci join maestros.inmueble i on i.id = ci.inmueble_id where ci.contrato_id = ${contratoId} order by i.codigo`;
  const movs = await sql`
    select * from (
      select g.fecha_desde::text as fecha, g.fecha_hasta::text as hasta, 'cargo' as clase, g.tipo, (g.valor + g.iva)::bigint as v, g.iva::bigint as iva,
             null::text as medio, null::bigint as ret, null::text as codigo, t.texto, g.factura_numero as factura, 0 as ord, g.id
        from arriendos.cargo g join arriendos.contrato_inmueble ci on ci.id = g.contrato_inmueble_id
        left join arriendos.cargo_texto_arrendatario t on t.cargo_id = g.id
       where ci.contrato_id = ${contratoId} and g.estado = 'vigente'
      union all
      select c.fecha_pago::text, null, 'abono', c.tipo, l.valor_bruto::bigint, 0, c.medio_pago, l.retencion::bigint,
             case when c.tipo = 'CI' then vc.codigo else c.numero_original end, null, null, 1, l.id
        from tesoreria.comprobante_linea l
        join tesoreria.comprobante c on c.id = l.comprobante_id and c.estado = 'emitido' and not c.es_prueba
        join tesoreria.concepto q on q.id = l.concepto_id and q.codigo = 'canon'
        left join tesoreria.v_comprobante vc on vc.id = c.id
       where l.contrato_id = ${contratoId}) x
    order by fecha, ord, id`;
  // 0101: contrato en acuerdo de pago → antigüedad por cuotas del acuerdo (mismo criterio de la ficha)
  const [ap] = await sql`select a.radicado, a.capital::bigint as capital,
      (select json_agg(json_build_object('numero', q.numero, 'vencimiento', q.vencimiento::text, 'valor', q.valor::bigint) order by q.numero)
         from arriendos.acuerdo_cuota q where q.acuerdo_id = a.id) as cuotas
    from arriendos.acuerdo_pago a where a.contrato_id = ${contratoId} and privado.fn_contrato_por_acuerdo(${contratoId})
    order by a.fecha desc limit 1`;
  const acuerdo = ap ? { radicado: ap.radicado, capital: Number(ap.capital), cuotas: (ap.cuotas ?? []).map((q: { numero: number; vencimiento: string; valor: number }) => ({ ...q, valor: Number(q.valor) })) } : null;
  const ahora = bogota();
  const c = calcular(movs as never, periodo, ahora.fecha, k.estado_cuenta_desde ? String(k.estado_cuenta_desde).slice(0, 10) : null, Number(tope), rango, acuerdo);
  const juridica = arr?.tipo_persona === "juridica";
  const d = {
    contrato: { codigo: k.codigo },
    arrendador: { nombre: arr?.nombre_mostrar ?? "", doc: docTxt(arr, tiposDoc), juridica },
    arrendatario: { nombre: inq.map((t) => t.nombre_mostrar).join(" / "), doc: inq.map((t) => docTxt(t, tiposDoc)).filter(Boolean).join(" / ") },
    inmuebles: inm.map((i) => `${i.codigo} · ${i.direccion}, ${i.municipio}`).join(" | "),
    contratoTxt: `${k.codigo} · iniciado el ${fe(String(k.fecha_inicio))}${k.dia_pago ? ` · canon pagadero el día ${k.dia_pago} de cada mes` : ""}`,
    corteTxt: fe(c.corte), generadoTxt: ahora.ts, ...c, saldoAnterior: c.anterior,
  };
  const v = { recaudador: rec?.nombres ?? "", linea: lineaTxt(tx.whatsapp_remitente), arrendador: d.arrendador.nombre, fecha: ahora.ts };
  const textos = {
    pie: marcas(rec?.nombres ? tx.pdf_ec_pie_efectivo : tx.pdf_ec_pie_sin_efectivo, v),
    elaborado: marcas(tx.pdf_ec_elaborado, v),
    generado: marcas(app ? tx.pdf_ec_generado_app : tx.pdf_ec_generado, v),
    privacidad: marcas(app ? tx.pdf_ec_privacidad_app : tx.pdf_ec_privacidad, v),
  };
  const logo = juridica && arr?.logo ? { bytes: new Uint8Array(arr.logo), mime: arr.logo_mime || "image/jpeg" } : null;
  return { d: { ...d, textos }, logo, ahora, direccion: inm.map((i) => `${i.direccion}, ${i.municipio}`).join(" y ") };
}

// Modo «app»: PDF de un contrato con rango de fechas, pedido desde el aplicativo por un usuario con permiso
async function desdeApp(req: Request, body: Record<string, unknown>) {
  const auth = req.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return json({ error: "Inicie sesión de nuevo" }, 401);
  const u = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data: per, error } = await u.rpc("pg_estado_cuenta_permiso", { p: { contrato_id: body.contrato_id ?? null, contrato: body.contrato ?? null } });
  if (error || !per?.contrato_id) return json({ error: error?.message ?? "Sin permiso para este contrato" }, 403);
  const re = /^\d{4}-\d{2}-\d{2}$/, hoy = bogota().fecha;
  let hasta = re.test(String(body.hasta ?? "")) ? String(body.hasta) : hoy;
  if (hasta > hoy) hasta = hoy;
  const desde = re.test(String(body.desde ?? "")) ? String(body.desde) : null;
  if (desde && desde > hasta) return json({ error: "La fecha «Desde» es posterior a «Hasta»" }, 400);
  try {
    const { d, logo } = await datosPdf(Number(per.contrato_id), "rango", { desde, hasta }, true);
    const bytes = await generarEstadoCuenta(d, logo);
    const ruta = `app/${d.contrato.codigo}/${hasta}-${desde ?? "inicio"}-${Date.now()}.pdf`;
    const up = await sb.storage.from("estados-cuenta").upload(ruta, bytes, { contentType: "application/pdf", upsert: false });
    if (up.error) throw new Error("No se pudo guardar el PDF: " + up.error.message);
    const { data: f } = await sb.storage.from("estados-cuenta").createSignedUrl(ruta, 24 * 3600);
    if (!f?.signedUrl) throw new Error("No se pudo crear el enlace del PDF");
    const [reg] = await sql`insert into arriendos.estado_cuenta_envio (contrato_id, paso, periodo, desde, hasta, generado_por, ruta)
              values (${Number(per.contrato_id)}, 'app', 'rango', ${desde}, ${hasta}, ${per.usuario}, ${ruta}) returning id`;
    return json({ envio_id: reg.id, url: f.signedUrl, nombre: `Estado de cuenta ${d.contrato.codigo} al ${hasta}.pdf`, saldo: d.saldo, corte: d.corteTxt, contrato: d.contrato.codigo });
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 500);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  const body = await req.json().catch(() => ({}));
  if (body.modo === "app") return desdeApp(req, body);
  const capturaId = Number(body.captura_id);
  if (!capturaId) return json({ error: "Falta captura_id" }, 400);
  const [ev] = await sql`select id, payload from captura.whatsapp_entrante where id = ${capturaId}`;
  if (!ev) return json({ error: "Evento no existe" }, 404);
  const data = ev.payload?.data ?? {};
  const tel: string = data?.from?.phone_number;
  const slug: string = data?.interactive_reply?.button?.slug ?? "";
  const remitente = (await sql`select valor from maestros.parametro_texto where clave = 'whatsapp_remitente'`)[0]?.valor;
  const lineas = String(remitente ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!tel || !lineas.includes(data?.to?.phone_number)) return json({ resultado: "no_aplica" });
  if ((await sql`select 1 from arriendos.estado_cuenta_envio where captura_id = ${capturaId}`).length) return json({ resultado: "ya_atendido" });

  // Paso 1: menú de periodos
  if (slug === "Ver estado de cuenta") {
    const ks = await sql`select * from arriendos.fn_contratos_estado_cuenta(${tel}, null)`;
    if (!ks.length) {
      const r = await bird({ to: tel, text: { body: "No encontramos un contrato vigente asociado a este número de celular. Si cambió de número, escríbanos por este medio para actualizarlo." } }, `ec/${capturaId}/sin`);
      await sql`insert into arriendos.estado_cuenta_envio (captura_id, telefono, paso, mensaje_bird_id, error) values (${capturaId}, ${tel}, 'sin_contrato', ${r.id ?? null}, ${r.error ?? null})`;
      return json({ resultado: "sin_contrato", ...r });
    }
    const out = [];
    for (const k of ks) {
      const r = await bird({ to: tel, interactive: {
        type: "button",
        body_text: `Estado de cuenta del Inmueble ${k.direccion}. ¿Qué periodo quiere ver?`,
        footer_text: "Le llega en PDF en este mismo chat.",
        buttons: Object.entries(PERIODOS).map(([p, t]) => ({ type: "quick_reply", quick_reply: { slug: `ec:${p}:${k.contrato_id}`, text: t } })),
      } }, `ec/${capturaId}/menu/${k.contrato_id}`);
      await sql`insert into arriendos.estado_cuenta_envio (captura_id, telefono, contrato_id, paso, mensaje_bird_id, error) values (${capturaId}, ${tel}, ${k.contrato_id}, 'menu', ${r.id ?? null}, ${r.error ?? null})`;
      out.push({ contrato: k.codigo, ...r });
    }
    return json({ resultado: "menu", out });
  }

  // Paso 2: PDF del periodo escogido
  const m = slug.match(/^ec:(6m|12m|todo):(\d+)$/);
  if (!m) return json({ resultado: "no_aplica" });
  const [, periodo, cid] = m;
  const ok = await sql`select * from arriendos.fn_contratos_estado_cuenta(${tel}, ${Number(cid)})`;
  if (!ok.length) {
    await sql`insert into arriendos.estado_cuenta_envio (captura_id, telefono, contrato_id, paso, periodo, error) values (${capturaId}, ${tel}, ${Number(cid)}, 'rechazado', ${periodo}, 'El celular no es arrendatario de ese contrato')`;
    return json({ resultado: "rechazado" });
  }
  try {
    const { d, logo, ahora, direccion } = await datosPdf(Number(cid), periodo);
    const bytes = await generarEstadoCuenta(d, logo);
    const ruta = `${d.contrato.codigo}/${ahora.fecha}-${periodo}-${capturaId}.pdf`;
    const up = await sb.storage.from("estados-cuenta").upload(ruta, bytes, { contentType: "application/pdf", upsert: true });
    if (up.error) throw new Error("No se pudo guardar el PDF: " + up.error.message);
    const nombre = `Estado de cuenta ${ahora.fecha}.pdf`;
    const { data: f } = await sb.storage.from("estados-cuenta").createSignedUrl(ruta, 3 * 24 * 3600);
    if (!f?.signedUrl) throw new Error("No se pudo crear el enlace del PDF");
    const r = await bird({ to: tel, document: { url: f.signedUrl, filename: nombre,
      caption: `Estado de cuenta del Inmueble ${direccion}, ${PERIODOS[periodo].toLowerCase()}, con corte al ${d.corteTxt}. Saldo: ${d.saldo < 0 ? "a favor " : ""}${Math.abs(d.saldo).toLocaleString("en-US").replace(/,/g, ".")} COP.` } },
      `ec/${capturaId}/pdf`);
    await sql`insert into arriendos.estado_cuenta_envio (captura_id, telefono, contrato_id, paso, periodo, mensaje_bird_id, error) values (${capturaId}, ${tel}, ${Number(cid)}, 'pdf', ${periodo}, ${r.id ?? null}, ${r.error ?? null})`;
    return json({ resultado: "pdf", ruta, ...r });
  } catch (e) {
    await sql`insert into arriendos.estado_cuenta_envio (captura_id, telefono, contrato_id, paso, periodo, error) values (${capturaId}, ${tel}, ${Number(cid)}, 'pdf', ${periodo}, ${String(e).slice(0, 500)})`;
    return json({ resultado: "error", error: String(e) }, 500);
  }
});
