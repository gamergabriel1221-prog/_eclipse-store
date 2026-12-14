// Webhook do Mercado Pago. A confirmação só ocorre após validar assinatura,
// consultar o pagamento na API oficial e conferir conta, pedido, moeda e valor.
const { WebhookSignatureValidator, InvalidWebhookSignatureError } = require('mercadopago');
const { db, env, send, handler, rateLimit } = require('./_lib/shared');

function validSignature(req, dataId, isLive) {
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
  const requestUrl = new URL(req.url, 'https://' + (req.headers.host || 'localhost'));
  const queryDataId = (typeof q['data.id'] === 'string' ? q['data.id'] : requestUrl.searchParams.get('data.id')) || '';
  const isLive = b.live_mode === true;
  if (typeof b.live_mode !== 'boolean') {
    return send(res, 400, { error: 'modo da notificação inválido' });
  }
  const paymentId = /^[a-z0-9]+$/i.test(queryDataId) ? queryDataId.toLowerCase() : queryDataId;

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

  if (!validSignature(req, paymentId, isLive)) {
    return send(res, 401, { error: 'assinatura inválida' });
  }

  // Só notificações autenticadas são registradas. `provider` é informado explicitamente
  // para deixar a origem clara; o schema também possui um DEFAULT para esse campo.
  let eventLogId = null;
  const eventType = String(q.type || q.topic || b.type || b.topic || b.action || 'unknown');
  const recordResult = async (result) => {
    if (!eventLogId) return;
    try {
      const { error } = await db().from('webhook_events')
        .update({ result })
        .eq('id', eventLogId);
      if (error) console.error('[webhook] falha ao atualizar auditoria:', error.message);
    } catch (auditError) {
      // Auditoria nunca deve substituir o resultado do processamento do pagamento.
      console.error('[webhook] exceção ao atualizar auditoria:', auditError.message);
    }
  };
  const finish = async (result, status = 200, payload = { ok: true }) => {
    await recordResult(result);
    return send(res, status, payload);
  };

  const { data: eventRow, error: eventInsertError } = await db().from('webhook_events')
    .insert({
      provider: 'mercadopago',
      payment_id: paymentId || null,
      event: eventType,
      result: 'received',
    })
    .select('id')
    .single();
  if (eventInsertError) {
    // Não interrompe a confirmação do pagamento por uma falha de auditoria.
    console.error('[webhook] falha ao registrar recebimento:', eventInsertError.message);
  } else {
    eventLogId = eventRow.id;
  }

  try {
    const type = q.type || q.topic || b.type || b.topic;
    if (type !== 'payment' || !paymentId) {
      return finish('ignored:unsupported_event');
    }
  
    // O simulador usa IDs fictícios. Nunca consulta API nem altera pedidos em teste.
    if (!isLive) {
      return finish('test_notification');
    }
  
    const r = await fetch('https://api.mercadopago.com/v1/payments/' + encodeURIComponent(paymentId), {
      headers: { Authorization: 'Bearer ' + env('MP_ACCESS_TOKEN') },
    });
    if (!r.ok) {
      console.error('[webhook] MP respondeu', r.status);
      return finish('error:payment_api', 502, { error: 'tente novamente' });
    }
    const pay = await r.json();
    if (String(pay.id) !== paymentId) return finish('ignored:payment_id_mismatch');
  
    const accountResponse = await fetch('https://api.mercadopago.com/users/me', {
      headers: { Authorization: 'Bearer ' + env('MP_ACCESS_TOKEN') },
    });
    if (!accountResponse.ok) {
      return finish('error:account_validation', 502, { error: 'não foi possível validar a conta recebedora' });
    }
    const account = await accountResponse.json();
    if (!pay.collector_id || String(pay.collector_id) !== String(account.id)) {
      console.error('[webhook] conta recebedora divergente');
      return finish('ignored:collector_mismatch');
    }
  
    const orderId = String(pay.external_reference || '');
    let result = 'ignored:' + String(pay.status || 'unknown');
    if (orderId && pay.status === 'approved') {
      if (pay.currency_id !== 'BRL' || !Number.isFinite(Number(pay.transaction_amount))) {
        return finish('ignored:invalid_currency_or_amount');
      }
      const { data: order, error: orderError } = await db().from('orders')
        .select('id,total,status,mp_payment_id').eq('id', orderId).maybeSingle();
      if (orderError) throw orderError;
      if (!order) return finish('ignored:order_not_found');
  
      const paid = Math.round(Number(pay.transaction_amount) * 100);
      const expected = Math.round(Number(order.total) * 100);
      if (paid !== expected) {
        console.error('[webhook] valor divergente para pedido', orderId);
        return finish('ignored:amount_mismatch');
      }
      if (order.mp_payment_id && String(order.mp_payment_id) !== paymentId) {
        console.error('[webhook] pedido já vinculado a outro pagamento', orderId);
        return finish('ignored:payment_already_linked');
      }
  
      const { data, error } = await db().rpc('fulfill_order', {
        p_order_id: orderId, p_payment_id: paymentId, p_paid: Number(pay.transaction_amount),
      });
      if (error) {
        console.error('[webhook] fulfill', error.message);
        return finish('error:fulfill_order', 500, { error: 'tente novamente' });
      }
      result = (data && data.result) || 'ok';
    } else if (orderId && (pay.status === 'refunded' || pay.status === 'charged_back')) {
      const { error } = await db().from('orders')
        .update({ status: 'refunded', note: 'Pagamento ' + pay.status })
        .eq('id', orderId).eq('mp_payment_id', paymentId);
      if (error) throw error;
      result = pay.status;
    }
  
    return finish(result);
  } catch (processingError) {
    console.error('[webhook] falha no processamento:', processingError.message);
    await recordResult('error:processing');
    return send(res, 500, { error: 'tente novamente' });
  }
}, ['POST']);
