-- 0406_receivables.sql
-- Cuentas por cobrar independientes de préstamos (ej. trabajo hecho hoy que pagan la próxima semana).
-- No mueven dinero al crearse; al cobrarse registran un ingreso real en la cuenta elegida.

create table receivable (
  id                uuid primary key default gen_random_uuid(),
  owner_id          uuid          not null references user_profile(id),
  contact_id        uuid,
  counterparty_name text          not null,
  concept           text          not null,
  amount            numeric(14,2) not null check (amount > 0),
  category_id       uuid,
  earned_on         date          not null,
  due_date          date,
  note              text,
  status            text          not null default 'open' check (status in ('open','paid','cancelled')),
  cancel_reason     text,
  version           int           not null default 1,
  created_at        timestamptz   not null default now(),
  updated_at        timestamptz   not null default now(),
  unique (owner_id, id),
  foreign key (owner_id, contact_id)  references contact  (owner_id, id),
  foreign key (owner_id, category_id) references category (owner_id, id)
);
create index receivable_owner_status_idx on receivable (owner_id, status, due_date);
create index receivable_contact_idx      on receivable (owner_id, contact_id);
create trigger receivable_touch before update on receivable for each row execute function touch_row();

create table receivable_payment (
  id             uuid primary key default gen_random_uuid(),
  owner_id       uuid          not null references user_profile(id),
  receivable_id  uuid          not null,
  operation_id   uuid          not null unique,
  amount         numeric(14,2) not null check (amount > 0),
  paid_on        date          not null,
  note           text,
  status         text          not null default 'active' check (status in ('active','reversed')),
  created_at     timestamptz   not null default now(),
  unique (owner_id, id),
  foreign key (owner_id, receivable_id) references receivable          (owner_id, id),
  foreign key (owner_id, operation_id)  references financial_operation (owner_id, id)
);
create index receivable_payment_rec_idx on receivable_payment (owner_id, receivable_id) where status = 'active';
