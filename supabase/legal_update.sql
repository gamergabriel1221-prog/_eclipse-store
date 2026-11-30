-- =====================================================================
-- ECLIPSE STORE — legal_update.sql (rode UMA vez no SQL Editor do Supabase,
-- depois do schema.sql). Idempotente: pode rodar de novo sem problema.
-- Cria a tabela de AVALIAÇÕES VERIFICADAS (só quem comprou avalia).
-- =====================================================================
create table if not exists public.reviews (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  order_id text not null unique,                 -- 1 avaliação por pedido pago
  author text not null,                          -- só o primeiro nome
  rating int not null check (rating between 1 and 5),
  body text not null check (char_length(body) between 5 and 600),
  approved boolean not null default true,
  created_at timestamptz not null default now()
);

alter table public.reviews enable row level security;
do $$ declare r record; begin
  for r in select policyname from pg_policies where schemaname='public' and tablename='reviews'
  loop execute format('drop policy %I on public.reviews', r.policyname); end loop;
end $$;

-- Qualquer visitante lê as avaliações aprovadas (sem user_id nem order_id)
create policy reviews_public_read on public.reviews for select to anon, authenticated using (approved is true);
revoke all on public.reviews from anon, authenticated;
grant select (id, author, rating, body, created_at) on public.reviews to anon, authenticated;
-- Inserir/apagar: só o servidor (service_role), depois de conferir a compra paga.
