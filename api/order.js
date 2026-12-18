// Pedidos do cliente logado. A ocultação do histórico não apaga registros financeiros nem entregas.
const { db, requireUser, send, handler, rateLimit, body } = require('./_lib/shared');

module.exports = handler(async (req, res) => {
  rateLimit(req, 'order-ip', 120, 60 * 1000);
  const { user } = await requireUser(req);
  rateLimit(req, 'order-user', 60, 60 * 1000, user.id);

  if (req.method === 'DELETE') {
    const payload = body(req);
    const id = String(payload.id || '');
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
      .select('id,status,total,created_at,paid_at,roblox_username,order_items(product_name,unit_price)')
      .eq('user_id', user.id).eq('hidden_from_history', false)
      .order('created_at', { ascending: false }).limit(50);
    if (error) throw error;
    let orders = data || [];
    // Os pedidos de checkout simulado ficam em tabelas separadas no banco de Preview.
    if (process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_GIT_COMMIT_REF === 'fix/custom-eclipse-confirmations') {
      const { data: testOrders, error: testError } = await db().from('mp_test_orders')
        .select('id,status,total,created_at,mp_test_order_items(product_name,unit_price)')
        .eq('user_id', user.id).eq('test_only', true)
        .order('created_at', { ascending: false }).limit(50);
      if (testError) throw testError;
      orders = orders.concat((testOrders || []).map(o => ({
        id: o.id, status: o.status, total: o.total, created_at: o.created_at,
        paid_at: null, roblox_username: null, test_order: true,
        order_items: o.mp_test_order_items || []
      })));
      orders.sort((x, y) => new Date(y.created_at || 0) - new Date(x.created_at || 0));
    }
    return send(res, 200, { orders: orders.slice(0, 50) });
  }
  if (!/^[\w-]{1,64}$/.test(id)) return send(res, 400, { error: 'Pedido inválido.' });

  const { data: realOrder, error: orderError } = await db().from('orders')
    .select('id,status,total,user_id,note,created_at,paid_at,roblox_username,order_items(product_name,unit_price)')
    .eq('id', id).maybeSingle();
  if (orderError) throw orderError;
  let o = realOrder;
  let isTestOrder = false;
  if (!o && process.env.VERCEL_ENV === 'preview' && process.env.VERCEL_GIT_COMMIT_REF === 'fix/custom-eclipse-confirmations') {
    const { data: testOrder, error: testError } = await db().from('mp_test_orders')
      .select('id,status,total,user_id,created_at,mp_test_order_items(product_name,unit_price)')
      .eq('id', id).eq('test_only', true).maybeSingle();
    if (testError) throw testError;
    if (testOrder) {
      o = { ...testOrder, order_items: testOrder.mp_test_order_items || [], paid_at: null, roblox_username: null };
      isTestOrder = true;
    }
  }
  if (!o || o.user_id !== user.id) return send(res, 404, { error: 'Pedido não encontrado.' });

  const out = {
    id: o.id, status: o.status, total: o.total, created_at: o.created_at,
    paid_at: o.paid_at || null, roblox_username: o.roblox_username || null,
    items: o.order_items || []
  };
  if (isTestOrder) {
    out.test_order = true;
    return send(res, 200, out);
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
