// Sube a Drive (permiso de Luis guardado en Vault por «google-auth»). Basada en la de «soporte-drive».
const MESES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const FOLDER = "application/vnd.google-apps.folder";
const API = "https://www.googleapis.com/drive/v3/files";
let cache: { token: string; vence: number } | null = null;

// deno-lint-ignore no-explicit-any
async function accessToken(sql: any): Promise<string | null> {
  if (cache && cache.vence > Date.now() + 60_000) return cache.token;
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  if (!s) return null;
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
// Busca la carpeta con cualquiera de los nombres; si no existe, la crea con el primero.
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
// deno-lint-ignore no-explicit-any
export async function subirADrive(sql: any, entidadId: number, fecha: string, nombre: string, bytes: Uint8Array, mime: string): Promise<string | null> {
  try {
    const tk = await accessToken(sql);
    if (!tk) return null;
    const anio = Number(fecha.slice(0, 4)), mes = Number(fecha.slice(5, 7));
    let destino: string;
    const [eg] = await sql`select drive_id from tesoreria.carpeta_egresos_drive where entidad_propia_id = ${entidadId} and anio = ${anio}`;
    if (eg) {
      // Las carpetas de mes existentes se llaman «11. Egresos noviembre» (sin cero a la izquierda)
      const idMes = await carpeta(tk, eg.drive_id, [`${mes}. Egresos ${MESES[mes - 1]}`, `${String(mes).padStart(2, "0")}. Egresos ${MESES[mes - 1]}`]);
      destino = await carpeta(tk, idMes, ["4. Pagos de créditos"]);
    } else {
      const [ex] = await sql`select drive_id from tesoreria.carpeta_extractos_drive where entidad_propia_id = ${entidadId} and anio = ${anio}`;
      if (!ex) throw new Error(`la empresa ${entidadId} no tiene carpeta de egresos ni de extractos ${anio}`);
      destino = await carpeta(tk, ex.drive_id, ["Pagos de créditos"]);
    }
    const ya = (await buscar(tk, destino, nombre, false)).find((x) => Number(x.size) === bytes.length);
    if (ya) return ya.id;
    const lim = "lim" + crypto.randomUUID();
    const enc = new TextEncoder();
    const cab = enc.encode(`--${lim}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: nombre, parents: [destino], mimeType: mime })}\r\n--${lim}\r\nContent-Type: ${mime}\r\n\r\n`);
    const pie = enc.encode(`\r\n--${lim}--`);
    const body = new Uint8Array(cab.length + bytes.length + pie.length);
    body.set(cab); body.set(bytes, cab.length); body.set(pie, cab.length + bytes.length);
    const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,size",
      { method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": `multipart/related; boundary=${lim}` }, body });
    if (!r.ok) throw new Error(`subir ${nombre}: ${r.status} ${await r.text()}`);
    const s = await r.json();
    if (Number(s.size) !== bytes.length) throw new Error(`tamaño distinto al subir ${nombre}`);
    return s.id;
  } catch (e) {
    console.error("subirADrive", e);
    return null;
  }
}
