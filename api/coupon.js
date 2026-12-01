// Prévia de cupom. O servidor calcula o subtotal consultando os preços no banco.
const { db, requireUser, send, handler, body, rateLimit } = require('./_lib/shared');

module.exports = handler(async (req, res) => {
  rateLimit(req, 'coupon-ip', 30, 60 * 1000);
  const { user } = await requireUser(req);
  rateLimit(req, 'coupon-user', 12, 60 * 1000, user.id);
  const b = body(req);
  const code = String(b.code || '').trim().slice(0, 40);
  const raw = b.ids;
  if (!/^[A-Za-z0-9_-]{3,40}$/.test(code) || !Array.isArray(raw) || !raw.length || raw.length > 20) {
    return send(res, 400, { error: 'Informe um cupom válido e um carrinho com produtos.' });
  }
  const ids = raw.map(String);
  if (ids.some(x => !/^[A-Za-z0-9_-]{1,64}$/.test(x))) return send(res, 400, { error: 'Carrinho inválido.' });
  const { data: products, error } = await db().from('products').select('id,price,active').in('id', ids);
  if (error) throw error;
  const byId = new Map((products || []).map(p => [String(p.id), p]));
  if (ids.some(id => !byId.has(id) || !byId.get(id).active)) return send(res, 400, { error: 'Um produto do carrinho não está mais disponível.' });
  const subtotal = ids.reduce((sum, id) => sum + Number(byId.get(id).price || 0), 0);
  const { data, error: couponError } = await db().rpc('preview_coupon', { p_code: code, p_subtotal: subtotal });
  if (couponError) {
    const m = String(couponError.message || '');
    const messages = {
      COUPON_INVALID: 'Cupom não encontrado ou desativado.',
      COUPON_NOT_STARTED: 'Este cupom ainda não começou.',
      COUPON_EXPIRED: 'Este cupom expirou.',
      COUPON_LIMIT: 'Este cupom atingiu o limite de utilizações.'
    };
    const key = Object.keys(messages).find(k => m.includes(k));
    if (key) return send(res, 400, { error: messages[key] });
    if (m.includes('COUPON_MIN_ORDER')) return send(res, 400, { error: 'O carrinho não atingiu o valor mínimo deste cupom.' });
    throw couponError;
  }
  send(res, 200, { code: data.code, discount: Number(data.discount), total: Number(data.total), subtotal });
}, ['POST']);
