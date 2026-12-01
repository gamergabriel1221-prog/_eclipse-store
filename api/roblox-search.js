const { send, handler, body, rateLimit } = require('./_lib/shared');
module.exports = handler(async (req, res) => {
  rateLimit(req, 'roblox-search-ip', 30, 60 * 1000);
  const keyword = String(body(req).keyword || '').trim();
  if (keyword.length < 3 || keyword.length > 20) return send(res, 400, { error: 'Digite pelo menos 3 caracteres (máximo 20).' });
  const response = await fetch('https://users.roblox.com/v1/users/search?keyword=' + encodeURIComponent(keyword) + '&limit=10');
  if (!response.ok) throw Object.assign(new Error('Roblox search ' + response.status), { status: 502, public: 'A busca de jogadores do Roblox está indisponível. Tente novamente.' });
  const result = await response.json();
  const users = (result.data || []).slice(0, 10).map(user => ({ id: String(user.id), username: user.name, displayName: user.displayName || user.name, avatarUrl: null }));
  if (users.length) {
    try {
      const ids = users.map(user => user.id).join(',');
      const thumbs = await fetch('https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=' + encodeURIComponent(ids) + '&size=150x150&format=Png&isCircular=true');
      if (thumbs.ok) {
        const data = await thumbs.json();
        const byId = new Map((data.data || []).map(item => [String(item.targetId), item.imageUrl]));
        users.forEach(user => { user.avatarUrl = byId.get(user.id) || null; });
      }
    } catch (_) {}
  }
  send(res, 200, { users });
}, ['POST']);
