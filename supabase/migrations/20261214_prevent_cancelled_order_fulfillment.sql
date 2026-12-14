-- Protege a lista administrativa sem apagar trilhas financeiras.
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS hidden_from_admin_orders boolean NOT NULL DEFAULT false;

-- Evita que um webhook atrasado entregue um pedido que o administrador já cancelou.
CREATE OR REPLACE FUNCTION public.fulfill_order(p_order_id text, p_payment_id text, p_paid numeric)
 RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'public' AS $function$
declare o public.orders%rowtype; r record; v_sid uuid; v_missing int := 0;
begin
  select * into o from public.orders where id::text = p_order_id for update;
  if not found then return jsonb_build_object('result','order_not_found'); end if;
  if o.status = 'cancelled' then return jsonb_build_object('result','cancelled'); end if;
  if o.status in ('paid','paid_review','refunded') then return jsonb_build_object('result','already','status',o.status); end if;
  if p_paid < o.total then
    update public.orders set status='paid_review', mp_payment_id=p_payment_id, paid_at=now(), note='Valor pago menor que o total do pedido' where id=o.id;
    return jsonb_build_object('result','amount_mismatch');
  end if;
  update public.product_stock set status='sold', sold_at=now(), reserved_until=null where order_id=p_order_id and status='reserved';
  for r in
    select oi.product_id, greatest(oi.quantity,1) - (select count(*) from public.product_stock s where s.order_id=p_order_id and s.status='sold' and s.product_id=oi.product_id) as falta
    from public.order_items oi where oi.order_id=o.id
  loop
    if r.falta > 0 then
      v_sid := null;
      select s.id into v_sid from public.product_stock s where s.product_id=r.product_id and s.status='available' order by s.created_at limit 1 for update skip locked;
      if v_sid is null then v_missing := v_missing + 1;
      else update public.product_stock set status='sold', sold_at=now(), order_id=p_order_id, reserved_until=null where id=v_sid; end if;
    end if;
  end loop;
  update public.orders set status=case when v_missing=0 then 'paid' else 'paid_review' end,
    mp_payment_id=p_payment_id, paid_at=now(), delivered_at=case when v_missing=0 then now() else null end,
    note=case when v_missing=0 then null else 'Pago, mas faltou estoque para parte dos itens' end where id=o.id;
  return jsonb_build_object('result',case when v_missing=0 then 'paid' else 'paid_review' end);
end $function$;
