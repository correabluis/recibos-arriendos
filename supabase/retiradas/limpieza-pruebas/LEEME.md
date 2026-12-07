# limpieza-pruebas (retirada 2026-12-07)

Edge function de uso único (2026-12-05): devolvió al almacenamiento la copia original del PDF de
CE-ITA-0074 (comprobante id 10718) tomada de Drive, después de que un intento de regenerarlo la
sobrescribiera. Escribía solo si la huella SHA-256 coincidía con la registrada.

Retirada en la fase 0 de la auditoría de la regla de oro (hallazgo H-13), aprobada por Luis el 2026-12-07:
en producción sigue publicada hasta que Luis la borre en el panel de Supabase (Edge Functions > limpieza-pruebas > Delete). Es inofensiva: solo escribe si la huella coincide.
