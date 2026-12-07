// Inventario de extractos guardados en Drive (cargue histórico, Luis 2026-12-04). Solo lee.
// Recorre las carpetas raíz (parametro extractos_drive_raices: «3. Bancos» de Luis, todo) y en cada sociedad la carpeta
// «2. Contable», entrando solo a las carpetas de año (AAAA) y a las de extractos. Guarda cada archivo con su ruta en captura.extracto_drive.
import postgres from "npm:postgres@3.4.4";
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const DRIVE = "https://www.googleapis.com/drive/v3/files";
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
type Nodo = { id: string; ruta: string; todo: boolean };
Deno.serve(async (req) => {
  try {
    const { ticket } = await req.json().catch(() => ({}));
    const [ok] = await sql`delete from privado.ticket_extractos_gmail where token = ${String(ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!ok) return json({ error: "Boleto no válido" }, 403);
    const tk = await token();
    const [p] = await sql`select valor from maestros.parametro_texto where clave = 'extractos_drive_raices'`;
    const raices: Nodo[] = [];
    for (const id of String(p?.valor ?? '').split(',').map((s) => s.trim()).filter(Boolean)) {
      const f = await api(tk, `${DRIVE}/${id}?fields=id,name&supportsAllDrives=true`); raices.push({ id, ruta: f.name, todo: true });
    }
    // Sociedades: carpeta_extractos_drive = «06. Extractos» dentro de «2. Contable / 2026»; la raíz es «2. Contable»
    for (const c of await sql`select c.drive_id, e.codigo from tesoreria.carpeta_extractos_drive c join maestros.entidad_propia e on e.id = c.entidad_propia_id`) {
      const anio = (await api(tk, `${DRIVE}/${c.drive_id}?fields=parents&supportsAllDrives=true`)).parents?.[0]; if (!anio) continue;
      const cont = (await api(tk, `${DRIVE}/${anio}?fields=parents&supportsAllDrives=true`)).parents?.[0]; if (!cont || raices.some((r) => r.id === cont)) continue;
      raices.push({ id: cont, ruta: `${c.codigo} / 2. Contable`, todo: false });
    }
    await sql`delete from captura.extracto_drive`;
    const cola = [...raices]; let archivos = 0, carpetas = 0; const inicio = Date.now();
    while (cola.length && Date.now() - inicio < 130000) {
      const c = cola.shift()!; carpetas++;
      let pag = '';
      do {
        const q = encodeURIComponent(`'${c.id}' in parents and trashed = false`);
        const r = await api(tk, `${DRIVE}?q=${q}&pageSize=1000&fields=nextPageToken,files(id,name,mimeType,size,createdTime)&supportsAllDrives=true&includeItemsFromAllDrives=true${pag ? `&pageToken=${pag}` : ''}`);
        for (const f of r.files ?? []) {
          if (f.mimeType === 'application/vnd.google-apps.folder') {
            if (c.todo) cola.push({ id: f.id, ruta: `${c.ruta} / ${f.name}`, todo: true });
            else if (/^\d{4}$/.test(f.name.trim())) cola.push({ id: f.id, ruta: `${c.ruta} / ${f.name}`, todo: false });
            else if (/xtracto|banco/i.test(f.name)) cola.push({ id: f.id, ruta: `${c.ruta} / ${f.name}`, todo: true });
            continue;
          }
          if (!c.todo) continue;
          await sql`insert into captura.extracto_drive (drive_id, nombre, ruta, carpeta_id, mime, tamano, creado_en) values (${f.id}, ${f.name}, ${c.ruta}, ${c.id}, ${f.mimeType}, ${f.size ? Number(f.size) : null}, ${f.createdTime})
            on conflict (drive_id) do update set nombre = excluded.nombre, ruta = excluded.ruta`;
          archivos++;
        }
        pag = r.nextPageToken ?? '';
      } while (pag);
    }
    return json({ ok: true, raices: raices.map((r) => r.ruta), carpetas, archivos, pendientes: cola.length });
  } catch (e) { return json({ error: String((e as Error)?.message || e) }, 500); }
});
