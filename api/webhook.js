// Webhook do Mercado Pago. A confirmação só ocorre após validar assinatura,
// consultar o pagamento na API oficial e conferir conta, pedido, moeda e valor.
const crypto = require('crypto');
const { db, env, send, handler, rateLimit } = require('./_lib/shared');

function validSignature(req, dataId) {
  const secret = env('MP_WEBHOOK_SECRET').trim();
  const sig = String(req.headers['x-signature'] || '');
  const reqId = String(req.headers['x-request-id'] || '');
  if (!dataId || !reqId) return false;
  const parts = Object.fromEntries(sig.split(',').map(s => s.trim().split('=').map(x => x.trim())).filter(a => a.length === 2));
  if (!parts.ts || !parts.v1 || !/^[a-f0-9]{64}$/i.test(parts.v1)) return false;
  const normalizedId = /^[a-z0-9]+$/i.test(dataId) ? dataId.toLowerCase() : dataId;
  const manifest = `id:${normalizedId};request-id:${reqId};ts:${parts.ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest();
  const received = Buffer.from(parts.v1, 'hex');
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

module.exports = handler(async (req, res) => {
  rateLimit(req, 'webhook', 600, 60 * 1000);
  const q = req.query || {};
  const b = (req.body && typeof req.body === 'object') ? req.body : {};
  // A assinatura do Mercado Pago usa especificamente data.id da URL (query),
  // não o data.id do corpo JSON. Ler também da URL bruta evita diferenças
  // no parser de query da plataforma.
  const requestUrl = new URL(req.url, 'https://' + (req.headers.host || 'localhost'));
  const queryDataId = String(q['data.id'] || requestUrl.searchParams.get('data.id') || '');
  const paymentId = queryDataId;

  // Diagnóstico temporário: registra somente presença/formato, nunca valores de cabeçalhos.
  const signatureHeader = String(req.headers['x-signature'] || '');
  const signatureParts = Object.fromEntries(signatureHeader.split(',').map(s => s.trim().split('=').map(x => x.trim())).filter(a => a.length === 2));
  console.info('[webhook] diagnóstico de cabeçalhos', {
    hasSignature: Boolean(signatureHeader),
    hasRequestId: Boolean(req.headers['x-request-id']),
    hasPaymentId: Boolean(paymentId),
    hasQueryDataId: Boolean(queryDataId),
    hasBodyDataId: Boolean(b.data && b.data.id),
    hasTimestamp: Boolean(signatureParts.ts),
    hasSignatureHash: Boolean(signatureParts.v1 && /^[a-f0-9]{64}$/i.test(signatureParts.v1)),
  });

  if (!validSignature(req, paymentId)) return send(res, 401, { error: 'assinatura inválida' });

  const type = q.type || q.topic || b.type || b.topic;
  if (type !== 'payment' || !paymentId) return send(res, 200, { ok: true, ignored: true });

  const r = await fetch('https://api.mercadopago.com/v1/payments/' + encodeURIComponent(paymentId), {
    headers: { Authorization: 'Bearer ' + env('MP_ACCESS_TOKEN') },
  });
  if (!r.ok) { console.error('[webhook] MP respondeu', r.status); return send(res, 502, { error: 'tente novamente' }); }
  const pay = await r.json();
  if (String(pay.id) !== paymentId) return send(res, 200, { ok: true, ignored: true });

  // Impede que um pagamento de outra conta do Mercado Pago confirme pedidos desta loja.
  const accountResponse = await fetch('https://api.mercadopago.com/users/me', {
    headers: { Authorization: 'Bearer ' + env('MP_ACCESS_TOKEN') },
  });
  if (!accountResponse.ok) return send(res, 502, { error: 'não foi possível validar a conta recebedora' });
  const account = await accountResponse.json();
  if (!pay.collector_id || String(pay.collector_id) !== String(account.id)) {
    console.error('[webhook] conta recebedora divergente');
    return send(res, 200, { ok: true, ignored: true });
  }

  const orderId = String(pay.external_reference || '');
  let result = 'ignored:' + String(pay.status || 'unknown');
  if (orderId && pay.status === 'approved') {
    if (pay.currency_id !== 'BRL' || !Number.isFinite(Number(pay.transaction_amount))) {
      return send(res, 200, { ok: true, ignored: true });
    }
    const { data: order, error: orderError } = await db().from('orders')
      .select('id,total,status,mp_payment_id').eq('id', orderId).maybeSingle();
    if (orderError) throw orderError;
    if (!order) return send(res, 200, { ok: true, ignored: true });
    const paid = Math.round(Number(pay.transaction_amount) * 100);
    const expected = Math.round(Number(order.total) * 100);
    if (paid !== expected) {
      console.error('[webhook] valor divergente para pedido', orderId);
      return send(res, 200, { ok: true, ignored: true });
    }
    if (order.mp_payment_id && String(order.mp_payment_id) !== paymentId) {
      console.error('[webhook] pedido já vinculado a outro pagamento', orderId);
      return send(res, 200, { ok: true, ignored: true });
    }
    const { data, error } = await db().rpc('fulfill_order', {
      p_order_id: orderId, p_payment_id: paymentId, p_paid: Number(pay.transaction_amount),
    });
    if (error) { console.error('[webhook] fulfill', error.message); return send(res, 500, { error: 'tente novamente' }); }
    result = (data && data.result) || 'ok';
  } else if (orderId && (pay.status === 'refunded' || pay.status === 'charged_back')) {
    const { error } = await db().from('orders')
      .update({ status: 'refunded', note: 'Pagamento ' + pay.status })
      .eq('id', orderId).eq('mp_payment_id', paymentId);
    if (error) throw error;
    result = pay.status;
  }

  const { error: logError } = await db().from('webhook_events')
    .insert({ payment_id: paymentId, event: pay.status || 'unknown', result });
  if (logError) console.error('[webhook] falha ao registrar evento:', logError.message);
  return send(res, 200, { ok: true });
}, ['POST']);
