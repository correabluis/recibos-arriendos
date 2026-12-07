// Lectura de un extracto de tarjeta de crédito Davivienda (ya sin clave). Solo extrae datos; la base guarda y valida.
export type MovTC = { fecha: string; descripcion: string; valor: number; moneda_origen: string | null; valor_origen: number | null;
  cuota: number; cuotas: number; valor_cuota: number; saldo_pendiente: number; transaccion: string; tasa_ea: number };
export type ExtractoTC = { ultimos4: string; desde: string; hasta: string; fecha_limite: string | null; saldo_anterior: number | null;
  compras_mes: number | null; pagos_abonos: number | null; intereses: number | null; otros_cargos: number | null; pago_total: number | null;
  pago_minimo: number | null; movimientos: MovTC[] };
const MES: Record<string, number> = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, oct: 10, nov: 11, dic: 12, jan: 1, apr: 4, aug: 8, dec: 12 };
const n = (s: string) => Number(s.replace(/[$,\s]/g, ""));
const f = (d: string, m: string, a: string) => { const k = MES[m.toLowerCase()]; if (!k) throw new Error(`Mes desconocido «${m}»`); return `${a}-${String(k).padStart(2, "0")}-${d.padStart(2, "0")}`; };
export function leerDavivienda(plano: string, filas: string[]): ExtractoTC {
  const t = plano.replace(/\s+/g, " ");
  const tj = t.match(/\d{4}\s*\*{4}\s*\*{4}\s*(\d{4})/); if (!tj) throw new Error("No se encontró el número de la tarjeta");
  const p = t.match(/Periodo de facturaci[óo]n:\s*(\d{2})\/(\w{3})\/(\d{4})\s*-\s*(\d{2})\/(\w{3})\/(\d{4})/); if (!p) throw new Error("No se encontró el periodo de facturación");
  const v = (re: RegExp) => { const m = t.match(re); return m ? n(m[1]) : null; };
  const lim = t.match(/Fecha l[íi]mite de pago\s*(\d{2})\/(\w{3})\/(\d{4})/);
  const ex: ExtractoTC = { ultimos4: tj[1], desde: f(p[1], p[2], p[3]), hasta: f(p[4], p[5], p[6]), fecha_limite: lim ? f(lim[1], lim[2], lim[3]) : null,
    saldo_anterior: v(/Saldo mes anterior \$\s?([\d,]+)/), compras_mes: v(/\+Compras del mes \$\s?([\d,]+)/), pagos_abonos: v(/-Pagos y abonos \$\s?([\d,]+)/),
    intereses: v(/\+Intereses corrientes del mes \$\s?([\d,]+)/), otros_cargos: v(/\+Otros cargos \$\s?([\d,]+)/),
    pago_total: v(/Pago total \$\s?([\d,]+)/), pago_minimo: v(/Pago m[íi]nimo \$\s?([\d,]+)/), movimientos: [] };
  // Movimientos del mes: entre «Detalle de movimientos del mes» y «Movimientos meses anteriores»
  let dentro = false, pend: { mon: string; val: number } | null = null, parcial: string | null = null;
  const re = /^(\d{2})([A-Za-z]{3})(\d{4})\s+(.+?)\s+(-?\$\s?-?[\d,]+)\s+(\d+)\s+de\s+(\d+)\s+\$\s?([\d,]+)\s+\$\s?(-?[\d,]+)\s+\$\s?(-?[\d,]+)\s+(-?[\d,]+)\s+(\d{5,})\s+([\d.]+)\s*$/;
  for (const fila of filas) {
    const x = fila.replace(/\s{2,}/g, "  ").trim();
    if (/Detalle de movimientos del mes/i.test(x)) { dentro = true; continue; }
    if (/Movimientos meses anteriores/i.test(x)) { dentro = false; if (parcial) throw new Error(`Renglón ilegible: «${parcial.slice(0, 90)}»`); continue; }
    if (!dentro) continue;
    const mon = x.match(/^(-?[\d,]+\.\d{2})\s+(US DOLLAR|EURO|PESO COLOMBIANO|[A-Z ]{3,20})$/);
    if (mon) { const last = ex.movimientos.at(-1); if (!parcial && last && !last.moneda_origen) { last.moneda_origen = mon[2]; last.valor_origen = n(mon[1]); } else pend = { mon: mon[2], val: n(mon[1]) }; continue; }
    let y = x.replace(/\s{2,}/g, " ");
    // Descripción larga o compra en otra moneda: la fecha y la descripción quedan en un renglón y los valores en otro
    if (parcial && /^-?\$/.test(y)) { y = `${parcial} ${y}`; parcial = null; }
    const m = y.match(re);
    if (!m) { if (/^\d{2}[A-Za-z]{3}\d{4}\s/.test(y)) parcial = y; continue; }
    if (/^INTERES CORRIEN/i.test(m[4])) continue;
    ex.movimientos.push({ fecha: f(m[1], m[2], m[3]), descripcion: m[4].trim(), valor: n(m[5]), moneda_origen: pend?.mon ?? null, valor_origen: pend?.val ?? null,
      cuota: Number(m[6]), cuotas: Number(m[7]), valor_cuota: n(m[9]), saldo_pendiente: n(m[10]), transaccion: m[12], tasa_ea: Number(m[13]) });
    pend = null;
  }
  return ex;
}
