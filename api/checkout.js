// Cria o pedido (preço e estoque vêm do BANCO, nunca do navegador) e a preferência de pagamento no Mercado Pago.
const { db, env, requireUser, send, handler, body, siteUrl, rateLimit } = require('./_lib/shared');

// O link de pagamento só pode apontar para o Mercado Pago (evita redirecionamento para site falso).
const MP_HOST = /(^|\.)mercadopago\.(com|com\.br|com\.ar|com\.mx|cl|com\.co|com\.pe|com\.uy)$/i;
const safeMpUrl = u => { try { const x = new URL(u); return x.protocol === 'https:' && MP_HOST.test(x.hostname); } catch (e) { return false; } };

const ERR = {
  AUTH_REQUIRED: [401, 'Faça login para comprar.'],
  EMPTY_CART: [400, 'Seu carrinho está vazio.'],
  CART_TOO_BIG: [400, 'Carrinho grande demais.'],
  TOO_MANY_PENDING: [429, 'Você já tem pedidos aguardando pagamento. Pague ou aguarde expirarem.'],
};

module.exports = handler(async (req, res) => {
  rateLimit(req, 'checkout-ip', 30, 60 * 1000);
  const { user, profile } = await requireUser(req);
  rateLimit(req, 'checkout-user', 6, 60 * 1000, user.id);
  const raw = body(req).ids;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) return send(res, 400, { error: 'Carrinho inválido.' });
  const ids = raw.map(String).filter(x => /^[\w-]{1,64}$/.test(x));
  if (ids.length !== raw.length) return send(res, 400, { error: 'Carrinho inválido.' });
  const email = profile.email || user.email;

  // Identificação do destinatário Roblox: somente Gamepasses (categoria gp).
  const recipients = body(req).roblox && typeof body(req).roblox === 'object' ? body(req).roblox : {};
  const { data: productRows, error: productError } = await db().from('products').select('id,category,active').in('id', ids);
  if (productError) throw productError;
  const gpIds = (productRows || []).filter(p => p.category === 'gp').map(p => String(p.id));
  for (const id of gpIds) {
    const recipient = recipients[id];
    const username = String(recipient && recipient.username || '').trim();
    const userId = String(recipient && recipient.user_id || '');
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username) || !/^\\d{1,20}$/.test(userId)) return send(res, 400, { error: 'Pesquise e confirme uma conta Roblox válida para cada Gamepass.' });
    const lookup = await fetch('https://users.roblox.com/v1/usernames/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernames: [username], excludeBannedUsers: false }) });
    if (!lookup.ok) throw Object.assign(new Error('Roblox lookup'), { status: 502, public: 'Não foi possível confirmar a conta Roblox agora. Tente novamente.' });
    const lookupData = await lookup.json();
    const matched = (lookupData.data || []).find(u => String(u.name).toLowerCase() === username.toLowerCase() && String(u.id) === userId);
    if (!matched) return send(res, 400, { error: 'A conta Roblox mudou ou não corresponde à pesquisa. Pesquise novamente.' });
  }

  const { data, error } = await db().rpc('create_order', { p_user: user.id, p_email: email, p_product_ids: ids, p_minutes: 30 });
  if (error) {
    const m = String(error.message || '');
    const key = Object.keys(ERR).find(k => m.includes(k));
    if (key) return send(res, ERR[key][0], { error: ERR[key][1] });
    if (m.includes('OUT_OF_STOCK')) return send(res, 409, { error: 'Sem estoque: ' + (m.split('OUT_OF_STOCK:')[1] || '').trim().split('\n')[0] });
    if (m.includes('INVALID_PRODUCT')) return send(res, 400, { error: 'Um dos produtos não está mais disponível.' });
    throw error;
  }
  const orderId = data.order_id;

  // Grava o destinatário no item do pedido; nunca solicita senha ou código Roblox.
  for (const id of gpIds) {
    const recipient = recipients[id];
    const { error: recipientError } = await db().from('order_items')
      .update({ roblox_username: String(recipient.username).trim(), roblox_user_id: String(recipient.user_id) })
      .eq('order_id', orderId).eq('product_id', id);
    if (recipientError) {
      await db().rpc('cancel_order', { p_order_id: orderId });
      throw recipientError;
    }
  }

  const { data: items } = await db().from('order_items').select('product_name,unit_price,quantity').eq('order_id', orderId);
  const site = siteUrl();
  const pref = {
    items: (items || []).map(i => ({ title: String(i.product_name).slice(0, 250), quantity: i.quantity, unit_price: Number(i.unit_price), currency_id: 'BRL' })),
    payer: { email },
    external_reference: orderId,
    notification_url: site + '/api/webhook',
    back_urls: { success: site + '/?pedido=' + orderId, pending: site + '/?pedido=' + orderId, failure: site + '/?pedido=' + orderId },
    auto_return: 'approved',
    statement_descriptor: 'ECLIPSE STORE',
    expires: true,
    expiration_date_to: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  };

  let mp;
  try {
    const r = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env('MP_ACCESS_TOKEN'), 'X-Idempotency-Key': orderId },
      body: JSON.stringify(pref),
    });
    mp = await r.json();
    if (!r.ok || !mp.init_point || !safeMpUrl(mp.init_point)) throw new Error('MP ' + r.status + ' resposta inválida');
  } catch (e) {
    await db().rpc('cancel_order', { p_order_id: orderId });  // devolve o estoque
    console.error('[checkout] falha no Mercado Pago:', e.message);
    return send(res, 502, { error: 'Não foi possível criar o pagamento agora. Tente novamente.' });
  }

  await db().from('orders').update({ mp_preference_id: mp.id }).eq('id', orderId);
  send(res, 200, { id: orderId, url: mp.init_point });
}, ['POST']);
