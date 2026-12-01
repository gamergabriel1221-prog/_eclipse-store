// Busca automática de contas Roblox por prefixo; nunca solicita senha ou código.
const { send, handler, body, rateLimit } = require('./_lib/shared');

module.exports = handler(async (req, res) => {
  rateLimit(req, 'roblox-lookup-ip', 20, 60 * 1000);
  const username = String(body(req).username || '').trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return send(res, 400, { error: 'Digite pelo menos 3 caracteres do usuário Roblox.' });
  const url = 'https://users.roblox.com/v1/users/search?keyword=' + encodeURIComponent(username) + '&limit=10';
  const response = await fetch(url, { headers: { 'Accept': 'application/json' } });
  if (!response.ok) throw Object.assign(new Error('Roblox API ' + response.status), { status: 502, public: 'A pesquisa do Roblox está indisponível no momento. Tente novamente.' });
  const result = await response.json();
  const matches = (result.data || []).slice(0, 10);
  if (!matches.length) return send(res, 404, { error: 'Nenhuma conta encontrada com esse começo de nome.' });
  let thumbs = {};
  try {
    const ids = matches.map(u => String(u.id)).join(',');
    const avatarResponse = await fetch('https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' + encodeURIComponent(ids) + '&size=150x150&format=Png&isCircular=true');
    if (avatarResponse.ok) {
      const avatarData = await avatarResponse.json();
      for (const a of (avatarData.data || [])) thumbs[String(a.targetId)] = a.imageUrl || null;
    }
  } catch (_) { /* Resultados continuam disponíveis sem miniatura. */ }
  const users = matches.map(u => ({ id: String(u.id), username: u.name, displayName: u.displayName || u.name, avatarUrl: thumbs[String(u.id)] || null }));
  send(res, 200, { users });
}, ['POST']);
