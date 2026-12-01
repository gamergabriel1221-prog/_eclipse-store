// Saldo e extrato de pontos do cliente autenticado.
const { db, requireUser, send, handler, rateLimit } = require('./_lib/shared');

module.exports = handler(async (req, res) => {
  rateLimit(req, 'loyalty-ip', 40, 60 * 1000);
  const { user } = await requireUser(req);
  rateLimit(req, 'loyalty-user', 20, 60 * 1000, user.id);
  const { data: balance, error: balanceError } = await db().rpc('loyalty_balance', { p_user: user.id });
  if (balanceError) throw balanceError;
  const { data, error } = await db().from('loyalty_transactions')
    .select('id,points,entry_type,description,created_at')
    .eq('user_id', user.id).order('created_at', { ascending: false }).limit(50);
  if (error) throw error;
  const rows = data || [];
  send(res, 200, { points: Math.max(0, Number(balance || 0)), transactions: rows });
}, ['GET']);
