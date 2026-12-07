// Autoriza una sola vez al sistema para archivar PDF en el Drive de Luis y (desde 2026-12-03) leer y etiquetar
// los correos de facturas electrónicas en su Gmail (función «facturas-gmail»).
// v10 (2026-12-07, buzón por empresa): si el enlace se pidió para un buzón de empresa
// (privado.fn_buzon_iniciar_autorizacion), se pide SOLO lectura de Gmail (gmail.readonly), se exige que entre la misma
// cuenta del buzón y el permiso se guarda en Vault como «gmail_buzon_<id>»; el buzón queda «activo» en captura.buzon.
// Sin buzón, el flujo es el de siempre (Drive + Gmail de Luis, secreto google_refresh_token).
// v11 (2026-12-07): las empresas autorizan también gmail.send (enviar cotizaciones y órdenes de compra; cada envío lo aprueba un
// usuario en captura.correo_saliente). alcance = lectura_envio si Google concedió el envío, readonly si la persona lo desmarcó.
// Flujo: ?iniciar=<estado de un solo uso> → Google → ?code&state → guarda el refresh token en Supabase Vault.
import postgres from "npm:postgres@3.4.4";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const CLIENT_ID = Deno.env.get("GOOGLE_CLIENT_ID") ?? "";
const CLIENT_SECRET = Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "";
const REDIRECT = `${Deno.env.get("SUPABASE_URL")}/functions/v1/google-auth`;
const SCOPES = "openid email https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/gmail.modify";
const SCOPES_BUZON = "openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send";

function pagina(titulo: string, texto: string, ok = false, _status = 200) {
  const u = new URL("https://correabluis.github.io/recibos-arriendos/google.html");
  u.search = new URLSearchParams({ r: ok ? "ok" : "error", t: titulo, m: texto.replace(/<[^>]+>/g, "") }).toString();
  return Response.redirect(u.toString(), 302);
}

// deno-lint-ignore no-explicit-any
async function guardarSecreto(tx: any, nombre: string, valor: string, descripcion: string) {
  const [s] = await tx`select id from vault.secrets where name = ${nombre}`;
  if (s) await tx`select vault.update_secret(${s.id}::uuid, ${valor})`;
  else await tx`select vault.create_secret(${valor}, ${nombre}, ${descripcion})`;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  try {
    if (!CLIENT_ID || !CLIENT_SECRET) return pagina("Falta configuración", "Aún no están los secretos GOOGLE_CLIENT_ID y GOOGLE_CLIENT_SECRET en Supabase.", false, 500);

    if (url.searchParams.has("diag")) {
      const vis = (x: string) => JSON.stringify(x);
      return pagina("Diagnóstico", `ID de cliente: ${vis(CLIENT_ID)} (largo ${CLIENT_ID.length}). Secreto: largo ${CLIENT_SECRET.length}, empieza por ${vis(CLIENT_SECRET.slice(0, 7))}, ${/\s/.test(CLIENT_SECRET) ? "TIENE espacios" : "sin espacios"}.`, true);
    }

    const iniciar = url.searchParams.get("iniciar");
    if (iniciar) {
      const [e] = await sql`select o.buzon_id, b.direccion from privado.oauth_estado o left join captura.buzon b on b.id = o.buzon_id
                            where o.estado = ${iniciar} and o.expira > now()`;
      if (!e) return pagina("Enlace vencido", "Este enlace ya no sirve. Pide uno nuevo.", false, 400);
      const g = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      const p: Record<string, string> = {
        client_id: CLIENT_ID, redirect_uri: REDIRECT, response_type: "code", scope: e.buzon_id ? SCOPES_BUZON : SCOPES,
        access_type: "offline", prompt: "consent", state: iniciar,
      };
      if (e.buzon_id) p.login_hint = e.direccion; else p.include_granted_scopes = "true";
      g.search = new URLSearchParams(p).toString();
      return Response.redirect(g.toString(), 302);
    }

    const error = url.searchParams.get("error");
    if (error) return pagina("No se autorizó", `Google respondió: ${error}. No se guardó nada.`, false, 400);

    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code || !state) return pagina("Enlace incompleto", "Abre el enlace que te envió Claude.", false, 400);

    const [e] = await sql`delete from privado.oauth_estado where estado = ${state} and expira > now() returning estado, buzon_id`;
    if (!e) return pagina("Enlace vencido", "Este enlace ya se usó o venció. Pide uno nuevo.", false, 400);

    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: REDIRECT, grant_type: "authorization_code" }),
    });
    const t = await r.json();
    if (!r.ok || !t.refresh_token) return pagina("No se pudo completar", `Google no entregó el permiso permanente (${t.error ?? r.status}). Revisa que la app esté publicada y vuelve a intentar.`, false, 400);

    let email = "";
    try { email = JSON.parse(atob(t.id_token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).email ?? ""; } catch { /* sin correo */ }

    // ── Buzón de una empresa: lectura (y envío si se concedió); la cuenta debe ser la del buzón ──
    if (e.buzon_id) {
      const [b] = await sql`select b.id, b.direccion, ep.codigo from captura.buzon b join maestros.entidad_propia ep on ep.id = b.entidad_propia_id
                            where b.id = ${e.buzon_id} and b.anulado_en is null`;
      if (!b) return pagina("Buzón no vigente", "Ese buzón fue anulado. No se guardó nada.", false, 400);
      if (email.toLowerCase() !== String(b.direccion).toLowerCase())
        return pagina("Cuenta equivocada", `Entraste con ${email || "otra cuenta"}, pero este enlace es para ${b.direccion}. No se guardó nada.`, false, 403);
      const scopes = String(t.scope ?? "");
      if (!scopes.includes("gmail.readonly")) return pagina("Falta el permiso", "Google no dio permiso de lectura del correo. Vuelve a intentar y marca la casilla de Gmail.", false, 400);
      const alcance = scopes.includes("gmail.send") ? "lectura_envio" : "readonly";
      const nombre = `gmail_buzon_${b.id}`;
      await sql.begin(async (tx) => {
        await guardarSecreto(tx, nombre, t.refresh_token, `Gmail (${alcance}) del buzón ${b.direccion} de ${b.codigo}`);
        await tx`update captura.buzon set secreto_vault = ${nombre}, estado = 'activo', alcance = ${alcance}, cuenta_autorizada = ${email}, autorizado_en = now(),
                   ultimo_error = null, ultimo_error_en = null where id = ${b.id}`;
      });
      return pagina("Listo", `Quedó autorizado el correo <b>${b.direccion}</b> (${b.codigo}) (${alcance === "lectura_envio" ? "lectura y envío" : "solo lectura: no se dio permiso de envío"}). Desde ahora el sistema lee de ahí las facturas, extractos y notificaciones; ningún correo sale sin que un usuario lo apruebe. Puedes cerrar esta página.`, true);
    }

    // ── Cuenta de Luis (flujo de siempre) ──
    const [raiz] = await sql`select drive_id from tesoreria.carpeta_ingresos_drive order by anio desc limit 1`;
    if (raiz) {
      const f = await fetch(`https://www.googleapis.com/drive/v3/files/${raiz.drive_id}?fields=id,name&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${t.access_token}` } });
      if (!f.ok) return pagina("Cuenta equivocada", `La cuenta ${email || "usada"} no tiene acceso a las carpetas de recibos. Entra con la cuenta dueña de tu Drive. No se guardó nada.`, false, 403);
    }

    await sql.begin(async (tx) => {
      await guardarSecreto(tx, "google_refresh_token", t.refresh_token, "Permiso de Google Drive y Gmail del sistema (google-auth)");
      await tx`insert into maestros.parametro_texto (clave, valor, observacion) values ('google_cuenta_drive', ${email}, 'Cuenta de Google que autorizó el archivo en línea de recibos en Drive')
               on conflict (clave) do update set valor = excluded.valor, updated_at = now()`;
    });

    return pagina("Listo", `Quedó autorizado con la cuenta <b>${email}</b>. Desde ahora los recibos se archivan en Drive y las facturas de proveedores se leen de Gmail sin Claude. Puedes cerrar esta página.`, true);
  } catch (err) {
    console.error(err);
    return pagina("Error", "Algo falló. No se guardó nada. Avísale a Claude.", false, 500);
  }
});
