// Pesquisa automática da conta Roblox pelo NOME DE USUÁRIO, usando as APIs públicas oficiais do Roblox:
//   users.roblox.com  -> POST /v1/usernames/users (usuário -> ID) e GET /v1/users/{id} (perfil público)
//   thumbnails.roblox.com -> GET /v1/users/avatar-headshot (foto do avatar)
// Nada é inventado: se o Roblox falhar, devolvemos erro. O cliente nunca envia link de perfil.
const { requireUser, send, handler, body, rateLimit } = require('./_lib/shared');
const { signProof } = require('./_lib/roblox');

const NAME = /^[A-Za-z0-9_]{3,20}$/;
const RBX_IMG = /^https:\/\/([a-z0-9-]+\.)*rbxcdn\.com\//i;   // a foto só pode vir do CDN do Roblox
const UNAVAILABLE = 'Não foi possível consultar o Roblox agora. Tente novamente em instantes.';
const wait = ms => new Promise(r => setTimeout(r, ms));

async function rfetch(url, opt = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(url, { ...opt, signal: ctrl.signal, headers: { Accept: 'application/json', 'User-Agent': 'EclipseStore/1.0', ...(opt.headers || {}) } });
    let json = null; try { json = await r.json(); } catch (e) { /* sem corpo */ }
    return { ok: r.ok, status: r.status, json };
  } finally { clearTimeout(t); }
}

module.exports = handler(async (req, res) => {
  rateLimit(req, 'roblox-ip', 40, 60 * 1000);
  const { user } = await requireUser(req);
  rateLimit(req, 'roblox-user', 15, 60 * 1000, user.id);

  const name = String(body(req).username || '').trim().replace(/^@/, '');
  if (/[\/\\.:]/.test(name)) return send(res, 400, { error: 'Digite só o nome de usuário, sem link.' });
  if (!NAME.test(name) || name.startsWith('_') || name.endsWith('_')) return send(res, 400, { error: 'Nome de usuário inválido. Use 3 a 20 letras, números ou _ (sem espaços).' });

  // 1) usuário -> ID
  let r1;
  try {
    r1 = await rfetch('https://users.roblox.com/v1/usernames/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ usernames: [name], excludeBannedUsers: true }) });
  } catch (e) { return send(res, 502, { error: UNAVAILABLE }); }
  if (r1.status === 429) return send(res, 503, { error: 'O Roblox está recebendo muitas consultas. Tente de novo em alguns segundos.' });
  if (!r1.ok || !r1.json || !Array.isArray(r1.json.data)) return send(res, 502, { error: UNAVAILABLE });
  const u = r1.json.data[0];
  if (!u || String(u.name || '').toLowerCase() !== name.toLowerCase()) return send(res, 404, { error: 'Usuário não encontrado. Confira o nome e tente de novo.' });
  if (!Number.isSafeInteger(u.id) || u.id <= 0 || !NAME.test(String(u.name))) return send(res, 502, { error: UNAVAILABLE });

  // 2) perfil público (nome de exibição, data de criação, selo)
  let displayName = String(u.displayName || u.name).slice(0, 60), created = null, verified = !!u.hasVerifiedBadge;
  try {
    const r2 = await rfetch('https://users.roblox.com/v1/users/' + u.id);
    if (r2.ok && r2.json && Number(r2.json.id) === u.id) {
      if (r2.json.isBanned) return send(res, 404, { error: 'Esta conta não está disponível para receber a entrega.' });
      displayName = String(r2.json.displayName || displayName).slice(0, 60);
      created = r2.json.created && !isNaN(Date.parse(r2.json.created)) ? new Date(r2.json.created).toISOString() : null;
      verified = !!r2.json.hasVerifiedBadge;
    }
  } catch (e) { /* segue só com os dados da primeira consulta */ }

  // 3) foto do avatar (tenta de novo se o Roblox ainda estiver gerando a imagem)
  let avatar = null;
  for (let i = 0; i < 2 && !avatar; i++) {
    try {
      const r3 = await rfetch('https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' + u.id + '&size=150x150&format=Png&isCircular=false');
      const t = r3.ok && r3.json && Array.isArray(r3.json.data) ? r3.json.data[0] : null;
      if (t && t.state === 'Completed' && typeof t.imageUrl === 'string' && RBX_IMG.test(t.imageUrl)) avatar = t.imageUrl;
      else if (t && t.state === 'Pending') await wait(700);
      else break;
    } catch (e) { break; }
  }

  const exp = Date.now() + 30 * 60 * 1000;
  send(res, 200, {
    id: String(u.id), username: u.name, displayName, created, verified, avatar,
    proof: signProof({ u: user.id, i: String(u.id), n: u.name, d: displayName, e: exp }),
    expiresAt: exp,
  });
}, ['POST']);
