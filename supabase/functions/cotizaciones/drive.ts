// Archivo de cotizaciones en Google Drive (permiso guardado en Vault por «google-auth», igual que comprobante-ce).
// Carpeta: carpeta del inmueble de la obra (obras.obra.drive_carpeta_id) › subcarpetas de maestros.parametro_texto
// (drive_cot_subcarpetas, separadas por |) › una carpeta por solicitud (drive_cot_carpeta_solicitud). Luis 2026-12-10.
const FOLDER = "application/vnd.google-apps.folder";
const API = "https://www.googleapis.com/drive/v3/files";
let cache: { token: string; vence: number } | null = null;

// deno-lint-ignore no-explicit-any
export async function accessToken(sql: any): Promise<string> {
  if (cache && cache.vence > Date.now() + 60_000) return cache.token;
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  if (!s) throw new Error("Drive no está autorizado (falta google_refresh_token)");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token",
    }),
  });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  cache = { token: t.access_token, vence: Date.now() + (t.expires_in ?? 3000) * 1000 };
  return cache.token;
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
// Nombres válidos y cortos para Drive
export const nombreDrive = (s: string, max = 120) => String(s).replace(/[\\/:*?"<>|\n\r]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();

async function buscar(tk: string, padre: string, nombre: string, carpeta: boolean) {
  const q = `'${padre}' in parents and name = '${esc(nombre)}' and trashed = false and mimeType ${carpeta ? "=" : "!="} '${FOLDER}'`;
  const r = await fetch(`${API}?q=${encodeURIComponent(q)}&fields=files(id,name,size)&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: { Authorization: `Bearer ${tk}` } });
  if (!r.ok) throw new Error(`buscar ${nombre}: ${r.status}`);
  return (await r.json()).files as { id: string; name: string; size?: string }[];
}

export async function carpeta(tk: string, padre: string, nombre: string): Promise<string> {
  const f = await buscar(tk, padre, nombre, true);
  if (f.length) return f[0].id;
  const r = await fetch(`${API}?supportsAllDrives=true&fields=id`, {
    method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: nombre, mimeType: FOLDER, parents: [padre] }),
  });
  if (!r.ok) throw new Error(`crear carpeta ${nombre}: ${r.status}`);
  return (await r.json()).id;
}

/** Recorre (y crea si falta) la ruta de subcarpetas desde la raíz. */
export async function ruta(tk: string, raiz: string, nombres: string[]): Promise<string> {
  let id = raiz;
  for (const n of nombres.map((x) => nombreDrive(x)).filter(Boolean)) id = await carpeta(tk, id, n);
  return id;
}

/** Sube el archivo; si ya está con el mismo nombre y tamaño (reintento), no lo duplica. */
export async function subir(tk: string, padre: string, nombre: string, bytes: Uint8Array, mime: string): Promise<string> {
  const ya = (await buscar(tk, padre, nombre, false)).find((x) => Number(x.size) === bytes.length);
  if (ya) return ya.id;
  const limite = "lim" + crypto.randomUUID();
  const meta = JSON.stringify({ name: nombre, parents: [padre], mimeType: mime });
  const enc = new TextEncoder();
  const cab = enc.encode(`--${limite}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${limite}\r\nContent-Type: ${mime}\r\n\r\n`);
  const pie = enc.encode(`\r\n--${limite}--`);
  const body = new Uint8Array(cab.length + bytes.length + pie.length);
  body.set(cab); body.set(bytes, cab.length); body.set(pie, cab.length + bytes.length);
  const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,size", {
    method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": `multipart/related; boundary=${limite}` }, body,
  });
  if (!r.ok) throw new Error(`subir ${nombre}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  const f = await r.json() as { id: string; size: string };
  if (Number(f.size) !== bytes.length) throw new Error(`tamaño distinto al subir ${nombre}`);
  return f.id;
}
