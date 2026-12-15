'use strict';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
let usuario = null;
let modoAuth = 'cadastro';

const ROTULOS = { link: 'Links e mensagens', contact: 'Contatos', screenshot: 'Capturas de tela' };

async function api(caminho, opcoes = {}) {
  const res = await fetch(caminho, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    ...opcoes,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Algo deu errado. Tente de novo.'), { data, status: res.status });
  return data;
}
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function mostrar(visao) {
  for (const id of ['venda', 'auth', 'app', 'retorno']) {
    $('#visao-' + id).hidden = id !== visao;
  }
  window.scrollTo({ top: 0 });
}

function renderTopo() {
  $('#topo-usuario').innerHTML = usuario
    ? `<span>Olá, ${esc(usuario.name.split(' ')[0])}</span><button class="link" id="sair" type="button">Sair</button>`
    : '<button class="link" data-acao="abrir-login" type="button">Entrar</button>';
  const sair = $('#sair');
  if (sair) sair.onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); usuario = null; renderTopo(); mostrar('venda'); };
  ligarAcoes();
}

function renderSaldo() {
  if (!usuario) return;
  const chip = $('#chip-plano');
  chip.textContent = usuario.plan === 'vip' ? 'VIP' : 'Free';
  chip.classList.toggle('vip', usuario.plan === 'vip');
  const validade = $('#vip-validade');
  if (usuario.plan === 'vip' && usuario.vipExpiresAt) {
    validade.hidden = false;
    validade.textContent = 'VIP válido até ' + new Date(usuario.vipExpiresAt).toLocaleDateString('pt-BR') + '.';
  } else validade.hidden = true;

  $('#indicadores').innerHTML = Object.keys(ROTULOS).map((tipo) => {
    const restante = usuario.balances[tipo];
    const total = usuario.quotas[tipo];
    const pct = total ? Math.round((restante / total) * 100) : 0;
    const classe = restante === 0 ? 'zero' : pct <= 20 ? 'baixo' : '';
    return `<div class="indicador">
      <div class="linha-topo"><span>${ROTULOS[tipo]}</span><span>${restante} de ${total} restantes</span></div>
      <div class="barra"><i class="${classe}" style="width:${pct}%"></i></div>
    </div>`;
  }).join('');

  const zerados = Object.keys(ROTULOS).filter((t) => usuario.balances[t] <= 0);
  $('#alerta-saldo').innerHTML = zerados.length
    ? `<div class="alerta">Saldo de ${zerados.map((t) => ROTULOS[t].toLowerCase()).join(', ')} esgotado. Ative ${usuario.plan === 'vip' ? 'novamente' : 'o VIP'} para recarregar 100 de cada.</div>`
    : '';
  $('#botao-vip').textContent = usuario.plan === 'vip'
    ? 'Ativar novamente — R$ 14,90 (recarrega 100/100/100)'
    : 'Ativar o VIP — R$ 14,90';
}

async function carregarHistorico() {
  const { items } = await api('/api/history');
  $('#historico').innerHTML = items.length ? items.map((a) => `
    <div class="item">
      <strong>${a.score}/100 — ${esc(a.level)}</strong>
      <div>${esc(a.screenshotName ? 'Captura: ' + a.screenshotName + ' · ' : '')}${esc(a.inputPreview || '')}</div>
      <div class="meta">${new Date(a.createdAt).toLocaleString('pt-BR')} · usou saldo de ${ROTULOS[a.credit].toLowerCase()}</div>
      ${a.identifiers && a.identifiers.length ? `<button class="link" data-denunciar="${esc(a.identifiers[0])}" type="button">Denunciar identificador</button>` : ''}
    </div>`).join('') : '<p class="mini">Suas verificações aparecem aqui.</p>';
  $$('#historico [data-denunciar]').forEach((b) => b.onclick = () => denunciar(b.dataset.denunciar));
}
async function carregarDenuncias() {
  const { items } = await api('/api/reports');
  $('#denuncias').innerHTML = items.length ? items.map((r) => `
    <div class="item"><button class="link" data-remover="${r.id}" type="button">Remover</button>
      <strong>${esc(r.identifier)}</strong>
      <div class="meta">Denunciado em ${new Date(r.createdAt).toLocaleDateString('pt-BR')}</div>
    </div>`).join('') : '<p class="mini">Nenhuma denúncia ainda.</p>';
  $$('#denuncias [data-remover]').forEach((b) => b.onclick = async () => {
    await api('/api/reports/' + encodeURIComponent(b.dataset.remover), { method: 'DELETE' });
    carregarDenuncias();
  });
}
async function denunciar(identifier) {
  try {
    await api('/api/reports', { method: 'POST', body: JSON.stringify({ identifier }) });
    await carregarDenuncias();
    alert('Denúncia registrada na sua conta. Se esse identificador aparecer de novo, a nota sobe.');
  } catch (e) { alert(e.message); }
}

async function entrarNoApp() {
  renderTopo(); renderSaldo(); mostrar('app');
  await Promise.all([carregarHistorico(), carregarDenuncias()]);
}

function abrirAuth(modo) {
  modoAuth = modo;
  $('#auth-titulo').textContent = modo === 'cadastro' ? 'Criar conta grátis' : 'Entrar na sua conta';
  $('#campo-nome').hidden = modo !== 'cadastro';
  $('#auth-botao').textContent = modo === 'cadastro' ? 'Criar conta e testar' : 'Entrar';
  $('#auth-alternar-texto').textContent = modo === 'cadastro' ? 'Já tem conta?' : 'Ainda não tem conta?';
  $('#auth-alternar').textContent = modo === 'cadastro' ? 'Entrar' : 'Criar conta grátis';
  $('#auth-erro').hidden = true;
  mostrar('auth');
}
function ligarAcoes() {
  $$('[data-acao]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.acao === 'abrir-cadastro') usuario ? entrarNoApp() : abrirAuth('cadastro');
      if (b.dataset.acao === 'abrir-login') usuario ? entrarNoApp() : abrirAuth('login');
      if (b.dataset.acao === 'voltar-venda') mostrar('venda');
    };
  });
}

$('#auth-alternar').onclick = () => abrirAuth(modoAuth === 'cadastro' ? 'login' : 'cadastro');
$('#form-auth').onsubmit = async (ev) => {
  ev.preventDefault();
  const dados = Object.fromEntries(new FormData(ev.target));
  const botao = $('#auth-botao'); botao.disabled = true;
  try {
    const rota = modoAuth === 'cadastro' ? '/api/auth/register' : '/api/auth/login';
    const { user } = await api(rota, { method: 'POST', body: JSON.stringify(dados) });
    usuario = user;
    await entrarNoApp();
  } catch (e) {
    const erro = $('#auth-erro'); erro.textContent = e.message; erro.hidden = false;
  } finally { botao.disabled = false; }
};

$('#form-analise').onsubmit = async (ev) => {
  ev.preventDefault();
  const dados = Object.fromEntries(new FormData(ev.target));
  const arquivo = $('#campo-captura').files[0];
  const erro = $('#analise-erro'); erro.hidden = true;
  const botao = ev.target.querySelector('button[type=submit]'); botao.disabled = true;
  try {
    const { analysis, user } = await api('/api/analyze', {
      method: 'POST',
      body: JSON.stringify({ kind: dados.kind, text: dados.text, screenshotName: arquivo ? arquivo.name : null }),
    });
    usuario = user; renderSaldo();
    const classe = analysis.score >= 40 ? 'alto' : analysis.score >= 20 ? 'medio' : 'baixo';
    $('#resultado').innerHTML = `<div class="resultado">
      <div class="nota">
        <div class="circulo ${classe}"><b>${analysis.score}</b><small>de 100</small></div>
        <div><h3>${esc(analysis.level)}</h3><p>${esc(analysis.recommendation)}</p>
        <p class="mini">Usou 1 crédito de ${ROTULOS[analysis.credit].toLowerCase()}. Restam ${usuario.balances[analysis.credit]}.</p></div>
      </div>
      <h4>Sinais encontrados</h4>
      <ul class="sinais">${analysis.signals.map((s) => `<li>${esc(s.label)}</li>`).join('')}</ul>
      ${analysis.identifiers.length ? `<button class="link" id="denunciar-resultado" type="button">Denunciar este identificador</button>` : ''}
    </div>`;
    const bd = $('#denunciar-resultado');
    if (bd) bd.onclick = () => denunciar(analysis.identifiers[0]);
    await carregarHistorico();
  } catch (e) {
    if (e.data && e.data.user) { usuario = e.data.user; renderSaldo(); }
    erro.textContent = e.message + (e.data && e.data.code === 'balance_exhausted' ? ' Toque em ativar o VIP acima para continuar.' : '');
    erro.hidden = false;
  } finally { botao.disabled = false; }
};

$('#form-denuncia').onsubmit = async (ev) => {
  ev.preventDefault();
  const dados = Object.fromEntries(new FormData(ev.target));
  await denunciar(dados.identifier);
  ev.target.reset();
};

$('#botao-vip').onclick = async () => {
  const botao = $('#botao-vip'); botao.disabled = true;
  botao.textContent = 'Abrindo checkout InfinitePay…';
  try {
    const { checkoutUrl } = await api('/api/checkout', { method: 'POST', body: '{}' });
    window.location.href = checkoutUrl;
  } catch (e) {
    alert(e.message);
    botao.disabled = false; renderSaldo();
  }
};

async function tratarRetorno() {
  const params = new URLSearchParams(location.search);
  if (!location.pathname.startsWith('/pagamento/retorno')) return false;
  mostrar('retorno');
  const corpo = {
    order_nsu: params.get('order_nsu'),
    transaction_nsu: params.get('transaction_nsu'),
    slug: params.get('slug'),
  };
  for (let tentativa = 0; tentativa < 6; tentativa++) {
    try {
      const r = await api('/api/checkout/confirm', { method: 'POST', body: JSON.stringify(corpo) });
      usuario = r.user;
      if (r.paid) {
        $('#retorno-titulo').textContent = 'VIP ativado! 🎉';
        $('#retorno-texto').textContent = 'Pagamento confirmado na InfinitePay. Seu saldo foi recarregado: 100 links, 100 contatos e 100 capturas por 30 dias.';
        break;
      }
    } catch (e) {
      if (e.status === 401) {
        $('#retorno-titulo').textContent = 'Faça login para ativar';
        $('#retorno-texto').textContent = 'Entre na mesma conta usada na compra que confirmamos seu pagamento.';
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 3000));
    if (tentativa === 5) {
      $('#retorno-titulo').textContent = 'Pagamento ainda não confirmado';
      $('#retorno-texto').textContent = 'Se você já pagou, aguarde um minuto e abra o Detector: a confirmação automática também chega pelo nosso servidor. Se não pagou, é só ativar de novo.';
    }
  }
  const botao = $('#retorno-botao');
  botao.hidden = false;
  botao.onclick = () => { history.replaceState({}, '', '/'); usuario ? entrarNoApp() : abrirAuth('login'); };
  return true;
}

(async () => {
  ligarAcoes();
  try { usuario = (await api('/api/me')).user; } catch { usuario = null; }
  renderTopo();
  if (await tratarRetorno()) return;
  if (usuario) await entrarNoApp(); else mostrar('venda');
})();
