-- =====================================================================
-- ECLIPSE STORE — conta Roblox no pedido (entrega de Gamepass)
-- >>> AINDA NÃO EXECUTADO. Rode ANTES de publicar o site novo. <<<
-- Só adiciona 3 colunas vazias à tabela de pedidos; não apaga nem altera dados.
-- =====================================================================
alter table public.orders
  add column if not exists roblox_user_id text,
  add column if not exists roblox_username text,
  add column if not exists roblox_display_name text;

-- Formato: só aceita o que o Roblox realmente usa (números no ID; letras, números e _ no usuário).
alter table public.orders
  add constraint orders_roblox_id_fmt check (roblox_user_id is null or roblox_user_id ~ '^[0-9]{1,20}$') not valid;
alter table public.orders
  add constraint orders_roblox_name_fmt check (roblox_username is null or roblox_username ~ '^[A-Za-z0-9_]{3,20}$') not valid;
