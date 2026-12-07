// Cálculo del estado de cuenta: periodo, saldo anterior, filas, pendientes (FIFO) y redondeos ocultos. Sin acceso a datos.
// deno-lint-ignore no-explicit-any
type J = any;
const MES = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const MES3 = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
export const fe = (s: string) => { const [y, m, d] = s.slice(0, 10).split("-"); return `${d}-${MES3[+m - 1]}-${y}`; };
const MED: Record<string, string> = { transferencia: " por transferencia", consignacion: " por consignación", efectivo: " en efectivo", pse: " por PSE", cheque: " con cheque" };
const finMes = (s: string) => { const [y, m] = s.split("-").map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };

export function etiqueta(x: J): string {
  if (x.clase === "cargo") {
    if (x.tipo === "canon") {
      const [y, m, d] = x.fecha.split("-").map(Number);
      const base = (d === 1 && (!x.hasta || x.hasta === finMes(x.fecha))) ? `Canon ${MES[m - 1]} ${y}`
        : `Canon ${d} ${MES3[m - 1]} al ${x.hasta ? (+x.hasta.slice(8, 10)) + " " + MES3[+x.hasta.slice(5, 7) - 1] + " " + x.hasta.slice(0, 4) : ""}`.trim();
      return base + (Number(x.iva) > 0 ? " (incluye IVA)" : "");
    }
    if (x.tipo === "saldo_inicial") return "Saldo inicial";
    return x.texto || "Ajuste de saldo";
  }
  if (x.medio === "cruce" && Number(x.ret) > 0) return "Retención en la fuente practicada por el arrendatario";
  if (x.tipo === "AJ") return x.texto || "Ajuste de saldo";
  return "Pago recibido" + (MED[x.medio] ?? "") + (x.codigo ? ` · comprobante ${x.codigo}` : "");
}

// tope: ajustes de migración o redondeo menores que este valor no se muestran (tesoreria.parametro.tope_ajuste_al_peso)
export function calcular(movs: J[], periodo: string, corte: string, desdeContrato: string | null, tope: number) {
  const [cy, cm] = corte.split("-").map(Number);
  let desde = "0000-00-00";
  if (periodo === "6m") desde = new Date(Date.UTC(cy, cm - 6, 1)).toISOString().slice(0, 10);
  if (periodo === "12m") desde = new Date(Date.UTC(cy, cm - 12, 1)).toISOString().slice(0, 10);
  if (desdeContrato && desdeContrato > desde) desde = desdeContrato;
  const oculto = (x: J) => (x.tipo === "ajuste_migracion" || x.tipo === "AJ") && Math.abs(Number(x.v)) < tope;
  let saldo = 0, anterior = 0, redondeo = 0;
  const filas: J[] = [];
  for (const x of movs) {
    const v = Number(x.v), sg = x.clase === "cargo" ? v : -v;
    saldo += sg;
    if (x.fecha < desde) { anterior = saldo; continue; }
    if (oculto(x)) { redondeo += sg; if (filas.length) filas[filas.length - 1].saldo = saldo; else anterior = saldo; continue; }
    filas.push({ fecha: fe(x.fecha), desc: etiqueta(x), cargo: x.clase === "cargo" ? v : null, abono: x.clase === "abono" ? v : null, saldo });
  }
  // Pendientes por antigüedad: los abonos pagan primero los cargos más viejos
  let abonos = movs.filter((x) => x.clase === "abono").reduce((s, x) => s + Number(x.v), 0);
  const pendientes: J[] = [];
  for (const x of movs.filter((x) => x.clase === "cargo")) {
    const v = Number(x.v);
    if (abonos >= v) { abonos -= v; continue; }
    const p = v - abonos; abonos = 0;
    if (oculto(x)) continue;
    const dias = Math.max(0, Math.round((Date.parse(corte) - Date.parse(x.fecha)) / 86400000));
    pendientes.push({ concepto: etiqueta(x), vence: fe(x.fecha), valor: p, dias });
  }
  const periodoTxt = desdeContrato && desdeContrato === desde && periodo !== "6m" && periodo !== "12m" ? `desde ${fe(desde)}`
    : periodo === "6m" ? "de los últimos 6 meses" : periodo === "12m" ? "del último año" : "desde el inicio del contrato";
  return { saldo, anterior, filas, pendientes, redondeo, desde, periodoTxt,
    saldoAnteriorTxt: desde === "0000-00-00" ? "Saldo inicial" : `Saldo anterior al ${fe(desde)}` };
}
