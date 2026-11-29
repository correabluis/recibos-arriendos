// Función «facturas-venta» (decisión de Luis 2026-11-29: tareas sin gastar tokens). Reemplaza la parte A de la tarea de Claude
// «Facturas a cargos»: busca en Drive las facturas electrónicas de venta (PDF de la Solución Gratuita DIAN) de los cargos sin factura,
// lee cada PDF una sola vez (privado.factura_venta_leida) y deja el cruce a privado.fn_enlazar_facturas_venta, donde vive la lógica.
// La lanza pg_cron (privado.fn_lanzar_facturas_venta) cada 20 minutos de 7 a. m. a 10 p. m. (solo si hay cargos sin factura). Solo lectura en Drive.
import postgres from "npm:postgres@3.4.4";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const API = "https://www.googleapis.com/drive/v3/files";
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

async function g(tk: string, url: string, init: RequestInit = {}) {
  const r = await fetch(url, { ...init, headers: { Authorization: `Bearer ${tk}`, ...(init.headers || {}) } });
  if (!r.ok) throw new Error(`Drive ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r;
}

// Texto del PDF: copia temporal como documento de Google, se exporta y se borra.
async function leerTexto(tk: string, id: string): Promise<string> {
  const c = await (await g(tk, `${API}/${id}/copy?ocrLanguage=es&fields=id&supportsAllDrives=true`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: `ocr-${id}`, mimeType: "application/vnd.google-apps.document" }),
  })).json();
  try {
    return await (await g(tk, `${API}/${c.id}/export?mimeType=text/plain`)).text();
  } finally {
    await fetch(`${API}/${c.id}?supportsAllDrives=true`, { method: "DELETE", headers: { Authorization: `Bearer ${tk}` } }).catch(() => {});
  }
}

const solo = (s?: string) => s ? s.replace(/[^\d]/g, "") : null;
const monto = (s: string) => Number(s.replace(/,\d{1,2}$/, "").replace(/[.,]/g, ""));

// Campos de la representación gráfica DIAN.
export function analizarFactura(t: string) {
  const x = t.replace(/\s+/g, " ");
  const fe = x.match(/Fecha de Emisi[oó]n\s*:?\s*(\d{2})\/(\d{2})\/(\d{4})/i);
  const tot = [...x.matchAll(/Total factura\s*\(=\)\s*COP[\s$]*([\d.,]+)/gi)].map((m) => monto(m[1])).filter((v) => v > 0);
  return {
    cufe: x.match(/CUFE\s*:?\s*([0-9a-f]{96})/i)?.[1]?.toLowerCase() ?? null,
    numero: x.match(/N[uú]mero de Factura\s*:?\s*([A-Z0-9-]+)/i)?.[1] ?? null,
    fecha_emision: fe ? `${fe[3]}-${fe[2]}-${fe[1]}` : null,
    nit_emisor: solo(x.match(/Nit del Emisor\s*:?\s*([\d.]+)/i)?.[1]),
    doc_adquiriente: solo(x.match(/Adquiriente[\s\S]*?N[uú]mero Documento\s*:?\s*([\d.]+)/i)?.[1]),
    total: tot.length ? tot[0] : null,
  };
}

// ¿Está el archivo dentro de alguna raíz de ingresos? Sube por los padres (con caché).
const padres = new Map<string, string[]>();
async function enRaiz(tk: string, id: string, raices: Set<string>, nivel = 0): Promise<boolean> {
  if (nivel > 8) return false;
  let p = padres.get(id);
  if (!p) {
    p = (await (await g(tk, `${API}/${id}?fields=parents&supportsAllDrives=true`)).json()).parents ?? [];
    padres.set(id, p!);
  }
  for (const x of p!) { if (raices.has(x) || await enRaiz(tk, x, raices, nivel + 1)) return true; }
  return false;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "método" }, 405);
  const body = await req.json().catch(() => ({}));
  const [ok] = await sql`delete from privado.ticket_facturas where token = ${String(body.ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
  if (!ok) return json({ error: "ticket inválido" }, 401);
  try {
    const tk = await accessToken();
    if (body.muestra) { // depuración: un archivo, sin guardar nada
      const t = await leerTexto(tk, String(body.muestra));
      return json({ campos: analizarFactura(t), texto: t.slice(0, 1500) });
    }
    const [{ b }] = await sql`select privado.fn_facturas_venta_busqueda() b`;
    const raices = new Set<string>(b.raices), leidas = b.leidas as Record<string, string>;
    const desde = new Date(Date.now() - 100 * 86400_000).toISOString();
    let nuevas = 0, pendiente = false;
    const PROPIOS = /\b(CI|RI|CE)-[A-Z]+-\d{4}/; // recibos y comprobantes propios: no son facturas
    busqueda: for (const doc of b.docs as string[]) {
      const q = `fullText contains '${doc}' and mimeType = 'application/pdf' and trashed = false and modifiedTime > '${desde}'`;
      const r = await (await g(tk, `${API}?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&pageSize=50&supportsAllDrives=true&includeItemsFromAllDrives=true`)).json();
      for (const f of r.files ?? []) {
        if (leidas[f.id] && new Date(leidas[f.id]).getTime() === new Date(f.modifiedTime).getTime()) continue;
        if (nuevas >= 6) { pendiente = true; break busqueda; } // tope por corrida (límite de cómputo); sigue en la próxima
        let fila: any = { drive_id: f.id, modificado: f.modifiedTime, nombre: f.name, en_raiz: false, nit_emisor: null, doc_adquiriente: null,
          numero: null, cufe: null, fecha_emision: null, total: null, error: null };
        try {
          if (PROPIOS.test(f.name)) fila.error = "recibo o comprobante propio";
          else if ((fila.en_raiz = await enRaiz(tk, f.id, raices))) {
            nuevas++;
            const c = analizarFactura(await leerTexto(tk, f.id));
            fila = { ...fila, ...c };
            if (!c.numero || !c.nit_emisor || !c.doc_adquiriente || !c.total || !c.fecha_emision) fila.error = "no se reconocieron todos los campos";
          }
        } catch (e) { fila.error = String((e as Error).message ?? e).slice(0, 300); }
        await sql`insert into privado.factura_venta_leida ${sql(fila)}
          on conflict (drive_id) do update set modificado = excluded.modificado, nombre = excluded.nombre, en_raiz = excluded.en_raiz,
            nit_emisor = excluded.nit_emisor, doc_adquiriente = excluded.doc_adquiriente, numero = excluded.numero, cufe = excluded.cufe,
            fecha_emision = excluded.fecha_emision, total = excluded.total, error = excluded.error, leida_en = now()`;
        leidas[f.id] = f.modifiedTime;
      }
    }
    const [{ e }] = await sql`select privado.fn_enlazar_facturas_venta() e`;
    return json({ ok: true, leidas_nuevas: nuevas, pendiente, ...e });
  } catch (e) {
    console.error("facturas-venta", e);
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
