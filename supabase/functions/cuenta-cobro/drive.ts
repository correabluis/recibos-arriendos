// Sube a Drive la cuenta de cobro firmada (permiso de Luis guardado en Vault por «google-auth»).
// Carpeta: «Egresos <año>» de la sociedad > «MM. Egresos <mes>» > «1. Documento de cobro».
// 2026-12-07 (regla de oro, 0062/0063): nombres de carpeta y de los meses desde la base (los mismos de facturas-gmail).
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
async function carpeta(tk: string, padre: string, nombre: string): Promise<string> {
  const f = await buscar(tk, padre, nombre, true);
  if (f.length) return f[0].id;
  const r = await fetch(`${API}?supportsAllDrives=true&fields=id`, { method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: nombre, mimeType: FOLDER, parents: [padre] }) });
  if (!r.ok) throw new Error(`crear carpeta ${nombre}: ${r.status}`);
  return (await r.json()).id;
}
// deno-lint-ignore no-explicit-any
export async function subirADrive(sql: any, entidadId: number, fecha: string, nombre: string, pdf: Uint8Array): Promise<string | null> {
  try {
    const tk = await accessToken(sql);
    if (!tk) return null;
    const anio = Number(fecha.slice(0, 4)), mes = Number(fecha.slice(5, 7)) - 1;
    const [raiz] = await sql`select drive_id from tesoreria.carpeta_egresos_drive where entidad_propia_id = ${entidadId} and anio = ${anio}`;
    if (!raiz) throw new Error(`falta la carpeta de egresos ${anio} de la sociedad en tesoreria.carpeta_egresos_drive`);
    const [c] = await sql`select (select valor from maestros.parametro_texto where clave = 'facturas_drive_carpeta_mes') as mes_pat,
        (select valor from maestros.parametro_texto where clave = 'facturas_drive_carpeta_cobro') as cobro,
        (select nombre from captura.mes_nombre where idioma = 'es' and mes = ${mes + 1} and nombre is not null) as mes_nombre`;
    if (!c?.mes_pat || !c?.cobro || !c?.mes_nombre) throw new Error("Faltan facturas_drive_carpeta_* o el nombre del mes en la base");
    const idMes = await carpeta(tk, raiz.drive_id, c.mes_pat.replace("{mm}", String(mes + 1).padStart(2, "0")).replace("{mes}", c.mes_nombre));
    const destino = await carpeta(tk, idMes, c.cobro);
    const ya = (await buscar(tk, destino, nombre, false)).find((x) => Number(x.size) === pdf.length);
    if (ya) return ya.id;
    const lim = "lim" + crypto.randomUUID();
    const enc = new TextEncoder();
    const cab = enc.encode(`--${lim}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: nombre, parents: [destino], mimeType: "application/pdf" })}\r\n--${lim}\r\nContent-Type: application/pdf\r\n\r\n`);
    const pie = enc.encode(`\r\n--${lim}--`);
    const body = new Uint8Array(cab.length + pdf.length + pie.length);
    body.set(cab); body.set(pdf, cab.length); body.set(pie, cab.length + pdf.length);
    const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,size",
      { method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": `multipart/related; boundary=${lim}` }, body });
    if (!r.ok) throw new Error(`subir ${nombre}: ${r.status} ${await r.text()}`);
    const s = await r.json();
    if (Number(s.size) !== pdf.length) throw new Error(`tamaño distinto al subir ${nombre}`);
    return s.id;
  } catch (e) {
    console.error("subirADrive", e);
    return null;
  }
}
