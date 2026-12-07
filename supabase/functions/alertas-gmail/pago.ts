// Comprobantes de pago que llegan por correo (0050): Wompi (trae la referencia con el número del crédito) y PSE/ACH (trae el CUS).
// Solo extrae datos; el crédito, la alerta y la cuota los resuelve la base (tesoreria.fn_credito_pagos_enlazar).
import { n } from "./alerta.ts";
export type Pago = {
  emisor: "wompi" | "ach_pse"; resultado: "aprobada" | "rechazada" | "pendiente"; comercio: string | null; referencia: string | null;
  transaccion: string | null; cus: string | null; valor: number | null; fecha_hora: string | null;
};
export function emisorPago(remitente: string): Pago["emisor"] | null {
  const r = remitente.toLowerCase();
  if (r.includes("wompi.co")) return "wompi";
  if (r.includes("achcolombia.com.co")) return "ach_pse";
  return null;
}
const res = (s: string): Pago["resultado"] =>
  /aprobad|exitos/i.test(s) ? "aprobada" : /rechazad|fallid|declinad/i.test(s) ? "rechazada" : "pendiente";
// recibidoLocal: «YYYY-MM-DD HH:MM:SS» hora de Bogotá de llegada del correo (PSE no trae la hora del pago)
export function leerPago(emisor: Pago["emisor"], asunto: string, t: string, recibidoLocal: string): Pago | null {
  const g = (re: RegExp) => t.match(re)?.[1]?.trim() ?? null;
  if (emisor === "wompi") {
    const v = g(/COP\s*\$\s*([\d.,]+\d)/i);
    const f = t.match(/Fecha y Hora\s*\|?\s*(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}:\d{2})/i);
    return {
      emisor, resultado: res(asunto) !== "pendiente" ? res(asunto) : res(t.slice(0, 200)),   // manda el asunto
      comercio: asunto.match(/ en (.+?) - ref\./i)?.[1]?.trim() ?? g(/Comercio[\s|]*(.+?)[\s|]*Fecha y Hora/i),
      referencia: asunto.match(/ref\.\s*(.+)$/i)?.[1]?.trim() ?? g(/Referencia[\s|]*([\w.:\- ]+?\d)(?=[\s|]*(?:¿|Tienes|$))/i),
      transaccion: g(/Transacci[oó]n\s*#[\s|]*([\w-]+)/i), cus: null,
      valor: v ? n(v) : null, fecha_hora: f ? `${f[3]}-${f[2]}-${f[1]} ${f[4]}:00` : null,
    };
  }
  const v = g(/Valor:\s*\$\s*([\d.,]+\d)/i);
  return {
    emisor, resultado: res(asunto), comercio: g(/Empresa:[\s|]*(.+?)[\s|]*Descripci/i), referencia: null, transaccion: null,
    cus: asunto.match(/CUS\s*(\d+)/i)?.[1] ?? g(/CUS:\s*(\d+)/i), valor: v ? n(v) : null, fecha_hora: recibidoLocal,
  };
}
