// Pesquisa um nome de usuário na API pública do Roblox; não solicita login ou senha.
const { send, handler, body, rateLimit } = require('./_lib/shared');

module.exports = handler(async (req, res) => {
  rateLimit(req, 'roblox-lookup-ip', 20, 60 * 1000);
  const username = String(body(req).username || '').trim();
  if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) return send(res, 400, { error: 'Digite um nome de usuário Roblox válido (3 a 20 caracteres).' });
  const response = await fetch('https://users.roblox.com/v1/usernames/users', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ usernames: [username], excludeBannedUsers: false })
  });
  if (!response.ok) throw Object.assign(new Error('Roblox API ' + response.status), { status: 502, public: 'A pesquisa do Roblox está indisponível no momento. Tente novamente.' });
  const result = await response.json();
  const user = (result.data || []).find(x => String(x.name).toLowerCase() === username.toLowerCase());
  if (!user) return send(res, 404, { error: 'Não encontramos esse nome de usuário no Roblox. Confira a escrita.' });
  let avatarUrl = null;
  try {
    const avatarResponse = await fetch('https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' + encodeURIComponent(user.id) + '&size=150x150&format=Png&isCircular=true');
    if (avatarResponse.ok) {
      const avatarData = await avatarResponse.json();
      avatarUrl = avatarData.data?.[0]?.imageUrl || null;
    }
  } catch (_) { /* A busca continua válida se a miniatura estiver indisponível. */ }
  send(res, 200, { user: { id: String(user.id), username: user.name, displayName: user.displayName || user.name, avatarUrl } });
}, ['POST']);
