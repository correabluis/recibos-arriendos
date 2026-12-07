// Función «facturas-gmail» (decisión de Luis 2026-12-03): lee de Gmail las facturas electrónicas de proveedores y las carga en
// Supabase sin Claude. La lanza pg_cron cada hora con un boleto de un solo uso (privado.ticket_facturas_gmail). Aquí solo se lee el
// correo y el XML; la clasificación vive en la base (privado.fn_procesar_factura_entrante): lo que no se pueda clasificar queda en
// «Facturas por clasificar» del aplicativo. 2026-12-03: guarda también cada ítem de la factura (items).
// v3 (2026-12-07, buzón por empresa): recorre los buzones activos de captura.buzon con lee_facturas. Cada buzón usa su propio
// permiso de Vault (secreto_vault). En los buzones de empresa (solo lectura) no se etiqueta nada: lo revisado queda en
// captura.correo_visto. El buzón de Luis (alcance 'modify') sigue con sus etiquetas como antes. recibido_en = hora de llegada a
// ESE buzón (base del plazo de 3 días hábiles del art. 773 C.Co.). El PDF se busca en Drive con el permiso de Luis.
// Si un buzón pierde el permiso, queda 'sin_permiso' con el error y los demás siguen.
import postgres from "npm:postgres@3.4.4";
import { unzipSync } from "npm:fflate@0.8.2";
import { autorretenedor, leerFactura } from "./parse.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const G = "https://gmail.googleapis.com/gmail/v1/users/me";
const ETIQ_OK = "Facturas electronicas/Procesada", ETIQ_FUERA = "Facturas electronicas/Fuera del grupo";
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const FILTRO = `(filename:zip OR filename:xml) (factura OR subject:";01;" OR subject:";91;" OR subject:";92;" OR subject:";05;" OR subject:";60;" OR from:facturacionelectronica@dian.gov.co)`;

class SinPermiso extends Error {}
async function token(secreto: string): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = ${secreto}`;
  if (!s) throw new SinPermiso(`Falta el permiso de Google (${secreto})`);
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }) });
  const t = await r.json();
  if (!r.ok) { const m = `token Google: ${t.error ?? r.status}`; throw t.error === "invalid_grant" ? new SinPermiso(m) : new Error(m); }
  return t.access_token;
}
// deno-lint-ignore no-explicit-any
async function api(tk: string, url: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(url, { ...init, headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${j?.error?.message ?? ""}`.trim());
  return j;
}
const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function etiqueta(tk: string, nombre: string, todas: { id: string; name: string }[]) {
  const e = todas.find((l) => l.name === nombre);
  if (e) return e.id;
  return (await api(tk, `${G}/labels`, { method: "POST", body: JSON.stringify({ name: nombre }) })).id as string;
}

// Todos los XML del correo (adjuntos .xml y .zip, también zips dentro de zips)
// deno-lint-ignore no-explicit-any
async function xmlsDe(tk: string, msg: any): Promise<string[]> {
  const out: string[] = [];
  const dentro = (nombre: string, bytes: Uint8Array) => {
    if (/\.zip$/i.test(nombre)) { for (const [n, b] of Object.entries(unzipSync(bytes))) dentro(n, b); }
    else if (/\.xml$/i.test(nombre) && !/__MACOSX/.test(nombre)) out.push(new TextDecoder().decode(bytes));
  };
  // deno-lint-ignore no-explicit-any
  const partes = (p: any): any[] => [p, ...((p?.parts ?? []).flatMap(partes))];
  for (const p of partes(msg.payload)) {
    if (!p.filename || !/\.(zip|xml)$/i.test(p.filename)) continue;
    const data = p.body?.data ?? (p.body?.attachmentId ? (await api(tk, `${G}/messages/${msg.id}/attachments/${p.body.attachmentId}`)).data : null);
    if (data) { try { dentro(p.filename, b64(data)); } catch (_e) { /* zip dañado: se reporta abajo */ } }
  }
  return out;
}
// deno-lint-ignore no-explicit-any
const textoCorreo = (msg: any): string => {
  // deno-lint-ignore no-explicit-any
  const partes = (p: any): any[] => [p, ...((p?.parts ?? []).flatMap(partes))];
  return partes(msg.payload).filter((p) => p.mimeType === "text/plain" && p.body?.data).map((p) => new TextDecoder().decode(b64(p.body.data))).join(" ").slice(0, 20000);
};
// deno-lint-ignore no-explicit-any
const cabecera = (msg: any, n: string): string | null => (msg.payload?.headers ?? []).find((h: { name: string }) => h.name.toLowerCase() === n)?.value ?? null;

// PDF que el Apps Script de Luis ya guardó en «1. Documento de cobro» del mes de la factura (se enlaza, no se duplica)
async function buscarPdf(tk: string, adquirente: string | null, fecha: string | null, numero: string | null): Promise<string | null> {
  if (!adquirente || !fecha || !numero) return null;
  const [r] = await sql`select c.drive_id from tesoreria.carpeta_egresos_drive c join maestros.entidad_propia e on e.id = c.entidad_propia_id
    join maestros.tercero t on t.id = e.tercero_id where t.num_doc = ${adquirente} and c.anio = ${Number(fecha.slice(0, 4))}`;
  if (!r) return null;
  const q = (s: string) => encodeURIComponent(s);
  const D = "https://www.googleapis.com/drive/v3/files";
  const hijo = async (padre: string, nombre: string, carpeta: boolean) => (await api(tk, `${D}?q=${q(`'${padre}' in parents and trashed=false and ${carpeta ? `mimeType='application/vnd.google-apps.folder' and name='${nombre}'` : `name contains '${nombre.replace(/'/g, "")}'`}`)}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`)).files?.[0]?.id ?? null;
  const mes = Number(fecha.slice(5, 7)) - 1;
  const idMes = await hijo(r.drive_id, `${String(mes + 1).padStart(2, "0")}. Egresos ${MESES[mes]}`, true);
  if (!idMes) return null;
  const idDoc = await hijo(idMes, "1. Documento de cobro", true);
  return idDoc ? await hijo(idDoc, numero, false) : null;
}

type Buzon = { id: number; direccion: string; secreto_vault: string; alcance: string; desde: string };

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  const resumen: Record<string, number> = {};
  const anota = (k: string) => (resumen[k] = (resumen[k] ?? 0) + 1);
  const errores: Record<string, string> = {};
  try {
    const { ticket } = await req.json().catch(() => ({}));
    const [ok] = await sql`delete from privado.ticket_facturas_gmail where token = ${String(ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!ok) return json({ error: "Boleto no válido o vencido" }, 403);
    const [desdeLuis] = await sql`select coalesce((select valor from maestros.parametro_texto where clave = 'facturas_gmail_desde'), '2026/12/01') as v`;
    // Buzones: el de Luis usa el parámetro de siempre; los de empresa, su leer_desde o (si ya leyeron) el último correo menos 2 días
    const buzones = await sql<Buzon[]>`select b.id, b.direccion, b.secreto_vault, b.alcance,
        case when b.alcance = 'modify' then ${desdeLuis.v}
             else to_char(greatest(b.leer_desde, coalesce((select max(v.recibido_en)::date - 2 from captura.correo_visto v where v.buzon_id = b.id and v.uso = 'facturas'), b.leer_desde)), 'YYYY/MM/DD') end as desde
      from captura.buzon b where b.anulado_en is null and b.estado = 'activo' and b.lee_facturas order by b.id`;
    const tokens = new Map<number, string>(), etiquetas = new Map<number, { ok: string; fuera: string }>();

    for (const b of buzones) {
      try {
        const tk = await token(b.secreto_vault);
        tokens.set(b.id, tk);
        const etiq = b.alcance === "modify";
        let q = `after:${b.desde} ${FILTRO}`;
        if (etiq) {
          const labels = (await api(tk, `${G}/labels`)).labels ?? [];
          const e = { ok: await etiqueta(tk, ETIQ_OK, labels), fuera: await etiqueta(tk, ETIQ_FUERA, labels) };
          etiquetas.set(b.id, e);
          q += ` -label:${ETIQ_OK.replace(/[ /]/g, "-")} -label:${ETIQ_FUERA.replace(/[ /]/g, "-")}`;
        }
        const lista: { id: string }[] = [];
        let pagina: string | undefined;
        do {
          const r = await api(tk, `${G}/messages?maxResults=50&q=${encodeURIComponent(q)}${pagina ? `&pageToken=${pagina}` : ""}`);
          lista.push(...(r.messages ?? [])); pagina = r.nextPageToken;
        } while (pagina && lista.length < 150);

        for (const { id } of lista) {
          const [ya] = await sql`select 1 from captura.factura_entrante where buzon_id = ${b.id} and gmail_id = ${id}
                                 union all select 1 from captura.correo_visto where buzon_id = ${b.id} and gmail_id = ${id} and uso = 'facturas' limit 1`;
          if (ya) continue;
          const msg = await api(tk, `${G}/messages/${id}?format=full`);
          const asunto = cabecera(msg, "subject"), remitente = cabecera(msg, "from");
          const recibido = new Date(Number(msg.internalDate));
          const visto = (resultado: string) => sql`insert into captura.correo_visto (buzon_id, gmail_id, uso, resultado, recibido_en, asunto, remitente)
            values (${b.id}, ${id}, 'facturas', ${resultado}, ${recibido}, ${asunto?.slice(0, 300) ?? null}, ${remitente?.slice(0, 200) ?? null}) on conflict do nothing`;
          const xmls = await xmlsDe(tk, msg);
          const f = xmls.map(leerFactura).find((x) => x);
          if (!f) {
            // Acuses, eventos (030-034, 96) o correos sin XML de factura: no son facturas
            if (xmls.length || /;(0[3]\d|96);/.test(asunto ?? "")) {
              await visto("no_factura");
              if (etiq) await api(tk, `${G}/messages/${id}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: [etiquetas.get(b.id)!.ok] }) });
              anota("no_factura");
              continue;
            }
            await sql`insert into captura.factura_entrante (buzon_id, gmail_id, recibido_en, asunto, tipo_doc, estado, motivo)
              values (${b.id}, ${id}, ${recibido}, ${asunto}, 'xx', 'por_clasificar', 'No se pudo leer el XML de la factura (adjunto dañado o sin XML): cárguela a mano.') on conflict do nothing`;
            await visto("sin_xml");
            anota("sin_xml");
            continue;
          }
          const autor = autorretenedor(`${f.notas} | ${textoCorreo(msg)}`);
          await sql`insert into captura.factura_entrante (buzon_id, gmail_id, recibido_en, asunto, tipo_doc, emisor_nit, emisor_nombre, adquirente_nit, numero, cufe, fecha, vence,
              base, iva, inc, total, referencia, lineas, items, autorretenedor)
            values (${b.id}, ${id}, ${recibido}, ${asunto}, ${f.tipo_doc}, ${f.emisor_nit}, ${f.emisor_nombre}, ${f.adquirente_nit}, ${f.numero}, ${f.cufe}, ${f.fecha}, ${f.vence},
              ${f.base}, ${f.iva}, ${f.inc}, ${f.total}, ${f.referencia}, ${sql.json(f.lineas)}, ${sql.json(f.items)}, ${autor}) on conflict do nothing`;
          await visto("factura");
          anota(`leidas_${b.direccion}`);
        }
        await sql`update captura.buzon set ultima_lectura = now(), ultimo_error = null, ultimo_error_en = null where id = ${b.id}`;
      } catch (e) {
        const m = String((e as Error)?.message || e).slice(0, 300);
        errores[b.direccion] = m;
        if (e instanceof SinPermiso) await sql`update captura.buzon set estado = 'sin_permiso', ultimo_error = ${m}, ultimo_error_en = now() where id = ${b.id}`;
        else await sql`update captura.buzon set ultimo_error = ${m}, ultimo_error_en = now() where id = ${b.id}`;
      }
    }

    // Procesar: con el PDF ya en Drive, o a las 3 horas de recibida aunque no esté. Drive con el permiso de Luis.
    const tkLuis = tokens.get(buzones.find((x) => x.secreto_vault === "google_refresh_token")?.id ?? -1) ?? null;
    const nuevas = await sql`select f.id, f.buzon_id, f.gmail_id, f.adquirente_nit, f.fecha::text as fecha, f.numero, f.recibido_en
      from captura.factura_entrante f where f.estado = 'nueva' order by f.id`;
    for (const n of nuevas) {
      let drive: string | null = null;
      try { drive = tkLuis ? await buscarPdf(tkLuis, n.adquirente_nit, n.fecha, n.numero) : null; } catch (_e) { drive = null; }
      if (drive) await sql`update captura.factura_entrante set drive_id = ${drive} where id = ${n.id}`;
      const [grupo] = await sql`select 1 from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id where t.num_doc = ${n.adquirente_nit}`;
      if (!drive && grupo && Date.now() - new Date(n.recibido_en).getTime() < 3 * 3600 * 1000) { anota("esperando_pdf"); continue; }
      const [{ e }] = await sql`select privado.fn_procesar_factura_entrante(${n.id}) as e`;
      anota(e);
      const et = etiquetas.get(n.buzon_id), tk = tokens.get(n.buzon_id);
      if (e !== "nueva" && et && tk) await api(tk, `${G}/messages/${n.gmail_id}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: [e === "fuera_grupo" ? et.fuera : et.ok] }) }).catch(() => {});
    }
    const msgErr = Object.entries(errores).map(([d, m]) => `${d}: ${m}`).join(" | ");
    await sql`insert into maestros.parametro_texto (clave, valor, observacion) values ('facturas_gmail_ultimo_error', ${msgErr.slice(0, 300)}, 'Último error de la función facturas-gmail')
      on conflict (clave) do update set valor = excluded.valor, updated_at = now()`.catch(() => {});
    return json({ ok: true, buzones: buzones.length, resumen, errores });
  } catch (e) {
    console.error(e);
    const m = String((e as Error)?.message || e);
    await sql`insert into maestros.parametro_texto (clave, valor, observacion) values ('facturas_gmail_ultimo_error', ${m.slice(0, 300)}, 'Último error de la función facturas-gmail')
      on conflict (clave) do update set valor = excluded.valor, updated_at = now()`.catch(() => {});
    return json({ error: m, resumen }, 500);
  }
});
