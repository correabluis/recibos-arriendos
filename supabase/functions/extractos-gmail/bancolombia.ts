// Lectura de un extracto de Bancolombia (cuenta de ahorros o corriente) ya sin clave.
// Se rearman los renglones por posición (el orden del texto del PDF no es confiable entre páginas).
// Solo extrae datos; la validación de saldos y el empalme los hace la base (tesoreria.fn_cargar_extracto).
// v11 (regla de oro, fase 3c): rótulos y expresiones desde captura.extracto_formato (lector «bancolombia_cuenta»).
import type { Formatos } from "./formato.ts";
export type Mov = { fecha: string; descripcion: string; documento: string; valor: number; saldo: number };
export type Extracto = { desde: string; hasta: string; saldo_anterior: number; saldo_final: number; movimientos: Mov[] };
export type Linea = { x: number; y: number; text: string };
const n = (s: string) => Number(s.replace(/,/g, ""));
const B = "bancolombia_cuenta";

/** Renglones de una página a partir de las líneas con su posición (y = línea base). */
export function renglones(lineas: Linea[]): string[] {
  const filas: { y: number; items: Linea[] }[] = [];
  for (const l of [...lineas].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const f = filas.find((r) => Math.abs(r.y - l.y) <= 2.5);
    if (f) f.items.push(l); else filas.push({ y: l.y, items: [l] });
  }
  return filas.map((r) => r.items.sort((a, b) => a.x - b.x).map((i) => i.text.trim()).filter(Boolean).join("  "));
}

export function leerBancolombia(paginas: string[][], fm: Formatos): Extracto {
  const filas = paginas.flat();
  const plano = filas.join("\n");
  const d = plano.match(fm.re(B, "periodo"));
  if (!d) throw new Error("No se encontró el periodo DESDE/HASTA");
  const val = (clave: string) => {
    const rot = fm.txt(B, clave), m = plano.match(new RegExp(`${rot}${fm.txt(B, "valor_tras_rotulo")}(${fm.txt(B, "numero")})`));
    if (!m) throw new Error(`No se encontró «${rot}»`); return n(m[1]);
  };
  const saldo_anterior = val("saldo_anterior"), abonos = val("total_abonos"), cargos = val("total_cargos"), saldo_final = val("saldo_actual");
  if (Math.abs(saldo_anterior + abonos - cargos - saldo_final) > 0.01) throw new Error("El resumen del extracto no cuadra (anterior + abonos − cargos ≠ actual)");
  const re = fm.re(B, "movimiento"), filaFecha = fm.re(B, "fila_fecha");
  const movimientos: Mov[] = [];
  for (const f of filas) {
    const m = f.match(re);
    if (!m) { if (filaFecha.test(f)) throw new Error(`Renglón ilegible: «${f.slice(0, 80)}»`); continue; }
    const mes = Number(m[2]), anio = mes > Number(d[5]) ? Number(d[4]) - 1 : Number(d[4]);
    movimientos.push({ fecha: `${anio}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}`, descripcion: m[3], documento: m[4] ?? "", valor: n(m[5]), saldo: n(m[6]) });
  }
  return { desde: `${d[1]}-${d[2]}-${d[3]}`, hasta: `${d[4]}-${d[5]}-${d[6]}`, saldo_anterior, saldo_final, movimientos };
}
