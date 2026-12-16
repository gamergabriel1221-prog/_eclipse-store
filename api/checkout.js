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
  const couponCode = String(body(req).coupon_code || '').trim().slice(0, 40);
  const pointsToUse = Number(body(req).points_to_use || 0);
  if (!Number.isInteger(pointsToUse) || pointsToUse < 0 || pointsToUse > 10000000 || (pointsToUse > 0 && pointsToUse % 100 !== 0)) return send(res, 400, { error: 'Use pontos em múltiplos de 100.' });
  if (couponCode && !/^[A-Za-z0-9_-]{3,40}$/.test(couponCode)) return send(res, 400, { error: 'Código de cupom inválido.' });
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 20) return send(res, 400, { error: 'Carrinho inválido.' });
  const ids = raw.map(String).filter(x => /^[\w-]{1,64}$/.test(x));
  if (ids.length !== raw.length) return send(res, 400, { error: 'Carrinho inválido.' });
  const email = profile.email || user.email;
  // Consulta os produtos no banco; o navegador nunca define preços ou disponibilidade.
  const { data: prods, error: productsError } = await db().from('products').select('id,name,price,category,section,active').in('id', ids);
  if (productsError) throw productsError;
  const needsRoblox = (prods || []).some(p => p.category === 'gp' || (p.category === 'blox' && /frutas?\s*f[ií]sicas?/i.test(String(p.section || '') + ' ' + String(p.name || ''))));
  let rbx = null;
  if (needsRoblox) {
    const pr = body(req).roblox;
    rbx = verifyProof(pr && pr.proof, user.id);
    if (!rbx) return send(res, 400, { error: 'Confirme sua conta Roblox para continuar.', code: 'ROBLOX_REQUIRED' });
  }

  // Checkout real de TESTE: só nesta branch Preview e sem tocar em pedidos/estoque reais.
  const isCheckoutPreview = process.env.VERCEL_ENV === 'preview'
    && process.env.VERCEL_GIT_COMMIT_REF === 'design/hero-desktop-reference-test';
  if (isCheckoutPreview) {
    if (!Array.isArray(prods) || prods.length !== ids.length || prods.some(p => !p.active) || new Set(ids).size !== ids.length) {
      return send(res, 400, { error: 'Um dos produtos não está disponível para o teste.' });
    }
    const mpTokenTest = process.env.MP_ACCESS_TOKEN_TEST;
    if (!mpTokenTest) return send(res, 503, { error: 'O pagamento de teste ainda não está configurado.' });
    const total = prods.reduce((sum, p) => sum + Number(p.price || 0), 0);
    if (!Number.isFinite(total) || total <= 0) return send(res, 400, { error: 'Total inválido para o teste.' });
    const previewHost = String(process.env.VERCEL_URL || '');
    if (!/^[a-z0-9.-]+\\.vercel\\.app$/i.test(previewHost)) {
      return send(res, 503, { error: 'A loja de teste ainda não está configurada.' });
    }
    const origin = 'https://' + previewHost;
    let testOrder;
    try {
      const { data: created, error: createError } = await db().from('mp_test_orders').insert({
        user_id: user.id, email, total: Number(total.toFixed(2)), currency: 'BRL',
        status: 'pending', test_only: true
      }).select('id,total').single();
      if (createError || !created) throw createError || new Error('Pedido de teste não criado');
      testOrder = created;
      const itemRows = prods.map(p => ({
        order_id: testOrder.id, product_id: p.id,
        product_name: String(p.name || 'Produto').slice(0, 250),
        unit_price: Number(Number(p.price || 0).toFixed(2)), quantity: 1
      }));
      const { error: itemError } = await db().from('mp_test_order_items').insert(itemRows);
      if (itemError) throw itemError;
      const preference = {
        items: itemRows.map(i => ({ title: i.product_name, quantity: 1, unit_price: i.unit_price, currency_id: 'BRL' })),
        payer: email ? { email } : undefined,
        external_reference: testOrder.id,
        back_urls: {
          success: origin + '/checkout-teste.html?order_id=' + encodeURIComponent(testOrder.id),
          pending: origin + '/checkout-teste.html?order_id=' + encodeURIComponent(testOrder.id),
          failure: origin + '/checkout-teste.html?order_id=' + encodeURIComponent(testOrder.id)
        },
        auto_return: 'approved',
        statement_descriptor: 'ECLIPSE STORE TESTE',
        payment_methods: { excluded_payment_types: [{ id: 'ticket' }] }
      };
      const response = await fetch('https://api.mercadopago.com/checkout/preferences', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + mpTokenTest, 'X-Idempotency-Key': testOrder.id },
        body: JSON.stringify(preference)
      });
      const mp = await response.json();
      if (!response.ok || !mp.id || !mp.sandbox_init_point || !safeMpUrl(mp.sandbox_init_point)) {
        console.error('[checkout-test] Mercado Pago recusou preferência:', response.status);
        throw new Error('Preferência de teste não criada');
      }
      const { error: saveError } = await db().from('mp_test_orders')
        .update({ mp_preference_id: mp.id, updated_at: new Date().toISOString() })
        .eq('id', testOrder.id).eq('user_id', user.id);
      if (saveError) throw saveError;
      return send(res, 200, { test_mode: true, id: testOrder.id, url: mp.sandbox_init_point });
    } catch (e) {
      if (testOrder && testOrder.id) {
        await db().from('mp_test_orders').delete().eq('id', testOrder.id).eq('user_id', user.id);
      }
      console.error('[checkout-test] falha ao preparar pagamento de teste:', e && e.message);
      return send(res, 502, { error: 'Não foi possível iniciar o pagamento de teste. Nenhuma compra real foi feita.' });
    }
  }

  // Fora da simulação, segue o checkout real com as validações normais.
  const mpToken = env('MP_ACCESS_TOKEN');
  const site = siteUrl();
  let siteOrigin;
  try {
    const parsed = new URL(site);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) throw new Error('SITE_URL inválida');
    siteOrigin = parsed.origin;
  } catch {
    return send(res, 503, { error: 'A loja ainda não está configurada para receber pagamentos. Tente novamente em breve.' });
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
  if (couponCode) {
    const { error: couponError } = await db().rpc('apply_coupon_to_order', { p_order_id: orderId, p_user: user.id, p_code: couponCode });
    if (couponError) {
      await db().rpc('cancel_order', { p_order_id: orderId });
      const m = String(couponError.message || '');
      const messages = { COUPON_INVALID: 'Cupom não encontrado ou desativado.', COUPON_NOT_STARTED: 'Este cupom ainda não começou.', COUPON_EXPIRED: 'Este cupom expirou.', COUPON_LIMIT: 'Este cupom atingiu o limite de utilizações.', COUPON_MIN_ORDER: 'O carrinho não atingiu o valor mínimo deste cupom.', COUPON_ZERO_TOTAL: 'O desconto precisa ser menor que o valor do pedido.', COUPON_ALREADY_APPLIED: 'Este pedido já possui um cupom.', ORDER_NOT_PENDING: 'O pedido não está mais disponível.' };
      const key = Object.keys(messages).find(k => m.includes(k));
      if (key) return send(res, 400, { error: messages[key] });
      throw couponError;
    }
  }
  if (pointsToUse > 0) {
    const { error: pointsError } = await db().rpc('apply_points_to_order', { p_order_id: orderId, p_user: user.id, p_points: pointsToUse });
    if (pointsError) {
      await db().rpc('cancel_order', { p_order_id: orderId });
      const m = String(pointsError.message || '');
      const messages = { POINTS_INVALID: 'A quantidade de pontos precisa ser múltipla de 100.', POINTS_INSUFFICIENT: 'Você não tem pontos suficientes.', POINTS_EXCEED_TOTAL: 'O desconto em pontos não pode ser maior que o valor do pedido.', POINTS_ALREADY_APPLIED: 'Os pontos já foram aplicados neste pedido.', ORDER_NOT_PENDING: 'O pedido não está mais disponível.' };
      const key = Object.keys(messages).find(k => m.includes(k));
      if (key) return send(res, 400, { error: messages[key] });
      throw pointsError;
    }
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

  const { data: orderTotal, error: totalError } = await db().from('orders').select('total').eq('id', orderId).single();
  if (totalError || !orderTotal) {
    await db().rpc('cancel_order', { p_order_id: orderId });
    throw totalError || new Error('Order total unavailable');
  }
  const mpItems = (couponCode || pointsToUse > 0)
    ? [{ title: 'Pedido Eclipse Store', quantity: 1, unit_price: Number(orderTotal.total), currency_id: 'BRL' }]
    : (items || []).map(i => ({ title: String(i.product_name).slice(0, 250), quantity: i.quantity, unit_price: Number(i.unit_price), currency_id: 'BRL' }));
  const pref = {
    items: mpItems,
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
