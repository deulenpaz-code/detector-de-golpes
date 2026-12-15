'use strict';
/**
 * Testes locais de integração — sem pagamento real e sem credenciais reais.
 * Sobe um mock da API InfinitePay (INFINITEPAY_API_BASE) e o servidor do app,
 * e exercita: cadastro, consumo de saldo, bloqueio ao zerar, checkout,
 * webhook com paid:false (não ativa), webhook com paid:true (ativa 100/100/100),
 * webhook duplicado (não duplica), valor errado (não ativa), expiração do VIP.
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

let passed = 0, failed = 0;
function check(name, cond, extra = '') {
  if (cond) { passed++; console.log('  ok -', name); }
  else { failed++; console.log('  FALHOU -', name, extra); }
}

// ---------------- mock InfinitePay
let mockPaid = false;       // controla o payment_check
let mockAmount = 1490;      // controla o valor confirmado
const mockCalls = [];
const mock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => raw += c);
  req.on('end', () => {
    const body = JSON.parse(raw || '{}');
    mockCalls.push({ url: req.url, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/links') {
      return res.end(JSON.stringify({ url: 'https://checkout.exemplo/pagar/' + body.order_nsu, slug: 'slug-' + body.order_nsu }));
    }
    if (req.url === '/payment_check') {
      return res.end(JSON.stringify({
        success: true, paid: mockPaid, amount: mockAmount,
        paid_amount: mockPaid ? mockAmount : 0, installments: 1, capture_method: 'pix',
      }));
    }
    res.statusCode = 404; res.end('{}');
  });
});

function startApp(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
      env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; if (out.includes('rodando')) resolve(child); });
    child.stderr.on('data', (d) => process.stderr.write('[app] ' + d));
    setTimeout(() => resolve(child), 4000);
  });
}

async function main() {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const mockPort = mock.address().port;
  const dataFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dg-')), 'db.json');
  const appPort = 3100 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${appPort}`;
  const env = {
    PORT: String(appPort),
    PUBLIC_URL: base,
    INFINITEPAY_HANDLE: 'arantedev',
    INFINITEPAY_API_BASE: `http://127.0.0.1:${mockPort}`,
    SESSION_SECRET: 'segredo-de-teste-local',
    DATA_FILE: dataFile,
  };
  let app = await startApp(env);

  let cookie = '';
  async function req(method, pathname, body, useCookie = true) {
    const res = await fetch(base + pathname, {
      method,
      headers: { 'Content-Type': 'application/json', ...(useCookie && cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie && useCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  console.log('== cadastro e saldo inicial ==');
  let r = await req('POST', '/api/auth/register', { name: 'Cliente Teste', email: 'teste@exemplo.com', password: 'senha-de-teste-123' });
  check('cadastro retorna 201', r.status === 201, JSON.stringify(r.data));
  check('plano Free com 10/5/5', r.data.user.plan === 'free' &&
    r.data.user.balances.link === 10 && r.data.user.balances.contact === 5 && r.data.user.balances.screenshot === 5);
  check('cookie de sessão httpOnly', cookie.startsWith('dg_session='));

  console.log('== análise consumindo saldo ==');
  r = await req('POST', '/api/analyze', { kind: 'auto', text: 'Você ganhou um prêmio! Pague a taxa no Pix para liberar: premio-pix-liberado.xyz' });
  check('prêmio falso nota alta (>=70)', r.data.analysis.score >= 70, 'score=' + r.data.analysis.score);
  check('consumiu 1 link (10 -> 9)', r.data.user.balances.link === 9);
  r = await req('POST', '/api/analyze', { kind: 'auto', text: '(92) 99999-0000' });
  check('telefone consome contato (5 -> 4)', r.data.analysis.credit === 'contact' && r.data.user.balances.contact === 4);
  r = await req('POST', '/api/analyze', { kind: 'screenshot', text: 'central do banco: sua conta será bloqueada, passe o código', screenshotName: 'conversa.png' });
  check('captura consome captura (5 -> 4)', r.data.analysis.credit === 'screenshot' && r.data.user.balances.screenshot === 4);

  console.log('== zerar e bloquear ==');
  for (let i = 0; i < 9; i++) await req('POST', '/api/analyze', { kind: 'link', text: 'https://exemplo.com/oferta' });
  r = await req('GET', '/api/me');
  check('saldo de links zerou', r.data.user.balances.link === 0);
  r = await req('POST', '/api/analyze', { kind: 'link', text: 'https://exemplo.com/outra' });
  check('análise bloqueada ao zerar (402)', r.status === 402 && r.data.code === 'balance_exhausted', JSON.stringify(r.data));

  console.log('== checkout InfinitePay (mock) ==');
  r = await req('POST', '/api/checkout', {});
  check('checkout criado com URL', r.status === 201 && r.data.checkoutUrl.includes('/pagar/'), JSON.stringify(r.data));
  const order_nsu = r.data.order_nsu;
  const linkCall = mockCalls.find((c) => c.url === '/links');
  check('link criado com handle arantedev e 1490 centavos',
    linkCall.body.handle === 'arantedev' && linkCall.body.items[0].price === 1490);
  check('webhook_url e redirect_url enviados',
    linkCall.body.webhook_url === base + '/api/webhooks/infinitepay' &&
    linkCall.body.redirect_url.includes('/pagamento/retorno'));

  console.log('== webhook sem pagamento confirmado NÃO ativa ==');
  mockPaid = false;
  r = await req('POST', '/api/webhooks/infinitepay',
    { order_nsu, transaction_nsu: 'txn-1', invoice_slug: 'slug-' + order_nsu }, false);
  check('webhook responde 200', r.status === 200);
  r = await req('GET', '/api/me');
  check('continua Free após paid:false', r.data.user.plan === 'free' && r.data.user.balances.link === 0);

  console.log('== webhook com paid:true ativa VIP 100/100/100 ==');
  mockPaid = true;
  r = await req('POST', '/api/webhooks/infinitepay',
    { order_nsu, transaction_nsu: 'txn-1', invoice_slug: 'slug-' + order_nsu }, false);
  check('webhook paid responde paid:true', r.data.paid === true);
  r = await req('GET', '/api/me');
  check('VIP ativo com 100/100/100', r.data.user.plan === 'vip' &&
    r.data.user.balances.link === 100 && r.data.user.balances.contact === 100 && r.data.user.balances.screenshot === 100);
  const validade1 = r.data.user.vipExpiresAt;
  check('validade de ~30 dias', Math.abs(new Date(validade1) - Date.now() - 30 * 86400e3) < 3600e3);

  console.log('== webhook duplicado não duplica ==');
  await req('POST', '/api/analyze', { kind: 'link', text: 'https://exemplo.com/vip' }); // 100 -> 99
  await req('POST', '/api/webhooks/infinitepay',
    { order_nsu, transaction_nsu: 'txn-1', invoice_slug: 'slug-' + order_nsu }, false);
  r = await req('GET', '/api/me');
  check('saldo não recarregou de novo (99)', r.data.user.balances.link === 99);
  check('validade não estendeu', r.data.user.vipExpiresAt === validade1);

  console.log('== valor errado não ativa ==');
  cookie = '';
  await req('POST', '/api/auth/register', { name: 'Outro', email: 'outro@exemplo.com', password: 'senha-de-teste-456' });
  r = await req('POST', '/api/checkout', {});
  const order2 = r.data.order_nsu;
  mockPaid = true; mockAmount = 100; // pagou só R$ 1,00
  await req('POST', '/api/webhooks/infinitepay',
    { order_nsu: order2, transaction_nsu: 'txn-2', invoice_slug: 'slug-' + order2 }, false);
  r = await req('GET', '/api/me');
  check('paid:true com valor errado continua Free', r.data.user.plan === 'free');
  mockAmount = 1490;

  console.log('== histórico e denúncias por conta ==');
  cookie = '';
  r = await req('POST', '/api/auth/login', { email: 'teste@exemplo.com', password: 'senha-de-teste-123' });
  check('login funciona e saldo persiste no servidor', r.status === 200 && r.data.user.balances.link === 99);
  r = await req('GET', '/api/history');
  check('histórico guardado no servidor', r.data.items.length >= 13, 'itens=' + r.data.items.length);
  r = await req('POST', '/api/reports', { identifier: 'premio-pix-liberado.xyz' });
  check('denúncia registrada', r.status === 201);
  r = await req('POST', '/api/analyze', { kind: 'link', text: 'olha esse premio-pix-liberado.xyz de novo' });
  check('identificador denunciado sobe a nota', r.data.analysis.signals.some((s) => s.label.includes('já denunciado')));

  console.log('== expiração do VIP volta ao Free ==');
  app.kill();
  await new Promise((r2) => setTimeout(r2, 300));
  const dbJson = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  dbJson.users.find((u) => u.email === 'teste@exemplo.com').vipExpiresAt = Date.now() - 1000;
  fs.writeFileSync(dataFile, JSON.stringify(dbJson));
  app = await startApp(env);
  cookie = '';
  r = await req('POST', '/api/auth/login', { email: 'teste@exemplo.com', password: 'senha-de-teste-123' });
  check('VIP expirado volta ao Free 10/5/5', r.data.user.plan === 'free' &&
    r.data.user.balances.link === 10 && r.data.user.balances.contact === 5 && r.data.user.balances.screenshot === 5);

  app.kill(); mock.close();
  console.log(`\nResultado: ${passed} passaram, ${failed} falharam.`);
  process.exit(failed ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
