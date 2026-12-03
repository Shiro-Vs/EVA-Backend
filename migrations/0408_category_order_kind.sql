-- Orden personalizado y tipo (gasto/ingreso/ambos) para categorías.

alter table category
  add column if not exists sort_order integer not null default 0;

alter table category
  add column if not exists kind text not null default 'both'
  check (kind in ('expense', 'income', 'both'));

create index if not exists idx_category_order
  on category (owner_id, parent_id, sort_order, lower(name));
