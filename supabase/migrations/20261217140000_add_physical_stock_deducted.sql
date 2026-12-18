-- Eclipse Store: registra se o estoque físico já foi baixado para evitar desconto duplicado.
alter table public.order_items
  add column if not exists physical_stock_deducted boolean not null default false;
