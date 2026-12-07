// Control de la regla de oro para el código del repositorio (edge functions y app).
// Lee las reglas y las excepciones de archivos JSON (no del código) y busca datos escritos a mano.
// Sale con error si encuentra algo que no está en excepciones.json. Uso: node .github/regla-de-oro/revisar.mjs [--todo]
import { readFileSync, readdirSync, statSync, appendFileSync } from "node:fs";
import { join, relative } from "node:path";

const dir = new URL(".", import.meta.url).pathname;
const raiz = join(dir, "..", "..");
const cfg = JSON.parse(readFileSync(join(dir, "reglas.json"), "utf8"));
const exc = JSON.parse(readFileSync(join(dir, "excepciones.json"), "utf8")).excepciones;
const todo = process.argv.includes("--todo");

const aRegex = (g) => new RegExp("^" + g.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "(?:.*/)?").replace(/\*/g, "[^/]*") + "$");
const globs = cfg.archivos.map(aRegex);
const lista = (d) => readdirSync(d).flatMap((n) => {
  if (n === ".git" || n === "node_modules") return [];
  const p = join(d, n);
  return statSync(p).isDirectory() ? lista(p) : [p];
});
const archivos = lista(raiz).map((p) => relative(raiz, p)).filter((r) => globs.some((g) => g.test(r))).sort();

const cubre = (h) => exc.find((e) => e.regla === h.regla
  && (!e.archivo || e.archivo === h.archivo)
  && (e.fragmento === undefined || e.fragmento === h.fragmento)
  && (e.prefijo === undefined || h.fragmento.startsWith(e.prefijo)));

const hall = [];
for (const archivo of archivos) {
  const lineas = readFileSync(join(raiz, archivo), "utf8").split("\n");
  for (const r of cfg.reglas) {
    const re = new RegExp(r.patron, "g");
    lineas.forEach((l, i) => {
      for (const m of l.matchAll(re)) hall.push({ archivo, linea: i + 1, regla: r.codigo, severidad: r.severidad, descripcion: r.descripcion, fragmento: m[1], ocultar: !!r.ocultar });
    });
  }
}

const ver = (h) => (h.ocultar ? h.fragmento.slice(0, 3) + "…" : h.fragmento);
const nuevos = hall.filter((h) => !cubre(h));
const conocidos = hall.length - nuevos.length;
for (const h of todo ? hall : nuevos) {
  const e = cubre(h);
  const nivel = e ? "notice" : h.severidad === "baja" ? "warning" : "error";
  const txt = `${h.descripcion}: ${ver(h)}${e ? ` (${e.tipo}: ${e.motivo})` : ""}`;
  if (process.env.GITHUB_ACTIONS) console.log(`::${nivel} file=${h.archivo},line=${h.linea},title=Regla de oro · ${h.regla}::${txt}`);
  else console.log(`${h.archivo}:${h.linea}  [${h.regla}] ${txt}`);
}
const resumen = `Regla de oro: ${archivos.length} archivos revisados, ${hall.length} hallazgos, ${conocidos} con excepción, ${nuevos.length} nuevos.`;
console.log(resumen);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${resumen}\n` + (nuevos.length ? "\nPase los datos a la base (tablas o parámetros) o, si son correctos, regístrelos en `.github/regla-de-oro/excepciones.json` con su motivo.\n" : ""));
process.exit(nuevos.length ? 1 : 0);
