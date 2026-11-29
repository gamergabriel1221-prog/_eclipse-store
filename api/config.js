// Entrega ao navegador SÓ o que é público por design (URL + chave pública).
// Proteção extra: se por engano a variável SUPABASE_ANON_KEY tiver uma chave SECRETA, recusa em vez de vazar.
const { send, handler, env, rateLimit } = require('./_lib/shared');

function looksSecret(k) {
  if (/^sb_secret_/.test(k)) return true;
  const p = k.split('.');
  if (p.length === 3) {
    try { return JSON.parse(Buffer.from(p[1], 'base64url').toString('utf8')).role === 'service_role'; } catch (e) { /* não é JWT */ }
  }
  return false;
}

module.exports = handler(async (req, res) => {
  rateLimit(req, 'config', 120, 60 * 1000);
  const url = env('SUPABASE_URL').trim().replace(/\/+$/, '');
  const key = env('SUPABASE_ANON_KEY').trim();
  if (looksSecret(key)) {
    console.error('[config] SUPABASE_ANON_KEY contém uma chave SECRETA. Troque pela chave pública (publishable/anon).');
    return send(res, 500, { error: 'Servidor mal configurado.' });
  }
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url)) {
    console.error('[config] SUPABASE_URL fora do formato esperado.');
    return send(res, 500, { error: 'Servidor mal configurado.' });
  }
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify({ supabaseUrl: url, supabaseAnonKey: key }));
}, ['GET']);
