// Webhook do Mercado Pago. A confirmação só ocorre após validar assinatura,
// consultar o pagamento na API oficial e conferir conta, pedido, moeda e valor.
const { WebhookSignatureValidator, InvalidWebhookSignatureError } = require('mercadopago');
const { db, env, send, handler, rateLimit } = require('./_lib/shared');

function validSignature(req, dataId, isLive) {
  // O simulador envia live_mode:false e usa a assinatura secreta do modo de teste.
  // Notificações reais usam a assinatura secreta de produção.
  const secretName = isLive ? 'MP_WEBHOOK_SECRET' : 'MP_WEBHOOK_SECRET_TEST';
  const secret = env(secretName).trim();
  try {
    WebhookSignatureValidator.validate({
      xSignature: req.headers['x-signature'],
      xRequestId: req.headers['x-request-id'],
      dataId,
      secret,
      toleranceSeconds: 300,
    });
    return true;
  } catch (error) {
    if (error instanceof InvalidWebhookSignatureError) {
      // Registra somente a categoria da falha; nunca imprime assinatura, segredo ou IDs.
      console.warn('[webhook] assinatura recusada', {
        reason: error.reason || error.code || error.name,
      });
      return false;
    }
    throw error;
  }
}

module.exports = handler(async (req, res) => {
  rateLimit(req, 'webhook', 600, 60 * 1000);
  const q = req.query || {};
  const b = (req.body && typeof req.body === 'object') ? req.body : {};
  // A assinatura do Mercado Pago usa especificamente data.id da URL (query),
  // não o data.id do corpo JSON. Ler também da URL bruta evita diferenças
  // no parser de query da plataforma.
  const requestUrl = new URL(req.url, 'https://' + (req.headers.host || 'localhost'));
  const queryDataId = (typeof q['data.id'] === 'string' ? q['data.id'] : requestUrl.searchParams.get('data.id')) || '';
  const isLive = b.live_mode === true;
  if (typeof b.live_mode !== 'boolean') {
    return send(res, 400, { error: 'modo da notificação inválido' });
  }
  // O Mercado Pago exige data.id em minúsculas quando o identificador é alfanumérico.
  const paymentId = /^[a-z0-9]+$/i.test(queryDataId) ? queryDataId.toLowerCase() : queryDataId;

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

  if (!validSignature(req, paymentId, isLive)) return send(res, 401, { error: 'assinatura inválida' });

  const type = q.type || q.topic || b.type || b.topic;
  if (type !== 'payment' || !paymentId) return send(res, 200, { ok: true, ignored: true });

  // Notificações de teste podem usar IDs fictícios. Registra apenas o recebimento,
  // sem consultar a API do Mercado Pago nem alterar pedidos ou estoque reais.
  if (!isLive) {
    const { error: testLogError } = await db().from('webhook_events').insert({
      payment_id: null,
      event: 'test:' + String(type || 'unknown'),
      result: 'test:accepted',
    });
    if (testLogError) console.error('[webhook] falha ao registrar teste:', testLogError.message);
    return send(res, 200, { ok: true, test: true });
  }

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
    const { data: orderToRefund, error: readError } = await db().from('orders')
      .select('status').eq('id', orderId).eq('mp_payment_id', paymentId).maybeSingle();
    if (readError) throw readError;
    if (orderToRefund && ['paid', 'paid_review'].includes(orderToRefund.status)) {
      // Primeiro estorna os pontos/cupom de forma idempotente; depois marca o pedido.
      // Se a atualização falhar, o reenvio do webhook pode repetir o estorno sem duplicá-lo.
      const { error: reverseError } = await db().rpc('reverse_loyalty_for_order', { p_order_id: orderId });
      if (reverseError) { console.error('[webhook] loyalty reversal', reverseError.message); return send(res, 500, { error: 'tente novamente' }); }
      const { error } = await db().from('orders')
        .update({ status: 'refunded', note: 'Pagamento ' + pay.status })
        .eq('id', orderId).eq('mp_payment_id', paymentId)
        .in('status', ['paid', 'paid_review']);
      if (error) throw error;
    }
    result = pay.status;
  }

  const { error: logError } = await db().from('webhook_events')
    .insert({ payment_id: paymentId, event: pay.status || 'unknown', result });
  if (logError) console.error('[webhook] falha ao registrar evento:', logError.message);
  return send(res, 200, { ok: true });
}, ['POST']);
