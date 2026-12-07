// Formatos de los extractos (regla de oro, fase 3c, SQL 0061): rótulos, expresiones y meses viven en la base
// (captura.extracto_formato y captura.mes_nombre). Si un banco cambia el extracto, se corrige el renglón, sin publicar código.
// La forma de recorrer el PDF (renglones por posición, columnas) sí es código: es lógica de lectura, no un dato.
// deno-lint-ignore no-explicit-any
type Sql = any;
export type Formatos = {
  /** Texto guardado (rótulo o expresión) del lector y la clave. Falla si no existe: nunca se lee con un formato vacío. */
  txt: (lector: string, clave: string) => string;
  /** Expresión regular del lector y la clave, con las banderas que usa el lector. */
  re: (lector: string, clave: string, banderas?: string) => RegExp;
  /** Número del mes por su abreviatura de 3 letras en minúscula (ene, jan, set…). */
  mes: Record<string, number>;
};
export async function cargarFormatos(sql: Sql, lectores: string[]): Promise<Formatos> {
  const filas = await sql`select lector, clave, patron from captura.extracto_formato where lector = any(${lectores})`;
  const m = new Map<string, string>(filas.map((r: { lector: string; clave: string; patron: string }) => [`${r.lector}.${r.clave}`, r.patron]));
  const txt = (lector: string, clave: string) => {
    const v = m.get(`${lector}.${clave}`);
    if (v == null) throw new Error(`Falta el formato «${clave}» del extracto «${lector}» en captura.extracto_formato`);
    return v;
  };
  const mes = Object.fromEntries((await sql`select abreviatura, mes from captura.mes_nombre`).map((r: { abreviatura: string; mes: number }) => [r.abreviatura, Number(r.mes)]));
  if (!Object.keys(mes).length) throw new Error("No hay meses en captura.mes_nombre");
  return { txt, re: (lector, clave, banderas = "") => new RegExp(txt(lector, clave), banderas), mes };
}
