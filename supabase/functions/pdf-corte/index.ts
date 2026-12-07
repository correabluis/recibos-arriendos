// Función «pdf-corte» (2026-12-02; 2026-12-03: genera al vuelo el PDF de cortes anteriores que no lo tienen):
// devuelve un enlace temporal (1 hora) al PDF más reciente de una versión de corte,
// solo para el administrador o un encargado vigente de la obra. Solo código: los datos salen de la base.
import { createClient } from "npm:@supabase/supabase-js@2";
import postgres from "npm:postgres@3.4.4";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error: eu } = await sb.auth.getUser(token);
    if (eu || !u?.user) return json({ error: "Sesión no válida" }, 401);
    const { version_id } = await req.json().catch(() => ({}));
    const v = Number(version_id);
    if (!v) return json({ error: "Falta la versión" }, 400);
    const [p] = await sql`
      select vk.codigo as contrato, c.numero, cv.version, cv.pdf_sha256,
             (select a.storage_path from obras.corte_version_archivo a where a.corte_version_id = cv.id order by a.id desc limit 1) as ruta_sellada,
             (select count(*) from documentos.firma f where f.corte_version_id = cv.id)::int as firmas,
             (select usr.rol = 'admin' or exists (select 1 from obras.obra_encargado e where e.obra_id = k.obra_id and e.tercero_id = usr.tercero_id
                       and daterange(e.desde, e.hasta, '[]') @> current_date)
                from maestros.usuario usr where usr.user_id = ${u.user.id} and usr.activo) as puede
        from obras.corte_version cv join obras.corte c on c.id = cv.corte_id
        join obras.contrato_obra k on k.id = c.contrato_obra_id join obras.v_contrato_obra vk on vk.id = k.id
       where cv.id = ${v}`;
    if (!p) return json({ error: "El corte no existe" }, 404);
    if (!p.puede) return json({ error: "Sin permiso para ver este corte" }, 403);
    const ruta = p.ruta_sellada || (p.pdf_sha256 ? `cortes/${p.contrato}/C${String(p.numero).padStart(2, "0")}-v${p.version}-base.pdf` : null);
    if (!ruta) {
      // Corte anterior sin PDF (p. ej. histórico cargado del libro): se genera ahora; el aplicativo vuelve a preguntar en unos segundos.
      if (!p.firmas) await sql`select privado.fn_lanzar_cuenta_cobro(${v}::bigint, 'generar')`;
      return json({ pendiente: true });
    }
    const { data: f, error } = await sb.storage.from("recibos").createSignedUrl(ruta, 3600);
    if (error || !f?.signedUrl) return json({ error: "No se pudo abrir el PDF" }, 500);
    return json({ url: f.signedUrl });
  } catch (e) {
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
