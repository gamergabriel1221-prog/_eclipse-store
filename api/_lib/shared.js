// Utilitários compartilhados pelas funções /api. Roda só no servidor (Vercel).
const { createClient } = require('@supabase/supabase-js');

function env(name) {
  const v = process.env[name];
  if (!v) throw Object.assign(new Error('Variável de ambiente ausente: ' + name), { status: 500, public: 'Servidor não configurado.' });
  return v;
}

let _admin;
// Cliente com service_role: ignora RLS. NUNCA vai para o navegador.
function db() {
  if (!_admin) {
    _admin = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false, autoRefreshToken: false } });
  }
  return _admin;
}

function bearer(req) {
  const h = req.headers['authorization'] || '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : '';
}

// Valida o token do Supabase Auth NO SERVIDOR e devolve { user, profile }.
async function requireUser(req) {
  const token = bearer(req);
  if (!token) throw Object.assign(new Error('auth'), { status: 401, public: 'Faça login para continuar.' });
  const { data, error } = await db().auth.getUser(token);
  if (error || !data || !data.user) throw Object.assign(new Error('auth'), { status: 401, public: 'Sessão inválida. Entre novamente.' });
  const { data: profile } = await db().from('profiles').select('id,email,name,role').eq('id', data.user.id).maybeSingle();
  return { user: data.user, profile: profile || { id: data.user.id, email: data.user.email, role: 'customer' } };
}

async function requireAdmin(req) {
  const ctx = await requireUser(req);
  if (!ctx.profile || ctx.profile.role !== 'admin') throw Object.assign(new Error('forbidden'), { status: 403, public: 'Acesso restrito a administradores.' });
  return ctx;
}

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}

// Envolve o handler: trata erros sem vazar detalhes internos.
function handler(fn, methods) {
  return async (req, res) => {
    try {
      if (methods && !methods.includes(req.method)) { res.setHeader('Allow', methods.join(', ')); return send(res, 405, { error: 'Método não permitido' }); }
      await fn(req, res);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error('[api]', req.url, e && e.message);
      if (e && e.retryAfter) res.setHeader('Retry-After', String(e.retryAfter));
      send(res, status, { error: (e && e.public) || 'Erro interno. Tente novamente.' });
    }
  };
}

function body(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch { return {}; }
}

const siteUrl = () => (process.env.SITE_URL || '').replace(/\/+$/, '');

// ---- Limite de requisições (em memória, por instância do servidor) ----
// Barra rajadas e abuso por IP ou por usuário. Para limite global entre instâncias, use também o Vercel Firewall.
const buckets = new Map();
function clientIp(req) {
  const h = req.headers || {};
  const v = h['x-vercel-forwarded-for'] || h['x-forwarded-for'] || '';
  return String(v).split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || 'desconhecido';
}
function rateLimit(req, scope, max, windowMs, id) {
  const key = scope + ':' + (id || clientIp(req));
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.reset <= now) { b = { n: 0, reset: now + windowMs }; buckets.set(key, b); }
  b.n++;
  if (buckets.size > 5000) for (const [k, v] of buckets) if (v.reset <= now) buckets.delete(k);
  if (b.n > max) {
    throw Object.assign(new Error('rate'), { status: 429, retryAfter: Math.max(1, Math.ceil((b.reset - now) / 1000)), public: 'Muitas tentativas. Aguarde um pouco e tente de novo.' });
  }
}
const _resetLimits = () => buckets.clear();

module.exports = { db, env, requireUser, requireAdmin, send, handler, body, siteUrl, rateLimit, clientIp, _resetLimits };
