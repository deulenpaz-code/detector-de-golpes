'use strict';
/**
 * Detector de Golpes — versão pública de produção (código implantável)
 * Node.js sem dependências externas. Requer Node 18+ (fetch nativo); recomendado Node 22/24.
 *
 * Pagamento: Checkout Integrado InfinitePay.
 *  - Servidor cria link: POST {INFINITEPAY_API_BASE}/links
 *  - Webhook avisa; servidor confirma: POST {INFINITEPAY_API_BASE}/payment_check
 *  - VIP só ativa se payment_check responder paid:true e o valor bater (R$ 14,90 = 1490 centavos).
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');

const CONFIG = {
  port: Number(process.env.PORT || 3000),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/+$/, ''),
  handle: process.env.INFINITEPAY_HANDLE || 'arantedev',
  apiKey: process.env.INFINITEPAY_API_KEY || '',
  apiBase: (process.env.INFINITEPAY_API_BASE || 'https://api.checkout.infinitepay.io').replace(/\/+$/, ''),
  sessionSecret: process.env.SESSION_SECRET || '',
  dataFile: process.env.DATA_FILE || path.join(ROOT, 'data', 'db.json'),
  vipPriceCents: 1490,
  vipDays: 30,
};
if (!CONFIG.sessionSecret) {
  CONFIG.sessionSecret = crypto.randomBytes(32).toString('hex');
  console.warn('[aviso] SESSION_SECRET não definido: sessões serão invalidadas a cada reinício. Defina em produção.');
}

const QUOTAS = {
  free: { link: 10, contact: 5, screenshot: 5 },
  vip: { link: 100, contact: 100, screenshot: 100 },
};
const CREDIT_LABEL = { link: 'links', contact: 'contatos', screenshot: 'capturas de tela' };

// ---------------------------------------------------------------- banco (JSON)
let db = loadDb();
let writeQueue = Promise.resolve();

function emptyDb() { return { users: [], sessions: [], orders: [], analyses: [], reports: [] }; }
function loadDb() {
  try {
    const raw = fs.readFileSync(CONFIG.dataFile, 'utf8');
    const parsed = JSON.parse(raw);
    return Object.assign(emptyDb(), parsed);
  } catch { return emptyDb(); }
}
function saveDb() {
  const snapshot = JSON.stringify(db, null, 2);
  writeQueue = writeQueue.then(async () => {
    await fs.promises.mkdir(path.dirname(CONFIG.dataFile), { recursive: true });
    const tmp = CONFIG.dataFile + '.tmp';
    await fs.promises.writeFile(tmp, snapshot, 'utf8');
    await fs.promises.rename(tmp, CONFIG.dataFile); // escrita atômica
  }).catch((e) => console.error('[erro] salvar banco:', e.message));
  return writeQueue;
}

// ---------------------------------------------------------------- utilidades
const now = () => Date.now();
const iso = (t) => new Date(t).toISOString();
function sha256(s) { return crypto.createHash('sha256').update(String(s)).digest('hex'); }
function sign(value) { return crypto.createHmac('sha256', CONFIG.sessionSecret).update(value).digest('hex'); }
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}
function publicUser(u) {
  return {
    id: u.id, name: u.name, email: u.email, plan: u.plan,
    balances: { ...u.balances }, quotas: { ...QUOTAS[u.plan] },
    vipExpiresAt: u.vipExpiresAt ? iso(u.vipExpiresAt) : null,
    createdAt: iso(u.createdAt),
  };
}
/** Se o VIP expirou, volta ao Free com saldo novo. Retorna true se mudou. */
function applyExpiry(user) {
  if (user.plan === 'vip' && user.vipExpiresAt && user.vipExpiresAt <= now()) {
    user.plan = 'free';
    user.balances = { ...QUOTAS.free };
    user.vipExpiresAt = null;
    return true;
  }
  return false;
}
function activateVip(user) {
  user.plan = 'vip';
  user.balances = { ...QUOTAS.vip };
  user.vipExpiresAt = now() + CONFIG.vipDays * 24 * 60 * 60 * 1000;
}

// rate limit simples em memória (por IP + rota)
const rateBuckets = new Map();
function rateLimited(key, limit, windowMs) {
  const t = now();
  const arr = (rateBuckets.get(key) || []).filter((x) => t - x < windowMs);
  arr.push(t);
  rateBuckets.set(key, arr);
  return arr.length > limit;
}

// ---------------------------------------------------------------- análise de risco
const OFFICIAL_DOMAINS = [
  'shopee.com.br', 'mercadolivre.com.br', 'amazon.com.br', 'magazineluiza.com.br',
  'americanas.com.br', 'casasbahia.com.br', 'nubank.com.br', 'itau.com.br',
  'bradesco.com.br', 'santander.com.br', 'bb.com.br', 'caixa.gov.br', 'gov.br',
  'correios.com.br', 'pix.bcb.gov.br', 'bcb.gov.br', 'google.com', 'youtube.com',
  'instagram.com', 'facebook.com', 'whatsapp.com', 'tiktok.com',
];
const BRAND_WORDS = ['shopee', 'mercadolivre', 'mercado-livre', 'amazon', 'magalu', 'nubank',
  'itau', 'bradesco', 'santander', 'correios', 'americanas', 'casasbahia', 'pix', 'banco'];
const SUSPICIOUS_TLDS = ['.xyz', '.top', '.click', '.online', '.site', '.fun', '.icu', '.buzz', '.live', '.shop', '.store', '.vip', '.win', '.loan'];
const SHORTENERS = ['bit.ly', 'tinyurl.com', 'cutt.ly', 'rebrand.ly', 'is.gd', 't.co', 'encurtador.dev', 'abre.ai'];

function extractDomains(text) {
  const matches = String(text).toLowerCase().match(/\b(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:\/[^\s]*)?/g) || [];
  return [...new Set(matches.map((m) => m.replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0]))];
}
function extractIdentifiers(text) {
  const t = String(text).toLowerCase();
  const ids = new Set(extractDomains(t));
  const digits = t.replace(/\D/g, '');
  if (digits.length >= 10 && digits.length <= 13) ids.add(digits);
  for (const m of t.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g) || []) ids.add(m);
  for (const m of t.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) || []) ids.add(m);
  return [...ids];
}

function classifyCredit(kind, text, hasScreenshot) {
  if (hasScreenshot || kind === 'screenshot') return 'screenshot';
  if (kind === 'link' || kind === 'contact') return kind;
  const t = String(text).trim();
  const digits = t.replace(/\D/g, '');
  const hasUrl = /https?:\/\/|www\.|\b[a-z0-9-]+\.[a-z]{2,}\b/i.test(t);
  const looksContact =
    /^\+?[\d\s().-]{10,}$/.test(t) ||                       // telefone
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t) ||                 // e-mail / chave Pix
    /^[0-9a-f-]{36}$/i.test(t) ||                           // chave Pix aleatória
    /^@[\w.]+$/.test(t) ||                                  // perfil
    (!hasUrl && digits.length >= 10 && digits.length <= 13 && t.length <= 40);
  return looksContact ? 'contact' : 'link';
}

function analyzeRisk(text, userReports) {
  const raw = String(text || '');
  const t = raw.toLowerCase();
  const domains = extractDomains(t);
  const signals = [];
  let score = 0;
  const add = (points, label) => { score += points; signals.push({ points, label }); };

  const official = domains.some((d) => OFFICIAL_DOMAINS.some((o) => d === o || d.endsWith('.' + o)));
  if (official) add(-35, 'Domínio oficial reconhecido. Confira mesmo assim se o endereço está digitado igual ao oficial.');

  for (const d of domains) {
    if (SHORTENERS.includes(d)) add(20, `Link encurtado (${d}) esconde o destino real.`);
    if (SUSPICIOUS_TLDS.some((tld) => d.endsWith(tld))) add(20, `Domínio com final pouco usado por empresas sérias (${d}).`);
    const brand = BRAND_WORDS.find((b) => d.includes(b));
    const isOfficialBrand = OFFICIAL_DOMAINS.some((o) => d === o || d.endsWith('.' + o));
    if (brand && !isOfficialBrand) add(30, `O endereço imita uma marca conhecida ("${brand}"), mas não é o domínio oficial dela.`);
    if ((d.match(/-/g) || []).length >= 2) add(10, `Endereço cheio de hífens (${d}), padrão comum em site falso.`);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(d)) add(25, 'Endereço é só um número de IP, sem nome de empresa.');
  }
  if (/https?:\/\//.test(t) && !/https:\/\//.test(t)) add(10, 'Link sem HTTPS (sem o cadeado de segurança).');

  if (/(pr[êe]mio|ganhou|premiado|sorteio|contemplado|resgatar|recompensa)/.test(t)) add(25, 'Promessa de prêmio ou dinheiro fácil.');
  if (/(taxa|pague|pagamento|pix|dep[óo]sito|transfer[êe]ncia).{0,60}(liberar|resgatar|receber|desbloquear|ativar)/.test(t) ||
      /(liberar|resgatar|receber).{0,60}(taxa|pague|pix)/.test(t)) {
    add(35, 'Pede pagar antes para liberar prêmio/dinheiro. Empresa séria não cobra taxa para entregar prêmio.');
  }
  if (/(urgente|hoje|agora|imediatamente|[úu]ltima chance|expira|vence em|restam|s[óo] hoje)/.test(t)) add(15, 'Urgência para você agir sem pensar.');
  if (/(senha|c[óo]digo de verifica|token|cvv|n[úu]mero do cart[ãa]o|dados banc[áa]rios)/.test(t)) add(35, 'Pede senha, código ou dados do cartão. Banco nunca pede isso por mensagem.');
  if (/(central do banco|setor de seguran[çc]a|conta (ser[áa]|foi) (bloqueada|suspensa)|compra suspeita)/.test(t)) add(25, 'Imita central do banco ou ameaça bloquear sua conta.');
  if (/(desconto de (7|8|9)\d\s?%|90%\s?off|gr[áa]tis|de gra[çc]a)/.test(t)) add(20, 'Desconto bom demais para ser verdade.');
  if (/(lucro garantido|retorno garantido|dobre seu|investimento seguro|renda garantida)/.test(t)) add(30, 'Promessa de lucro garantido, clássico de golpe financeiro.');
  if (/(cupom|vale|voucher|brinde)/.test(t) && domains.length) add(10, 'Cupom/brinde levando para site fora do oficial.');
  if (/(emprego|vaga|trabalhe de casa).{0,80}(pague|taxa|pix|dep[óo]sito)/.test(t)) add(30, 'Vaga de emprego pedindo pagamento antes de contratar.');

  const identifiers = extractIdentifiers(raw);
  const reported = identifiers.filter((id) => userReports.some((r) => r.identifier === id));
  if (reported.length) add(35, `Identificador já denunciado por você antes: ${reported.join(', ')}.`);

  if (!signals.length) add(5, 'Nenhum sinal clássico encontrado, mas isso não garante que é seguro.');
  score = Math.max(0, Math.min(100, score));
  const level = score >= 70 ? 'Golpe muito provável' : score >= 40 ? 'Risco alto' : score >= 20 ? 'Atenção' : 'Risco baixo';
  const recommendation = score >= 40
    ? 'Não pague, não clique e não passe código nenhum. Se for banco/loja, abra o aplicativo oficial você mesmo e confira por lá.'
    : score >= 20
      ? 'Desconfie: confirme pelo canal oficial da empresa antes de pagar ou clicar.'
      : 'Parece menos arriscado, mas confira o endereço e o recebedor antes de confirmar qualquer Pix.';
  return { score, level, signals, recommendation, domains, identifiers };
}

// ---------------------------------------------------------------- InfinitePay
async function infinitePay(pathname, payload) {
  const headers = { 'Content-Type': 'application/json' };
  if (CONFIG.apiKey) headers['X-Api-Key'] = CONFIG.apiKey;
  const res = await fetch(CONFIG.apiBase + pathname, {
    method: 'POST', headers, body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, ok: res.ok, data };
}

/**
 * Confirma um pedido na InfinitePay e ativa o VIP somente com paid:true
 * e valor igual ao preço do VIP. Idempotente: pedido já pago não ativa de novo.
 */
async function confirmOrder(order, { transaction_nsu, slug } = {}) {
  if (order.status === 'paid') return { paid: true, already: true };
  if (transaction_nsu) order.transaction_nsu = transaction_nsu;
  if (slug) order.slug = slug;
  if (!order.transaction_nsu || !order.slug) {
    return { paid: false, reason: 'missing_transaction' };
  }
  const { ok, data } = await infinitePay('/payment_check', {
    handle: CONFIG.handle,
    order_nsu: order.order_nsu,
    transaction_nsu: order.transaction_nsu,
    slug: order.slug,
  });
  const amount = Number(data.amount ?? data.paid_amount ?? 0);
  const paidAmount = Number(data.paid_amount ?? data.amount ?? 0);
  const confirmed = ok && data.success !== false && data.paid === true &&
    amount === CONFIG.vipPriceCents && paidAmount >= CONFIG.vipPriceCents;
  if (!confirmed) {
    order.status = data.paid === false ? 'payment_not_confirmed' : order.status;
    await saveDb();
    return { paid: false, reason: 'not_paid', check: { paid: data.paid === true, amount, paidAmount } };
  }
  const user = db.users.find((u) => u.id === order.userId);
  if (!user) return { paid: false, reason: 'user_not_found' };
  order.status = 'paid';
  order.paidAt = now();
  order.captureMethod = data.capture_method || null;
  activateVip(user);
  await saveDb();
  return { paid: true, already: false };
}

// ---------------------------------------------------------------- HTTP
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('body_too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('invalid_json')); }
    });
    req.on('error', reject);
  });
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function sessionUser(req) {
  const cookie = parseCookies(req).dg_session || '';
  const [token, sig] = cookie.split('.');
  if (!token || !sig || !safeEqual(sig, sign(token))) return null;
  const session = db.sessions.find((s) => s.idHash === sha256(token) && s.expiresAt > now());
  if (!session) return null;
  return db.users.find((u) => u.id === session.userId) || null;
}
async function startSession(res, user) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions = db.sessions.filter((s) => s.expiresAt > now());
  db.sessions.push({ idHash: sha256(token), userId: user.id, expiresAt: now() + 30 * 24 * 3600 * 1000 });
  await saveDb();
  res.setHeader('Set-Cookie',
    `dg_session=${token}.${sign(token)}; HttpOnly; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax` +
    (CONFIG.publicUrl.startsWith('https://') ? '; Secure' : ''));
}
function publicBase(req) {
  if (CONFIG.publicUrl) return CONFIG.publicUrl;
  const proto = req.headers['x-forwarded-proto'] || 'http';
  return `${proto}://${req.headers.host}`;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
function serveStatic(req, res, pathname) {
  const file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const full = path.normalize(path.join(PUBLIC_DIR, file));
  if (!full.startsWith(PUBLIC_DIR) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    // SPA: rotas como /pagamento/retorno caem no index
    const index = path.join(PUBLIC_DIR, 'index.html');
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
    return res.end(fs.readFileSync(index));
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream' });
  res.end(fs.readFileSync(full));
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  const ip = req.socket.remoteAddress || 'local';

  if (p === '/api/health') return sendJson(res, 200, { ok: true, service: 'detector-de-golpes' });

  // ------------------------------------------------ webhook InfinitePay (sem login)
  if (p === '/api/webhooks/infinitepay' && req.method === 'POST') {
    let body;
    try { body = await readBody(req); } catch { return sendJson(res, 400, { ok: false }); }
    const order_nsu = body.order_nsu || body.orderNsu;
    const transaction_nsu = body.transaction_nsu || body.transactionNsu;
    const slug = body.invoice_slug || body.slug;
    const order = db.orders.find((o) => o.order_nsu === order_nsu);
    if (!order) return sendJson(res, 400, { ok: false, error: 'pedido_desconhecido' });
    try {
      const result = await confirmOrder(order, { transaction_nsu, slug });
      // 200 sempre que processamos o aviso; ativação só com paid:true confirmado.
      return sendJson(res, 200, { ok: true, paid: result.paid });
    } catch (e) {
      console.error('[webhook] erro ao confirmar:', e.message);
      return sendJson(res, 400, { ok: false }); // InfinitePay reenvia em erro
    }
  }

  // ------------------------------------------------ cadastro / login
  if (p === '/api/auth/register' && req.method === 'POST') {
    if (rateLimited('register:' + ip, 10, 3600e3)) return sendJson(res, 429, { error: 'Muitas tentativas. Aguarde um pouco.' });
    const body = await readBody(req);
    const name = String(body.name || '').trim().slice(0, 80);
    const email = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || password.length < 8) {
      return sendJson(res, 400, { error: 'Informe nome, e-mail válido e senha com pelo menos 8 caracteres.' });
    }
    if (db.users.some((u) => u.email === email)) return sendJson(res, 409, { error: 'Já existe conta com esse e-mail. Faça login.' });
    const salt = crypto.randomBytes(16).toString('hex');
    const user = {
      id: crypto.randomUUID(), name, email, salt,
      passwordHash: hashPassword(password, salt),
      plan: 'free', balances: { ...QUOTAS.free }, vipExpiresAt: null, createdAt: now(),
    };
    db.users.push(user);
    await startSession(res, user);
    return sendJson(res, 201, { user: publicUser(user) });
  }
  if (p === '/api/auth/login' && req.method === 'POST') {
    if (rateLimited('login:' + ip, 20, 900e3)) return sendJson(res, 429, { error: 'Muitas tentativas. Aguarde alguns minutos.' });
    const body = await readBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const user = db.users.find((u) => u.email === email);
    const ok = user && safeEqual(hashPassword(String(body.password || ''), user.salt), user.passwordHash);
    if (!ok) return sendJson(res, 401, { error: 'E-mail ou senha incorretos.' });
    if (applyExpiry(user)) await saveDb();
    await startSession(res, user);
    return sendJson(res, 200, { user: publicUser(user) });
  }
  if (p === '/api/auth/logout' && req.method === 'POST') {
    const cookie = parseCookies(req).dg_session || '';
    const token = cookie.split('.')[0];
    db.sessions = db.sessions.filter((s) => s.idHash !== sha256(token));
    await saveDb();
    res.setHeader('Set-Cookie', 'dg_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax');
    return sendJson(res, 200, { ok: true });
  }

  // ------------------------------------------------ rotas com login
  const user = sessionUser(req);
  if (!user) return sendJson(res, 401, { error: 'Faça login para continuar.' });
  if (applyExpiry(user)) await saveDb();

  if (p === '/api/me' && req.method === 'GET') return sendJson(res, 200, { user: publicUser(user) });

  if (p === '/api/analyze' && req.method === 'POST') {
    if (rateLimited('analyze:' + user.id, 120, 3600e3)) return sendJson(res, 429, { error: 'Limite de análises por hora atingido.' });
    const body = await readBody(req, 6 * 1024 * 1024);
    const text = String(body.text || '').trim().slice(0, 5000);
    const hasScreenshot = Boolean(body.screenshotName) || body.kind === 'screenshot';
    if (!text && !hasScreenshot) return sendJson(res, 400, { error: 'Cole o link, a mensagem, o contato ou anexe a captura.' });
    const credit = classifyCredit(body.kind, text, hasScreenshot);
    if (user.balances[credit] <= 0) {
      return sendJson(res, 402, {
        error: `Saldo de ${CREDIT_LABEL[credit]} esgotado.`,
        code: 'balance_exhausted', credit, user: publicUser(user),
      });
    }
    user.balances[credit] -= 1;
    const userReports = db.reports.filter((r) => r.userId === user.id);
    const result = analyzeRisk(text, userReports);
    const analysis = {
      id: crypto.randomUUID(), userId: user.id, credit,
      inputPreview: text.slice(0, 300),
      screenshotName: hasScreenshot ? String(body.screenshotName || 'captura').slice(0, 120) : null,
      score: result.score, level: result.level, signals: result.signals,
      recommendation: result.recommendation, identifiers: result.identifiers,
      createdAt: now(),
    };
    db.analyses.unshift(analysis);
    await saveDb();
    return sendJson(res, 200, { analysis, user: publicUser(user) });
  }

  if (p === '/api/history' && req.method === 'GET') {
    const items = db.analyses.filter((a) => a.userId === user.id).slice(0, 100)
      .map((a) => ({ ...a, createdAt: iso(a.createdAt) }));
    return sendJson(res, 200, { items });
  }

  if (p === '/api/reports' && req.method === 'GET') {
    const items = db.reports.filter((r) => r.userId === user.id)
      .map((r) => ({ ...r, createdAt: iso(r.createdAt) }));
    return sendJson(res, 200, { items });
  }
  if (p === '/api/reports' && req.method === 'POST') {
    const body = await readBody(req);
    const identifier = String(body.identifier || '').trim().toLowerCase().slice(0, 200);
    if (!identifier) return sendJson(res, 400, { error: 'Informe o link, telefone ou chave Pix denunciado.' });
    if (db.reports.some((r) => r.userId === user.id && r.identifier === identifier)) {
      return sendJson(res, 409, { error: 'Você já denunciou esse identificador.' });
    }
    const report = {
      id: crypto.randomUUID(), userId: user.id, identifier,
      category: String(body.category || 'Golpe').slice(0, 60),
      note: String(body.note || '').slice(0, 500),
      createdAt: now(),
    };
    db.reports.unshift(report);
    await saveDb();
    return sendJson(res, 201, { report: { ...report, createdAt: iso(report.createdAt) } });
  }
  if (p.startsWith('/api/reports/') && req.method === 'DELETE') {
    const id = decodeURIComponent(p.slice('/api/reports/'.length));
    db.reports = db.reports.filter((r) => !(r.id === id && r.userId === user.id));
    await saveDb();
    return sendJson(res, 200, { ok: true });
  }

  // ------------------------------------------------ checkout VIP
  if (p === '/api/checkout' && req.method === 'POST') {
    const base = publicBase(req);
    const order = {
      id: crypto.randomUUID(),
      order_nsu: `DG-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      userId: user.id, status: 'pending', amount: CONFIG.vipPriceCents,
      slug: null, transaction_nsu: null, createdAt: now(), paidAt: null,
    };
    db.orders.push(order);
    await saveDb();
    try {
      const { ok, status, data } = await infinitePay('/links', {
        handle: CONFIG.handle,
        items: [{ description: 'Detector de Golpes VIP mensal', price: CONFIG.vipPriceCents, quantity: 1 }],
        order_nsu: order.order_nsu,
        redirect_url: `${base}/pagamento/retorno?order_nsu=${encodeURIComponent(order.order_nsu)}`,
        webhook_url: `${base}/api/webhooks/infinitepay`,
        customer: { name: user.name, email: user.email },
      });
      const checkoutUrl = data.url || data.link || data.checkout_url || data.checkoutUrl;
      if (!ok || !checkoutUrl) {
        order.status = 'checkout_error';
        await saveDb();
        console.error('[checkout] InfinitePay respondeu', status, JSON.stringify(data).slice(0, 300));
        return sendJson(res, 502, { error: 'Não foi possível abrir o checkout agora. Tente de novo em instantes.' });
      }
      order.slug = data.slug || data.invoice_slug || order.slug;
      order.checkoutUrl = checkoutUrl;
      await saveDb();
      return sendJson(res, 201, { checkoutUrl, order_nsu: order.order_nsu });
    } catch (e) {
      order.status = 'checkout_error';
      await saveDb();
      console.error('[checkout] erro:', e.message);
      return sendJson(res, 502, { error: 'Não foi possível abrir o checkout agora. Tente de novo em instantes.' });
    }
  }

  // Retorno do cliente: confirma no payment_check (não confia só na volta do navegador)
  if (p === '/api/checkout/confirm' && req.method === 'POST') {
    const body = await readBody(req);
    const order = db.orders.find((o) => o.order_nsu === body.order_nsu && o.userId === user.id);
    if (!order) return sendJson(res, 404, { error: 'Pedido não encontrado.' });
    try {
      const result = await confirmOrder(order, {
        transaction_nsu: body.transaction_nsu || url.searchParams.get('transaction_nsu'),
        slug: body.slug || url.searchParams.get('slug'),
      });
      return sendJson(res, 200, { paid: result.paid, status: order.status, user: publicUser(user) });
    } catch (e) {
      console.error('[confirm] erro:', e.message);
      return sendJson(res, 502, { error: 'Não foi possível confirmar o pagamento agora. Se já pagou, aguarde um minuto e atualize.' });
    }
  }

  if (p === '/api/orders' && req.method === 'GET') {
    const items = db.orders.filter((o) => o.userId === user.id).slice(-20).reverse()
      .map((o) => ({ order_nsu: o.order_nsu, status: o.status, amount: o.amount, createdAt: iso(o.createdAt), paidAt: o.paidAt ? iso(o.paidAt) : null }));
    return sendJson(res, 200, { items });
  }

  return sendJson(res, 404, { error: 'Rota não encontrada.' });
}

function createServer() {
  return http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (req.method !== 'GET') { res.writeHead(405); return res.end(); }
      return serveStatic(req, res, url.pathname);
    } catch (e) {
      if (e.message === 'invalid_json') return sendJson(res, 400, { error: 'Dados inválidos.' });
      if (e.message === 'body_too_large') return sendJson(res, 413, { error: 'Envio grande demais.' });
      console.error('[erro]', e);
      if (!res.headersSent) return sendJson(res, 500, { error: 'Erro interno. Tente de novo.' });
      res.end();
    }
  });
}

if (require.main === module) {
  createServer().listen(CONFIG.port, () => {
    console.log(`Detector de Golpes rodando em http://localhost:${CONFIG.port}`);
    console.log(`Handle InfinitePay: ${CONFIG.handle} | Webhook: ${(CONFIG.publicUrl || 'http://localhost:' + CONFIG.port)}/api/webhooks/infinitepay`);
  });
}

module.exports = { createServer, analyzeRisk, classifyCredit, applyExpiry, QUOTAS, CONFIG };
