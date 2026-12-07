// Función «extractos-gmail» (Luis 2026-12-04, ampliada 2026-12-05): toma de Gmail TODOS los extractos (cuentas, tarjetas de crédito
// y créditos), les quita la clave, los archiva en Drive como «AAAAMM CÓDIGO.pdf» y los carga en la base, sin Claude.
// La lanza pg_cron (días 1 a 12 de cada mes) con un boleto de un solo uso (privado.ticket_extractos_gmail).
// Solo código: la búsqueda, la etiqueta, las claves, las cuentas, las obligaciones y las carpetas salen de la base.
// Cuentas Bancolombia: tesoreria.fn_cargar_extracto (saldos, empalme y conciliación).
// Tarjetas Davivienda: tarjeta.ts (compra por compra). Demás tarjetas (Banco de Bogotá, Itaú…) y créditos: el texto se guarda en
// captura.extracto_drive y lo lee la base con privado.fn_cargar_extracto_texto. El cuadre lo calcula tesoreria.v_extracto_tarjeta_cuadre.
// Tarjetas (2026-12-05): se reconocen por cualquiera de sus plásticos (maestros.tarjeta_plastico, vigentes o anteriores). Si llega un
// número nuevo con los primeros 4 de una tarjeta registrada, privado.fn_tarjeta_reconocer deja propuesto el reemplazo; el extracto
// queda «por_confirmar» y se vuelve a intentar cuando Luis lo confirme. Nombre de los extractos de tarjeta: «AAAAMM CÓDIGO ÚLTIMOS4.pdf».
// Lo que falle queda en captura.extracto_entrante y llega a Luis por WhatsApp como alerta (calidad.v_alerta).
// v8 (2026-12-07): un extracto con nombre de Bancolombia cuyo número no es de una cuenta (p. ej. crédito Sufi «Ordinario_1134») se
// reconoce por los últimos 4 de maestros.obligacion_financiera (si hay uno solo); los «sin_cuenta» que ahora tienen crédito se reintentan.
// v9 (2026-12-07): corre cada 5 minutos (0036); un extracto fallido (error, clave, sin carpeta, por confirmar) se reintenta cada 6 horas,
// no en cada corrida, y su correo sigue sin etiqueta para que no se pierda.
// v10 (2026-12-07, regla de oro de Luis: lo que varía va en la base): el patrón del nombre de archivo sale de
// captura.extracto_regla_nombre (0054) y el NIT de Davivienda de maestros.banco_alias. Con nombre del banco, el periodo del extracto
// (AAAAMM) sale del nombre del archivo; así el hipotecario (fechas AAAA/MM/DD) ya no falla por «No se encontró la fecha de corte».
// v11 (regla de oro, fase 3c, SQL 0061): los rótulos, expresiones y meses con que se leen los PDF (Bancolombia cuentas, tarjetas
// Davivienda, fecha de corte y número de tarjeta) salen de captura.extracto_formato y captura.mes_nombre (formato.ts).
import postgres from "npm:postgres@3.4.4";
import * as mupdf from "npm:mupdf@1.26.4";
import { leerBancolombia, renglones, type Linea } from "./bancolombia.ts";
import { guardarTarjeta } from "./tarjeta.ts";
import { cargarFormatos, type Formatos } from "./formato.ts";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
const G = "https://gmail.googleapis.com/gmail/v1/users/me";
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const REINTENTAR = ["error", "clave", "sin_carpeta", "por_confirmar"];
const ESPERA_REINTENTO = 6 * 3600 * 1000;

async function token(): Promise<string> {
  const [s] = await sql`select decrypted_secret from vault.decrypted_secrets where name = 'google_refresh_token'`;
  if (!s) throw new Error("Falta el permiso de Google (google-auth)");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: Deno.env.get("GOOGLE_CLIENT_ID") ?? "", client_secret: Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "",
      refresh_token: s.decrypted_secret, grant_type: "refresh_token" }) });
  const t = await r.json();
  if (!r.ok) throw new Error(`token Google: ${t.error ?? r.status}`);
  return t.access_token;
}
// deno-lint-ignore no-explicit-any
async function api(tk: string, url: string, init: RequestInit = {}): Promise<any> {
  const r = await fetch(url, { ...init, headers: { Authorization: `Bearer ${tk}`, "Content-Type": "application/json", ...(init.headers ?? {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${r.status} ${j?.error?.message ?? ""}`.trim());
  return j;
}
const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

async function enDrive(tk: string, padre: string, nombre: string): Promise<string | null> {
  const q = `'${padre}' in parents and name = '${esc(nombre)}' and trashed = false`;
  return (await api(tk, `${DRIVE}?q=${encodeURIComponent(q)}&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`)).files?.[0]?.id ?? null;
}
async function subir(tk: string, padre: string, nombre: string, pdf: Uint8Array): Promise<string> {
  const lim = "lim" + crypto.randomUUID(), enc = new TextEncoder();
  const cab = enc.encode(`--${lim}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify({ name: nombre, parents: [padre], mimeType: "application/pdf" })}\r\n--${lim}\r\nContent-Type: application/pdf\r\n\r\n`);
  const pie = enc.encode(`\r\n--${lim}--`);
  const body = new Uint8Array(cab.length + pdf.length + pie.length);
  body.set(cab); body.set(pdf, cab.length); body.set(pie, cab.length + pdf.length);
  const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,size", {
    method: "POST", headers: { Authorization: `Bearer ${tk}`, "Content-Type": `multipart/related; boundary=${lim}` }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Drive ${r.status} ${j?.error?.message ?? ""}`);
  if (Number(j.size) !== pdf.length) throw new Error(`Drive guardó ${j.size} bytes de ${pdf.length}`);
  return j.id;
}

type Abierto = { doc: mupdf.PDFDocument; limpio: Uint8Array; paginas: string[][]; texto: string };
/** Abre el PDF con las claves posibles: PDF sin clave, renglones de cada página y texto plano (el que leen los lectores de la base). */
function abrir(pdf: Uint8Array, claves: string[]): Abierto | null {
  const doc = mupdf.Document.openDocument(pdf, "application/pdf") as mupdf.PDFDocument;
  if (doc.needsPassword() && !claves.some((c) => doc.authenticatePassword(c) > 0)) { doc.destroy(); return null; }
  const paginas: string[][] = []; let texto = "";
  for (let i = 0; i < doc.countPages(); i++) {
    const pg = doc.loadPage(i); const st = pg.toStructuredText("preserve-whitespace");
    if (i < 2) texto += st.asText() + "\n";
    const j = JSON.parse(st.asJSON()); st.destroy(); pg.destroy();
    // deno-lint-ignore no-explicit-any
    const ls: Linea[] = j.blocks.flatMap((b: any) => (b.lines ?? []).map((l: any) => ({ x: l.x, y: l.y, text: l.text })));
    paginas.push(renglones(ls));
  }
  return { doc, limpio: doc.saveToBuffer("decrypt").asUint8Array(), paginas, texto };
}

/** Fecha de corte: la fecha más reciente del extracto que no sea posterior al día en que llegó el correo (solo para nombrar el archivo). */
function fechaCorte(texto: string, recibido: Date, fm: Formatos): string | null {
  const tope = recibido.toISOString().slice(0, 10), fechas: string[] = [];
  const add = (a: number, m: number, d: number) => { if (a > 2000 && m >= 1 && m <= 12 && d >= 1 && d <= 31) fechas.push(`${a}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`); };
  for (const x of texto.matchAll(fm.re("correo_extracto", "fecha_numerica", "g"))) add(+x[3], +x[2], +x[1]);
  for (const x of texto.matchAll(fm.re("correo_extracto", "fecha_mes", "g"))) { const m = fm.mes[x[2].toLowerCase()]; if (m) add(+x[3], m, +x[1]); }
  return fechas.filter((f) => f <= tope).sort().at(-1) ?? null;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Solo POST" }, 405);
  const resumen: Record<string, number> = {};
  const anota = (e: string) => (resumen[e] = (resumen[e] ?? 0) + 1);
  try {
    const { ticket } = await req.json().catch(() => ({}));
    const [ok] = await sql`delete from privado.ticket_extractos_gmail where token = ${String(ticket || "00000000-0000-0000-0000-000000000000")}::uuid and expira > now() returning token`;
    if (!ok) return json({ error: "Boleto no válido o vencido" }, 403);
    const p = Object.fromEntries((await sql`select clave, valor from maestros.parametro_texto where clave like 'extractos_gmail_%'`).map((r) => [r.clave, r.valor]));
    if (!p.extractos_gmail_consulta || !p.extractos_gmail_etiqueta) throw new Error("Faltan los parámetros extractos_gmail_* en maestros.parametro_texto");
    // v10: patrones de nombre de archivo (grupos: año, mes, producto, últimos 4) y NIT de Davivienda, desde la base (0054)
    const patrones = [...new Set((await sql`select patron_nombre from captura.extracto_regla_nombre where anulado_en is null order by prioridad, id`)
      .map((r) => r.patron_nombre as string))].map((x) => new RegExp(x, "i"));
    const nombreBanco = (a: string): RegExpMatchArray | null => { for (const re of patrones) { const m = a.match(re); if (m) return m; } return null; };
    const [dav] = await sql`select t.num_doc from maestros.banco_alias b join maestros.tercero t on t.id = b.banco_tercero_id
      where lower(b.alias) = 'davivienda' and b.anulado_en is null limit 1`;
    const DAVIVIENDA: string | null = dav?.num_doc ?? null;
    // v11 (regla de oro, fase 3c, SQL 0061): rótulos, expresiones y meses de los extractos desde la base
    const fm = await cargarFormatos(sql, ["bancolombia_cuenta", "davivienda_tc", "correo_extracto"]);
    const tk = await token();
    const labels = (await api(tk, `${G}/labels`)).labels ?? [];
    const idEtiq = labels.find((l: { name: string }) => l.name === p.extractos_gmail_etiqueta)?.id
      ?? (await api(tk, `${G}/labels`, { method: "POST", body: JSON.stringify({ name: p.extractos_gmail_etiqueta }) })).id;
    const q = `${p.extractos_gmail_consulta} after:${p.extractos_gmail_desde ?? "2026/12/01"} -label:${p.extractos_gmail_etiqueta.replace(/[ /]/g, "-")}`;
    const lista = (await api(tk, `${G}/messages?maxResults=25&q=${encodeURIComponent(q)}`)).messages ?? [];
    // v8: extractos que quedaron «sin_cuenta» y ahora tienen UN crédito con esos últimos 4: se reintentan aunque ya tengan la etiqueta
    const reintento = new Set<string>((await sql`select distinct e.gmail_id from captura.extracto_entrante e
      where e.estado = 'sin_cuenta' and e.ultimos4 is not null and e.buzon_id = privado.fn_buzon_luis()
        and (select count(*) from maestros.obligacion_financiera o where o.fecha_cierre is null and right(o.numero, 4) = e.ultimos4) = 1`).map((r) => r.gmail_id));
    for (const g of reintento) if (!lista.some((x: { id: string }) => x.id === g)) lista.push({ id: g });
    const docs = await sql`select distinct t.num_doc, t.dv from maestros.entidad_propia e join maestros.tercero t on t.id = e.tercero_id where t.num_doc is not null`;
    const claves = [...new Set(docs.flatMap((d) => [d.num_doc, d.dv != null ? `${d.num_doc}${d.dv}` : null, String(d.num_doc).slice(-4)]).filter(Boolean))] as string[];
    let pendiente = false;

    const registra = async (id: string, adjunto: string, recibido: Date, estado: string,
      o: { cuenta?: number | null; obligacion?: number | null; ult?: string | null; periodo?: string | null; motivo?: string | null; drive?: string | null; extracto?: number | null } = {}) => {
      anota(estado);
      if (REINTENTAR.includes(estado)) pendiente = true;
      await sql`insert into captura.extracto_entrante (gmail_id, adjunto, recibido_en, periodo, ultimos4, cuenta_id, obligacion_id, estado, motivo, drive_id, extracto_id)
        values (${id}, ${adjunto}, ${recibido}, ${o.periodo ?? null}, ${o.ult ?? null}, ${o.cuenta ?? null}, ${o.obligacion ?? null}, ${estado}, ${o.motivo ?? null}, ${o.drive ?? null}, ${o.extracto ?? null})
        on conflict (gmail_id, adjunto) do update set estado = excluded.estado, motivo = excluded.motivo, cuenta_id = excluded.cuenta_id, obligacion_id = excluded.obligacion_id,
          ultimos4 = excluded.ultimos4, periodo = excluded.periodo, drive_id = excluded.drive_id, extracto_id = excluded.extracto_id, created_at = now()`;
    };

    // Tarjetas de crédito y créditos: se reconocen por cualquiera de los plásticos de las tarjetas o por el número de la obligación registrada.
    const otro = async (id: string, adjunto: string, pdf: Uint8Array, recibido: Date, oblId: number | null = null) => {
      const ab = abrir(pdf, claves);
      if (!ab) { await registra(id, adjunto, recibido, "clave", { motivo: "El PDF no abrió con los documentos de los titulares" }); return; }
      try {
        const plano = ab.paginas.flat().join("\n"), digitos = ab.texto.replace(/\D/g, "");
        const plasticos = await sql`select c.id, c.codigo, p.ultimos4 ult, c.primeros4, c.entidad_propia_id, t.num_doc banco
          from maestros.tarjeta_plastico p join maestros.cuenta c on c.id = p.cuenta_id left join maestros.tercero t on t.id = c.banco_tercero_id
          where c.tipo = 'tarjeta_credito' and c.fecha_cierre is null order by c.codigo, p.vigente_desde desc nulls last`;
        const vistas = new Set<number>();
        const hay = plasticos.filter((c) => new RegExp(`${c.primeros4 ?? "\\d{4}"}[\\d* ]{5,14}${c.ult}\\b`).test(plano))
          .filter((c) => (vistas.has(c.id) ? false : (vistas.add(c.id), true)));
        const [obl] = hay.length ? [] : oblId ? await sql`select id, codigo, entidad_propia_id from maestros.obligacion_financiera where id = ${oblId}`
          : await sql`select id, codigo, entidad_propia_id from maestros.obligacion_financiera
          where fecha_cierre is null and length(numero) >= 8 and strpos(${digitos}, numero) > 0 order by length(numero) desc limit 1`;
        if (!hay.length && !obl) {
          // ¿Tarjeta con un número nuevo? Si los primeros 4 coinciden con una tarjeta registrada, se propone el reemplazo a Luis.
          const num = plano.match(fm.re("correo_extracto", "tarjeta_numero")) ?? plano.match(fm.re("correo_extracto", "tarjeta_numero_2", "i"));
          if (num) {
            const corte0 = fechaCorte(ab.texto + "\n" + plano, recibido, fm);
            const [{ r }] = await sql`select privado.fn_tarjeta_reconocer(${num[1]}, ${num[2]}, null, ${corte0}, 'extracto', ${adjunto}) as r`;
            if (r.estado === "propuesta") {
              await registra(id, adjunto, recibido, "por_confirmar", { cuenta: r.cuenta_id, ult: num[2], periodo: corte0 ? `${corte0.slice(0, 7)}-01` : null,
                motivo: `Tarjeta ${num[1]} ****${num[2]} sin registrar: se propuso como reemplazo; se carga cuando Luis lo confirme` });
              return;
            }
            await registra(id, adjunto, recibido, "sin_cuenta", { ult: num[2], motivo: `Tarjeta ${num[1]} ****${num[2]} no registrada` });
            return;
          }
          await registra(id, adjunto, recibido, "sin_cuenta", { motivo: "No corresponde a una cuenta, tarjeta ni crédito registrado" }); return;
        }
        // Resumen de portafolio (Davivienda; sus extractos de tarjeta también llegan como «EXTRACTO_portafolio…» pero traen «Periodo de facturación»):
        // no es extracto de un producto; se archiva con la fecha del nombre del adjunto
        const portafolio = fm.re("correo_extracto", "portafolio_nombre", "i").test(adjunto) && !fm.re("correo_extracto", "tarjeta_periodo", "i").test(ab.texto + plano);
        const fa = adjunto.match(fm.re("correo_extracto", "fecha_nombre"));
        // v10: si el nombre del archivo trae el periodo (reglas de captura.extracto_regla_nombre), el corte es el último día de ese mes
        const mN = nombreBanco(adjunto);
        const corteNombre = mN ? new Date(Date.UTC(Number(mN[1]), Number(mN[2]), 0)).toISOString().slice(0, 10) : null;
        const corte = portafolio ? (fa ? `${fa[1]}-${fa[2]}-${fa[3]}` : recibido.toISOString().slice(0, 10))
          : (corteNombre ?? fechaCorte(ab.texto + "\n" + plano, recibido, fm));
        if (!corte) throw new Error("No se encontró la fecha de corte");
        const periodo = `${corte.slice(0, 7)}-01`, ent = hay.length ? hay[0].entidad_propia_id : obl.entidad_propia_id;
        const base = { cuenta: hay[0]?.id ?? null, obligacion: obl?.id ?? null, ult: hay.map((c) => c.ult).join(",") || null, periodo };
        const [carpeta] = await sql`select drive_id from tesoreria.carpeta_extractos_drive where entidad_propia_id = ${ent} and anio = ${Number(corte.slice(0, 4))}`;
        if (!carpeta) { await registra(id, adjunto, recibido, "sin_carpeta", { ...base, motivo: `Falta la carpeta «06. Extractos bancarios» de ${corte.slice(0, 4)}` }); return; }
        const nombre = portafolio ? `${corte.slice(0, 4)}${corte.slice(5, 7)} ${(hay[0]?.codigo ?? obl.codigo).split("-")[0]} Portafolio.pdf`
          : `${corte.slice(0, 4)}${corte.slice(5, 7)} ${hay.length ? hay.map((c) => `${c.codigo} ${c.ult}`).join(" ") : obl.codigo}.pdf`;
        const drive = (await enDrive(tk, carpeta.drive_id, nombre)) ?? (await subir(tk, carpeta.drive_id, nombre, ab.limpio));
        if (portafolio) { await registra(id, adjunto, recibido, "archivado", { ...base, cuenta: null, obligacion: null, drive, motivo: `Resumen de portafolio: archivado como ${nombre}` }); return; }
        if (hay.length && DAVIVIENDA && hay[0].banco === DAVIVIENDA) {
          const r = await guardarTarjeta(sql, hay[0].id, periodo, drive, ab.doc, fm);
          await registra(id, adjunto, recibido, r.estado === "ya_cargado" ? "ya_cargado" : "cargado", { ...base, drive,
            motivo: `${nombre}: ${r.movimientos} compras${hay.length > 1 ? `; el PDF trae ${hay.length} tarjetas, revisar el reparto` : ""}` });
          return;
        }
        // Demás tarjetas y créditos: la base lee el texto y carga (privado.fn_cargar_extracto_texto)
        await sql`insert into captura.extracto_drive (drive_id, nombre, ruta, carpeta_id, mime, texto, paginas, leido_en, cuenta_id, obligacion_id, periodo)
          values (${drive}, ${nombre}, 'Correo (extractos-gmail)', ${carpeta.drive_id}, 'application/pdf', ${ab.texto.slice(0, 12000)}, ${ab.paginas.length}, now(), ${base.cuenta}, ${base.obligacion}, ${periodo})
          on conflict (drive_id) do update set texto = excluded.texto, leido_en = now()`;
        const [{ r }] = await sql`select privado.fn_cargar_extracto_texto(${drive}) as r`;
        await registra(id, adjunto, recibido, r.ok ? (r.estado === "ya_cargado" ? "ya_cargado" : "cargado") : "error", { ...base, drive,
          motivo: r.ok ? `${nombre}${r.movimientos != null ? `: ${r.movimientos} movimientos` : ""}` : `${nombre}: ${r.motivo}` });
      } finally { ab.doc.destroy(); }
    };

    for (const { id } of lista) {
      const msg = await api(tk, `${G}/messages/${id}?format=full`);
      const recibido = new Date(Number(msg.internalDate));
      // deno-lint-ignore no-explicit-any
      const partes = (x: any): any[] => [x, ...((x?.parts ?? []).flatMap(partes))];
      pendiente = false;
      for (const parte of partes(msg.payload)) {
        if (!parte.body?.attachmentId || !/\.pdf$/i.test(String(parte.filename ?? ""))) continue;
        const adjunto = parte.filename as string;
        const [ya] = await sql`select estado, created_at from captura.extracto_entrante where gmail_id = ${id} and adjunto = ${adjunto}`;
        if (ya && !REINTENTAR.includes(ya.estado) && !(ya.estado === "sin_cuenta" && reintento.has(id))) continue;
        // v9: los fallidos se reintentan cada 6 horas; mientras tanto el correo sigue sin etiqueta
        if (ya && REINTENTAR.includes(ya.estado) && Date.now() - new Date(ya.created_at).getTime() < ESPERA_REINTENTO) { pendiente = true; anota("espera_reintento"); continue; }
        try {
          const pdf = b64((await api(tk, `${G}/messages/${id}/attachments/${parte.body.attachmentId}`)).data);
          const m = nombreBanco(adjunto);
          const cuentas = m ? await sql`select c.id, c.codigo, c.tipo, c.entidad_propia_id, t.num_doc, t.dv from maestros.cuenta c
            join maestros.entidad_propia e on e.id = c.entidad_propia_id join maestros.tercero t on t.id = e.tercero_id
            where c.fecha_cierre is null and c.tipo in ('ahorros','corriente','fiducia') and right(c.codigo, 4) = ${m[4]}` : [];
          if (!m || cuentas.length === 0) {
            // v8: nombre de Bancolombia sin cuenta: ¿es un crédito? (Sufi llega como «Extracto_<n>_AAAAMM_Ordinario_<últimos 4>.pdf»)
            const obls = m ? await sql`select id from maestros.obligacion_financiera where fecha_cierre is null and right(numero, 4) = ${m[4]}` : [];
            await otro(id, adjunto, pdf, recibido, obls.length === 1 ? obls[0].id : null); continue;
          }
          // Cuentas Bancolombia (nombre Extracto_<n>_AAAAMM_<producto>_<últimos 4>.pdf)
          const periodo = `${m[1]}-${m[2]}-01`, ult4 = m[4];
          if (cuentas.length > 1) { await registra(id, adjunto, recibido, "sin_cuenta", { periodo, ult: ult4, motivo: "Más de una cuenta con esos últimos 4" }); continue; }
          const c = cuentas[0];
          const base = { cuenta: c.id, periodo, ult: ult4 };
          const [arch] = c.tipo === "fiducia" ? await sql`select drive_id from captura.extracto_entrante where cuenta_id = ${c.id} and periodo = ${periodo} and estado = 'archivado'` : [];
          if (arch) { await registra(id, adjunto, recibido, "archivado", { ...base, drive: arch.drive_id, motivo: "Fiducia ya archivada" }); continue; }
          const [x] = await sql`select id, drive_id from tesoreria.extracto where cuenta_id = ${c.id} and periodo = ${periodo}`;
          if (x) { await registra(id, adjunto, recibido, "ya_cargado", { ...base, drive: x.drive_id, extracto: x.id }); continue; }
          const [carpeta] = await sql`select drive_id from tesoreria.carpeta_extractos_drive where entidad_propia_id = ${c.entidad_propia_id} and anio = ${Number(m[1])}`;
          if (!carpeta) { await registra(id, adjunto, recibido, "sin_carpeta", { ...base, motivo: `Falta la carpeta «06. Extractos bancarios» de ${m[1]} en tesoreria.carpeta_extractos_drive` }); continue; }
          const ab = abrir(pdf, [c.num_doc, c.dv != null ? `${c.num_doc}${c.dv}` : null].filter(Boolean) as string[]);
          if (!ab) { await registra(id, adjunto, recibido, "clave", { ...base, motivo: "El PDF no abrió con el documento del titular" }); continue; }
          try {
            const nombre = `${m[1]}${m[2]} ${c.codigo}.pdf`;
            if (c.tipo === "fiducia") {
              const idF = (await enDrive(tk, carpeta.drive_id, nombre)) ?? (await subir(tk, carpeta.drive_id, nombre, ab.limpio));
              await registra(id, adjunto, recibido, "archivado", { ...base, drive: idF, motivo: "Fiducia: se archiva, no se cargan movimientos" });
              continue;
            }
            const ext = leerBancolombia(ab.paginas, fm);
            if (ext.desde.slice(0, 7) > periodo.slice(0, 7) || ext.hasta.slice(0, 7) !== periodo.slice(0, 7)) throw new Error(`El periodo del PDF (${ext.desde} a ${ext.hasta}) no es ${periodo.slice(0, 7)}`);
            const drive = (await enDrive(tk, carpeta.drive_id, nombre)) ?? (await subir(tk, carpeta.drive_id, nombre, ab.limpio));
            const [{ r }] = await sql`select tesoreria.fn_cargar_extracto(${sql.json({ cuenta_id: c.id, periodo, ...ext, drive_id: drive })}) as r`;
            await registra(id, adjunto, recibido, r.estado === "ya_cargado" ? "ya_cargado" : "cargado", { ...base, drive, extracto: r.extracto_id ?? null,
              motivo: r.estado === "cargado" ? `${r.movimientos} movimientos; ${r.con_comprobante} con comprobante, ${r.notas_bancarias} notas bancarias, ${r.pendientes} pendientes` : null });
          } finally { ab.doc.destroy(); }
        } catch (e) {
          await registra(id, adjunto, recibido, "error", { motivo: String((e as Error)?.message || e).slice(0, 300) });
        }
      }
      if (!pendiente) await api(tk, `${G}/messages/${id}/modify`, { method: "POST", body: JSON.stringify({ addLabelIds: [idEtiq] }) }).catch(() => {});
    }
    return json({ ok: true, correos: lista.length, resumen });
  } catch (e) {
    console.error(e);
    const m = String((e as Error)?.message || e);
    await sql`insert into maestros.parametro_texto (clave, valor, observacion) values ('extractos_gmail_ultimo_error', ${m.slice(0, 300)}, 'Último error de la función extractos-gmail')
      on conflict (clave) do update set valor = excluded.valor, updated_at = now()`.catch(() => {});
    return json({ error: m, resumen }, 500);
  }
});
