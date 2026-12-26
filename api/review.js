// Avaliações: leitura pública; envio SÓ de cliente logado com compra paga (1 avaliação por pedido).
const { db, requireUser, send, handler, body, rateLimit } = require('./_lib/shared');

module.exports = handler(async (req, res) => {
  if (req.method === 'GET') {
    rateLimit(req, 'review-get', 120, 60 * 1000);
    const { data, error } = await db().from('reviews').select('author,rating,body,created_at,order_id').eq('approved', true).order('created_at', { ascending: false }).limit(30);
    if (error) throw error;
    const reviews = data || [];
    const orderIds = [...new Set(reviews.map(r => r.order_id).filter(Boolean))];
    let itemRows = [];
    if (orderIds.length) {
      const { data: items, error: itemsError } = await db().from('order_items')
        .select('order_id,product_id,product_name').in('order_id', orderIds);
      if (itemsError) throw itemsError;
      itemRows = items || [];
    }
    const productIds = [...new Set(itemRows.map(i => i.product_id).filter(Boolean).map(String))];
    let products = [];
    if (productIds.length) {
      const { data: rows, error: productsError } = await db().from('products')
        .select('id,image,icon_image,name').in('id', productIds);
      if (productsError) throw productsError;
      products = rows || [];
    }
    const productById = new Map(products.map(p => [String(p.id), p]));
    const itemByOrder = new Map();
    for (const item of itemRows) {
      if (itemByOrder.has(String(item.order_id))) continue;
      const product = productById.get(String(item.product_id));
      itemByOrder.set(String(item.order_id), {
        product_name: item.product_name || (product && product.name) || null,
        product_image: product && (product.image || product.icon_image) || null
      });
    }
    const enriched = reviews.map(({ order_id, ...review }) => ({
      ...review, ...(itemByOrder.get(String(order_id)) || {})
    }));
    return send(res, 200, { reviews: enriched });
  }

  rateLimit(req, 'review-post-ip', 30, 10 * 60 * 1000);
  const { user, profile } = await requireUser(req);
  rateLimit(req, 'review-post-user', 5, 10 * 60 * 1000, user.id);
  const b = body(req);
  const rating = Math.round(Number(b.rating));
  const text = String(b.text || '').trim();
  if (!(rating >= 1 && rating <= 5)) return send(res, 400, { error: 'Escolha uma nota de 1 a 5.' });
  if (text.length < 5 || text.length > 600) return send(res, 400, { error: 'O comentário deve ter entre 5 e 600 caracteres.' });

  const { data: orders } = await db().from('orders').select('id').eq('user_id', user.id).eq('status', 'paid').order('paid_at', { ascending: false }).limit(50);
  const ids = (orders || []).map(o => String(o.id));
  if (!ids.length) return send(res, 403, { error: 'Só clientes com compra confirmada podem avaliar.' });

  const { data: used } = await db().from('reviews').select('order_id').in('order_id', ids);
  const usedSet = new Set((used || []).map(r => r.order_id));
  const free = ids.find(i => !usedSet.has(i));
  if (!free) return send(res, 409, { error: 'Você já avaliou todas as suas compras. Obrigado!' });

  const first = String(profile.name || 'Cliente').trim().split(/\s+/)[0].slice(0, 30) || 'Cliente';
  const { error } = await db().from('reviews').insert({ user_id: user.id, order_id: free, author: first, rating, body: text });
  if (error) {
    if (String(error.code) === '23505') return send(res, 409, { error: 'Esta compra já foi avaliada.' });
    throw error;
  }
  send(res, 200, { ok: true });
}, ['GET', 'POST']);
