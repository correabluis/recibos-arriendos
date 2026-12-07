// Inventario de correos de extractos en Gmail, todas las fechas, incluida la papelera y el spam (cargue histórico, Luis 2026-12-04).
// Solo lee: guarda remitente, fecha, asunto, etiquetas y nombres de adjuntos en captura.extracto_inventario. Una página por llamada;
// el cursor queda en maestros.parametro_texto (extractos_inventario_cursor). Se lanza con boleto de privado.ticket_extractos_gmail.
import postgres from "npm:postgres@3.4.4";
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const G = "https://gmail.googleapis.com/gmail/v1/users/me";
async function token(): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "", refresh_token: s.decrypted_secret, grant_type: "refresh_token" }) });
  const t = await r.json(); if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`); return t.access_token;
}
// deno-lint-ignore no-explicit-any
async function api(tk: string, url: string): Promise<any> {
  const r = await fetch(url, { headers: { Authorization: `Bearer ${tk}` } });
  const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(`${r.status} ${j?.error?.message ?? ""}`); return j;
}
Deno.serve(async (req) => {
  try {
    const { ticket } = await req.json().catch(() => ({}));
    const [ok] = await sql`delete from privado.ticket_extractos_gmail where token = ${String(ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!ok) return json({ error: "Boleto no válido" }, 403);
    const p = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave in ('extractos_inventario_consulta','extractos_inventario_cursor')`).map((r) => [r.clave, r.valor]));
    if (p.extractos_inventario_cursor === 'fin') return json({ ok: true, fin: true });
    const tk = await token();
    const cursor = p.extractos_inventario_cursor ? `&pageToken=${encodeURIComponent(p.extractos_inventario_cursor)}` : "";
    const lista = await api(tk, `${G}/messages?maxResults=200&includeSpamTrash=true&q=${encodeURIComponent(p.extractos_inventario_consulta)}${cursor}`);
    const ids: string[] = (lista.messages ?? []).map((m: { id: string }) => m.id);
    const ya = new Set((await sql`select gmail_id from captura.extracto_inventario where gmail_id = any(${ids})`).map((r) => r.gmail_id));
    const falta = ids.filter((i) => !ya.has(i));
    let n = 0;
    for (let i = 0; i < falta.length; i += 10) {
      await Promise.all(falta.slice(i, i + 10).map(async (id) => {
        const m = await api(tk, `${G}/messages/${id}?format=full&fields=id,internalDate,labelIds,payload(headers,filename,body/size,parts(filename,body/size,parts(filename,body/size,parts(filename,body/size))))`);
        const h = (k: string) => (m.payload?.headers ?? []).find((x: { name: string }) => x.name.toLowerCase() === k)?.value ?? null;
        // deno-lint-ignore no-explicit-any
        const partes = (x: any): any[] => [x, ...((x?.parts ?? []).flatMap(partes))];
        const adj = partes(m.payload).filter((x) => x?.filename).map((x) => ({ n: x.filename, b: x.body?.size ?? null }));
        const asunto = (m.labelIds ?? []).includes('TRASH') ? `[PAPELERA] ${h('subject') ?? ''}` : (m.labelIds ?? []).includes('SPAM') ? `[SPAM] ${h('subject') ?? ''}` : h('subject');
        await sql`insert into captura.extracto_inventario (gmail_id, recibido_en, remitente, asunto, adjuntos) values (${id}, ${new Date(Number(m.internalDate))}, ${h('from')}, ${asunto}, ${sql.json(adj)}) on conflict do nothing`;
        n++;
      }));
    }
    const sig = lista.nextPageToken ?? 'fin';
    await sql`insert into maestros.parametro_texto (clave, valor, observacion) values ('extractos_inventario_cursor', ${sig}, 'Cursor del inventario histórico de extractos')
      on conflict (clave) do update set valor = excluded.valor, updated_at = now()`;
    return json({ ok: true, pagina: ids.length, nuevos: n, siguiente: sig !== 'fin' });
  } catch (e) { return json({ error: String((e as Error)?.message || e) }, 500); }
});
