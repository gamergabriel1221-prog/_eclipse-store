// Pedidos do cliente logado. A ocultação do histórico não apaga registros financeiros nem entregas.
const { db, requireUser, send, handler, rateLimit, body } = require('./_lib/shared');

const isCheckoutPreview = () => process.env.VERCEL_ENV === 'preview'
  && ['design/hero-desktop-reference-test', 'preview/copy-test-version-20261218', 'preview/orders-screen-20261226', 'preview/orders-cancel-button-20261226'].includes(process.env.VERCEL_GIT_COMMIT_REF);

module.exports = handler(async (req, res) => {
  rateLimit(req, 'order-ip', 120, 60 * 1000);
  const { user } = await requireUser(req);
  rateLimit(req, 'order-user', 60, 60 * 1000, user.id);

  if (req.method === 'DELETE') {
    const payload = body(req);
    const id = String(payload.id || '');
    if (payload.cancel_order === true) {
      if (!/^[0-9a-f-]{36}$/i.test(id)) return send(res, 400, { error: 'Pedido inválido.' });
      const { data, error } = await db().rpc('cancel_order_for_user', { p_user: user.id, p_order_id: id });
      if (error) throw error;
      if (!data || data.ok !== true) {
        const reason = data && data.reason;
        if (reason === 'not_found') return send(res, 404, { error: 'Pedido não encontrado.' });
        if (reason === 'not_cancellable') return send(res, 409, { error: 'Este pedido não pode mais ser cancelado. Se o pagamento já foi iniciado, fale com o suporte.' });
        return send(res, 400, { error: 'Não foi possível cancelar este pedido.' });
      }
      return send(res, 200, { cancelled: true });
    }
    if (payload.cancel_test_order === true) {
      if (!isCheckoutPreview()) return send(res, 404, { error: 'Cancelamento de pedidos de teste indisponível.' });
      if (!/^[0-9a-f-]{36}$/i.test(id)) return send(res, 400, { error: 'Pedido inválido.' });
      const { data: testOrder, error: testReadError } = await db().from('mp_test_orders')
        .select('id,status,mp_payment_id').eq('id', id).eq('user_id', user.id).eq('test_only', true).maybeSingle();
      if (testReadError) throw testReadError;
      if (!testOrder) return send(res, 404, { error: 'Pedido de teste não encontrado.' });
      if (testOrder.status !== 'pending' || testOrder.mp_payment_id) {
        return send(res, 409, { error: 'Só é possível cancelar pedidos de teste ainda pendentes e sem pagamento.' });
      }
      const { data: cancelled, error: cancelError } = await db().from('mp_test_orders')
        .update({ status: 'cancelled', updated_at: new Date().toISOString() })
        .eq('id', id).eq('user_id', user.id).eq('test_only', true).eq('status', 'pending').is('mp_payment_id', null)
        .select('id').maybeSingle();
      if (cancelError) throw cancelError;
      if (!cancelled) return send(res, 409, { error: 'O pedido mudou de estado. Atualize a lista.' });
      return send(res, 200, { cancelled: true });
    }
    const eligible = ['paid', 'expired', 'cancelled', 'refunded'];
    let query = db().from('orders').update({ hidden_from_history: true }).eq('user_id', user.id).in('status', eligible).eq('hidden_from_history', false);
    if (id) {
      if (!/^[\w-]{1,64}$/.test(id)) return send(res, 400, { error: 'Pedido inválido.' });
      query = query.eq('id', id);
    }
    const { data, error } = await query.select('id');
    if (error) {
      console.error('[orders] falha ao ocultar histórico:', error.message);
      return send(res, 500, { error: 'Não foi possível atualizar o histórico.' });
    }
    return send(res, 200, { hidden: (data || []).length });
  }

  const id = String((req.query && req.query.id) || '');
  if (!id) {
    const { data, error } = await db().from('orders')
      .select('id,status,total,created_at,paid_at,roblox_username,order_items(product_name,unit_price,quantity,delivery_status)')
      .eq('user_id', user.id).eq('hidden_from_history', false)
      .order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    let orders = data || [];
    if (isCheckoutPreview()) {
      const { data: testOrders, error: testError } = await db().from('mp_test_orders')
        .select('id,status,total,created_at,updated_at,mp_test_order_items(product_name,unit_price,quantity)')
        .eq('user_id', user.id).eq('test_only', true).order('created_at', { ascending: false }).limit(50);
      if (testError) throw testError;
      orders = orders.concat((testOrders || []).map(o => ({
        id: o.id, status: o.status, total: o.total, created_at: o.created_at,
        paid_at: null, roblox_username: null, test_order: true,
        order_items: o.mp_test_order_items || []
      })));
    }
    orders.sort((x, y) => new Date(y.created_at || 0) - new Date(x.created_at || 0));
    return send(res, 200, { orders: orders.slice(0, 50) });
  }
  if (!/^[\w-]{1,64}$/.test(id)) return send(res, 400, { error: 'Pedido inválido.' });

  let o = null;
  let isTestOrder = false;
  const { data: realOrder, error: realError } = await db().from('orders')
    .select('id,status,total,user_id,note,created_at,paid_at,roblox_username,mp_payment_id,order_items(product_name,unit_price,product_id,delivery_status)')
    .eq('id', id).maybeSingle();
  if (realError) throw realError;
  o = realOrder;
  if (!o && isCheckoutPreview()) {
    const { data: testOrder, error: testError } = await db().from('mp_test_orders')
      .select('id,status,total,user_id,created_at,mp_test_order_items(product_name,unit_price,quantity)')
      .eq('id', id).eq('test_only', true).maybeSingle();
    if (testError) throw testError;
    if (testOrder) {
      o = { ...testOrder, order_items: testOrder.mp_test_order_items || [], paid_at: null, roblox_username: null };
      isTestOrder = true;
    }
  }
  if (!o || o.user_id !== user.id) return send(res, 404, { error: 'Pedido não encontrado.' });
  const out = { id: o.id, status: o.status, total: o.total, created_at: o.created_at, paid_at: o.paid_at || null, roblox_username: o.roblox_username || null, items: o.order_items || [], cancellable: o.status === 'pending' && !o.mp_payment_id };
  if (isTestOrder) { out.test_order = true; out.cancellable = o.status === 'pending'; return send(res, 200, out); }
  const itemIds = [...new Set((o.order_items || []).map(i => i.product_id).filter(Boolean))];
  if (itemIds.length) {
    const { data: products } = await db().from('products').select('id,section').in('id', itemIds);
    const sections = new Map((products || []).map(p => [String(p.id), p.section]));
    const physicalItems = (o.order_items || []).filter(i => sections.get(String(i.product_id)) === 'Frutas Físicas');
    if (physicalItems.length) out.manual_delivery_status = physicalItems.every(i => i.delivery_status === 'delivered') ? 'delivered' : 'pending'; 
  }
  if (o.status === 'paid' || o.status === 'paid_review') {
    const { data: st } = await db().from('product_stock').select('secret,note,product_id').eq('order_id', o.id).eq('status', 'sold');
    const ids = [...new Set((st || []).map(s => s.product_id))];
    const names = {};
    if (ids.length) { const { data: ps } = await db().from('products').select('id,name').in('id', ids); (ps || []).forEach(p => { names[p.id] = p.name; }); }
    out.delivered = (st || []).map(s => ({ produto: names[s.product_id] || 'Produto', conteudo: s.secret, extra: s.note || '' }));
    if (o.status === 'paid_review') out.review = true;
  }
  send(res, 200, out);
}, ['GET', 'DELETE']);
