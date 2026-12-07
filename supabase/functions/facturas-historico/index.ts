// Función «facturas-historico» (Luis 2026-12-07): inventario de las facturas electrónicas que llegaron al buzón de una empresa
// ANTES de que el sistema lo leyera (IC: últimos dos años). Solo consulta: guarda en captura.factura_historica, que no crea CxP
// ni toca periodos cerrados; la vista captura.v_factura_historica las cruza con las CxP ya registradas.
// La lanza privado.fn_lanzar_facturas_historico(buzón, desde, hasta) con un boleto de un solo uso; una ventana de hasta 62 días
// por llamada y máximo 250 correos, para no saturar la cuota de Gmail. Si quedan más, responde «pendiente» y se vuelve a lanzar.
import postgres from "npm:postgres@3.4.4";
import { unzipSync } from "npm:fflate@0.8.2";
import { leerFactura } from "./parse.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const G = "https://gmail.googleapis.com/gmail/v1/users/me";
const FILTRO = `(filename:zip OR filename:xml) (factura OR subject:";01;" OR subject:";91;" OR subject:";92;" OR subject:";05;")`;
const MAX = 250;

async function token(secreto: string): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = ${secreto}`;
  if (!s) throw new Error(`Falta el permiso de Google (${secreto})`);
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }) });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  return t.access_token;
}
// deno-lint-ignore no-explicit-any
async function api(tk: string, url: string): Promise<any> {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(url, { headers: { Authorization: `Bearer ${tk}` } });
    if (r.status === 429 || r.status >= 500) { await new Promise((ok) => setTimeout(ok, 1000 * 2 ** i)); continue; }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${r.status} ${j?.error?.message ?? ""}`.trim());
    return j;
  }
  throw new Error("Gmail ocupado (429/5xx) tras 4 intentos");
}
const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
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
    if (data) { try { dentro(p.filename, b64(data)); } catch (_e) { /* zip dañado */ } }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  const res = { revisados: 0, facturas: 0, no_factura: 0, ya: 0, pendiente: false };
  try {
    const { ticket, buzon_id, desde, hasta } = await req.json().catch(() => ({}));
    const [ok] = await sql`delete from privado.ticket_facturas_historico where token = ${String(ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!ok) return json({ error: "Boleto no válido o vencido" }, 403);
    const [b] = await sql`select id, secreto_vault from captura.buzon where id = ${buzon_id} and estado = 'activo' and anulado_en is null`;
    if (!b) return json({ error: "Buzón no activo" }, 400);
    const tk = await token(b.secreto_vault);
    const q = `after:${String(desde).replace(/-/g, "/")} before:${String(hasta).replace(/-/g, "/")} ${FILTRO}`;
    let pagina: string | undefined;
    do {
      const r = await api(tk, `${G}/messages?maxResults=100&q=${encodeURIComponent(q)}${pagina ? `&pageToken=${pagina}` : ""}`);
      pagina = r.nextPageToken;
      for (const { id } of (r.messages ?? []) as { id: string }[]) {
        const [ya] = await sql`select 1 from captura.factura_historica where buzon_id = ${b.id} and gmail_id = ${id}
                               union all select 1 from captura.factura_entrante where buzon_id = ${b.id} and gmail_id = ${id} limit 1`;
        if (ya) { res.ya++; continue; }
        if (res.revisados >= MAX) { res.pendiente = true; break; }
        res.revisados++;
        const msg = await api(tk, `${G}/messages/${id}?format=full`);
        const asunto = (msg.payload?.headers ?? []).find((h: { name: string }) => h.name.toLowerCase() === "subject")?.value ?? null;
        const f = (await xmlsDe(tk, msg)).map(leerFactura).find((x) => x);
        if (!f) { res.no_factura++; continue; }
        await sql`insert into captura.factura_historica (buzon_id, gmail_id, recibido_en, asunto, tipo_doc, emisor_nit, emisor_nombre, adquirente_nit,
            numero, cufe, fecha, base, iva, inc, total, items)
          values (${b.id}, ${id}, ${new Date(Number(msg.internalDate))}, ${asunto}, ${f.tipo_doc}, ${f.emisor_nit}, ${f.emisor_nombre}, ${f.adquirente_nit},
            ${f.numero}, ${f.cufe}, ${f.fecha}, ${f.base}, ${f.iva}, ${f.inc}, ${f.total}, ${sql.json(f.items)}) on conflict do nothing`;
        res.facturas++;
      }
    } while (pagina && !res.pendiente);
    return json({ ok: true, ...res });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e), ...res }, 500);
  }
});
