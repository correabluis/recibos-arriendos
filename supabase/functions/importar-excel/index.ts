// Función temporal «importar-excel» (migración, 2026-11-30): lee de Drive un Excel o una hoja de Google (permiso de Luis en Vault)
// y deja cada fila en privado.excel_fila para trabajarla con SQL. Solo lectura en Drive. Se borra al terminar la migración.
// Modo «csv»: exporta una pestaña de una hoja de Google como CSV (poca memoria, para pestañas grandes).
import postgres from "npm:postgres@3.4.4";
import * as XLSX from "npm:xlsx@0.18.5";
import { parse } from "jsr:@std/csv@1";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

async function accessToken(): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }),
  });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  return t.access_token;
}

async function guardar(archivo: string, hoja: string, filas: { fila: number; valores: unknown[] }[]) {
  const lote = filas.filter((f) => f.valores.some((x) => x !== null && x !== ""));
  await sql`delete from privado.excel_fila where archivo = ${archivo} and hoja = ${hoja}`;
  for (let i = 0; i < lote.length; i += 500) {
    const parte = lote.slice(i, i + 500).map((f) => ({ archivo, hoja, fila: f.fila, valores: sql.json(f.valores as never) }));
    await sql`insert into privado.excel_fila ${sql(parte)}`;
  }
  return lote.length;
}

Deno.serve(async (req) => {
  const body = await req.json().catch(() => ({}));
  const [ok] = await sql`delete from privado.ticket_importar where token = ${String(body.ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
  if (!ok) return json({ error: "ticket inválido" }, 401);
  try {
    const tk = await accessToken();
    const res: Record<string, number> = {};
    if (body.csv) {
      for (const p of body.csv as { hoja: string; gid: number }[]) {
        const r = await fetch(`https://docs.google.com/spreadsheets/d/${body.fileId}/export?format=csv&gid=${p.gid}`, { headers: { Authorization: `Bearer ${tk}` } });
        if (!r.ok) throw new Error(`CSV ${p.hoja} ${r.status}`);
        const filas = (parse(await r.text()) as string[][]).map((v, i) => ({ fila: i + 1, valores: v.map((x) => x === "" ? null : x) }));
        res[p.hoja] = await guardar(body.archivo, p.hoja, filas);
      }
      return json({ ok: true, cargadas: res });
    }
    const url = body.exportar
      ? `https://www.googleapis.com/drive/v3/files/${body.fileId}/export?mimeType=application%2Fvnd.openxmlformats-officedocument.spreadsheetml.sheet`
      : `https://www.googleapis.com/drive/v3/files/${body.fileId}?alt=media&supportsAllDrives=true`;
    const r = await fetch(url, { headers: { Authorization: `Bearer ${tk}` } });
    if (!r.ok) throw new Error(`Drive ${r.status}`);
    const hojas = body.hojas as string[] | undefined;
    const wb = XLSX.read(new Uint8Array(await r.arrayBuffer()), { type: "array", cellDates: true, cellFormula: false, cellStyles: false, cellHTML: false, cellText: false, bookVBA: false, sheets: hojas });
    for (const nombre of wb.SheetNames) {
      if (hojas && !hojas.includes(nombre)) continue;
      const ws = wb.Sheets[nombre];
      if (!ws["!ref"]) continue;
      const r0 = XLSX.utils.decode_range(ws["!ref"]);
      const filas = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true }) as unknown[][];
      const pad = Array(r0.s.c).fill(null);
      res[nombre] = await guardar(body.archivo, nombre, filas.map((v, i) => ({ fila: r0.s.r + i + 1,
        valores: [...pad, ...v].map((x) => x instanceof Date ? x.toISOString().slice(0, 10) : x) })));
    }
    return json({ ok: true, hojas: wb.SheetNames, cargadas: res });
  } catch (e) {
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
