-- =====================================================================
-- ECLIPSE STORE — ajustes de banco PROPOSTOS pela auditoria de segurança.
-- >>> NADA DISTO FOI EXECUTADO. Só rode depois de autorizar. <<<
-- Todos são seguros (não apagam dados). Rode no SQL Editor do Supabase.
-- =====================================================================

-- 1) Limita o tamanho do nome do perfil (hoje um cliente poderia gravar um texto gigante).
--    "not valid" não mexe em linhas antigas; só vale para novas gravações.
alter table public.profiles
  add constraint profiles_name_len check (name is null or char_length(name) <= 80) not valid;

-- 2) Higiene: a função de gatilho não precisa ser executável por visitantes.
--    (Gatilhos continuam funcionando normalmente.)
revoke execute on function public.protect_profile_role() from public, anon, authenticated;
