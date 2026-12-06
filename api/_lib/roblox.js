// Comprovante assinado da conta Roblox confirmada.
// O navegador nunca consegue inventar um ID: só vale o que o NOSSO servidor consultou no Roblox e assinou,
// preso ao usuário logado e com validade curta.
const crypto = require('crypto');

function key() {
  const base = process.env.ROBLOX_PROOF_SECRET || (process.env.SUPABASE_SERVICE_ROLE_KEY ? 'roblox-proof|' + process.env.SUPABASE_SERVICE_ROLE_KEY : '');
  if (!base) throw Object.assign(new Error('sem chave'), { status: 500, public: 'Servidor não configurado.' });
  return crypto.createHash('sha256').update(base).digest();
}
const b64 = v => Buffer.from(v).toString('base64url');

function signProof(payload) {
  const body = b64(JSON.stringify(payload));
  return body + '.' + crypto.createHmac('sha256', key()).update(body).digest('base64url');
}

// Devolve { id, username, displayName } se o comprovante é autêntico, não expirou e pertence a este usuário.
function verifyProof(token, userId) {
  if (typeof token !== 'string' || token.length > 700) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = crypto.createHmac('sha256', key()).update(body).digest('base64url');
  const a = Buffer.from(expected), b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let p; try { p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (e) { return null; }
  if (!p || p.u !== userId || !(Number(p.e) > Date.now())) return null;
  if (!/^[0-9]{1,20}$/.test(String(p.i)) || !/^[A-Za-z0-9_]{3,20}$/.test(String(p.n))) return null;
  return { id: String(p.i), username: String(p.n), displayName: String(p.d || p.n).slice(0, 60) };
}

module.exports = { signProof, verifyProof };
