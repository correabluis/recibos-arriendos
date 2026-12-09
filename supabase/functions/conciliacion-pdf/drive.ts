// Drive (permiso de Luis guardado en Vault por «google-auth»). Basada en la de «comprobante-ce».
const FOLDER = "application/vnd.google-apps.folder";
const API = "https://www.googleapis.com/drive/v3/files";
let cache: { token: string; vence: number } | null = null;

// deno-lint-ignore no-explicit-any
async function accessToken(sql: any): Promise<string> {
  if (cache && cache.vence > Date.now() + 60_000) return cache.token;
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  if (!s) throw new Error("Drive sin autorizar (google_refresh_token)");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }),
  });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  cache = { token: t.access_token, vence: Date.now() + (t.expires_in ?? 3000) * 1000 };
  return cache.token;
}
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
async function buscar(tk: string, padre: string, nombre: string, carpeta: boolean) {
  const q = `'${padre}' in parents and name = '${esc(nombre)}' and trashed = false and mimeType ${carpeta ? "=" : "!="} '${FOLDER}'`;
  const r = await fetch(`${API}?q=${encodeURIComponent(q)}&fields=files(id,name,size)&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: { Authorization: `Bearer ${tk}` } });
  if (!r.ok) throw new Error(`buscar ${nombre}: ${r.status}`);
  return (await r.json()).files as { id: string; size?: string }[];
}
// Busca la carpeta con cualquiera de los nombres (en orden); si no existe, la crea con el primero.
async function carpeta(tk: string, padre: string, nombres: string[]): Promise<string> {
  for (const n of nombres) {
    const f = await buscar(tk, padre, n, true);
    if (f.length) return f[0].id;
  }
  const r = await fetch(`${API}?supportsAllDrives=true&fields=id`, { method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: nombres[0], mimeType: FOLDER, parents: [padre] }) });
  if (!r.ok) throw new Error(`crear carpeta ${nombres[0]}: ${r.status}`);
  return (await r.json()).id;
}

// d = drive de privado.fn_conciliacion_pdf_datos: { raiz, contable, entidad_id, anio, carpetas_mes[], subcarpeta, nombre }
// deno-lint-ignore no-explicit-any
export async function subirConciliacion(sql: any, d: any, bytes: Uint8Array): Promise<{ id: string; carpeta: string }> {
  const tk = await accessToken(sql);
  if (!d.carpetas_mes?.length) throw new Error("Falta el parámetro egresos_drive_carpeta_mes_variantes");
  let raiz: string = d.raiz;
  if (!raiz) {
    // Año sin «Egresos» (p. ej. LCC 2022-2025, que no existen): se crea «<año>» > «2. Egresos» en la carpeta
    // contable (tesoreria.carpeta_contable_drive) y se registra para que la usen también CE y créditos.
    const idAnio = await carpeta(tk, d.contable.drive_id, [d.contable.anio]);
    raiz = await carpeta(tk, idAnio, [d.contable.egresos]);
    await sql`insert into tesoreria.carpeta_egresos_drive (entidad_propia_id, anio, drive_id) values (${d.entidad_id}, ${d.anio}, ${raiz})
              on conflict (entidad_propia_id, anio) do nothing`;
  }
  const idMes = await carpeta(tk, raiz, d.carpetas_mes);
  const destino = d.subcarpeta ? await carpeta(tk, idMes, [d.subcarpeta]) : idMes;
  const ya = (await buscar(tk, destino, d.nombre, false)).find((x) => Number(x.size) === bytes.length);
  if (ya) return { id: ya.id, carpeta: destino };
  const lim = "lim" + crypto.randomUUID();
  const enc = new TextEncoder();
  const cab = enc.encode(`--${lim}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: d.nombre, parents: [destino], mimeType: "application/pdf" })}\r\n--${lim}\r\nContent-Type: application/pdf\r\n\r\n`);
  const pie = enc.encode(`\r\n--${lim}--`);
  const body = new Uint8Array(cab.length + bytes.length + pie.length);
  body.set(cab); body.set(bytes, cab.length); body.set(pie, cab.length + bytes.length);
  const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,size",
    { method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": `multipart/related; boundary=${lim}` }, body });
  if (!r.ok) throw new Error(`subir ${d.nombre}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  const s = await r.json();
  if (Number(s.size) !== bytes.length) throw new Error(`tamaño distinto al subir ${d.nombre}`);
  return { id: s.id, carpeta: destino };
}
