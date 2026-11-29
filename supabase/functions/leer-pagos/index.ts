// Función «leer-pagos» (decisión de Luis 2026-11-29): cada 5 minutos (pg_cron → privado.fn_lanzar_lector_pagos)
// revisa la carpeta de Drive «0. Documentos entrantes/Pagos», lee cada comprobante con el reconocimiento de texto
// de Google Drive, lo guarda en tesoreria.comprobante_entrante y lo cruza con los pagos preparados
// (privado.fn_cruzar_entrante). El archivo pasa a «Procesados» o a «Por revisar». Solo código: los datos salen de la base.
import postgres from "npm:postgres@3.4.4";
import { Buffer } from "node:buffer";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const API = "https://www.googleapis.com/drive/v3/files";
const FORMATOS = ["image/jpeg", "image/png", "application/pdf"];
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

// Texto de la imagen o PDF: copia temporal como documento de Google con OCR, se exporta y se borra.
async function leerTexto(tk: string, id: string, temporal: string): Promise<string> {
  const c = await (await g(tk, `${API}/${id}/copy?ocrLanguage=es&fields=id&supportsAllDrives=true`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: `ocr-${id}`, mimeType: "application/vnd.google-apps.document", parents: [temporal] }),
  })).json();
  try {
    return await (await g(tk, `${API}/${c.id}/export?mimeType=text/plain`)).text();
  } finally {
    await fetch(`${API}/${c.id}?supportsAllDrives=true`, { method: "DELETE", headers: { Authorization: `Bearer ${tk}` } }).catch(() => {});
  }
}

// Montos (1.234.567 o 1.234.567,00 o $1234567), cuentas (*1234, terminada en 1234) y número del comprobante.
export function analizar(texto: string) {
  const valores = new Set<number>();
  for (const m of texto.matchAll(/\$\s*([\d.]+)(?:,\d{1,2})?/g)) { const v = Number(m[1].replace(/\./g, "")); if (v >= 1000) valores.add(v); }
  for (const m of texto.matchAll(/(?<![\d.,])(\d{1,3}(?:\.\d{3})+)(?:,\d{1,2})?(?![\d.])/g)) { const v = Number(m[1].replace(/\./g, "")); if (v >= 1000) valores.add(v); }
  const ultimos4 = new Set<string>();
  for (const m of texto.matchAll(/\*+\s*(\d{4})\b/g)) ultimos4.add(m[1]);
  for (const m of texto.matchAll(/terminad[ao]\s+en\s+(\d{4})\b/gi)) ultimos4.add(m[1]);
  const ref = texto.match(/comprobante\s*(?:no\.?|n[uú]mero|n\.?\s*º)?\s*:?\s*(\d{6,})/i)?.[1] ?? null;
  return { valores: [...valores], ultimos4: [...ultimos4], referencia: ref ? `Comprobante del banco ${ref}` : null };
}

// PDF del CE, archivo en Drive: lo hace «comprobante-ce» con un boleto de un solo uso (nunca envía nada al proveedor).
// Si falla, el formulario lo genera al abrir «Registrar egreso» (ce_lector en pg_contexto).
async function pdfDelCe(comprobanteId: number) {
  try {
    const [t] = await sql`insert into privado.ticket_proceso (comprobante_id, solo_pdf) values (${comprobanteId}, true) returning token`;
    const key = Deno.env.get("SUPABASE_ANON_KEY")!;
    await fetch(`${Deno.env.get("SUPABASE_URL")}/functions/v1/comprobante-ce`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, apikey: key },
      body: JSON.stringify({ id: comprobanteId, ticket: t.token }),
    });
  } catch (e) { console.error("pdfDelCe", e); }
}

Deno.serve(async (req) => {
  try {
    const body = await req.json().catch(() => ({}));
    const [tkOk] = await sql`delete from privado.ticket_lector where token = ${String(body.ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!tkOk) return json({ error: "Boleto no válido o vencido" }, 401);
    const p = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave like 'drive_carpeta_pagos%'`).map((r) => [r.clave, r.valor]));
    const pagos = p.drive_carpeta_pagos, procesados = p.drive_carpeta_pagos_procesados, revisar = p.drive_carpeta_pagos_revisar;
    if (!pagos || !procesados || !revisar) return json({ error: "Faltan las carpetas en maestros.parametro_texto" }, 500);
    const tk = await accessToken();
    const q = `'${pagos}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder' and not name contains 'ocr-'`;
    const lista = await (await g(tk, `${API}?q=${encodeURIComponent(q)}&fields=files(id,name,mimeType,size)&orderBy=createdTime&pageSize=5&supportsAllDrives=true&includeItemsFromAllDrives=true`)).json();
    const res: unknown[] = [];
    for (const f of (lista.files || []) as { id: string; name: string; mimeType: string; size?: string }[]) {
      let destino = revisar, estado = "por_revisar";
      try {
        const [ya] = await sql`select id, estado from tesoreria.comprobante_entrante where drive_id = ${f.id}`;
        let entranteId = ya?.id;
        if (!ya) {
          const bytes = new Uint8Array(await (await g(tk, `${API}/${f.id}?alt=media&supportsAllDrives=true`)).arrayBuffer());
          let texto = "", a = { valores: [] as number[], ultimos4: [] as string[], referencia: null as string | null };
          let motivo: string | null = null;
          if (!FORMATOS.includes(f.mimeType)) motivo = `Formato no soportado (${f.mimeType}): suba JPG, PNG o PDF`;
          else if (bytes.length > 8 * 1024 * 1024) motivo = "El archivo supera 8 MB";
          else { texto = await leerTexto(tk, f.id, revisar); a = analizar(texto); }
          const [e] = await sql`insert into tesoreria.comprobante_entrante (drive_id, nombre, mime, contenido, texto, valores, ultimos4, referencia, motivo)
            values (${f.id}, ${f.name}, ${f.mimeType}, ${Buffer.from(bytes)}, ${texto.slice(0, 20000)}, ${sql.array(a.valores, 20)}, ${sql.array(a.ultimos4, 25)}, ${a.referencia}, ${motivo})
            returning id`;
          entranteId = e.id;
          if (!motivo) {
            const [{ r }] = await sql`select privado.fn_cruzar_entrante(${entranteId}) as r`;
            estado = r.estado;
            if (estado === "procesado" && r.id) await pdfDelCe(Number(r.id));
          }
        } else estado = ya.estado;
        if (estado === "procesado") destino = procesados;
        res.push({ archivo: f.name, entrante: entranteId, estado });
      } catch (e) {
        // Se deja en «Pagos» para reintentar en la siguiente corrida
        res.push({ archivo: f.name, error: String((e as Error)?.message || e) });
        continue;
      }
      // Mueve el archivo fuera de «Pagos» para no volver a leerlo
      await g(tk, `${API}/${f.id}?addParents=${destino}&removeParents=${pagos}&supportsAllDrives=true&fields=id`, { method: "PATCH" }).catch(() => {});
    }
    return json({ ok: true, revisados: res.length, res });
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
