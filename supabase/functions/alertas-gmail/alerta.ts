// Lectura de alertas bancarias (texto del correo). Solo extrae datos; la cuenta y el cruce los resuelve la base.
// v2 (2026-12-07): formatos nuevos de Bancolombia (Transferiste, pagaste por QR, Pagaste por PSE, Recibiste una transferencia,
// Recibiste un pago, Retiraste, Factura Programada) y de Davivienda (Cta de Ahorros, Producto, clase terminada en coma).
// Tipos permitidos por la base: compra, transferencia, pago_pse, pago, retiro, abono, otro (el detalle va en contraparte).
// Montos en ambos formatos: 1,234,567.00 y 1.234.567,00. Años de 2 dígitos (26 → 2026).
// [repo] En los ejemplos de los comentarios se reemplazaron nombres de personas y llaves por marcadores; el código es igual al de producción.
export type Alerta = {
  banco: "bancolombia" | "davivienda" | "bogota" | "otro"; tarjeta: boolean; ultimos4: string | null; fecha_hora: string | null;
  naturaleza: "cargo" | "abono" | null; tipo: string | null; valor: number | null; contraparte: string | null;
};
// 20,000,000.00 → 20000000 ; 100.000,00 → 100000 ; 7,662,680 → 7662680
export const n = (s: string) => {
  const x = s.replace(/[.,]$/, "");
  return /,\d{1,2}$/.test(x) ? Number(x.replace(/\./g, "").replace(",", ".")) : Number(x.replace(/,/g, ""));
};
const anio = (a: string) => (a.length === 2 ? "20" + a : a);
const f2 = (d: string, m: string, a: string, hm = "00:00:00") => `${anio(a)}-${m.padStart(2, "0")}-${d.padStart(2, "0")} ${hm.length === 5 ? hm + ":00" : hm}`;
const V = String.raw`\$\s*([\d.,]+\d)`;                       // valor
const F = String.raw`(\d{2})\/(\d{2})\/(\d{2,4})`;             // dd/mm/aa(aa)
const H = String.raw`(\d{2}:\d{2}(?::\d{2})?)`;                // hora

// Avisos del banco que NO son movimientos (no se guardan como «sin_leer»)
export const NO_MOVIMIENTO = /rechazo|declinad|inscribiste|lista para que la pagues|cupo rotativo|t[ée]rminos y condiciones|difiriendo/i;

export function bancoDe(remitente: string): Alerta["banco"] | null {
  const r = remitente.toLowerCase();
  if (r.includes("notificacionesbancolombia.com")) return "bancolombia";
  if (r.includes("davivienda.com")) return "davivienda";
  if (r.includes("bancodebogota")) return "bogota";
  return null;
}

export function leerAlerta(banco: Alerta["banco"], textoCrudo: string): Alerta | null {
  const t = textoCrudo.replace(/\[[^\]]*\]/g, " ").replace(/&iexcl;/g, "¡").replace(/&iquest;/g, "¿").replace(/\s+/g, " ");
  const re = (s: string) => t.match(new RegExp(s, "i"));
  if (banco === "davivienda") {
    // «...Tarjeta Crédito terminada en ****4815: Fecha: 2026/12/06 Hora: 12:27:50 Valor Transacción: 30,416 Clase de Movimiento: Compra . Respuesta: Aprobado(a) Lugar de Transacción: FACEBK Atentamente»
    // «...Cta de Ahorros terminada (o) en ****4401: Fecha: ... Valor Transacción: $623,700 Clase de Movimiento: Descuento Transferencia ACH, Lugar de Transacción: App Davivienda Atentamente»
    const m = t.match(/(Tarjeta Cr[ée]dito|Tarjeta D[ée]bito|Cuenta de Ahorros|Cta\.? de Ahorros|Cuenta Corriente|Cta\.? Corriente|Producto)[^*]*\*+(\d{4}).*?Fecha:\s*(\d{4})\/(\d{2})\/(\d{2})\s*Hora:\s*(\d{2}:\d{2}(?::\d{2})?).*?Valor Transacci[óo]n:\s*\$?\s*([\d,.]*\d).*?Clase de Movimiento:\s*(.+?)\s*(?:[.,]\s|Respuesta|Lugar|Atentamente|$)/i);
    if (!m) return null;
    const resp = t.match(/Respuesta:\s*(.+?)\s*(?:Lugar|Atentamente|$)/i)?.[1];
    if (resp && !/aprobad/i.test(resp)) return null;                     // rechazada: no es movimiento
    const lugar = t.match(/Lugar de Transacci[óo]n:\s*(.+?)\s*Atentamente/i)?.[1] ?? null;
    const clase = m[8].toLowerCase(), tarjeta = /tarjeta cr/i.test(m[1]);
    const cargo = /descuento|compra|retiro|d[ée]bito|avance|cargo|cuota de manejo/.test(clase);
    const abono = !cargo && /abono|pago|consignaci|devoluci|cr[ée]dito/.test(clase);
    return { banco, tarjeta, ultimos4: m[2], fecha_hora: f2(m[5], m[4], m[3], m[6]), naturaleza: abono ? "abono" : "cargo",
      tipo: /compra/.test(clase) ? "compra" : /retiro|avance/.test(clase) ? "retiro" : /pago a cr/.test(clase) ? (abono ? "abono" : "pago")
        : /transfer/.test(clase) ? "transferencia" : abono ? "abono" : "otro",
      valor: Math.round(n(m[7])), contraparte: lugar?.slice(0, 120) ?? null };
  }
  if (banco === "bogota") {
    // «la compra realizada el día 2026/11/10 16:45:38 fue aprobada por un monto de $ 188,000.00 pesos, desde el comercio VIVERO TIERRA NEGRA , con la Tarjeta Crédito terminada en 1488»
    const m = t.match(/compra realizada el d[íi]a (\d{4})\/(\d{2})\/(\d{2}) (\d{2}:\d{2}:\d{2}) fue aprobada por un monto de \$\s*([\d,.]*\d).*?comercio (.+?)\s*,\s*con la (Tarjeta Cr[ée]dito|Tarjeta D[ée]bito) terminada en (\d{4})/i);
    if (!m) return null;
    return { banco, tarjeta: /cr[ée]dito/i.test(m[7]), ultimos4: m[8], fecha_hora: f2(m[3], m[2], m[1], m[4]), naturaleza: "cargo", tipo: "compra",
      valor: Math.round(n(m[5])), contraparte: m[6].slice(0, 120) };
  }
  if (banco === "bancolombia") {
    if (NO_MOVIMIENTO.test(t)) return null;
    let m;
    // «Enviaste $20,000,000.00 desde la cuenta de ahorros *5978 a la cuenta*4081 el 18/11/2026 a las 19:47.»
    // «Transferiste $7,662,680 desde tu cuenta *4081 a la cuenta *36000000882 el 05/12/2026 a las 17:31.»
    m = re(String.raw`(?:Enviaste|Transferiste) ${V} desde (?:la|tu) cuenta[^*]*\*\s*(\d{4}) a (?:la cuenta\s*\*?\s*(\d+)|(.+?)),? el ${F} a las ${H}`);
    if (m) return { banco, tarjeta: false, ultimos4: m[2], fecha_hora: f2(m[5], m[6], m[7], m[8]), naturaleza: "cargo", tipo: "transferencia",
      valor: Math.round(n(m[1])), contraparte: m[3] ? `*${m[3]}` : (m[4]?.slice(0, 120) ?? null) };
    // «NOMBRE ... pagaste $48,000.00 por codigo QR desde tu cuenta *4081 a la llave NNNNNNNNNN el 03/12/2026 a las 13:04.»
    m = re(String.raw`pagaste ${V} por c[óo]digo QR desde tu cuenta\s*\*?\s*(\d{4}) a la llave (\S+) el ${F} a las ${H}`);
    if (m) return { banco, tarjeta: false, ultimos4: m[2], fecha_hora: f2(m[4], m[5], m[6], m[7]), naturaleza: "cargo", tipo: "pago",
      valor: Math.round(n(m[1])), contraparte: `llave ${m[3]}` };
    // «Pagaste $282,000.00 a DIAN PSE desde tu producto 4081 el 18/11/2026 19:52:02.» / «Pagaste $3,583,000.00 por PSE a DIAN PSE desde tu producto *5978 el 26/11/2026 a las 21:11:20.»
    m = re(String.raw`Pagaste ${V} (?:por PSE )?a (.+?) desde tu producto\s*\*?\s*(\d{4}) el ${F}(?: a las)? ${H}`);
    if (m) return { banco, tarjeta: false, ultimos4: m[3], fecha_hora: f2(m[4], m[5], m[6], m[7]), naturaleza: "cargo",
      tipo: /pse/i.test(m[0]) ? "pago_pse" : "pago", valor: Math.round(n(m[1])), contraparte: m[2].slice(0, 120) };
    // «Recibiste una transferencia por $2,117,000 de NOMBRE APELLIDO en tu cuenta **4015, el 03/12/2026 a las 18:42.»
    m = re(String.raw`Recibiste una transferencia por ${V} de (.+?) en tu cuenta\s*\*+\s*(\d{4}),? el ${F} a las ${H}`);
    if (m) return { banco, tarjeta: false, ultimos4: m[3], fecha_hora: f2(m[4], m[5], m[6], m[7]), naturaleza: "abono", tipo: "abono",
      valor: Math.round(n(m[1])), contraparte: m[2].slice(0, 120) };
    // «NOMBRE, recibiste una transferencia de OPERADOR ... por $4,000.00 en tu cuenta *4015 conectada a la llave NNNNNNNNNN el 21/11/26 a las 20:57.»
    m = re(String.raw`recibiste una transferencia de (.+?) por ${V} en tu cuenta\s*\*+\s*(\d{4}).*? el ${F} a las ${H}`);
    if (m) return { banco, tarjeta: false, ultimos4: m[3], fecha_hora: f2(m[4], m[5], m[6], m[7]), naturaleza: "abono", tipo: "abono",
      valor: Math.round(n(m[2])), contraparte: m[1].slice(0, 120) };
    // «Recibiste un pago PROVEEDOR de NOMBRE APELLIDO por $921,148.00 en tu cuenta de Ahorros el 02/12/2026 a las 14:09.» (sin número de cuenta)
    m = re(String.raw`Recibiste un pago (?:(\w+) )?de (.+?) por ${V} en tu cuenta(?: de \w+)?\s*\*?\s*(\d{4})? el ${F} a las ${H}`);
    if (m) return { banco, tarjeta: false, ultimos4: m[4] ?? null, fecha_hora: f2(m[5], m[6], m[7], m[8]), naturaleza: "abono",
      tipo: "abono", valor: Math.round(n(m[3])), contraparte: m[2].slice(0, 120) };
    // «Recibiste un pago por $6,940,690.00 de COMERCIO a tu cuenta AHORROS, el 13:49 a las 20/11/2026.» (hora y fecha invertidas, sin número)
    m = re(String.raw`Recibiste un pago por ${V} de (.+?) a tu cuenta(?: \w+)?,? el ${H} a las ${F}`);
    if (m) return { banco, tarjeta: false, ultimos4: null, fecha_hora: f2(m[4], m[5], m[6], m[3]), naturaleza: "abono", tipo: "abono",
      valor: Math.round(n(m[1])), contraparte: m[2].slice(0, 120) };
    // «Recibiste $1,000.00 ... en tu cuenta *5978 el 18/11/2026 a las 19:47» (formato antiguo)
    m = re(String.raw`Recibiste ${V}(?: de (.+?))? en tu cuenta[^*\d]*\*?\s*(\d{4}) el ${F}(?: a las)? ${H}`);
    if (m) return { banco, tarjeta: false, ultimos4: m[3], fecha_hora: f2(m[4], m[5], m[6], m[7]), naturaleza: "abono", tipo: "abono",
      valor: Math.round(n(m[1])), contraparte: m[2]?.slice(0, 120) ?? null };
    // «Retiraste $100.000,00 en SUC_PREMPL2 de tu T.Deb **0499 el 01/12/2026 a las 12:39.»
    m = re(String.raw`Retiraste ${V} en (.+?) de tu T\.?\s?Deb\s*\*+\s*(\d{4}) el ${F} a las ${H}`);
    if (m) return { banco, tarjeta: true, ultimos4: m[3], fecha_hora: f2(m[4], m[5], m[6], m[7]), naturaleza: "cargo", tipo: "retiro",
      valor: Math.round(n(m[1])), contraparte: m[2].slice(0, 120) };
    // «Retiraste $250,000 en nuestro corresponsal ALCALA ENVIGADO ANTIOQUIA en ENVIGADO, el 28/11/26 a las 20:03.» (sin número)
    m = re(String.raw`Retiraste ${V} en (.+?),? el ${F} a las ${H}`);
    if (m) return { banco, tarjeta: false, ultimos4: null, fecha_hora: f2(m[3], m[4], m[5], m[6]), naturaleza: "cargo", tipo: "retiro",
      valor: Math.round(n(m[1])), contraparte: m[2].slice(0, 120) };
    // «Bancolombia informa pago Factura Programada EPM SERVICIOS P Ref NNNNNNN por $549.086,00 desde Aho*4015. 01/12/2026.»
    m = re(String.raw`informa pago Factura Programada (.+?) por ${V} desde \w+\s*\*\s*(\d{4})\.?\s*${F}`);
    if (m) return { banco, tarjeta: false, ultimos4: m[3], fecha_hora: f2(m[4], m[5], m[6]), naturaleza: "cargo", tipo: "pago",
      valor: Math.round(n(m[2])), contraparte: m[1].slice(0, 120) };
    // «Compraste $50,000.00 en COMERCIO con tu T.Cred *1234, el 18/11/2026 a las 19:47»
    m = re(String.raw`Compraste ${V} en (.+?) con tu (T\.?\s?Cred|T\.?\s?Deb)[^*\d]*\*?\s*(\d{4}),? el ${F}(?: a las)? ${H}`);
    if (m) return { banco, tarjeta: /cred/i.test(m[3]), ultimos4: m[4], fecha_hora: f2(m[5], m[6], m[7], m[8]), naturaleza: "cargo", tipo: "compra",
      valor: Math.round(n(m[1])), contraparte: m[2].slice(0, 120) };
    return null;
  }
  return null;
}
