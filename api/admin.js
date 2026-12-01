// Painel administrativo. TODA ação exige token válido + papel 'admin' conferido no banco.
const { db, requireAdmin, send, handler, body, rateLimit } = require('./_lib/shared');

const ID = /^[\w-]{1,64}$/;
const B64 = /^[A-Za-z0-9+/]+={0,2}$/;
const needId = v => { if (typeof v !== 'string' && typeof v !== 'number') throw Object.assign(new Error('bad'), { status: 400, public: 'Identificador inválido.' }); const x = String(v); if (!ID.test(x)) throw Object.assign(new Error('bad'), { status: 400, public: 'Identificador inválido.' }); return x; };

const CATS = ['blox', 'gp', 'ff', 'xit', 'roblox', 'outros'];
const str = (v, n) => (v == null ? null : String(v).slice(0, n));
// Só PNG, JPEG ou WebP em base64 válido (SVG é bloqueado: pode carregar código).
const dataImg = (v, max) => { if (typeof v !== 'string' || v.length > max) return null; const m = v.match(/^data:image\/(png|jpeg|webp);base64,([\s\S]+)$/); return m && B64.test(m[2]) ? v : null; };

function clean(p) {
  const price = Number(p.price);
  if (!p.name || !String(p.name).trim() || !isFinite(price) || price < 0) throw Object.assign(new Error('bad'), { status: 400, public: 'Nome e preço válidos são obrigatórios.' });
  if (!CATS.includes(p.category)) throw Object.assign(new Error('bad'), { status: 400, public: 'Categoria inválida.' });
  return {
    category: p.category, name: str(p.name, 200).trim(), price: Math.round(price * 100) / 100,
    old_price: Number(p.old_price) > 0 ? Math.round(Number(p.old_price) * 100) / 100 : null,
    description: str(p.description, 1000) || '', details: str(p.details, 4000) || '', icon: str(p.icon, 16) || '🎮',
    icon_image: dataImg(p.icon_image, 120000), image: dataImg(p.image, 400000),
    banner: Array.isArray(p.banner) ? p.banner.slice(0, 3).map(x => str(x, 80) || '') : null,
    section: str(p.section, 80) || null, price_from: !!p.price_from, active: p.active !== false,
  };
}

const actions = {
  async products() {
    const { data, error } = await db().from('products').select('*').order('created_at', { ascending: true });
    if (error) throw error;
    const { data: cnt } = await db().rpc('stock_counts');
    const counts = {}; (cnt || []).forEach(r => { counts[r.product_id] = Number(r.n); });
    return { products: data, counts };
  },
  async save({ product }) {
    const row = clean(product || {});
    if (product.id) {
      const { data, error } = await db().from('products').update(row).eq('id', needId(product.id)).select().single();
      if (error) throw error; return { product: data };
    }
    const { data, error } = await db().from('products').insert(row).select().single();
    if (error) throw error; return { product: data };
  },
  async remove({ id }) {
    id = needId(id);
    const { count: c1 } = await db().from('order_items').select('*', { count: 'exact', head: true }).eq('product_id', id);
    const { count: c2 } = await db().from('product_stock').select('*', { count: 'exact', head: true }).eq('product_id', id);
    if ((c1 || 0) + (c2 || 0) > 0) {  // tem histórico/estoque: arquiva em vez de apagar
      await db().from('products').update({ active: false }).eq('id', id);
      return { archived: true };
    }
    const { error } = await db().from('products').delete().eq('id', id);
    if (error) throw error; return { deleted: true };
  },
  // Importa o catálogo local sem duplicar (compara por categoria + nome) e sem apagar nada.
  async import({ products }) {
    if (!Array.isArray(products) || products.length > 200) throw Object.assign(new Error('bad'), { status: 400, public: 'Lista inválida.' });
    const { data: ex } = await db().from('products').select('name,category');
    const seen = new Set((ex || []).map(p => p.category + '|' + p.name));
    const rows = []; 
    for (const p of products) { try { const r = clean(p); if (!seen.has(r.category + '|' + r.name)) { rows.push(r); seen.add(r.category + '|' + r.name); } } catch {} }
    if (rows.length) { const { error } = await db().from('products').insert(rows); if (error) throw error; }
    return { imported: rows.length, skipped: products.length - rows.length };
  },
  async stock_add({ product_id, lines }) {
    product_id = needId(product_id);
    const items = String(lines || '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 500).map(l => {
      const [secret, note] = l.split('|').map(x => x.trim()); return { product_id, secret: secret.slice(0, 500), note: note ? note.slice(0, 300) : null };
    }).filter(x => x.secret);
    if (!items.length) throw Object.assign(new Error('bad'), { status: 400, public: 'Nenhum item válido.' });
    const { error } = await db().from('product_stock').insert(items);
    if (error) throw error; return { added: items.length };
  },
  async stock_list({ product_id }) {
    product_id = needId(product_id);
    const { data, error } = await db().from('product_stock').select('id,secret,note,status,created_at').eq('product_id', product_id).in('status', ['available', 'reserved']).order('created_at').limit(300);
    if (error) throw error; return { items: data };
  },
  async stock_remove({ id }) {
    id = needId(id);
    const { error } = await db().from('product_stock').delete().eq('id', id).eq('status', 'available');
    if (error) throw error; return { ok: true };
  },
  async reviews() {
    const { data, error } = await db().from('reviews').select('id,author,rating,body,created_at').order('created_at', { ascending: false }).limit(100);
    if (error) throw error; return { reviews: data };
  },
  async review_delete({ id }) {
    id = needId(id);
    const { error } = await db().from('reviews').delete().eq('id', id);
    if (error) throw error; return { ok: true };
  },
  // Resumo para o painel: vendas, receita, pedidos e estoque.
  async stats() {
    const { data: ords, error } = await db().from('orders').select('id,email,status,total,created_at,order_items(product_name)').order('created_at', { ascending: false }).limit(500);
    if (error) throw error;
    const { data: prods } = await db().from('products').select('id,active');
    const { data: cnt } = await db().rpc('stock_counts');
    const counts = {}; (cnt || []).forEach(r => { counts[r.product_id] = Number(r.n); });
    const list = ords || [], n = st => list.filter(o => o.status === st).length;
    const ativos = (prods || []).filter(p => p.active);
    return {
      orders: { total: list.length, paid: n('paid'), pending: n('pending'), review: n('paid_review'), expired: n('expired') },
      revenue: Math.round(list.filter(o => o.status === 'paid').reduce((a, o) => a + Number(o.total || 0), 0) * 100) / 100,
      productsActive: ativos.length,
      stockTotal: Object.values(counts).reduce((a, b) => a + b, 0),
      outOfStock: ativos.filter(p => !(counts[String(p.id)] > 0)).length,
      recent: list.slice(0, 8),
    };
  },
  // Confere se o Mercado Pago está configurado e se a credencial é aceita. NUNCA devolve o token.
  async mp_status() {
    const env = { token: !!process.env.MP_ACCESS_TOKEN, secret: !!process.env.MP_WEBHOOK_SECRET, site: !!process.env.SITE_URL };
    let valid = null, account = null;
    if (env.token) {
      try {
        const r = await fetch('https://api.mercadopago.com/users/me', { headers: { Authorization: 'Bearer ' + process.env.MP_ACCESS_TOKEN } });
        valid = r.ok;
        if (r.ok) { const j = await r.json(); account = { nickname: j.nickname ? String(j.nickname).slice(0, 60) : null, country: j.site_id || null }; }
      } catch (e) { valid = false; }
    }
    return { env, valid, account, webhookUrl: (process.env.SITE_URL || '').replace(/\/+$/, '') + '/api/webhook' };
  },
  async coupons() {
    const { data, error } = await db().from('coupons').select('id,code,discount_type,discount_value,min_order,max_uses,uses_count,active,starts_at,expires_at,created_at').order('created_at', { ascending: false });
    if (error) throw error; return { coupons: data || [] };
  },
  async coupon_save({ coupon }) {
    const c = coupon || {};
    const code = String(c.code || '').trim().toUpperCase();
    const type = c.discount_type === 'percent' ? 'percent' : c.discount_type === 'fixed' ? 'fixed' : '';
    const value = Number(c.discount_value), min = Number(c.min_order || 0);
    const max = c.max_uses == null || c.max_uses === '' ? null : Number(c.max_uses);
    if (!/^[A-Z0-9_-]{3,40}$/.test(code) || !type || !Number.isFinite(value) || value <= 0 || value > (type === 'percent' ? 100 : 100000) || !Number.isFinite(min) || min < 0 || (max !== null && (!Number.isInteger(max) || max < 1))) {
      throw Object.assign(new Error('bad'), { status: 400, public: 'Confira o código, desconto, valor mínimo e limite de usos.' });
    }
    const row = { code, discount_type: type, discount_value: Math.round(value * 100) / 100, min_order: Math.round(min * 100) / 100, max_uses: max, active: c.active !== false, starts_at: c.starts_at || null, expires_at: c.expires_at || null };
    if (row.starts_at && Number.isNaN(Date.parse(row.starts_at))) throw Object.assign(new Error('bad'), { status: 400, public: 'Data inicial inválida.' });
    if (row.expires_at && Number.isNaN(Date.parse(row.expires_at))) throw Object.assign(new Error('bad'), { status: 400, public: 'Data final inválida.' });
    if (row.starts_at && row.expires_at && Date.parse(row.expires_at) <= Date.parse(row.starts_at)) throw Object.assign(new Error('bad'), { status: 400, public: 'A data final precisa ser posterior à inicial.' });
    if (c.id) {
      const { data, error } = await db().from('coupons').update(row).eq('id', Number(c.id)).select().single();
      if (error) { if (String(error.code) === '23505') throw Object.assign(new Error('duplicate'), { status: 409, public: 'Já existe um cupom com esse código.' }); throw error; }
      return { coupon: data };
    }
    const { data, error } = await db().from('coupons').insert(row).select().single();
    if (error) {
      if (String(error.code) === '23505') throw Object.assign(new Error('duplicate'), { status: 409, public: 'Já existe um cupom com esse código.' });
      throw error;
    }
    return { coupon: data };
  },
  async coupon_disable({ id }) {
    if (!/^\\d{1,12}$/.test(String(id || ''))) throw Object.assign(new Error('bad'), { status: 400, public: 'Identificador inválido.' });
    const { error } = await db().from('coupons').update({ active: false }).eq('id', Number(id));
    if (error) throw error; return { ok: true };
  },
  async coupons() {
    const { data, error } = await db().from('coupons').select('id,code,discount_type,discount_value,min_order,max_uses,uses_count,active,starts_at,expires_at,created_at').order('created_at', { ascending: false });
    if (error) throw error; return { coupons: data || [] };
  },
  async coupon_save({ coupon }) {
    const c = coupon || {};
    const code = String(c.code || '').trim().toUpperCase();
    const type = c.discount_type === 'percent' ? 'percent' : c.discount_type === 'fixed' ? 'fixed' : '';
    const value = Number(c.discount_value), min = Number(c.min_order || 0);
    const max = c.max_uses == null || c.max_uses === '' ? null : Number(c.max_uses);
    if (!/^[A-Z0-9_-]{3,40}$/.test(code) || !type || !Number.isFinite(value) || value <= 0 || value > (type === 'percent' ? 99.99 : 100000) || !Number.isFinite(min) || min < 0 || (max !== null && (!Number.isInteger(max) || max < 1))) {
      throw Object.assign(new Error('bad'), { status: 400, public: 'Confira o código, desconto, valor mínimo e limite de usos.' });
    }
    const row = { code, discount_type: type, discount_value: Math.round(value * 100) / 100, min_order: Math.round(min * 100) / 100, max_uses: max, active: c.active !== false, starts_at: c.starts_at || null, expires_at: c.expires_at || null };
    if (row.starts_at && Number.isNaN(Date.parse(row.starts_at))) throw Object.assign(new Error('bad'), { status: 400, public: 'Data inicial inválida.' });
    if (row.expires_at && Number.isNaN(Date.parse(row.expires_at))) throw Object.assign(new Error('bad'), { status: 400, public: 'Data final inválida.' });
    if (row.starts_at && row.expires_at && Date.parse(row.expires_at) <= Date.parse(row.starts_at)) throw Object.assign(new Error('bad'), { status: 400, public: 'A data final precisa ser posterior à inicial.' });
    if (c.id) { const { data, error } = await db().from('coupons').update(row).eq('id', Number(c.id)).select().single(); if (error) throw error; return { coupon: data }; }
    const { data, error } = await db().from('coupons').insert(row).select().single();
    if (error) { if (String(error.code) === '23505') throw Object.assign(new Error('duplicate'), { status: 409, public: 'Já existe um cupom com esse código.' }); throw error; }
    return { coupon: data };
  },
  async coupon_disable({ id }) {
    if (!/^[0-9]{1,12}$/.test(String(id || ''))) throw Object.assign(new Error('bad'), { status: 400, public: 'Identificador inválido.' });
    const { error } = await db().from('coupons').update({ active: false }).eq('id', Number(id));
    if (error) throw error; return { ok: true };
  },
  async set_active({ id, active }) {
    id = needId(id);
    const { error } = await db().from('products').update({ active: active === true }).eq('id', id);
    if (error) throw error; return { ok: true };
  },
  async set_price({ id, price }) {
    id = needId(id);
    const v = Number(price);
    if (!isFinite(v) || v < 0 || v > 100000) throw Object.assign(new Error('bad'), { status: 400, public: 'Preço inválido.' });
    const { error } = await db().from('products').update({ price: Math.round(v * 100) / 100 }).eq('id', id);
    if (error) throw error; return { ok: true };
  },
  async orders() {
    const { data, error } = await db().from('orders').select('id,email,status,total,created_at,paid_at,note,order_items(product_name)').order('created_at', { ascending: false }).limit(100);
    if (error) throw error; return { orders: data };
  },
  async roblox_deliveries() {
    const { data, error } = await db().from('order_items')
      .select('id,product_name,roblox_username,roblox_user_id,delivery_status,delivered_at,orders!inner(id,email,status,created_at,paid_at)')
      .not('roblox_username', 'is', null).limit(300);
    if (error) throw error;
    return { deliveries: data || [] };
  },
  async roblox_mark_delivered({ id }) {
    id = needId(id);
    const { data, error } = await db().from('order_items')
      .select('id,delivery_status,orders!inner(status)')
      .eq('id', id).not('roblox_username', 'is', null).single();
    if (error) throw error;
    const order = Array.isArray(data.orders) ? data.orders[0] : data.orders;
    if (!order || order.status !== 'paid') throw Object.assign(new Error('bad'), { status: 409, public: 'Só é possível marcar a entrega depois da confirmação do pagamento.' });
    if (data.delivery_status === 'delivered') return { ok: true, already: true };
    const { error: updateError } = await db().from('order_items')
      .update({ delivery_status: 'delivered', delivered_at: new Date().toISOString() }).eq('id', id);
    if (updateError) throw updateError;
    return { ok: true };
  },
};

module.exports = handler(async (req, res) => {
  rateLimit(req, 'admin-ip', 120, 60 * 1000);
  let ctx;
  try { ctx = await requireAdmin(req); }
  catch (e) { if (e.status === 401 || e.status === 403) rateLimit(req, 'admin-fail', 10, 10 * 60 * 1000); throw e; }  // tentativas negadas contam mais rápido
  rateLimit(req, 'admin-user', 120, 60 * 1000, ctx.user.id);
  const b = body(req);
  const fn = actions[b.action];
  if (!fn) return send(res, 400, { error: 'Ação inválida.' });
  send(res, 200, await fn(b));
}, ['POST']);
