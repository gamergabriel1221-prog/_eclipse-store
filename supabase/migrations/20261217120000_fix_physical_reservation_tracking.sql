-- Eclipse Store: rastreamento explícito das reservas de frutas físicas.
-- Migração aditiva: não altera dados de produção. Validar primeiro no ambiente de teste.
alter table public.order_items
  add column if not exists physical_stock_reserved boolean not null default false;

-- Backfill conservador para pedidos pendentes criados antes desta coluna.
-- Só associa reservas quando o total reservado no produto coincide exatamente
-- com a soma de todas as unidades físicas de pedidos ainda pendentes.
-- Se houver divergência, não adivinha quais pedidos possuem reserva: esses casos
-- ficam para reconciliação administrativa antes de qualquer baixa de estoque.
with pending_physical as (
  select oi.product_id, sum(oi.quantity)::bigint as pending_qty
  from public.order_items oi
  join public.orders o on o.id = oi.order_id
  join public.products p on p.id = oi.product_id
  where o.status = 'pending'
    and p.section = 'Frutas Físicas'
  group by oi.product_id
), exact_matches as (
  select p.id as product_id
  from public.products p
  join pending_physical pp on pp.product_id = p.id
  where p.stock_reserved = pp.pending_qty
)
update public.order_items oi
set physical_stock_reserved = true
from public.orders o, public.products p, exact_matches em
where oi.order_id = o.id
  and oi.product_id = p.id
  and em.product_id = p.id
  and o.status = 'pending'
  and p.section = 'Frutas Físicas'
  and oi.physical_stock_reserved = false;

create or replace function public.create_order(p_user uuid, p_email text, p_product_ids text[], p_minutes integer default 30)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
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

  select count(*) into v_open from public.orders where user_id=p_user and status='pending';
  if v_open >= 3 then raise exception 'TOO_MANY_PENDING'; end if;

  insert into public.orders(user_id,email,status,total,expires_at)
  values(p_user,p_email,'pending',0,now()+make_interval(mins=>p_minutes))
  returning id into v_order;

  foreach k in array p_product_ids loop
    v_pid:=null; v_sid:=null; v_section:=null;
    select p.id,p.price,p.name,p.section,p.stock,p.stock_reserved
      into v_pid,v_price,v_name,v_section,v_stock,v_reserved
      from public.products p
      where p.id::text=k and p.active is true
      for update;
    if v_pid is null or v_price is null then raise exception 'INVALID_PRODUCT:%',k; end if;

    if v_section='Frutas Físicas' then
      if coalesce(v_stock,0)-coalesce(v_reserved,0)<1 then raise exception 'OUT_OF_STOCK:%',v_name; end if;
      update public.products set stock_reserved=stock_reserved+1 where id=v_pid;
    else
      select s.id into v_sid from public.product_stock s
        where s.product_id=v_pid and s.status='available'
        order by s.created_at limit 1 for update skip locked;
      if v_sid is null then raise exception 'OUT_OF_STOCK:%',v_name; end if;
      update public.product_stock
        set status='reserved',order_id=v_order::text,
            reserved_until=now()+make_interval(mins=>p_minutes)
        where id=v_sid;
    end if;

    insert into public.order_items
      (order_id,product_id,product_name,unit_price,quantity,physical_stock_reserved)
    values(v_order,v_pid,v_name,v_price,1,(v_section='Frutas Físicas'));
    v_total:=v_total+v_price;
  end loop;

  update public.orders set total=v_total where id=v_order;
  return jsonb_build_object('order_id',v_order::text,'total',v_total);
end
$function$;

create or replace function public.cancel_order(p_order_id text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare r record; x record;
begin
  update public.orders
    set status='cancelled',
        coupon_reversed=case when coupon_id is not null then true else coupon_reversed end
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
      select oi.id,oi.product_id,oi.quantity
      from public.order_items oi
      where oi.order_id=r.id and oi.physical_stock_reserved=true
      for update
    loop
      update public.products
        set stock_reserved=stock_reserved-x.quantity
        where id=x.product_id and stock_reserved>=x.quantity;
      if not found then raise exception 'PHYSICAL_RESERVATION_INCONSISTENT'; end if;
      update public.order_items set physical_stock_reserved=false where id=x.id;
    end loop;
  end if;
  update public.product_stock set status='available',order_id=null,reserved_until=null
    where order_id=p_order_id and status='reserved';
end
$function$;

create or replace function public.release_expired()
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare r record; x record;
begin
  for r in
    update public.orders
      set status='expired',
          coupon_reversed=case when coupon_id is not null then true else coupon_reversed end
      where status='pending' and expires_at is not null and expires_at<now()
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
      select oi.id,oi.product_id,oi.quantity
      from public.order_items oi
      where oi.order_id=r.id and oi.physical_stock_reserved=true
      for update
    loop
      update public.products
        set stock_reserved=stock_reserved-x.quantity
        where id=x.product_id and stock_reserved>=x.quantity;
      if not found then raise exception 'PHYSICAL_RESERVATION_INCONSISTENT'; end if;
      update public.order_items set physical_stock_reserved=false where id=x.id;
    end loop;
  end loop;

  update public.product_stock set status='available',order_id=null,reserved_until=null
    where status='reserved' and reserved_until<now();
end
$function$;

create or replace function public.fulfill_order(p_order_id text,p_payment_id text,p_paid numeric)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  o public.orders%rowtype;
  r record;
  v_sid uuid;
  v_missing int:=0;
  v_points int;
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
  if p_paid<o.total then
    update public.orders set status='paid_review',mp_payment_id=p_payment_id,paid_at=now(),
      note='Valor pago menor que o total do pedido' where id=o.id;
    return jsonb_build_object('result','amount_mismatch');
  end if;

  -- Cada item físico carrega sua própria reserva; reservas incompletas não são presumidas.
  for r in
    select oi.id,oi.product_id,oi.quantity,oi.physical_stock_reserved
    from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and p.section='Frutas Físicas'
    order by oi.product_id,oi.id
    for update of oi
  loop
    if r.physical_stock_reserved then
      update public.products
        set stock=stock-r.quantity,stock_reserved=stock_reserved-r.quantity
        where id=r.product_id and stock>=r.quantity and stock_reserved>=r.quantity;
      if found then
        update public.order_items
          set delivery_status='pending',physical_stock_deducted=true,physical_stock_reserved=false
          where id=r.id;
      else
        v_missing:=v_missing+r.quantity;
        update public.order_items set delivery_status='pending',physical_stock_deducted=false
          where id=r.id;
      end if;
    else
      v_missing:=v_missing+r.quantity;
      update public.order_items set delivery_status='pending',physical_stock_deducted=false
        where id=r.id;
    end if;
  end loop;

  update public.product_stock set status='sold',sold_at=now(),reserved_until=null
    where order_id=p_order_id and status='reserved';

  for r in
    select oi.product_id,
      greatest(oi.quantity,1)-
      (select count(*) from public.product_stock s
        where s.order_id=p_order_id and s.status='sold' and s.product_id=oi.product_id) as falta
    from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and coalesce(p.section,'')<>'Frutas Físicas'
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
    set delivery_status='delivered',delivered_at=now()
    from public.products p
    where oi.order_id=o.id and oi.product_id=p.id
      and coalesce(p.section,'')<>'Frutas Físicas'
      and not exists(
        select 1 from public.product_stock s
        where s.order_id=p_order_id and s.product_id=oi.product_id and s.status='sold'
        having count(*)<greatest(oi.quantity,1)
      );

  update public.orders set
    status=case when v_missing=0 then 'paid' else 'paid_review' end,
    mp_payment_id=p_payment_id,paid_at=now(),
    delivered_at=case
      when v_missing=0 and not exists(
        select 1 from public.order_items oi
        join public.products p on p.id=oi.product_id
        where oi.order_id=o.id and p.section='Frutas Físicas'
      ) then now()
      else null end,
    note=case when v_missing=0 then null
      else 'Pagamento confirmado; pedido precisa de conferência de estoque' end
    where id=o.id;

  v_points:=greatest(0,floor(least(p_paid,o.total))::integer);
  if v_points>0 then
    insert into public.loyalty_transactions(user_id,order_id,entry_type,points,description)
    values(o.user_id,o.id,'earn',v_points,'Pontos da compra '||left(o.id::text,8))
    on conflict (order_id,entry_type) where order_id is not null do nothing;
  end if;
  return jsonb_build_object('result',case when v_missing=0 then 'paid' else 'paid_review' end,
    'points_earned',greatest(0,floor(least(p_paid,o.total))::integer));
end
$function$;

create or replace function public.mark_physical_delivery(p_order_id text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare o public.orders%rowtype; r record; v_count integer;
begin
  select * into o from public.orders where id::text=p_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND'; end if;
  if o.status<>'paid' and not(
    o.status='paid_review'
    and o.note='Pagamento confirmado; pedido precisa de conferência de estoque'
  ) then raise exception 'ORDER_NOT_READY'; end if;

  if not exists(
    select 1 from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and p.section='Frutas Físicas'
      and oi.delivery_status='pending'
  ) then raise exception 'NO_PHYSICAL_DELIVERY_PENDING'; end if;

  if exists(
    select 1 from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and oi.delivery_status is distinct from 'delivered'
      and p.section is distinct from 'Frutas Físicas'
  ) then raise exception 'NON_PHYSICAL_ITEM_PENDING'; end if;

  -- Itens já baixados no pagamento não são descontados novamente.
  -- Itens ainda reservados consomem estoque e reserva juntos; os demais usam apenas saldo livre.
  for r in
    select oi.id,oi.product_id,oi.quantity,oi.physical_stock_reserved
    from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and p.section='Frutas Físicas'
      and oi.delivery_status='pending' and oi.physical_stock_deducted=false
    order by oi.product_id,oi.id
    for update of oi
  loop
    if r.physical_stock_reserved then
      update public.products
        set stock=stock-r.quantity,stock_reserved=stock_reserved-r.quantity
        where id=r.product_id and stock>=r.quantity and stock_reserved>=r.quantity;
    else
      update public.products
        set stock=stock-r.quantity
        where id=r.product_id and stock-stock_reserved>=r.quantity;
    end if;
    if not found then raise exception 'PHYSICAL_STOCK_UNAVAILABLE'; end if;
    update public.order_items
      set physical_stock_deducted=true,physical_stock_reserved=false
      where id=r.id;
  end loop;

  update public.order_items oi
    set delivery_status='delivered',delivered_at=now()
    from public.products p
    where oi.order_id=o.id and oi.product_id=p.id
      and p.section='Frutas Físicas' and oi.delivery_status='pending';

  select count(*) into v_count from public.order_items
    where order_id=o.id and delivery_status is distinct from 'delivered';
  if v_count=0 then
    update public.orders set
      delivered_at=now(),
      status=case when status='paid_review'
        and note='Pagamento confirmado; pedido precisa de conferência de estoque'
        then 'paid' else status end,
      note=case when status='paid_review'
        and note='Pagamento confirmado; pedido precisa de conferência de estoque'
        then null else note end
      where id=o.id;
  end if;

  return jsonb_build_object('result','delivered','items_delivered',(
    select count(*) from public.order_items oi
    join public.products p on p.id=oi.product_id
    where oi.order_id=o.id and p.section='Frutas Físicas'
      and oi.delivery_status='delivered'
  ));
end
$function$;

revoke all on function public.mark_physical_delivery(text) from public,anon,authenticated;
grant execute on function public.mark_physical_delivery(text) to service_role;
revoke all on function public.create_order(uuid,text,text[],integer) from public,anon,authenticated;
grant execute on function public.create_order(uuid,text,text[],integer) to service_role;
revoke all on function public.cancel_order(text) from public,anon,authenticated;
grant execute on function public.cancel_order(text) to service_role;
revoke all on function public.fulfill_order(text,text,numeric) from public,anon,authenticated;
grant execute on function public.fulfill_order(text,text,numeric) to service_role;
revoke all on function public.release_expired() from public,anon,authenticated;
grant execute on function public.release_expired() to service_role;
