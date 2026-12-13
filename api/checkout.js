// Cria o pedido (preço e estoque vêm do BANCO, nunca do navegador) e a preferência de pagamento no Mercado Pago.
const { db, env, requireUser, send, handler, body, siteUrl, rateLimit } = require('./_lib/shared');
const { verifyProof } = require('./_lib/roblox');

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
  // Valida a configuração antes de reservar estoque: evita pedidos presos se faltar variável na Vercel.
  const mpToken = env('MP_ACCESS_TOKEN');
  const site = siteUrl();
  let siteOrigin;
  try {
    const parsed = new URL(site);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('SITE_URL inválida');
    siteOrigin = parsed.origin;
  } catch {
    return send(res, 503, { error: 'A loja ainda não está configurada para receber pagamentos. Tente mais tarde.' });
  }

  // Gamepass (categoria "gp") é entregue numa conta Roblox: exige a conta confirmada e assinada pelo servidor.
  const { data: prods, error: productsError } = await db().from('products').select('id,category').in('id', ids);
  if (productsError) throw productsError;
  const needsRoblox = (prods || []).some(p => p.category === 'gp');
  let rbx = null;
  if (needsRoblox) {
    const pr = body(req).roblox;
    rbx = verifyProof(pr && pr.proof, user.id);
    if (!rbx) return send(res, 400, { error: 'Confirme sua conta Roblox para continuar.', code: 'ROBLOX_REQUIRED' });
  }

  const { data, error } = await db().rpc('create_order', { p_user: user.id, p_email: email, p_product_ids: ids, p_minutes: 30 });
  if (error) {
    console.error('[checkout] create_order falhou:', error.message);
    const m = String(error.message || '');
    const key = Object.keys(ERR).find(k => m.includes(k));
    if (key) return send(res, ERR[key][0], { error: ERR[key][1] });
    if (m.includes('OUT_OF_STOCK')) return send(res, 409, { error: 'Sem estoque: ' + (m.split('OUT_OF_STOCK:')[1] || '').trim().split('\n')[0] });
    if (m.includes('INVALID_PRODUCT')) return send(res, 400, { error: 'Um dos produtos não está mais disponível.' });
    throw error;
  }
  const orderId = data && data.order_id;
  if (!orderId) {
    console.error('[checkout] create_order não retornou order_id');
    throw Object.assign(new Error('create_order sem order_id'), { public: 'Não foi possível criar o pedido. Tente novamente.' });
  }
  if (rbx) {
    const { error: ue } = await db().from('orders').update({ roblox_user_id: rbx.id, roblox_username: rbx.username, roblox_display_name: rbx.displayName }).eq('id', orderId);
    if (ue) { await db().rpc('cancel_order', { p_order_id: orderId }); console.error('[checkout] falha ao salvar a conta Roblox:', ue.message); return send(res, 500, { error: 'Erro interno. Tente novamente.' }); }
  }

  const { data: items, error: itemsError } = await db().from('order_items').select('product_name,unit_price,quantity').eq('order_id', orderId);
  if (itemsError || !Array.isArray(items) || items.length === 0) {
    console.error('[checkout] não foi possível carregar os itens do pedido:', itemsError && itemsError.message || 'nenhum item retornado');
    await db().rpc('cancel_order', { p_order_id: orderId });
    return send(res, 500, { error: 'Não foi possível preparar os itens do pedido. Nenhuma cobrança foi iniciada.' });
  }

  const pref = {
    items: (items || []).map(i => ({ title: String(i.product_name).slice(0, 250), quantity: i.quantity, unit_price: Number(i.unit_price), currency_id: 'BRL' })),
    payer: { email },
    external_reference: orderId,
    notification_url: siteOrigin + '/api/webhook',
    back_urls: { success: siteOrigin + '/?pedido=' + orderId, pending: siteOrigin + '/?pedido=' + orderId, failure: siteOrigin + '/?pedido=' + orderId },
    auto_return: 'approved',
    statement_descriptor: 'ECLIPSE STORE',
    payment_methods: { excluded_payment_types: [{ id: 'ticket' }] },  // sem boleto: o pedido fica reservado por 30 min e boleto demora dias
    expires: true,
    expiration_date_to: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
  };

  let mp;
  try {
    const r = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + mpToken, 'X-Idempotency-Key': orderId },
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
