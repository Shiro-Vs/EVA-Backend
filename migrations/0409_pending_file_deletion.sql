-- 0409_pending_file_deletion.sql
-- Archivos de cuentas eliminadas que faltan borrar del almacenamiento. Una migración aplicada es inmutable.
-- Se anotan en la misma transacción que borra los datos y se eliminan después de confirmarla: si la transacción falla, no se pierde
-- ningún archivo; si falla el almacenamiento, el trabajo diario lo vuelve a intentar.

create table pending_file_deletion (
  file_key    text primary key,
  created_at  timestamptz not null default now()
);
