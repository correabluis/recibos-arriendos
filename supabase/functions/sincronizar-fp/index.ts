// Función «sincronizar-fp» (decisión de Luis 2026-11-29): reemplaza la tarea de Claude «Sincronizar facturas por pagar con Supabase».
// Cada 15 minutos (pg_cron → privado.fn_lanzar_sincronizar_fp) lee la hoja «Facturas por pagar» del Libro de egresos y obras con el
// permiso de Google de Luis (exportación CSV de Drive) y le pasa las celdas a privado.fn_sincronizar_desde_hoja, donde vive toda la lógica. Solo lectura de la hoja.
import postgres from "npm:postgres@3.4.4";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });

async function accessToken(): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  if (!s) throw new Error("Falta el permiso de Google (google-auth)");
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }),
  });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  return t.access_token;
}

// CSV con comillas, comas y saltos de línea dentro de las celdas.
export function csv(t: string): string[][] {
  const out: string[][] = []; let fila: string[] = [], cel = "", q = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) { if (ch === '"') { if (t[i + 1] === '"') { cel += '"'; i++; } else q = false; } else cel += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { fila.push(cel); cel = ""; }
    else if (ch === "\n") { fila.push(cel); out.push(fila); fila = []; cel = ""; }
    else if (ch !== "\r") cel += ch;
  }
  if (cel !== "" || fila.length) { fila.push(cel); out.push(fila); }
  return out;
}

Deno.serve(async (req) => {
  try {
    const body = await req.json().catch(() => ({}));
    const [ok] = await sql`delete from privado.ticket_sinc where token = ${String(body.ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!ok) return json({ error: "Boleto no válido o vencido" }, 401);
    const [p] = await sql`select valor from maestros.parametro_texto where clave = 'libro_egresos_sheet'`;
    if (!p) return json({ error: "Falta libro_egresos_sheet en maestros.parametro_texto" }, 500);
    const tk = await accessToken();
    // Exportación CSV de la pestaña (valores con su formato), con el permiso de Drive: no necesita la API de Hojas de cálculo.
    const r = await fetch(`https://docs.google.com/spreadsheets/d/${p.valor}/gviz/tq?tqx=out:csv&headers=1&sheet=${encodeURIComponent("Facturas por pagar")}`,
      { headers: { Authorization: `Bearer ${tk}` } });
    if (!r.ok) throw new Error(`Exportar hoja ${r.status}: ${(await r.text()).slice(0, 200)}`);
    const filas = csv(await r.text());
    if (body.muestra) return json({ muestra: filas.slice(0, 3).concat(filas.filter((f) => f[0] === "FP0032")), total: filas.length });
    const [{ res }] = await sql`select privado.fn_sincronizar_desde_hoja(${sql.json(filas)}) as res`;
    return json(res);
  } catch (e) {
    const m = String((e as Error)?.message || e);
    await sql`insert into tesoreria.sincronizacion_fp (fp, accion, detalle)
      select 'CORRIDA', 'error', ${m.slice(0, 500)} where not exists (select 1 from tesoreria.sincronizacion_fp where fp = 'CORRIDA' and detalle = ${m.slice(0, 500)} and corrida_en > now() - interval '1 day')`.catch(() => {});
    return json({ error: m }, 500);
  }
});
