// Función «facturas-venta» (decisión de Luis 2026-11-29: tareas sin gastar tokens). Reemplaza la parte A de la tarea de Claude
// «Facturas a cargos»: busca en Drive las facturas electrónicas de venta (PDF de la Solución Gratuita DIAN), lee cada PDF una sola
// vez (privado.factura_venta_leida) y deja el cruce a privado.fn_enlazar_facturas_venta, donde vive la lógica.
// La lanza pg_cron (privado.fn_lanzar_facturas_venta) cada 20 minutos de 7 a. m. a 10 p. m.
// v3 (Luis aprobó 2026-12-06):
//  1. Además de buscar por documento del arrendatario de los cargos sin factura, busca TODA factura nueva cuyo nombre sea el de la
//     DIAN («PDF-<NIT emisor>-<número>.pdf») de las sociedades del grupo, aunque su canon aún no esté causado (caso C60 / FV 668:
//     factura del 3-dic, canon que se causa el 10-dic). Queda leída y se enlaza sola cuando aparezca el cargo.
//  2. Renombra en Drive cada factura leída que siga con el nombre de la DIAN a «AAAAMMDD <Adquiriente> FV <número> $<total>.pdf»
//     (convención de noviembre). Solo cambia el nombre: no mueve, no copia, no borra. El adquiriente sale de Terceros (fuente única)
//     y, si no está, del PDF. Con body.simular = true solo informa lo que haría, sin leer PDF nuevos ni renombrar.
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

// Nombre del adquiriente impreso en el PDF (solo si no está en Terceros).
export function nombreEnPdf(t: string): string | null {
  const x = t.replace(/\s+/g, " ");
  return x.match(/Adquiriente[\s\S]*?Nombre o Raz[oó]n Social\s*:?\s*(.+?)\s+Tipo de Documento/i)?.[1]?.trim() ?? null;
}

// ---- Renombrado -------------------------------------------------------------------------------------------
export const NOMBRE_DIAN = /^PDF-\d+-\d+\.pdf$/i;
const sinTildes = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/ñ/g, "n").replace(/Ñ/g, "N");
const miles = (n: number) => Math.round(n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
// Mayúscula sostenida → tipo título, conservando siglas cortas (SAS, S.A.S., MR, O.B).
function titulo(s: string) {
  if (s !== s.toUpperCase()) return s;
  return s.toLowerCase().split(" ").map((w) => {
    const sig = w.replace(/[.\-]/g, "");
    if (/^(sas|sa|ltda|eu|s|mr|ob|ip|bic)$/i.test(sig) || (w.includes(".") && sig.length <= 4)) return w.toUpperCase();
    if (/^(de|del|la|las|los|y|e|en)$/.test(w)) return w;
    return w.charAt(0).toUpperCase() + w.slice(1);
  }).join(" ").replace(/^./, (c) => c.toUpperCase());
}
export function nombreNuevo(f: { fecha_emision: string; numero: string; total: number }, adquiriente: string) {
  const limpio = titulo(sinTildes(adquiriente)).replace(/[\\/:*?"<>|]/g, "").replace(/\s+/g, " ").trim().slice(0, 80);
  return `${f.fecha_emision.replace(/-/g, "")} ${limpio} FV ${f.numero} $${miles(f.total)}.pdf`;
}

async function adquirienteDe(doc: string | null): Promise<string | null> {
  if (!doc) return null;
  const [t] = await sql`select nombre_mostrar from maestros.tercero where num_doc = ${doc} and anulado_en is null order by id limit 1`;
  return t?.nombre_mostrar ?? null;
}

// Renombra una factura ya leída (sin volver a leer el PDF). Devuelve el nombre nuevo o null si no corresponde.
async function renombrar(tk: string, fila: { drive_id: string; nombre: string; numero: string; total: number; fecha_emision: string;
    doc_adquiriente: string; nombre_pdf?: string | null }, simular: boolean) {
  if (!NOMBRE_DIAN.test(fila.nombre)) return null;
  const adq = (await adquirienteDe(fila.doc_adquiriente)) ?? fila.nombre_pdf;
  if (!adq) return null;
  const fecha = typeof fila.fecha_emision === "string" ? fila.fecha_emision : new Date(fila.fecha_emision).toISOString().slice(0, 10);
  const nuevo = nombreNuevo({ fecha_emision: fecha, numero: fila.numero, total: Number(fila.total) }, adq);
  if (simular) return nuevo;
  const r = await (await g(tk, `${API}/${fila.drive_id}?fields=name,modifiedTime&supportsAllDrives=true`, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: nuevo }),
  })).json();
  // Se guarda la nueva fecha de modificación para que la próxima corrida no vuelva a leer el PDF por el cambio de nombre.
  await sql`update privado.factura_venta_leida set nombre = ${r.name}, modificado = ${r.modifiedTime} where drive_id = ${fila.drive_id}`;
  return r.name as string;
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
  const simular = body.simular === true;
  try {
    const tk = await accessToken();
    if (body.muestra) { // depuración: un archivo, sin guardar nada
      const t = await leerTexto(tk, String(body.muestra));
      return json({ campos: analizarFactura(t), adquiriente: nombreEnPdf(t), texto: t.slice(0, 1500) });
    }
    const [{ b }] = await sql`select privado.fn_facturas_venta_busqueda() b`;
    const raices = new Set<string>(b.raices), leidas = b.leidas as Record<string, string>;
    const desde = new Date(Date.now() - 100 * 86400_000).toISOString();
    let nuevas = 0, pendiente = false;
    const por_leer: string[] = [], renombradas: { de: string; a: string }[] = [], errores: string[] = [];
    const PROPIOS = /\b(CI|RI|CE)-[A-Z]+-\d{4}/; // recibos y comprobantes propios: no son facturas

    // Consultas: (a) documentos de arrendatarios con cargo sin factura (como antes); (b) v3: nombre DIAN de cada sociedad emisora.
    const consultas = [
      ...(b.docs as string[]).map((doc) => `fullText contains '${doc}' and mimeType = 'application/pdf' and trashed = false and modifiedTime > '${desde}'`),
      ...((b.emisores ?? []) as string[]).map((nit) => `name contains 'PDF-${nit}-' and mimeType = 'application/pdf' and trashed = false and modifiedTime > '${desde}'`),
    ];
    busqueda: for (const q of consultas) {
      const r = await (await g(tk, `${API}?q=${encodeURIComponent(q)}&fields=files(id,name,modifiedTime)&pageSize=50&supportsAllDrives=true&includeItemsFromAllDrives=true`)).json();
      for (const f of r.files ?? []) {
        if (leidas[f.id] && new Date(leidas[f.id]).getTime() === new Date(f.modifiedTime).getTime()) continue;
        if (simular) { if (!por_leer.includes(f.name)) por_leer.push(f.name); continue; }
        if (nuevas >= 6) { pendiente = true; break busqueda; } // tope por corrida (límite de cómputo); sigue en la próxima
        let fila: any = { drive_id: f.id, modificado: f.modifiedTime, nombre: f.name, en_raiz: false, nit_emisor: null, doc_adquiriente: null,
          numero: null, cufe: null, fecha_emision: null, total: null, error: null };
        let nombrePdf: string | null = null;
        try {
          if (PROPIOS.test(f.name)) fila.error = "recibo o comprobante propio";
          else if ((fila.en_raiz = await enRaiz(tk, f.id, raices))) {
            nuevas++;
            const texto = await leerTexto(tk, f.id);
            const c = analizarFactura(texto);
            nombrePdf = nombreEnPdf(texto);
            fila = { ...fila, ...c };
            if (!c.numero || !c.nit_emisor || !c.doc_adquiriente || !c.total || !c.fecha_emision) fila.error = "no se reconocieron todos los campos";
          }
        } catch (e) { fila.error = String((e as Error).message ?? e).slice(0, 300); }
        await sql`insert into privado.factura_venta_leida ${sql(fila)}
          on conflict (drive_id) do update set modificado = excluded.modificado, nombre = excluded.nombre, en_raiz = excluded.en_raiz,
            nit_emisor = excluded.nit_emisor, doc_adquiriente = excluded.doc_adquiriente, numero = excluded.numero, cufe = excluded.cufe,
            fecha_emision = excluded.fecha_emision, total = excluded.total, error = excluded.error, leida_en = now()`;
        leidas[f.id] = f.modifiedTime;
        if (fila.en_raiz && !fila.error) {
          try { const a = await renombrar(tk, { ...fila, nombre_pdf: nombrePdf }, false); if (a) renombradas.push({ de: f.name, a }); }
          catch (e) { errores.push(`renombrar ${f.name}: ${String((e as Error).message ?? e).slice(0, 150)}`); }
        }
      }
    }

    // Facturas ya leídas que siguen con el nombre de la DIAN (p. ej. 669-674 de diciembre): se renombran sin volver a leerlas.
    const viejas = await sql`select drive_id, nombre, numero, total, fecha_emision::text as fecha_emision, doc_adquiriente
      from privado.factura_venta_leida where en_raiz and error is null and numero is not null and total is not null
        and fecha_emision is not null and nombre ~* '^PDF-[0-9]+-[0-9]+\\.pdf$' order by leida_en limit 15`;
    for (const v of viejas) {
      try { const a = await renombrar(tk, v as any, simular); if (a) renombradas.push({ de: v.nombre, a }); }
      catch (e) { errores.push(`renombrar ${v.nombre}: ${String((e as Error).message ?? e).slice(0, 150)}`); }
    }

    if (simular) return json({ ok: true, simulacion: true, por_leer, renombraria: renombradas, errores });
    const [{ e }] = await sql`select privado.fn_enlazar_facturas_venta() e`;
    return json({ ok: true, leidas_nuevas: nuevas, pendiente, renombradas, errores, ...e });
  } catch (e) {
    console.error("facturas-venta", e);
    return json({ error: String((e as Error).message ?? e) }, 500);
  }
});
