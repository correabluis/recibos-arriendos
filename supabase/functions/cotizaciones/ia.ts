// Lectura con IA de la cotización de un proveedor (Luis 2026-12-10, B2 opción B, SQL 0237).
// La IA solo PROPONE precios: el usuario los revisa en «Digitar su cotización» y los guarda con pg_oferta_digitar.
// Regla de oro: modelo, esfuerzo, respaldo, límite de tokens, instrucciones y precios por token salen de la base.
import Anthropic from "npm:@anthropic-ai/sdk@1.18.0";

const nulo = (t: string) => ({ type: [t, "null"] });
const texto = { type: "string" }; // texto ausente = "" (el API admite máximo 16 campos con null o unión)
// Forma de la respuesta (estructura fija del código; los textos y el modelo están en la base)
export const ESQUEMA = {
  type: "object", additionalProperties: false,
  required: ["numero_cotizacion", "fecha_cotizacion", "forma_precio", "pct_administracion", "pct_imprevistos", "pct_utilidad",
    "validez_dias", "plazo_dias", "forma_pago", "subtotal_documento", "iva_documento", "total_documento", "renglones", "sobrantes", "observaciones"],
  properties: {
    numero_cotizacion: texto, fecha_cotizacion: texto,
    forma_precio: { type: "string", enum: ["todo_incluido", "mas_iva", "aiu", "desconocido"] },
    pct_administracion: nulo("number"), pct_imprevistos: nulo("number"), pct_utilidad: nulo("number"),
    validez_dias: nulo("integer"), plazo_dias: nulo("integer"), forma_pago: texto,
    subtotal_documento: nulo("number"), iva_documento: nulo("number"), total_documento: nulo("number"),
    renglones: { type: "array", items: { type: "object", additionalProperties: false,
      required: ["renglon_id", "cotiza", "valor_unitario", "cantidad_cotizada", "unidad_cotizada", "descripcion_proveedor", "observacion", "confianza"],
      properties: { renglon_id: { type: "integer" }, cotiza: { type: "boolean" }, valor_unitario: nulo("number"),
        cantidad_cotizada: nulo("number"), unidad_cotizada: texto, descripcion_proveedor: texto,
        observacion: texto, confianza: { type: "string", enum: ["alta", "media", "baja"] } } } },
    sobrantes: { type: "array", items: { type: "object", additionalProperties: false, required: ["descripcion", "cantidad", "valor_unitario"],
      properties: { descripcion: { type: "string" }, cantidad: nulo("number"), valor_unitario: nulo("number") } } },
    observaciones: { type: "string" },
  },
};

export type Contexto = { oferta: string; solicitud: string; tipo: string; objeto: string; proveedor: string; nit: string | null;
  renglones: { renglon_id: number; codigo: string; descripcion: string; especificacion: string | null; unidad: string; cantidad: number; observacion: string | null }[] };
export type Param = { modelo: string; esfuerzo: string; respaldo: string; max_tokens: number; instrucciones: string };

/** Llama a Claude con el archivo (PDF o imagen) y la lista de renglones. Devuelve la propuesta y el uso de tokens. */
export async function leerCotizacion(key: string, p: Param, ctx: Contexto, mime: string, b64: string) {
  const client = new Anthropic({ apiKey: key, timeout: 140_000, maxRetries: 1 });
  const archivo = mime === "application/pdf"
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 }, title: `Cotización de ${ctx.proveedor}` }
    : { type: "image", source: { type: "base64", media_type: mime, data: b64 } };
  const pedido = {
    solicitud: ctx.solicitud, tipo: ctx.tipo, objeto: ctx.objeto, proveedor: ctx.proveedor, nit_proveedor: ctx.nit,
    renglones_pedidos: ctx.renglones.map((r) => ({ renglon_id: r.renglon_id, codigo: r.codigo, descripcion: r.descripcion,
      especificacion: r.especificacion, unidad: r.unidad, cantidad: Number(r.cantidad), observacion: r.observacion })),
  };
  const conRespaldo = !!p.respaldo;
  // deno-lint-ignore no-explicit-any
  const req: any = {
    model: p.modelo, max_tokens: p.max_tokens, system: p.instrucciones,
    output_config: { effort: p.esfuerzo, format: { type: "json_schema", schema: ESQUEMA } },
    messages: [{ role: "user", content: [archivo, { type: "text", text: "Renglones pedidos en la solicitud (JSON):\n" + JSON.stringify(pedido) }] }],
  };
  if (conRespaldo) { req.betas = ["server-side-fallback-2026-07-01"]; req.fallbacks = p.respaldo; }
  // Respuesta larga posible: se usa streaming y se espera el mensaje final (evita cortes por tiempo)
  const msg = conRespaldo ? await client.beta.messages.stream(req).finalMessage() : await client.messages.stream(req).finalMessage();
  if (msg.stop_reason === "refusal") throw new Error("La IA declinó leer este documento. Digite los precios a mano.");
  if (msg.stop_reason === "max_tokens") throw new Error("La respuesta de la IA quedó incompleta (límite de tokens). Suba ia_cot_max_tokens o digite a mano.");
  // deno-lint-ignore no-explicit-any
  const salida = (msg.content as any[]).filter((c) => c.type === "text").map((c) => c.text).join("");
  // deno-lint-ignore no-explicit-any
  let r: any;
  try { r = JSON.parse(salida); } catch { throw new Error("La IA no devolvió una respuesta válida. Intente de nuevo o digite a mano."); }
  // Solo renglones de esta solicitud, sin repetidos
  const ids = new Set(ctx.renglones.map((x) => x.renglon_id)), vistos = new Set<number>();
  // deno-lint-ignore no-explicit-any
  r.renglones = (r.renglones || []).filter((x: any) => ids.has(x.renglon_id) && !vistos.has(x.renglon_id) && vistos.add(x.renglon_id));
  return { resultado: r, modelo_respuesta: String(msg.model || p.modelo), tokens_entrada: Number(msg.usage?.input_tokens || 0) +
    Number(msg.usage?.cache_creation_input_tokens || 0) + Number(msg.usage?.cache_read_input_tokens || 0), tokens_salida: Number(msg.usage?.output_tokens || 0) };
}

/** Revisión aritmética: suma de los renglones (cantidad pedida × valor propuesto) frente al subtotal del documento. */
// deno-lint-ignore no-explicit-any
export function revisar(ctx: Contexto, r: any) {
  const cant = new Map(ctx.renglones.map((x) => [x.renglon_id, Number(x.cantidad)]));
  let suma = 0;
  for (const x of r.renglones || []) if (x.cotiza && x.valor_unitario != null) suma += Number(x.valor_unitario) * (cant.get(x.renglon_id) || 0);
  const sobr = (r.sobrantes || []).reduce((a: number, s: { cantidad: number | null; valor_unitario: number | null }) => a + (Number(s.cantidad || 0) * Number(s.valor_unitario || 0)), 0);
  const faltan = ctx.renglones.filter((x) => !(r.renglones || []).some((y: { renglon_id: number }) => y.renglon_id === x.renglon_id)).map((x) => x.renglon_id);
  const sub = r.subtotal_documento == null ? null : Number(r.subtotal_documento);
  return { suma_renglones: Math.round(suma), suma_sobrantes: Math.round(sobr), subtotal_documento: sub,
    diferencia: sub == null ? null : Math.round(sub - suma - sobr), renglones_sin_respuesta: faltan };
}
