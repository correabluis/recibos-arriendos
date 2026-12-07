// Función «alertas-gmail» (Luis 2026-12-07): lee las alertas bancarias (compras con tarjeta, transferencias, pagos PSE) de todos
// los buzones activos y las guarda como movimientos PROVISIONALES en tesoreria.movimiento_alerta. No mueve saldos ni crea
// comprobantes ni partidas. Al final llama tesoreria.fn_alertas_enlazar() para enlazar las provisionales con los extractos ya
// cargados. La misma alerta llegada por dos buzones (reenvío y directa) se guarda una sola vez (índice movimiento_alerta_unica).
// Control de leído en captura.correo_visto (uso 'alertas'): no toca el Gmail de las empresas. Boleto de un solo uso.
// v2 (2026-12-07): lector con formatos nuevos; antes de leer el correo relee las alertas 'sin_leer' guardadas (0033b permite
// completarlas una vez) y descarta con motivo los avisos que no son movimientos (rechazos, inscripciones, publicidad).
// v4 (0050): también guarda los comprobantes de pago de Wompi y PSE en tesoreria.pago_correo; la base los une con la alerta
// del banco y, si la referencia trae el número de un crédito, marca la cuota pagada (tesoreria.fn_credito_pagos_enlazar).
// v5 (regla de oro, fase 3a, SQL 0059): los remitentes, el filtro de Gmail, los formatos de las alertas y de los comprobantes
// de pago y las frases de avisos viven en la base (captura.correo_remitente, alerta_formato, alerta_clase, alerta_frase,
// pago_formato). La lectura la hacen captura.fn_alerta_leer y captura.fn_pago_leer: si un banco cambia un correo se corrige
// un renglón, sin publicar código. Esta función solo trae los correos y guarda lo que la base leyó.
import postgres from "npm:postgres@3.4.4";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const G = "https://gmail.googleapis.com/gmail/v1/users/me";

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
async function api(tk: string, url: string): Promise<any> {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${tk}` } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${j?.error?.message ?? ""}`.trim());
  return j;
}
const b64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));
// deno-lint-ignore no-explicit-any
function texto(msg: any): string {
  // deno-lint-ignore no-explicit-any
  const partes = (p: any): any[] => [p, ...((p?.parts ?? []).flatMap(partes))];
  const ps = partes(msg.payload).filter((p) => p.body?.data);
  const plano = ps.filter((p) => p.mimeType === "text/plain").map((p) => b64(p.body.data)).join(" ");
  if (plano.trim()) return plano;
  return ps.filter((p) => p.mimeType === "text/html").map((p) => b64(p.body.data)).join(" ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&aacute;/g, "á").replace(/&eacute;/g, "é")
    .replace(/&iacute;/g, "í").replace(/&oacute;/g, "ó").replace(/&uacute;/g, "ú").replace(/&ntilde;/g, "ñ").replace(/&amp;/g, "&");
}
// deno-lint-ignore no-explicit-any
const cabecera = (msg: any, n: string): string => (msg.payload?.headers ?? []).find((h: { name: string }) => h.name.toLowerCase() === n)?.value ?? "";

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  const resumen: Record<string, number> = {};
  const anota = (k: string) => (resumen[k] = (resumen[k] ?? 0) + 1);
  const errores: Record<string, string> = {};
  try {
    const { ticket } = await req.json().catch(() => ({}));
    const [ok] = await sql`delete from privado.ticket_alertas_gmail where token = ${String(ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!ok) return json({ error: "Boleto no válido o vencido" }, 403);
    const [{ filtro }] = await sql`select captura.fn_filtro_gmail(array['alerta','pago']) as filtro`;
    if (!filtro) throw new Error("No hay remitentes de alertas en captura.correo_remitente");
    // 1) Relectura de las alertas que quedaron sin leer con el lector anterior
    const pend = await sql`select id, banco, texto from tesoreria.movimiento_alerta
      where estado = 'sin_leer' and fecha_hora is null and valor is null and texto is not null order by id`;
    for (const p of pend) {
      try {
        const [{ a }] = await sql`select captura.fn_alerta_leer(${p.banco}, ${p.texto}) as a`;
        if (a.estado === "no_movimiento") {
          await sql`update tesoreria.movimiento_alerta set estado = 'descartada',
              motivo_descarte = 'Aviso del banco sin movimiento (rechazo, inscripción o publicidad)' where id = ${p.id}`;
          anota("descartada"); continue;
        }
        if (a.estado !== "alerta") continue;
        const [{ cuenta }] = await sql`select privado.fn_cuenta_por_ultimos4(${a.ultimos4}, ${a.tarjeta}) as cuenta`;
        const [c] = cuenta ? await sql`select entidad_propia_id from maestros.cuenta where id = ${cuenta}` : [];
        try {
          await sql`update tesoreria.movimiento_alerta set ultimos4 = ${a.ultimos4}, cuenta_id = ${cuenta}, entidad_propia_id = ${c?.entidad_propia_id ?? null},
              fecha_hora = ${a.fecha_hora}, naturaleza = ${a.naturaleza}, tipo = ${a.tipo}, valor = ${a.valor}, contraparte = ${a.contraparte},
              estado = ${cuenta ? "provisional" : "sin_cuenta"} where id = ${p.id}`;
          anota(cuenta ? "releida" : "releida_sin_cuenta");
        } catch (e) {
          // La misma alerta ya está (llegó por otro buzón): se descarta esta copia con motivo
          if ((e as { code?: string })?.code !== "23505") throw e;
          await sql`update tesoreria.movimiento_alerta set estado = 'descartada', motivo_descarte = 'Repetida: la misma alerta ya está registrada' where id = ${p.id}`;
          anota("repetida");
        }
      } catch (e) {
        errores[`relectura_${p.id}`] = String((e as Error)?.message || e).slice(0, 300);
        continue;                                // esa alerta sigue 'sin_leer' y se reintenta en la próxima corrida
      }
    }
    // 2) Correos nuevos
    const buzones = await sql`select b.id, b.direccion, b.secreto_vault,
        to_char(greatest(b.leer_desde, coalesce((select max(v.recibido_en)::date - 2 from captura.correo_visto v where v.buzon_id = b.id and v.uso = 'alertas'), b.leer_desde)), 'YYYY/MM/DD') as desde
      from captura.buzon b where b.anulado_en is null and b.estado = 'activo' and b.lee_extractos order by b.id`;
    for (const b of buzones) {
      try {
        const tk = await token(b.secreto_vault);
        const q = `after:${b.desde} ${filtro}`;
        const lista: { id: string }[] = [];
        let pagina: string | undefined;
        do {
          const r = await api(tk, `${G}/messages?maxResults=100&q=${encodeURIComponent(q)}${pagina ? `&pageToken=${pagina}` : ""}`);
          lista.push(...(r.messages ?? [])); pagina = r.nextPageToken;
        } while (pagina && lista.length < 300);
        for (const { id } of lista) {
          const [ya] = await sql`select 1 from captura.correo_visto where buzon_id = ${b.id} and gmail_id = ${id} and uso = 'alertas'`;
          if (ya) continue;
          const msg = await api(tk, `${G}/messages/${id}?format=full`);
          const recibido = new Date(Number(msg.internalDate)), remitente = cabecera(msg, "from"), asunto = cabecera(msg, "subject");
          const txt = texto(msg).replace(/\s+/g, " ").trim();
          const [{ origen }] = await sql`select captura.fn_correo_origen(${remitente}) as origen`;
          const banco: string | null = origen?.uso === "alerta" ? origen.banco : null;
          let resultado = "no_alerta";
          if (origen?.uso === "pago") {
            const local = new Date(recibido.getTime() - 5 * 3600_000).toISOString().slice(0, 19).replace("T", " ");   // Bogotá UTC-5
            const [{ p }] = await sql`select captura.fn_pago_leer(${origen.emisor}, ${asunto}, ${txt}, ${local}) as p`;
            if (p.valor) {
              const r = await sql`insert into tesoreria.pago_correo (buzon_id, gmail_id, recibido_en, emisor, resultado, comercio, referencia,
                  transaccion, cus, valor, fecha_hora, texto)
                values (${b.id}, ${id}, ${recibido}, ${p.emisor}, ${p.resultado}, ${p.comercio}, ${p.referencia},
                  ${p.transaccion}, ${p.cus}, ${p.valor}, ${p.fecha_hora}, ${(asunto + " · " + txt).slice(0, 2000)})
                on conflict (buzon_id, gmail_id) do nothing returning id`;
              resultado = r.length ? `pago_${p.resultado}` : "pago_repetido";
            } else resultado = "pago_sin_valor";
          } else if (banco) {
            const [{ a }] = await sql`select captura.fn_alerta_leer(${banco}, ${txt}) as a`;
            if (a.estado === "alerta") {
              const [{ cuenta }] = await sql`select privado.fn_cuenta_por_ultimos4(${a.ultimos4}, ${a.tarjeta}) as cuenta`;
              const [c] = cuenta ? await sql`select entidad_propia_id from maestros.cuenta where id = ${cuenta}` : [];
              const r = await sql`insert into tesoreria.movimiento_alerta (buzon_id, gmail_id, recibido_en, banco, ultimos4, cuenta_id, entidad_propia_id,
                  fecha_hora, naturaleza, tipo, valor, contraparte, texto, estado)
                values (${b.id}, ${id}, ${recibido}, ${banco}, ${a.ultimos4}, ${cuenta}, ${c?.entidad_propia_id ?? null},
                  ${a.fecha_hora}, ${a.naturaleza}, ${a.tipo}, ${a.valor}, ${a.contraparte}, ${txt.slice(0, 2000)}, ${cuenta ? "provisional" : "sin_cuenta"})
                on conflict do nothing returning id`;
              resultado = r.length ? (cuenta ? "alerta" : "sin_cuenta") : "repetida";
            } else if (a.estado === "sin_leer") {
              // Parece un movimiento pero el formato es nuevo: se guarda para revisarlo y agregar el formato en captura.alerta_formato
              await sql`insert into tesoreria.movimiento_alerta (buzon_id, gmail_id, recibido_en, banco, texto, estado)
                values (${b.id}, ${id}, ${recibido}, ${banco}, ${txt.slice(0, 2000)}, 'sin_leer') on conflict do nothing`;
              resultado = "sin_leer";
            } else if (a.estado === "no_movimiento") resultado = "no_movimiento";
          }
          await sql`insert into captura.correo_visto (buzon_id, gmail_id, uso, resultado, recibido_en, asunto, remitente)
            values (${b.id}, ${id}, 'alertas', ${resultado}, ${recibido}, ${asunto.slice(0, 300)}, ${remitente.slice(0, 200)}) on conflict do nothing`;
          anota(resultado);
        }
      } catch (e) {
        const m = String((e as Error)?.message || e).slice(0, 300);
        errores[b.direccion] = m;
        if (e instanceof SinPermiso) await sql`update captura.buzon set estado = 'sin_permiso', ultimo_error = ${m}, ultimo_error_en = now() where id = ${b.id}`;
        else await sql`update captura.buzon set ultimo_error = ${m}, ultimo_error_en = now() where id = ${b.id}`;
      }
    }
    const [{ n }] = await sql`select tesoreria.fn_alertas_enlazar() as n`;
    return json({ ok: true, buzones: buzones.length, resumen, enlazadas: n, errores });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e), resumen }, 500);
  }
});
