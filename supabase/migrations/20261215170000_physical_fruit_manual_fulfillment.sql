-- Eclipse Store: estoque unitário e entrega manual de frutas físicas.
-- Aplicar somente no projeto TEST. O estoque inicial permanece zerado.
alter table public.products
  add column if not exists stock_reserved integer not null default 0;

-- Registra se a unidade física já foi baixada do estoque no pagamento.
alter table public.order_items
  add column if not exists physical_stock_deducted boolean not null default false;
alter table public.products
  drop constraint if exists products_stock_reserved_nonnegative;
alter table public.products
  add constraint products_stock_reserved_nonnegative check (stock_reserved >= 0);

CREATE OR REPLACE FUNCTION public.cancel_order(p_order_id text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare r record; x record;
begin
  update public.orders
    set status='cancelled',
        coupon_reversed = case when coupon_id is not null then true else coupon_reversed end
    where id::text=p_order_id and status='pending'
    returning id,coupon_id into r;
  if found then
    if r.coupon_id is not null then
      update public.coupons set uses_count=greatest(0,uses_count-1) where id=r.coupon_id;
    end if;
    insert into public.loyalty_transactions(user_id,order_id,entry_type,points,description)
      select t.user_id,t.order_id,'redeem_release',-t.points,'Devolução de pontos: pedido cancelado'
      from public.loyalty_transactions t
      where t.order_id=r.id and t.entry_type='redeem'
        and not exists(select 1 from public.loyalty_transactions z where z.order_id=r.id and z.entry_type='redeem_release')
      on conflict (order_id,entry_type) where order_id is not null do nothing;

    for x in
      select oi.product_id, sum(oi.quantity)::integer as qty
      from public.order_items oi
      join public.products p on p.id=oi.product_id
      where oi.order_id=r.id and p.section='Frutas Físicas'
      group by oi.product_id
    loop
      update public.products
        set stock_reserved=greatest(0,stock_reserved-x.qty)
        where id=x.product_id;
    end loop;
  end if;
  update public.product_stock set status='available',order_id=null,reserved_until=null
    where order_id=p_order_id and status='reserved';
end $function$;

CREATE OR REPLACE FUNCTION public.create_order(p_user uuid, p_email text, p_product_ids text[], p_minutes integer DEFAULT 30)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_order public.orders.id%type;
  v_pid public.products.id%type;
  v_price numeric(10,2);
  v_name text;
  v_section text;
  v_stock integer;
  v_reserved integer;
  v_total numeric(10,2) := 0;
  v_sid uuid;
  k text;
  v_open int;
begin
  if p_user is null then raise exception 'AUTH_REQUIRED'; end if;
  if p_product_ids is null or array_length(p_product_ids,1) is null then raise exception 'EMPTY_CART'; end if;
  if array_length(p_product_ids,1) > 20 then raise exception 'CART_TOO_BIG'; end if;

  perform public.release_expired();
  perform pg_advisory_xact_lock(hashtext(p_user::text));

  select count(*) into v_open from public.orders where user_id = p_user and status = 'pending';
  if v_open >= 3 then raise exception 'TOO_MANY_PENDING'; end if;

  insert into public.orders (user_id, email, status, total, expires_at)
  values (p_user, p_email, 'pending', 0, now() + make_interval(mins => p_minutes))
  returning id into v_order;

  foreach k in array p_product_ids loop
    v_pid := null; v_sid := null; v_section := null;
    select p.id, p.price, p.name, p.section, p.stock, p.stock_reserved
      into v_pid, v_price, v_name, v_section, v_stock, v_reserved
      from public.products p
      where p.id::text = k and p.active is true
      for update;
    if v_pid is null or v_price is null then raise exception 'INVALID_PRODUCT:%', k; end if;

    if v_section = 'Frutas Físicas' then
      if coalesce(v_stock,0) - coalesce(v_reserved,0) < 1 then
        raise exception 'OUT_OF_STOCK:%', v_name;
      end if;
      update public.products set stock_reserved = stock_reserved + 1 where id = v_pid;
    else
      select s.id into v_sid from public.product_stock s
       where s.product_id = v_pid and s.status = 'available'
       order by s.created_at limit 1 for update skip locked;
      if v_sid is null then raise exception 'OUT_OF_STOCK:%', v_name; end if;
      update public.product_stock
        set status='reserved', order_id=v_order::text,
            reserved_until = now() + make_interval(mins => p_minutes)
        where id = v_sid;
    end if;

    insert into public.order_items (order_id, product_id, product_name, unit_price, quantity)
      values (v_order, v_pid, v_name, v_price, 1);
    v_total := v_total + v_price;
  end loop;

  update public.orders set total = v_total where id = v_order;
  return jsonb_build_object('order_id', v_order::text, 'total', v_total);
end $function$;

CREATE OR REPLACE FUNCTION public.fulfill_order(p_order_id text, p_payment_id text, p_paid numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  o public.orders%rowtype;
  r record;
  v_sid uuid;
  v_missing int := 0;
  v_points int;
  v_reserved int;
begin
  select * into o from public.orders where id::text=p_order_id for update;
  if not found then return jsonb_build_object('result','order_not_found'); end if;
  if o.status in ('paid','paid_review') then
    return jsonb_build_object('result','already','status',o.status);
  end if;
  if o.status in ('expired','cancelled') then
    update public.orders set status='paid_review',mp_payment_id=p_payment_id,paid_at=now(),
      note='Pagamento aprovado após expiração/cancelamento; revisar manualmente'
      where id=o.id;
    return jsonb_build_object('result','late_payment_review');
  end if;
  if p_paid < o.total then
    update public.orders set status='paid_review',mp_payment_id=p_payment_id,paid_at=now(),
      note='Valor pago menor que o total do pedido' where id=o.id;
    return jsonb_build_object('result','amount_mismatch');
  end if;

  -- Frutas físicas: consome a unidade reservada, mas deixa a entrega para a equipe.
  for r in
    select oi.product_id, sum(oi.quantity)::integer as qty
    from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and p.section='Frutas Físicas'
    group by oi.product_id
  loop
    select stock_reserved into v_reserved from public.products where id=r.product_id for update;
    if coalesce(v_reserved,0) < r.qty then
      v_missing := v_missing + r.qty;
      update public.order_items
        set delivery_status='pending', physical_stock_deducted=false
        where order_id=o.id and product_id=r.product_id;
    else
      update public.products
        set stock=greatest(0,stock-r.qty),
            stock_reserved=greatest(0,stock_reserved-r.qty)
        where id=r.product_id;
      update public.order_items
        set delivery_status='pending', physical_stock_deducted=true
        where order_id=o.id and product_id=r.product_id;
    end if;
  end loop;

  -- Produtos digitais continuam com a entrega automática já existente.
  update public.product_stock set status='sold',sold_at=now(),reserved_until=null
    where order_id=p_order_id and status='reserved';

  for r in
    select oi.product_id,
      greatest(oi.quantity,1) -
      (select count(*) from public.product_stock s
        where s.order_id=p_order_id and s.status='sold' and s.product_id=oi.product_id) as falta
    from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and coalesce(p.section,'') <> 'Frutas Físicas'
  loop
    if r.falta>0 then
      v_sid:=null;
      select s.id into v_sid from public.product_stock s
        where s.product_id=r.product_id and s.status='available'
        order by s.created_at limit 1 for update skip locked;
      if v_sid is null then
        v_missing:=v_missing+1;
      else
        update public.product_stock set status='sold',sold_at=now(),
          order_id=p_order_id,reserved_until=null where id=v_sid;
      end if;
    end if;
  end loop;

  update public.order_items oi
    set delivery_status='delivered', delivered_at=now()
    from public.products p
    where oi.order_id=o.id and oi.product_id=p.id
      and coalesce(p.section,'') <> 'Frutas Físicas'
      and not exists (
        select 1 from public.product_stock s
        where s.order_id=p_order_id and s.product_id=oi.product_id and s.status='sold'
        having count(*) < greatest(oi.quantity,1)
      );

  update public.orders set
    status=case when v_missing=0 then 'paid' else 'paid_review' end,
    mp_payment_id=p_payment_id,paid_at=now(),
    delivered_at=case
      when v_missing=0 and not exists (
        select 1 from public.order_items oi
        join public.products p on p.id=oi.product_id
        where oi.order_id=o.id and p.section='Frutas Físicas'
      ) then now()
      else null end,
    note=case when v_missing=0 then null else 'Pagamento confirmado; pedido precisa de conferência de estoque' end
    where id=o.id;

  v_points:=greatest(0,floor(least(p_paid,o.total))::integer);
  if v_points>0 then
    insert into public.loyalty_transactions(user_id,order_id,entry_type,points,description)
    values(o.user_id,o.id,'earn',v_points,'Pontos da compra '||left(o.id::text,8))
    on conflict (order_id,entry_type) where order_id is not null do nothing;
  end if;
  return jsonb_build_object('result',case when v_missing=0 then 'paid' else 'paid_review' end,
    'points_earned',greatest(0,floor(least(p_paid,o.total))::integer));
end $function$;

CREATE OR REPLACE FUNCTION public.mark_physical_delivery(p_order_id text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare o public.orders%rowtype; r record; v_count integer;
begin
  select * into o from public.orders where id::text=p_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  -- Só permite entrega manual após confirmação integral do pagamento.
  -- paid_review é aceito exclusivamente quando a revisão foi causada por estoque.
  if o.status <> 'paid'
     and not (o.status = 'paid_review'
       and o.note = 'Pagamento confirmado; pedido precisa de conferência de estoque') then
    raise exception 'ORDER_NOT_READY';
  end if;
  if not exists (
    select 1 from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and p.section='Frutas Físicas'
      and oi.delivery_status='pending'
  ) then raise exception 'NO_PHYSICAL_DELIVERY_PENDING'; end if;
  if exists (
    select 1 from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and oi.delivery_status is distinct from 'delivered'
      and p.section is distinct from 'Frutas Físicas'
  ) then raise exception 'NON_PHYSICAL_ITEM_PENDING'; end if;

  -- Se a reserva física não existia quando o pagamento foi confirmado,
  -- só baixa o estoque agora se houver unidades realmente disponíveis.
  if exists (
    select 1 from public.order_items
    where order_id=o.id and delivery_status='pending'
      and physical_stock_deducted=false
  ) then
    for r in
      select oi.product_id, sum(oi.quantity)::integer as qty
      from public.order_items oi
      where oi.order_id=o.id and oi.delivery_status='pending'
        and oi.physical_stock_deducted=false
      group by oi.product_id
      order by oi.product_id
    loop
      update public.products
        set stock=stock-r.qty
        where id=r.product_id and section='Frutas Físicas'
          and stock-stock_reserved >= r.qty;
      if not found then raise exception 'PHYSICAL_STOCK_UNAVAILABLE'; end if;
      update public.order_items
        set physical_stock_deducted=true
        where order_id=o.id and product_id=r.product_id
          and delivery_status='pending';
    end loop;
  end if;

  update public.order_items oi
    set delivery_status='delivered', delivered_at=now()
    from public.products p
    where oi.order_id=o.id and oi.product_id=p.id
      and p.section='Frutas Físicas' and oi.delivery_status='pending';

  select count(*) into v_count from public.order_items
    where order_id=o.id and delivery_status is distinct from 'delivered';
  if v_count=0 then
    update public.orders
      set delivered_at=now(),
          status=case
            when status='paid_review'
              and note='Pagamento confirmado; pedido precisa de conferência de estoque'
            then 'paid'
            else status
          end,
          note=case
            when status='paid_review'
              and note='Pagamento confirmado; pedido precisa de conferência de estoque'
            then null
            else note
          end
      where id=o.id;
  end if;
  return jsonb_build_object('result','delivered','items_delivered',(
    select count(*) from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and p.section='Frutas Físicas'
      and oi.delivery_status='delivered'
  ));
end $function$;

CREATE OR REPLACE FUNCTION public.release_expired()
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare r record; x record;
begin
  for r in
    update public.orders
    set status='expired',
        coupon_reversed = case when coupon_id is not null then true else coupon_reversed end
    where status='pending' and expires_at is not null and expires_at < now()
    returning id,coupon_id
  loop
    if r.coupon_id is not null then
      update public.coupons set uses_count=greatest(0,uses_count-1) where id=r.coupon_id;
    end if;
    insert into public.loyalty_transactions(user_id,order_id,entry_type,points,description)
      select t.user_id,t.order_id,'redeem_release',-t.points,'Devolução de pontos: pedido expirado'
      from public.loyalty_transactions t
      where t.order_id=r.id and t.entry_type='redeem'
        and not exists(select 1 from public.loyalty_transactions z where z.order_id=r.id and z.entry_type='redeem_release')
      on conflict (order_id,entry_type) where order_id is not null do nothing;

    for x in
      select oi.product_id, sum(oi.quantity)::integer as qty
      from public.order_items oi
      join public.products p on p.id=oi.product_id
      where oi.order_id=r.id and p.section='Frutas Físicas'
      group by oi.product_id
    loop
      update public.products
        set stock_reserved=greatest(0,stock_reserved-x.qty)
        where id=x.product_id;
    end loop;
  end loop;
  update public.product_stock set status='available',order_id=null,reserved_until=null
    where status='reserved' and reserved_until < now();
end $function$;

CREATE OR REPLACE FUNCTION public.set_physical_stock(p_product_id uuid, p_quantity integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare p public.products%rowtype;
begin
  if p_quantity is null or p_quantity < 0 or p_quantity > 100000 then
    raise exception 'INVALID_PHYSICAL_STOCK';
  end if;
  select * into p from public.products where id=p_product_id for update;
  if not found or p.section <> 'Frutas Físicas' then
    raise exception 'NOT_A_PHYSICAL_PRODUCT';
  end if;
  if p_quantity < p.stock_reserved then
    raise exception 'BELOW_RESERVED_STOCK';
  end if;
  update public.products set stock=p_quantity where id=p_product_id;
  return jsonb_build_object(
    'stock',p_quantity,
    'reserved',p.stock_reserved,
    'available',p_quantity-p.stock_reserved
  );
end
$function$;

CREATE OR REPLACE FUNCTION public.stock_counts()
 RETURNS TABLE(product_id text, n bigint)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  perform public.release_expired();
  return query
    select s.product_id::text, count(*)::bigint
    from public.product_stock s
    join public.products p on p.id=s.product_id
    where s.status='available' and p.section is distinct from 'Frutas Físicas'
    group by s.product_id
    union all
    select p.id::text, greatest(0,p.stock-p.stock_reserved)::bigint
    from public.products p
    where p.section='Frutas Físicas' and p.active=true
      and greatest(0,p.stock-p.stock_reserved)>0;
end $function$;

revoke all on function public.mark_physical_delivery(text) from public, anon, authenticated;
grant execute on function public.mark_physical_delivery(text) to service_role;
revoke all on function public.set_physical_stock(uuid,integer) from public, anon, authenticated;
grant execute on function public.set_physical_stock(uuid,integer) to service_role;

-- Todas estas rotinas alteram pedidos/estoque ou executam operações privilegiadas.
-- Devem ser chamadas somente pelo backend autenticado com a chave service_role.
revoke all on function public.stock_counts() from public, anon, authenticated;
grant execute on function public.stock_counts() to service_role;
revoke all on function public.create_order(uuid,text,text[],integer) from public, anon, authenticated;
grant execute on function public.create_order(uuid,text,text[],integer) to service_role;
revoke all on function public.cancel_order(text) from public, anon, authenticated;
grant execute on function public.cancel_order(text) to service_role;
revoke all on function public.fulfill_order(text,text,numeric) from public, anon, authenticated;
grant execute on function public.fulfill_order(text,text,numeric) to service_role;
revoke all on function public.release_expired() from public, anon, authenticated;
grant execute on function public.release_expired() to service_role;
