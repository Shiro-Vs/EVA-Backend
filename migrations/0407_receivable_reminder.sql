-- Recordatorio opcional antes de la fecha de cobro de una cuenta por cobrar.

alter table receivable
  add column if not exists remind_days_before integer null
  check (remind_days_before between 0 and 30);
