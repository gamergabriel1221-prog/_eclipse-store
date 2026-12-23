// Confirma apenas pagamentos do Checkout Pro de TESTE. Nunca altera orders ou estoque.
const { db, send, handler, rateLimit } = require('./_lib/shared');

const isTestPreview = () => process.env.VERCEL_ENV === 'preview'
  && ['design/hero-desktop-reference-test', 'preview/copy-test-version-20261218'].includes(process.env.VERCEL_GIT_COMMIT_REF);

module.exports = handler(async (req, res) => {
  if (!isTestPreview()) return send(res, 404, { error: 'Rota indisponível.' });
  rateLimit(req, 'mp-test-status-ip', 60, 60 * 1000);
  const orderId = String((req.query && req.query.order_id) || '').trim();
  const paymentId = String((req.query && req.query.payment_id) || '').trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
    return send(res, 400, { error: 'Pedido de teste inválido.' });
  }
  const { data: order, error: orderError } = await db().from('mp_test_orders')
    .select('id,user_id,status,total,currency,mp_preference_id,mp_payment_id')
    .eq('id', orderId).eq('test_only', true).maybeSingle();
  if (orderError) throw orderError;
  if (!order) return send(res, 404, { error: 'Pedido de teste não encontrado.' });
  const { data: items, error: itemsError } = await db().from('mp_test_order_items').select('product_name,quantity').eq('order_id', order.id);
  if (itemsError) throw itemsError;
  if (!paymentId) return send(res, 200, { status: order.status, total: Number(order.total), items: items || [], test_mode: true });
  if (!/^\d{1,24}$/.test(paymentId)) return send(res, 400, { error: 'Identificador de pagamento inválido.' });
  const token = process.env.MP_ACCESS_TOKEN_TEST;
  if (!token) return send(res, 503, { error: 'A consulta do pagamento de teste ainda não está configurada.' });

  const paymentResponse = await fetch('https://api.mercadopago.com/v1/payments/' + encodeURIComponent(paymentId), {
    headers: { Authorization: 'Bearer ' + token }
  });
  const payment = await paymentResponse.json();
  if (!paymentResponse.ok || !payment || String(payment.id) !== paymentId) {
    return send(res, 202, { status: order.status, message: 'Ainda não foi possível confirmar o pagamento.' });
  }
  if (payment.live_mode !== false
    || String(payment.external_reference || '') !== order.id
    || String(payment.currency_id || '') !== 'BRL'
    || Math.abs(Number(payment.transaction_amount) - Number(order.total)) > 0.01) {
    console.error('[mp-test-status] pagamento não corresponde ao pedido de teste', order.id);
    return send(res, 409, { error: 'O pagamento não corresponde a este pedido de teste.' });
  }

  // Confirma que o pagamento pertence à conta vendedora associada ao token de TESTE.
  const sellerResponse = await fetch('https://api.mercadopago.com/users/me', {
    headers: { Authorization: 'Bearer ' + token }
  });
  const seller = await sellerResponse.json();
  if (!sellerResponse.ok || !seller || String(payment.collector_id || '') !== String(seller.id || '')) {
    return send(res, 409, { error: 'A conta recebedora não corresponde ao ambiente de teste.' });
  }

  const statusMap = {
    approved: 'approved',
    rejected: 'rejected',
    cancelled: 'cancelled',
    refunded: 'review',
    charged_back: 'review',
    in_process: 'pending',
    pending: 'pending'
  };
  const nextStatus = statusMap[payment.status] || 'review';
  const { error: updateError } = await db().from('mp_test_orders').update({
    status: nextStatus,
    mp_status: String(payment.status || '').slice(0, 60),
    mp_payment_id: paymentId,
    updated_at: new Date().toISOString()
  }).eq('id', order.id).eq('test_only', true);
  if (updateError) throw updateError;
  return send(res, 200, { status: nextStatus, total: Number(order.total), items: items || [], test_mode: true });
}, ['GET']);
