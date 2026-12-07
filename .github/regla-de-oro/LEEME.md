# Control de la regla de oro en GitHub

Los datos que varían (sociedades, terceros, cuentas, inmuebles, cédulas, teléfonos, correos, URL, fechas, municipios, textos) van en la base de datos, nunca escritos en el código.

- **Qué revisa:** cada PR y cada cambio en `main` pasa por `revisar.mjs` sobre las edge functions (`supabase/functions`) y las páginas del app (`*.html`, `sw.js`).
- **Reglas:** `reglas.json`. Si se crea una sociedad nueva, agregue su código en la regla «sociedad».
- **Excepciones:** `excepciones.json`. Use «permitido» para lo correcto (por ejemplo la dirección de una API) y «pendiente» para lo conocido, con la fase de la auditoría que lo corrige. Al corregir un pendiente, quítelo.
- **Si el control falla:** pase el dato a una tabla o parámetro de la base, o regístrelo como excepción con su motivo.
- **Probar en local:** `node .github/regla-de-oro/revisar.mjs` (con `--todo` muestra también lo que tiene excepción).
- La base tiene su propio control nocturno: `calidad.fn_revisar_codigo()` con reglas en `calidad.codigo_regla` (SQL 0058).
