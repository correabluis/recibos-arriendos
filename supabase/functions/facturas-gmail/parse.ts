// Lectura de la factura electrónica DIAN (UBL 2.1) que viene en el XML AttachedDocument del .zip.
// Solo extrae datos; la clasificación vive en la base (privado.fn_procesar_factura_entrante).
export type Factura = {
  tipo_doc: string; numero: string | null; cufe: string | null; fecha: string | null; vence: string | null;
  emisor_nit: string | null; emisor_nombre: string | null; adquirente_nit: string | null;
  base: number | null; iva: number; inc: number; total: number | null; referencia: string | null;
  lineas: string[]; notas: string; items: Item[];
};
// Cada renglón de la factura (2026-12-03): se guarda tal cual para clasificar cada ítem en su capítulo.
export type Item = { descripcion: string; cantidad: number | null; base: number; impuesto: "iva" | "inc" | null; tarifa: number | null; base_impuesto: number | null; valor_impuesto: number };
const ent = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
const tag = (x: string, t: string) => { const m = x.match(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`)); return m ? ent(m[1]).trim() : null; };
const tags = (x: string, t: string) => [...x.matchAll(new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)</${t}>`, "g"))].map((m) => ent(m[1]).trim());
const bloque = (x: string, t: string) => { const m = x.match(new RegExp(`<${t}(?:\\s[^>]*)?>[\\s\\S]*?</${t}>`)); return m ? m[0] : ""; };
const num = (s: string | null) => (s == null || s === "" ? null : Math.round(Number(s)));
const dec = (s: string | null) => (s == null || s === "" ? null : Number(s));
const dig = (s: string | null) => (s ? s.replace(/\D/g, "") : null);

// Quita prefijos de espacio de nombres para no depender de «cbc:», «cac:» o del prefijo que use cada proveedor.
function sinPrefijos(x: string) { return x.replace(/<(\/?)[A-Za-z0-9_-]+:/g, "<$1"); }

export function leerFactura(xmlCrudo: string): Factura | null {
  let x = sinPrefijos(xmlCrudo);
  // AttachedDocument: la factura va dentro de Attachment/ExternalReference/Description (CDATA o escapada)
  if (/<AttachedDocument[\s>]/.test(x)) {
    // Si viene en CDATA, se toma el bloque completo (el Description «perezoso» se cortaría en el primer Description interno)
    const cdata = [...xmlCrudo.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)].map((m) => m[1]).find((d) => /<(\w+:)?(Invoice|CreditNote|DebitNote)[\s>]/.test(d));
    const desc = cdata ?? tags(x, "Description").find((d) => /<(\w+:)?(Invoice|CreditNote|DebitNote)[\s>]/.test(d));
    if (!desc) return null;
    x = sinPrefijos(desc);
  }
  const raiz = x.match(/<(Invoice|CreditNote|DebitNote)[\s>]/)?.[1];
  if (!raiz) return null;
  x = x.replace(/<UBLExtensions[\s\S]*?<\/UBLExtensions>/, "");
  const lineasTag = raiz === "Invoice" ? "InvoiceLine" : raiz === "CreditNote" ? "CreditNoteLine" : "DebitNoteLine";
  const sinLineas = x.replace(new RegExp(`<${lineasTag}[\\s>][\\s\\S]*?</${lineasTag}>`, "g"), "");
  const tipoCod = tag(sinLineas, "InvoiceTypeCode");
  const tipo_doc = raiz === "CreditNote" ? "91" : raiz === "DebitNote" ? "92" : (tipoCod === "05" ? "05" : tipoCod || "01");
  const prov = bloque(sinLineas, "AccountingSupplierParty"), cli = bloque(sinLineas, "AccountingCustomerParty");
  const nitDe = (b: string) => dig(tag(bloque(b, "PartyTaxScheme"), "CompanyID") ?? tag(b, "CompanyID") ?? tag(b, "ID"));
  const nombreDe = (b: string) => tag(bloque(b, "PartyTaxScheme"), "RegistrationName") ?? tag(b, "RegistrationName") ?? tag(bloque(b, "PartyName"), "Name");
  let iva = 0, inc = 0;
  for (const tt of sinLineas.match(/<TaxTotal[\s>][\s\S]*?<\/TaxTotal>/g) ?? []) {
    for (const st of tt.match(/<TaxSubtotal[\s>][\s\S]*?<\/TaxSubtotal>/g) ?? []) {
      const id = tag(bloque(st, "TaxScheme"), "ID"), v = num(tag(st, "TaxAmount")) ?? 0;
      if (id === "01") iva += v; else if (id === "04") inc += v;
    }
  }
  const lmt = bloque(sinLineas, "LegalMonetaryTotal") || bloque(sinLineas, "RequestedMonetaryTotal");
  const lineas = (x.match(new RegExp(`<${lineasTag}[\\s>][\\s\\S]*?</${lineasTag}>`, "g")) ?? [])
    .map((l) => tag(bloque(l, "Item"), "Description") ?? "").filter((d, i, a) => d && a.indexOf(d) === i).slice(0, 8);
  const items: Item[] = (x.match(new RegExp(`<${lineasTag}[\\s>][\\s\\S]*?</${lineasTag}>`, "g")) ?? []).map((l) => {
    let impuesto: Item["impuesto"] = null, tarifa: number | null = null, bi: number | null = null, vi = 0;
    for (const st of l.match(/<TaxSubtotal[\s>][\s\S]*?<\/TaxSubtotal>/g) ?? []) {
      const id = tag(bloque(st, "TaxScheme"), "ID"), v = num(tag(st, "TaxAmount")) ?? 0;
      if ((id === "01" || id === "04") && v > 0) { impuesto = id === "01" ? "iva" : "inc"; tarifa = dec(tag(st, "Percent")); bi = num(tag(st, "TaxableAmount")); vi += v; }
    }
    return { descripcion: (tag(bloque(l, "Item"), "Description") ?? "").slice(0, 300), cantidad: dec(tag(l, "InvoicedQuantity") ?? tag(l, "CreditedQuantity") ?? tag(l, "DebitedQuantity")),
             base: num(tag(l, "LineExtensionAmount")) ?? 0, impuesto, tarifa, base_impuesto: bi, valor_impuesto: vi };
  }).filter((i) => i.descripcion || i.base);
  return {
    tipo_doc, numero: tag(sinLineas, "ID"), cufe: tag(sinLineas, "UUID"), fecha: tag(sinLineas, "IssueDate"),
    vence: tag(sinLineas, "DueDate") ?? tag(bloque(sinLineas, "PaymentMeans"), "PaymentDueDate"),
    emisor_nit: nitDe(prov), emisor_nombre: nombreDe(prov), adquirente_nit: nitDe(cli),
    base: num(tag(lmt, "LineExtensionAmount")), iva, inc, total: num(tag(lmt, "PayableAmount")),
    referencia: tag(bloque(sinLineas, "BillingReference"), "ID"),
    lineas, notas: tags(sinLineas, "Note").join(" | "), items,
  };
}

// Frase de autorretenedor en renta (no cuenta si solo habla de IVA)
export function autorretenedor(texto: string): string | null {
  const t = texto.replace(/\s+/g, " ");
  for (const m of t.matchAll(/[^.|]*auto\s?-?r{1,2}ete?nedor[^.|]*|[^.|]*auto\s?-?r{1,2}etenci[oó]n[^.|]*/gi)) {
    const f = m[0].trim();
    if (/iva/i.test(f) && !/renta|fuente|ica/i.test(f)) continue;
    if (/\bica\b/i.test(f) && !/renta|fuente/i.test(f)) continue;
    return f.slice(0, 200);
  }
  return null;
}
