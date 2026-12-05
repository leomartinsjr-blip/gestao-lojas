// ── Config ─────────────────────────────────────────────────────────────────
const BOARDS = {
  admin:      { label: 'ADMIN',        color: '#8B949E' },
  escritorio: { label: 'ESCRITÓRIO',   color: '#64748B' },
  delrey:     { label: 'DEL REY',      color: '#58A6FF' },
  minas:      { label: 'MINAS',        color: '#3FB950' },
  contagem:   { label: 'CONTAGEM',     color: '#D29922' },
  estacao:    { label: 'ESTAÇÃO',      color: '#F85149' },
  tommy:      { label: 'TOMMY',        color: '#22D3EE' },
  lez:        { label: 'LEZ A LEZ',    color: '#F472B6' },
  site:       { label: 'SITE',         color: '#A78BFA' },
  surfers:    { label: 'TOTAL SURFERS', color: '#F97316' },
  total:      { label: 'TOTAL GERAL',   color: '#E2E8F0' },
};

// ── Tema ───────────────────────────────────────────────────────────────────
// A cor mora no CSS (tokens em style.css). Aqui só se lê o valor já resolvido,
// para os dois casos em que var() não serve: o Chart.js, que exige cor pronta,
// e as concatenações de alfa (cor + '55').
const _corCache = new Map();
function cssVar(nome, fallback = '') {
  if (_corCache.has(nome)) return _corCache.get(nome);
  const v = getComputedStyle(document.documentElement).getPropertyValue(nome).trim() || fallback;
  _corCache.set(nome, v);
  return v;
}

// A cor de cada loja passa a vir do tema: acompanha claro/escuro sozinha e
// continua servindo tanto para style inline quanto para o Chart.js. Os ~40
// lugares que já liam BOARDS[x].color não mudam.
const BOARD_COR_VAR = {
  admin: '--muted', escritorio: '--col-escritorio', delrey: '--col-delrey',
  minas: '--col-minas', contagem: '--col-contagem', estacao: '--col-estacao',
  tommy: '--col-tommy', lez: '--col-lez', site: '--col-site',
  surfers: '--col-surfers', total: '--text2',
};
for (const [chave, board] of Object.entries(BOARDS)) {
  const padrao = board.color;
  Object.defineProperty(board, 'color', {
    get: () => cssVar(BOARD_COR_VAR[chave] || '--muted', padrao),
    enumerable: true, configurable: true,
  });
}

const TEMA_CHAVE = 'ui:tema';   // 'light' | 'dark' | ausente = segue o sistema

function temaEscuroAgora() {
  const t = document.documentElement.getAttribute('data-theme');
  if (t) return t === 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function aplicaTema(tema) {
  // Sem isto, todo elemento com transition de cor troca de tema animando — e
  // alguns ficam com a cor do tema antigo até a próxima repintura.
  const raiz = document.documentElement;
  raiz.classList.add('sem-transicao');
  if (tema) raiz.setAttribute('data-theme', tema);
  else      raiz.removeAttribute('data-theme');
  requestAnimationFrame(() => requestAnimationFrame(() => raiz.classList.remove('sem-transicao')));
  _corCache.clear();
  const btn = document.getElementById('themeBtn');
  if (btn) {
    const escuro = temaEscuroAgora();
    btn.title = escuro ? 'Mudar para claro' : 'Mudar para escuro';
    const rot = document.getElementById('themeLabel');
    if (rot) rot.textContent = escuro ? 'Modo claro' : 'Modo escuro';
  }
}

function alternaTema() {
  const novo = temaEscuroAgora() ? 'light' : 'dark';
  try { localStorage.setItem(TEMA_CHAVE, novo); } catch (_) {}
  aplicaTema(novo);
  // O CSS vira sozinho; o que precisa de nova passada é o que o JS escreveu
  // com cor resolvida — os cards do painel e os gráficos do Chart.js.
  try { if (typeof renderDashboard === 'function' && S.user) renderDashboard(); } catch (_) {}
  try { if (typeof PD !== 'undefined' && PD.board && document.getElementById('perfAnnualCanvas')) renderPerfStore(PD.board); } catch (_) {}
}

// Escolha salva vence; sem escolha, segue o sistema — e acompanha se ele mudar.
(function iniciaTema() {
  let salvo = null;
  try { salvo = localStorage.getItem(TEMA_CHAVE); } catch (_) {}
  aplicaTema(salvo === 'light' || salvo === 'dark' ? salvo : null);
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    let s = null;
    try { s = localStorage.getItem(TEMA_CHAVE); } catch (_) {}
    if (!s) { _corCache.clear(); aplicaTema(null); }
  });
})();

const MONTHS_PT = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho',
                   'Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];

// ── State ──────────────────────────────────────────────────────────────────
const S = { year: 2026, month: 5, user: null, employees: [], weights: {}, vsales: {}, weeklyMetas: {}, folgas: [], campaigns: [], nfItems: [], meetingItems: [], pautaVisto: null, pendencias: [], requisicoes: [], storeFluxo: {}, embalagens: { itens: {}, status: {}, diasContagem: 15 } };

let saveTimeout = null;

// ── API ────────────────────────────────────────────────────────────────────
const base = (y, m, b, s) => `/api/${y}/${m}/${b}/${s}`;

async function apiFetch(method, url, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(url, opts);
  const text = await r.text();
  if (r.status === 401) {
    if (window.INDEVA_STANDALONE) { window.location.href = '/'; return; }
    showLogin();
    throw new Error('Sessão expirada');
  }
  if (!r.ok) throw new Error(text);
  try { return JSON.parse(text); } catch { return text; }
}

async function uploadFile(y, m, b, s, file) {
  const fd = new FormData();
  fd.append('file', file);
  const r = await fetch(`/api/attachments/${y}/${m}/${b}/${s}`, { method: 'POST', body: fd });
  const text = await r.text();
  if (!r.ok) throw new Error(text);
  return JSON.parse(text);
}

// ── Toast ──────────────────────────────────────────────────────────────────
function toast(msg, isErr = false, duration = 3000) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.className = 'toast' + (isErr === true ? ' error' : isErr === 'warn' ? ' warn' : '');
  el.classList.remove('hidden');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.add('hidden'), duration);
}

function showSaving() { document.getElementById('saveIndicator').classList.remove('hidden'); }
function hideSaving()  { document.getElementById('saveIndicator').classList.add('hidden'); }

// ── Auth ───────────────────────────────────────────────────────────────────
function showLogin() {
  document.getElementById('loginOverlay').classList.remove('hidden');
  document.getElementById('topbar').classList.add('hidden');
  document.getElementById('boardContainer').innerHTML = '';
  document.getElementById('loginUser').focus();
}

function hideLogin() {
  document.getElementById('loginOverlay').classList.add('hidden');
  document.getElementById('topbar').classList.remove('hidden');
}

function userIsAdmin(u) { return !u?.board && !(u?.lojas && u.lojas.length); }

// Logins que não usam o gestão: o da loja Site vai direto para o NEXO, e o da
// lista da vez (aparelho do salão) vai para a lista da própria loja.
// No primeiro acesso troca a senha antes (o modal chama esta função de novo).
function desviarLoginRestrito(user) {
  if (user?.lista) {
    if (user.mustChangePassword) { hideLogin(); showChangePasswordModal(); return true; }
    location.href = '/indeva';
    return true;
  }
  if (user?.board !== 'site') return false;
  if (user.mustChangePassword) { hideLogin(); showChangePasswordModal(); return true; }
  // Veio de um manual (ex.: botão Manual do NEXO sem sessão no gestão): volta para ele
  const voltar = new URLSearchParams(location.search).get('voltar') || '';
  location.href = /^\/manuais\/[a-z0-9-]+$/.test(voltar) ? voltar : '/nexo';
  return true;
}

function applyUserPermissions(user) {
  document.getElementById('userChip').textContent = user.label || user.username;
  const isAdmin = userIsAdmin(user);
  const isSupervisor = !user.board && !isAdmin;
  const ids = ['funcBtn','campanhasBtn','usersBtn','perfBtn','transBtn','folhaBtn'];
  ids.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.style.display = isAdmin ? 'flex' : 'none';
  });
  const marcasEl = document.getElementById('marcasBtn');
  if (marcasEl) marcasEl.style.display = 'flex';
  // Dashboard do CRM: todos; o servidor recorta a loja de cada um
  const crmEl = document.getElementById('crmBtn');
  if (crmEl) crmEl.style.display = 'flex';
  // NEXO (robô do site): adm e escritório — supervisor e loja não
  const nexoEl = document.getElementById('nexoBtn');
  if (nexoEl) nexoEl.style.display = (isAdmin || user.board === 'escritorio') ? 'flex' : 'none';
  const indevaVisible = isAdmin || isSupervisor || user.board === 'escritorio' || INDEVA_STORES.includes(user.board);
  const indevaEl = document.getElementById('indevaBtn');
  if (indevaEl) indevaEl.style.display = indevaVisible ? '' : 'none';

  const icmsEl = document.getElementById('icmsBtn');
  if (icmsEl) icmsEl.style.display = (isAdmin || user.board === 'escritorio') ? 'flex' : 'none';
  const fluxoCaixaEl = document.getElementById('fluxoCaixaBtn');
  if (fluxoCaixaEl) fluxoCaixaEl.style.display = isAdmin ? 'flex' : 'none';
  const comprasPlanoEl = document.getElementById('comprasPlanoBtn');
  if (comprasPlanoEl) comprasPlanoEl.style.display = isAdmin ? 'flex' : 'none';
  const dreResultadosEl = document.getElementById('dreResultadosBtn');
  if (dreResultadosEl) dreResultadosEl.style.display = user.dono ? 'flex' : 'none';
  const conferenciaEl = document.getElementById('conferenciaBtn');
  if (conferenciaEl) conferenciaEl.style.display = (isAdmin || user.board === 'escritorio') ? 'flex' : 'none';
  const pautaEl = document.getElementById('pautaBtn');
  if (pautaEl) pautaEl.style.display = (isAdmin || user.board === 'escritorio') ? 'flex' : 'none';
  const premiacoesEl = document.getElementById('premiacoesBtn');
  if (premiacoesEl) premiacoesEl.style.display = (isAdmin || user.board === 'escritorio') ? 'flex' : 'none';
  const certificadosEl = document.getElementById('certificadosBtn');
  if (certificadosEl) certificadosEl.style.display = (isAdmin || user.board === 'escritorio') ? 'flex' : 'none';
  const contratosLocacaoEl = document.getElementById('contratosLocacaoBtn');
  if (contratosLocacaoEl) contratosLocacaoEl.style.display = (isAdmin || user.board === 'escritorio') ? 'flex' : 'none';
  const vtEl = document.getElementById('valeTransporteBtn');
  if (vtEl) vtEl.style.display = (isAdmin || user.board === 'escritorio') ? 'flex' : 'none';
}

// ── Aviso do Vale-Transporte ───────────────────────────────────────────────
// Aparece na semana da primeira terça (o dia da recarga) e continua depois dela
// enquanto sobrar cartão para abastecer. Se a escala do mês não estiver
// fechada, é isso que o aviso cobra primeiro: sem ela a conta é estimativa.
async function checarValeTransporte() {
  const banner = document.getElementById('vtBanner');
  if (!banner) return;
  const u = S.user;
  if (!(userIsAdmin(u) || u?.board === 'escritorio')) return;
  try {
    const a = await apiFetch('GET', '/api/vt/alerta');
    if (!a?.mostrar) return;
    const dia = a.dia.split('-').reverse().join('/');
    const quando = a.hoje   ? 'Hoje é dia de recarregar o vale-transporte'
                 : a.passou ? `A recarga do vale-transporte era ${dia}`
                 : `Recarga do vale-transporte em ${dia}`;
    const pendencia = !a.escalaCompleta
      ? ` — feche a escala de ${a.escalaPendentes} ${a.escalaPendentes === 1 ? 'pessoa' : 'pessoas'} antes`
      : a.semSaldo ? ` — falta ler o saldo de ${a.semSaldo} ${a.semSaldo === 1 ? 'cartão' : 'cartões'}`
      : a.falta > 0 ? ` — R$ ${a.falta.toLocaleString('pt-BR', { minimumFractionDigits: 2 })} a recarregar`
      : '';
    // O adm vê o VT como pílula na linha de Pendências do painel; a faixa
    // amarela fica para o escritório, que não tem essa linha.
    if (userIsAdmin(u)) {
      S.vtAlerta = { ...a, texto: quando + pendencia };
      _atualizarAvisosAdm();
      return;
    }
    document.getElementById('vtBannerText').textContent = quando + pendencia;
    banner.classList.remove('hidden');
    document.getElementById('vtBannerClose')?.addEventListener('click', () => banner.classList.add('hidden'));
    document.getElementById('vtBannerFeito')?.addEventListener('click', async () => {
      if (await _vtMarcarFeito(a.dia)) banner.classList.add('hidden');
    });
  } catch { /* sem VT configurado ou sem permissão: o aviso simplesmente não aparece */ }
}

// Contratos de locação que vencem (ou cujo prazo de negociar acaba) em até 6
// meses. Vira pílula na linha de Pendências, que só o adm tem.
async function checarContratosLocacao() {
  if (!userIsAdmin(S.user)) return;
  try {
    S.contratosLocacaoAlerta = await apiFetch('GET', '/api/contratos-locacao/alertas');
    _atualizarAvisosAdm();
  } catch { /* sem permissão ou fora do ar: o aviso simplesmente não aparece */ }
}

// "Já fiz" cala o aviso desta recarga; o da recarga seguinte volta sozinho.
async function _vtMarcarFeito(dia) {
  if (!confirm(`Marcar a recarga do vale-transporte de ${dia.split('-').reverse().join('/')} como feita? O aviso some até a próxima recarga.`)) return false;
  try {
    await apiFetch('POST', '/api/vt/alerta/feito', { dia });
    S.vtAlerta = null;
    toast('Recarga do VT marcada como feita');
    return true;
  } catch (e) { toast('Erro: ' + e.message, true); return false; }
}

// ── Aviso dos Dados p/ Folha ───────────────────────────────────────────────
// Do dia 1 em diante a loja precisa mandar os Dados p/ Folha do mês que
// fechou. A loja vê a faixa até marcar "Já enviei"; o adm vê uma pílula com
// as lojas que ainda não marcaram.
const _MESES_PT = ['janeiro','fevereiro','março','abril','maio','junho','julho','agosto','setembro','outubro','novembro','dezembro'];
let _dadosFolhaMes = null; // abre a aba Dados p/ Folha neste mês, uma vez

function _abrirDadosFolhaMes(year, month, board) {
  _dadosFolhaMes = { year, month, board };
  _lojaAcaoTab = 'dados';
  openLojaAcaoModal();
}

async function _folhaMarcarEnviado(year, month, board) {
  if (!confirm(`Marcar os Dados p/ Folha de ${_MESES_PT[month - 1]} como enviados?`)) return false;
  try {
    const r = await apiFetch('POST', `/api/dados-folha/${year}/${month}/${board}/enviado`, { enviado: true });
    if (S.folhaPend) S.folhaPend.enviados[board] = r.enviado;
    toast('Dados p/ Folha marcados como enviados');
    return true;
  } catch (e) { toast('Erro: ' + e.message, true); return false; }
}

async function checarDadosFolha() {
  try {
    const p = await apiFetch('GET', '/api/dados-folha-pendencia');
    S.folhaPend = p;
    const board = S.user?.board;
    if (!board || board === 'escritorio') { _atualizarAvisosAdm(); return; }
    const banner = document.getElementById('folhaBanner');
    if (!banner || p.enviados[board]) return;
    document.getElementById('folhaBannerText').textContent = `Enviar os Dados p/ Folha de ${_MESES_PT[p.month - 1]}`;
    banner.classList.remove('hidden');
    document.getElementById('folhaBannerClose').onclick = () => banner.classList.add('hidden');
    document.getElementById('folhaBannerOpen').onclick = () => _abrirDadosFolhaMes(p.year, p.month, board);
    document.getElementById('folhaBannerFeito').onclick = async () => {
      if (await _folhaMarcarEnviado(p.year, p.month, board)) banner.classList.add('hidden');
    };
  } catch { /* sem permissão: o aviso não aparece */ }
}

// ── Aviso da Ficha de Admissão ─────────────────────────────────────────────
// A loja vê a ficha que o escritório mandou e ainda não foi digitada; o
// escritório vê a que a loja já devolveu preenchida e ninguém conferiu.
async function checarFichaAdmissao() {
  const banner = document.getElementById('fichaBanner');
  if (!banner) return;
  try {
    const a = await apiFetch('GET', '/api/fichas-admissao/alerta');
    if (!a?.pendentes) return;
    const n = a.pendentes;
    document.getElementById('fichaBannerText').textContent = a.papel === 'loja'
      ? `${n} ficha${n > 1 ? 's' : ''} de admissão para imprimir e preencher`
      : `${n} ficha${n > 1 ? 's' : ''} de admissão preenchida${n > 1 ? 's' : ''} pela loja — conferir`;
    banner.classList.remove('hidden');
    document.getElementById('fichaBannerClose')?.addEventListener('click', () => banner.classList.add('hidden'));
  } catch { /* sem permissão ou sem ficha: o aviso não aparece */ }
}

async function checkAuth() {
  try {
    S.user = await apiFetch('GET', '/api/me');
    if (desviarLoginRestrito(S.user)) return;
    hideLogin();
    applyUserPermissions(S.user);
    checarValeTransporte();
    checarContratosLocacao();
    checarFichaAdmissao();
    checarDadosFolha();
    // O aviso do VT manda para cá quando falta escala: abrir o painel já com
    // as Folgas na tela poupa o passo de procurar no menu.
    if (location.hash === '#folgas') openFolgas();
    // Thursday reminder for store users
    const todayBRTDay = new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo', weekday: 'short' });
    const isStore = S.user?.board && S.user.board !== 'escritorio';
    const thursdayBanner = document.getElementById('thursdayBanner');
    if (thursdayBanner) {
      if (todayBRTDay === 'Thu' && isStore) {
        thursdayBanner.classList.remove('hidden');
        document.getElementById('thursdayBannerClose')?.addEventListener('click', () => thursdayBanner.classList.add('hidden'));
        document.getElementById('thursdayBannerOpen')?.addEventListener('click', () => { thursdayBanner.classList.add('hidden'); openBoletasModal('new'); });
      } else {
        thursdayBanner.classList.add('hidden');
      }
    }
    const now = new Date();
    S.year  = now.getFullYear();
    S.month = now.getMonth() + 1;
    S._loginJustHappened = true;
    updateLabel();
    loadData();
    initMicrovixSync();
    checkJustificativasPendentes();
    if (S.user.mustChangePassword) showChangePasswordModal();
    if (new URLSearchParams(location.search).get('gestao') === '1') openTransModal();
    const fichaId = parseInt(new URLSearchParams(location.search).get('ficha'));
    if (fichaId && userIsAdmin(S.user)) abrirCadastroDaFicha(fichaId);
  } catch {
    showLogin();
  }
}

// ── Justificativa de desconto (pedido do escritório à gerente da loja) ─────
async function checkJustificativasPendentes() {
  const banner = document.getElementById('justBanner');
  if (!banner) return;
  const isStore = S.user?.board && S.user.board !== 'escritorio';
  if (!isStore) { banner.classList.add('hidden'); return; }
  try {
    const pendentes = await apiFetch('GET', `/api/conferencia/justificativas-pendentes?board=${encodeURIComponent(S.user.board)}`);
    S._justPendentes = pendentes;
    if (pendentes.length) {
      document.getElementById('justBannerText').textContent =
        `${pendentes.length} venda${pendentes.length > 1 ? 's' : ''} com desconto precisa${pendentes.length > 1 ? 'm' : ''} da sua justificativa`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  } catch { banner.classList.add('hidden'); }
}

function renderJustModal() {
  const body = document.getElementById('justModalBody');
  const pendentes = S._justPendentes || [];
  if (!pendentes.length) {
    body.innerHTML = '<p style="color:var(--muted)">Nenhuma justificativa pendente.</p>';
    return;
  }
  const fmtRS = v => 'R$ ' + Number(v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2 });

  const formasHtml = p => (p.formas || []).length
    ? `<div style="display:flex;gap:.4rem;flex-wrap:wrap;margin-bottom:.6rem">${p.formas.map(f =>
        `<span style="background:var(--surface2);border:1px solid var(--border);border-radius:.35rem;padding:.2rem .6rem;font-size:.78rem">${f.forma || ''}${f.bandeira ? ' · ' + f.bandeira : ''} <strong>${fmtRS(f.valor)}</strong>${f.parcelas > 1 ? ' · ' + f.parcelas + 'x' : ''}</span>`
      ).join('')}</div>`
    : '';

  const discPct = pct => `<span style="display:inline-block;background:rgba(var(--down-rgb),.13);color:var(--down);border-radius:5px;padding:2px 8px;font-size:.68rem;font-weight:800;margin-left:6px">${pct.toFixed(1)}%</span>`;

  const itensHtml = p => {
    const itens = p.itens || [];
    if (!itens.length) return '';
    const totalBruto = itens.reduce((s, i) => s + (i.vlrBruto || 0), 0);
    const totalDesc  = itens.reduce((s, i) => s + (i.vlrDesconto || 0), 0);
    const totalLiq   = itens.reduce((s, i) => s + (i.vlrLiquido ?? ((i.vlrBruto || 0) - (i.vlrDesconto || 0))), 0);
    const th = txt => `<th style="padding:7px 10px;font-size:.62rem;color:var(--muted);font-weight:700;text-transform:uppercase;letter-spacing:.4px;border-bottom:1px solid var(--border);text-align:left;background:var(--surface)">${txt}</th>`;
    return `<table style="width:100%;border-collapse:collapse;margin-bottom:.7rem;font-size:.78rem">
        <thead><tr>${th('Produto')}${th('Qtd')}${th('Tabela')}${th('Promo')}${th('Bruto')}${th('Desc.')}${th('%')}${th('Líquido')}</tr></thead>
        <tbody>${itens.map((it, idx) => {
          const liq = it.vlrLiquido ?? ((it.vlrBruto || 0) - (it.vlrDesconto || 0));
          const temDesc = (it.vlrDesconto || 0) > 0;
          const vlrLiqUnit = it.quantidade > 0 ? liq / it.quantidade : liq;
          const baseDescPct = (it.emPromocao && it.precoPromocao) ? it.precoPromocao : it.vlrUnitario;
          const percDesc = baseDescPct > 0 ? ((baseDescPct - vlrLiqUnit) / baseDescPct * 100) : 0;
          const promoCell = it.emPromocao && it.precoPromocao
            ? `<span style="color:var(--col-tommy);font-weight:700">${fmtRS(it.precoPromocao)}</span>` : '—';
          const cod = it.cod_produto || '', ref = it.referencia || '', marc = it.marca || '', col = it.colecao || '';
          const nome = it.nome || it.descricao || cod;
          const tag = (bg, fg, txt) => `<span style="background:${bg};color:${fg};font-size:.62rem;font-weight:600;padding:2px 7px;border-radius:4px;white-space:nowrap">${txt}</span>`;
          const tags = [
            cod  ? tag('#DBEAFE', '#1D4ED8', cod)         : '',
            ref  ? tag('#EDE9FE', '#6D28D9', 'Ref ' + ref) : '',
            marc ? tag('#D1FAE5', '#065F46', marc)         : '',
            col  ? tag('#FEF3C7', '#92400E', col)          : '',
          ].filter(Boolean).join(' ');
          const zebra = idx % 2 === 1 ? 'var(--surface2)' : 'var(--surface)';
          return `<tr style="background:${zebra};${temDesc ? 'border-left:3px solid var(--warn)' : ''}">
            <td style="padding:9px 10px;border-bottom:1px solid var(--border)">
              <span style="font-weight:600;display:block">${nome}</span>
              ${tags ? `<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:5px">${tags}</div>` : ''}
            </td>
            <td style="padding:9px 10px;border-bottom:1px solid var(--border)">${it.quantidade}x</td>
            <td style="padding:9px 10px;border-bottom:1px solid var(--border)">${fmtRS(it.vlrUnitario)}</td>
            <td style="padding:9px 10px;border-bottom:1px solid var(--border)">${promoCell}</td>
            <td style="padding:9px 10px;border-bottom:1px solid var(--border)">${fmtRS(it.vlrBruto)}</td>
            <td style="padding:9px 10px;border-bottom:1px solid var(--border);${temDesc ? 'color:var(--down);font-weight:700' : 'color:var(--muted)'}">${temDesc ? fmtRS(it.vlrDesconto) : '—'}</td>
            <td style="padding:9px 10px;border-bottom:1px solid var(--border)">${percDesc > 0.05 ? discPct(percDesc) : '—'}</td>
            <td style="padding:9px 10px;border-bottom:1px solid var(--border);font-weight:700">${fmtRS(liq)}</td>
          </tr>`;
        }).join('')}</tbody>
        <tfoot><tr>
          <td colspan="4" style="padding:10px;font-size:.68rem;color:var(--muted);background:var(--surface)">Total</td>
          <td style="padding:10px;font-weight:700;background:var(--surface)">${fmtRS(totalBruto)}</td>
          <td style="padding:10px;font-weight:700;color:var(--warn);background:var(--surface)">${totalDesc > 0 ? fmtRS(totalDesc) : '—'}</td>
          <td style="padding:10px;background:var(--surface)">${totalDesc > 0 && totalBruto > 0 ? discPct(totalDesc / totalBruto * 100) : '—'}</td>
          <td style="padding:10px;font-weight:800;background:var(--surface)">${fmtRS(totalLiq)}</td>
        </tr></tfoot>
      </table>`;
  };

  body.innerHTML = pendentes.map((p, i) => `
    <div style="border:1px solid var(--border);border-radius:.5rem;padding:.85rem 1rem;margin-bottom:.75rem">
      <div style="font-weight:700;margin-bottom:.15rem">Doc ${p.doc} · ${p.vendedorNome || p.vendedorCod || ''}</div>
      <div style="font-size:.8rem;color:var(--muted);margin-bottom:.5rem">${p.data || ''} · Total: ${fmtRS(p.valorTotal)}</div>
      ${formasHtml(p)}
      ${itensHtml(p)}
      ${p.justificativa?.pergunta ? `<div style="font-size:.82rem;background:var(--surface2);border-radius:.4rem;padding:.5rem .65rem;margin-bottom:.6rem">"${p.justificativa.pergunta}"</div>` : ''}
      <textarea data-just-doc="${p.doc}" data-just-board="${p.board}" placeholder="Explique o motivo do desconto..." style="width:100%;min-height:70px;resize:vertical;font-family:inherit;font-size:.85rem;padding:.5rem;border-radius:.4rem;border:1px solid var(--border);background:var(--surface);color:var(--text)"></textarea>
      <button data-just-send="${i}" style="margin-top:.5rem;padding:.35rem .9rem;border-radius:.4rem;border:none;background:var(--down);color:#fff;font-weight:600;cursor:pointer;font-size:.82rem">Enviar resposta</button>
    </div>`).join('');

  body.querySelectorAll('[data-just-send]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const idx = btn.dataset.justSend;
      const ta = body.querySelector(`textarea[data-just-doc="${pendentes[idx].doc}"][data-just-board="${pendentes[idx].board}"]`);
      const resposta = ta.value.trim();
      if (!resposta) { ta.focus(); ta.style.borderColor = 'var(--down)'; return; }
      btn.disabled = true; btn.textContent = 'Enviando…';
      try {
        await apiFetch('POST', '/api/conferencia/justificativa-resposta', { doc: pendentes[idx].doc, board: pendentes[idx].board, resposta });
        await checkJustificativasPendentes();
        renderJustModal();
      } catch (e) {
        alert('Erro ao enviar resposta: ' + e.message);
        btn.disabled = false; btn.textContent = 'Enviar resposta';
      }
    });
  });
}

function initJustificativaModal() {
  const banner  = document.getElementById('justBanner');
  const overlay = document.getElementById('justOverlay');
  if (!banner || !overlay) return;
  document.getElementById('justBannerOpen')?.addEventListener('click', () => { renderJustModal(); overlay.classList.remove('hidden'); });
  document.getElementById('justBannerClose')?.addEventListener('click', () => banner.classList.add('hidden'));
  document.getElementById('justModalClose')?.addEventListener('click', () => overlay.classList.add('hidden'));
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.classList.add('hidden'); });

  // A tela fica aberta o dia inteiro na loja — sem isso, um pedido enviado pelo
  // escritório só apareceria se a gerente relogasse ou recarregasse a página.
  setInterval(checkJustificativasPendentes, 2 * 60_000);
}

// ── Microvix sync button ───────────────────────────────────────────────────
function initMicrovixSync() {
  const btn   = document.getElementById('mxSyncBtn');
  const label = document.getElementById('mxSyncLabel');
  if (!btn) return;

  async function pollStatus() {
    try {
      const s = await apiFetch('GET', '/api/microvix/status');
      btn.classList.remove('ok', 'err', 'syncing');
      if (s.running) {
        btn.classList.add('syncing');
        label.textContent = 'Sincronizando…';
      } else if (s.lastError && !s.lastSync) {
        label.textContent = 'Microvix ✗';
        btn.title = s.lastError;
        btn.classList.add('err');
      } else if (s.lastSync) {
        const t = new Date(s.lastSync.at);
        const hm = t.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
        label.textContent = `Microvix ${hm}`;
        btn.title = `Última sync: ${hm} — ${s.lastSync.updated} vendedores`;
        btn.classList.add('ok');
        // A mesma hora aparece no canto do Faturamento Diário, como na Torre.
        const sub = document.getElementById('dayCardSync');
        if (sub) sub.textContent = `atualizado às ${hm} · dados Microvix`;
      }
    } catch {}
  }

  btn.addEventListener('click', async () => {
    btn.classList.add('syncing');
    label.textContent = 'Sincronizando…';
    try {
      const r = await apiFetch('POST', '/api/microvix/sync');
      const hm = new Date(r.at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
      label.textContent = `Microvix ${hm}`;
      btn.title = `Sync OK: ${r.updated} vendedores atualizados`;
      btn.classList.remove('syncing', 'err');
      btn.classList.add('ok');
      loadData(); // refresh dashboard
    } catch (e) {
      label.textContent = 'Microvix ✗';
      btn.title = e.message || 'Erro ao sincronizar';
      btn.classList.remove('syncing', 'ok');
      btn.classList.add('err');
    }
  });

  pollStatus();
  setInterval(pollStatus, 60_000);
}

function initLoginForm() {
  const form = document.getElementById('loginForm');
  const errEl = document.getElementById('loginError');
  const btn   = document.getElementById('loginBtn');

  document.getElementById('forgotPwdBtn')?.addEventListener('click', showForgotPasswordModal);

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const username = document.getElementById('loginUser').value.trim();
    const password = document.getElementById('loginPass').value;
    if (!username || !password) return;

    btn.disabled = true;
    btn.textContent = 'Entrando…';
    errEl.classList.add('hidden');

    try {
      S.user = await apiFetch('POST', '/api/login', { username, password });
      document.getElementById('loginPass').value = '';
      if (desviarLoginRestrito(S.user)) return;
      applyUserPermissions(S.user);
      hideLogin();
      const now = new Date();
      S.year  = now.getFullYear();
      S.month = now.getMonth() + 1;
      S._loginJustHappened = true;
      updateLabel();
      loadData();
      checkJustificativasPendentes();
      if (S.user.mustChangePassword) showChangePasswordModal();
    } catch (err) {
      let msg = 'Usuário ou senha incorretos';
      try { msg = JSON.parse(err.message).error || msg; } catch {}
      errEl.textContent = msg;
      errEl.classList.remove('hidden');
      document.getElementById('loginPass').value = '';
      document.getElementById('loginPass').focus();
    } finally {
      btn.disabled = false;
      btn.textContent = 'Entrar';
    }
  });
}

function showChangePasswordModal() {
  const existing = document.getElementById('changePwdModal');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'changePwdModal';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;z-index:9999';

  overlay.innerHTML = `
    <div style="background:var(--surface2);border:1px solid var(--surface3);border-radius:12px;padding:28px 32px;width:340px;max-width:95vw;box-shadow:0 8px 32px #0008">
      <div style="font-size:1.15rem;font-weight:700;color:var(--text2);margin-bottom:6px">Altere sua senha</div>
      <div style="font-size:.85rem;color:var(--muted);margin-bottom:20px">Por segurança, crie uma senha pessoal antes de continuar.</div>
      <div style="margin-bottom:12px">
        <label style="font-size:.8rem;color:var(--muted);display:block;margin-bottom:4px">Nova senha</label>
        <input id="cpNewPass" type="password" autocomplete="new-password" placeholder="Nova senha"
          style="width:100%;box-sizing:border-box;background:var(--surface2);border:1px solid var(--surface3);border-radius:7px;padding:9px 12px;color:var(--text2);font-size:.95rem;outline:none">
      </div>
      <div style="margin-bottom:20px">
        <label style="font-size:.8rem;color:var(--muted);display:block;margin-bottom:4px">Confirmar nova senha</label>
        <input id="cpConfPass" type="password" autocomplete="new-password" placeholder="Confirmar senha"
          style="width:100%;box-sizing:border-box;background:var(--surface2);border:1px solid var(--surface3);border-radius:7px;padding:9px 12px;color:var(--text2);font-size:.95rem;outline:none">
      </div>
      <div id="cpErr" style="font-size:.8rem;color:var(--down);margin-bottom:12px;display:none"></div>
      <div style="display:flex;gap:10px;justify-content:flex-end">
        <button id="cpSubmit" style="background:var(--accent);border:none;border-radius:7px;padding:8px 18px;color:#fff;cursor:pointer;font-size:.9rem;font-weight:600">Alterar senha</button>
      </div>
    </div>`;

  document.body.appendChild(overlay);

  document.getElementById('cpNewPass').focus();

  document.getElementById('cpSubmit').onclick = async () => {
    const pwd  = document.getElementById('cpNewPass').value;
    const conf = document.getElementById('cpConfPass').value;
    const errEl = document.getElementById('cpErr');
    errEl.style.display = 'none';
    if (!pwd) { errEl.textContent = 'Informe a nova senha'; errEl.style.display = ''; return; }
    if (pwd !== conf) { errEl.textContent = 'As senhas não coincidem'; errEl.style.display = ''; return; }
    const btn = document.getElementById('cpSubmit');
    btn.disabled = true; btn.textContent = 'Salvando…';
    try {
      await apiFetch('POST', '/api/change-password', { password: pwd });
      S.user.mustChangePassword = false;
      overlay.remove();
      desviarLoginRestrito(S.user);
    } catch (e) {
      let msg = 'Erro ao salvar';
      try { msg = JSON.parse(e.message).error || msg; } catch {}
      errEl.textContent = msg; errEl.style.display = '';
      btn.disabled = false; btn.textContent = 'Alterar';
    }
  };
}

function showForgotPasswordModal() {
  const existing = document.getElementById('forgotPwdModal');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'forgotPwdModal';
  overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.65);display:flex;align-items:center;justify-content:center;z-index:9999';

  overlay.innerHTML = `
    <div style="background:var(--surface2);border:1px solid var(--surface3);border-radius:12px;padding:28px 32px;width:340px;max-width:95vw;box-shadow:0 8px 32px #0008">
      <div style="font-size:1.1rem;font-weight:700;color:var(--text2);margin-bottom:6px">Recuperar senha</div>
      <div style="font-size:.85rem;color:var(--muted);margin-bottom:20px">Informe seu usuário e enviaremos um link de redefinição para o email cadastrado.</div>
      <div style="margin-bottom:16px">
        <label style="font-size:.8rem;color:var(--muted);display:block;margin-bottom:4px">Usuário</label>
        <input id="fpUser" type="text" autocomplete="username" placeholder="seu usuário"
          style="width:100%;box-sizing:border-box;background:var(--surface2);border:1px solid var(--surface3);border-radius:7px;padding:9px 12px;color:var(--text2);font-size:.95rem;outline:none">
      </div>
      <div id="fpMsg" style="font-size:.82rem;margin-bottom:12px;display:none"></div>
      <div style="display:flex;gap:10px;justify-content:flex-end">
        <button id="fpCancel" style="background:none;border:1px solid var(--surface3);border-radius:7px;padding:8px 16px;color:var(--muted);cursor:pointer;font-size:.9rem">Cancelar</button>
        <button id="fpSubmit" style="background:var(--accent);border:none;border-radius:7px;padding:8px 18px;color:#fff;cursor:pointer;font-size:.9rem;font-weight:600">Enviar link</button>
      </div>
    </div>`;

  document.body.appendChild(overlay);
  document.getElementById('fpUser').focus();

  document.getElementById('fpCancel').onclick = () => overlay.remove();

  document.getElementById('fpSubmit').onclick = async () => {
    const username = document.getElementById('fpUser').value.trim();
    const msgEl = document.getElementById('fpMsg');
    const btn = document.getElementById('fpSubmit');
    if (!username) {
      msgEl.style.color = 'var(--down)'; msgEl.textContent = 'Informe o usuário'; msgEl.style.display = ''; return;
    }
    btn.disabled = true; btn.textContent = 'Enviando…';
    msgEl.style.display = 'none';
    try {
      await apiFetch('POST', '/api/forgot-password', { username });
      msgEl.style.color = 'var(--up)';
      msgEl.textContent = 'Se o usuário tiver email cadastrado, você receberá o link em instantes.';
      msgEl.style.display = '';
      btn.style.display = 'none';
      document.getElementById('fpCancel').textContent = 'Fechar';
    } catch (e) {
      let msg = 'Erro ao enviar. Tente novamente.';
      try { msg = JSON.parse(e.message).error || msg; } catch {}
      msgEl.style.color = 'var(--down)'; msgEl.textContent = msg; msgEl.style.display = '';
      btn.disabled = false; btn.textContent = 'Enviar link';
    }
  };
}

function showResetPasswordPage(token) {
  const loginOverlay = document.getElementById('loginOverlay');
  if (loginOverlay) loginOverlay.classList.add('hidden');

  const overlay = document.createElement('div');
  overlay.id = 'resetPwdPage';
  overlay.style.cssText = 'position:fixed;inset:0;background:var(--bg,var(--on-accent));display:flex;align-items:center;justify-content:center;z-index:9999';

  overlay.innerHTML = `
    <div style="background:var(--surface2);border:1px solid var(--surface3);border-radius:12px;padding:28px 32px;width:360px;max-width:95vw;box-shadow:0 8px 32px #0008">
      <div style="font-size:1.15rem;font-weight:700;color:var(--text2);margin-bottom:6px">Nova senha</div>
      <div style="font-size:.85rem;color:var(--muted);margin-bottom:20px">Escolha uma nova senha para sua conta.</div>
      <div style="margin-bottom:12px">
        <label style="font-size:.8rem;color:var(--muted);display:block;margin-bottom:4px">Nova senha</label>
        <input id="rpNewPass" type="password" autocomplete="new-password" placeholder="Nova senha"
          style="width:100%;box-sizing:border-box;background:var(--surface2);border:1px solid var(--surface3);border-radius:7px;padding:9px 12px;color:var(--text2);font-size:.95rem;outline:none">
      </div>
      <div style="margin-bottom:20px">
        <label style="font-size:.8rem;color:var(--muted);display:block;margin-bottom:4px">Confirmar senha</label>
        <input id="rpConfPass" type="password" autocomplete="new-password" placeholder="Confirmar senha"
          style="width:100%;box-sizing:border-box;background:var(--surface2);border:1px solid var(--surface3);border-radius:7px;padding:9px 12px;color:var(--text2);font-size:.95rem;outline:none">
      </div>
      <div id="rpErr" style="font-size:.8rem;color:var(--down);margin-bottom:12px;display:none"></div>
      <button id="rpSubmit" style="width:100%;background:var(--accent);border:none;border-radius:7px;padding:10px;color:#fff;cursor:pointer;font-size:.95rem;font-weight:600">Salvar nova senha</button>
    </div>`;

  document.body.appendChild(overlay);
  document.getElementById('rpNewPass').focus();

  document.getElementById('rpSubmit').onclick = async () => {
    const pwd  = document.getElementById('rpNewPass').value;
    const conf = document.getElementById('rpConfPass').value;
    const errEl = document.getElementById('rpErr');
    const btn = document.getElementById('rpSubmit');
    errEl.style.display = 'none';
    if (!pwd) { errEl.textContent = 'Informe a nova senha'; errEl.style.display = ''; return; }
    if (pwd !== conf) { errEl.textContent = 'As senhas não coincidem'; errEl.style.display = ''; return; }
    btn.disabled = true; btn.textContent = 'Salvando…';
    try {
      await apiFetch('POST', '/api/reset-password', { token, password: pwd });
      overlay.innerHTML = `
        <div style="background:var(--surface2);border:1px solid var(--surface3);border-radius:12px;padding:32px;width:340px;max-width:95vw;text-align:center;box-shadow:0 8px 32px #0008">
          <div style="font-size:2rem;margin-bottom:12px">✓</div>
          <div style="font-size:1.1rem;font-weight:700;color:var(--up);margin-bottom:8px">Senha redefinida!</div>
          <div style="font-size:.9rem;color:var(--muted);margin-bottom:20px">Sua senha foi alterada com sucesso.</div>
          <button onclick="window.location.href='/'" style="background:var(--accent);border:none;border-radius:7px;padding:10px 24px;color:#fff;cursor:pointer;font-size:.9rem;font-weight:600">Fazer login</button>
        </div>`;
    } catch (e) {
      let msg = 'Erro ao redefinir senha.';
      try { msg = JSON.parse(e.message).error || msg; } catch {}
      errEl.textContent = msg; errEl.style.display = '';
      btn.disabled = false; btn.textContent = 'Salvar nova senha';
    }
  };
}

async function logout() {
  try { await apiFetch('POST', '/api/logout'); } catch {}
  S.user = null;
  _crmResumo = { chave: null, dados: null };
  showLogin();
}

// ── Month navigation ───────────────────────────────────────────────────────
function updateLabel() {
  document.getElementById('currentMonthLabel').textContent =
    `${MONTHS_PT[S.month - 1]} ${S.year}`;
}

function navigate(delta) {
  S.month += delta;
  if (S.month > 12) { S.month = 1; S.year++; }
  if (S.month < 1)  { S.month = 12; S.year--; }
  updateLabel();
  _animaMes(delta);
  loadData();
}

// O mês entra deslizando pelo lado de quem chamou: a troca se percebe sem
// precisar reler o topo.
function _animaMes(delta) {
  const el = document.getElementById('currentMonthLabel');
  if (!el) return;
  const cls = delta < 0 ? 'mes-prev' : 'mes-next';
  el.classList.remove('mes-prev', 'mes-next');
  void el.offsetWidth;                       // reinicia a animação
  el.classList.add(cls);
  el.addEventListener('animationend', () => el.classList.remove(cls), { once: true });
}

// ── Load data ──────────────────────────────────────────────────────────────
function visibleBoards() {
  if (!S.user?.board) {
    const lojas = S.user?.lojas;
    if (lojas && lojas.length) {
      return Object.entries(BOARDS).filter(([k]) => lojas.includes(k));
    }
    const all = Object.entries(BOARDS);
    if (DASH_BOARD_FILTER.size === 0) return all;
    return all.filter(([k]) => DASH_BOARD_FILTER.has(k));
  }
  if (S.user.board === 'escritorio') {
    return Object.entries(BOARDS).filter(([k]) => k !== 'admin' && k !== 'escritorio');
  }
  return Object.entries(BOARDS).filter(([k]) => k === S.user.board);
}

async function loadData() {
  const c = document.getElementById('boardContainer');
  c.innerHTML = '<div class="loading"><div class="spinner"></div> Carregando…</div>';
  try {
    const init = await apiFetch('GET', `/api/init?year=${S.year}&month=${S.month}`);

    const emps     = init.employees || [];
    const _mk = `${S.year}-${String(S.month).padStart(2,'0')}`;
    S.allEmployees = emps; // lista completa (sem filtro de inativo), usada em cálculos que cruzam meses (ex: Meta Semanal)
    S.employees    = emps.filter(e => {
      if (!e.inativo) return true;
      // Inativo com vendas no mês visualizado: preserva no histórico
      const vs = (init.vsales || {})[e.id];
      return vs && Object.keys(vs.entries || {}).some(d => d.startsWith(_mk));
    });
    S.diasSemPremio = init.diasSemPremio || {};
    S.weights      = init.weights      || {};
    S.siteWeights  = init.siteWeights  || {};
    S.vsales       = init.vsales       || {};
    S.weeklyMetas      = init.weeklyMetas      || {};
    S.dailySalesMeta   = init.dailySalesMeta   || {};
    S.folgas       = init.folgas       || [];
    S.storeFluxo   = init.storeFluxo   || {};
    S.campaigns    = init.campaigns    || [];
    S.nfItems      = init.nfItems      || [];
    S.boletas      = init.boletas      || [];
    S.meetingItems = init.meetingItems || [];
    S.pautaVisto   = init.pautaVisto   || null;
    S.pendencias   = init.pendencias   || [];
    S.estoqueSite  = init.estoqueSite  || null;
    S.requisicoes  = init.requisicoes  || [];
    S.retiradas         = init.retiradas         || [];
    S.adiantamentos     = init.adiantamentos     || [];
    S.embalagens   = init.embalagens   || { itens: {}, status: {}, diasContagem: 15 };
    S.indevaStats  = init.indevaStats  || {};
    _updateCampanhasBtn();
    _updateLojaAcaoBadge();

    renderDashboard();

    // Carrega fotos em background para não bloquear a renderização inicial
    apiFetch('GET', '/api/employees/photos').then(photos => {
      if (!photos?.length) return;
      const byId = Object.fromEntries(photos.map(p => [p.id, p.foto]));
      for (const emp of S.employees) {
        if (byId[emp.id]) emp.foto = byId[emp.id];
      }
    }).catch(() => {});

    if (S._loginJustHappened) {
      S._loginJustHappened = false;
      const now = new Date();
      const _pad = n => String(n).padStart(2,'0');
      const curMonthKey = `${now.getFullYear()}-${_pad(now.getMonth()+1)}`;

      const userBoard = S.user?.board || null; // null = admin (Leonardo, Escritório, etc.)

      // Filtra funcionários pelo board do usuário logado
      const warnEmps = userBoard
        ? S.employees.filter(e => e.board === userBoard)
        : S.employees;

      // Aviso folgas — admin vê todos, loja vê só os seus
      const warnEmpIds = new Set(warnEmps.map(e => e.id));
      const hasFolgasCurMonth = S.folgas.some(f =>
        f.date.startsWith(curMonthKey) && warnEmpIds.has(f.employeeId)
      );
      if (!hasFolgasCurMonth) {
        setTimeout(() => document.getElementById('folgasWarnOverlay').classList.remove('hidden'), 800);
      }

      // Aviso vendas: último dia preenchido ≠ ontem (filtrado por board)
      const yest = new Date(now); yest.setDate(yest.getDate() - 1);
      const yestStr = `${yest.getFullYear()}-${_pad(yest.getMonth()+1)}-${_pad(yest.getDate())}`;
      const prefix = `${now.getFullYear()}-${_pad(now.getMonth()+1)}-`;
      let lastVenda = null;
      for (const emp of warnEmps) {
        for (const date of Object.keys((S.vsales[emp.id] || {}).entries || {})) {
          if (date.startsWith(prefix) && (lastVenda === null || date > lastVenda)) lastVenda = date;
        }
      }
      if (lastVenda && lastVenda < yestStr) {
        const [y, m, d] = lastVenda.split('-');
        document.getElementById('vendasWarnDate').textContent = `${d}/${m}/${y}`;
        setTimeout(() => document.getElementById('vendasWarnOverlay').classList.remove('hidden'),
          hasFolgasCurMonth ? 800 : 1400);
      }

      // Aviso aniversariantes: funcionários com aniversário HOJE
      const todayMD = `${_pad(now.getMonth()+1)}-${_pad(now.getDate())}`;
      const anivHoje = S.employees.filter(e =>
        !e.inativo && e.nascimento && e.nascimento.slice(5) === todayMD
      );
      if (anivHoje.length) {
        const nomes = anivHoje.map(e => {
          const nome = e.apelido || e.name;
          const loja = (BOARDS[e.board]?.label) || e.board || '';
          return `<strong>${_escHtml(nome)}</strong>${loja ? ` <span style="opacity:.7">(${_escHtml(loja)})</span>` : ''}`;
        }).join('<br>');
        document.getElementById('anivWarnMsg').innerHTML =
          `Feliz aniversário para:<br><br>${nomes}`;
        setTimeout(() => document.getElementById('anivWarnOverlay').classList.remove('hidden'), 600);
      }

      // Aviso certificados digitais / seguros vencendo (só admin/escritório)
      const isAdminOrEsc = !S.user?.board || S.user?.board === 'escritorio' || S.user?.role === 'admin';
      if (isAdminOrEsc) {
        try {
          const [certAlertas, seguroAlertas] = await Promise.all([
            apiFetch('GET', '/api/certificados/alertas?dias=30').catch(() => []),
            apiFetch('GET', '/api/seguros/alertas?dias=30').catch(() => []),
          ]);
          const itens = [
            ...(certAlertas||[]).map(c => ({ ...c, _origem: 'Certificado' })),
            ...(seguroAlertas||[]).map(c => ({ ...c, _origem: 'Seguro' })),
          ].sort((a,b) => a.validade.localeCompare(b.validade));
          if (itens.length) {
            const certWarnEl   = document.getElementById('certWarnOverlay');
            const certMsgEl    = document.getElementById('certWarnMsg');
            const certTitleEl  = document.getElementById('certWarnTitle');
            if (certWarnEl && certMsgEl) {
              if (certTitleEl) certTitleEl.textContent = (certAlertas?.length && seguroAlertas?.length) ? 'Certificados & Seguros' : (seguroAlertas?.length ? 'Seguros' : 'Certificados Digitais');
              const linhas = itens.map(c => {
                const days = Math.round((new Date(c.validade + 'T12:00:00') - new Date().setHours(0,0,0,0)) / 86400000);
                const status = days < 0 ? `<span style="color:var(--down)">VENCIDO há ${Math.abs(days)}d</span>`
                             : days === 0 ? `<span style="color:var(--down)">vence HOJE</span>`
                             : days <= 15  ? `<span style="color:var(--warn)">vence em ${days}d</span>`
                             : `<span style="color:var(--accent)">vence em ${days}d</span>`;
                return `<strong>${_escHtml(c.loja)}</strong> · ${_escHtml(c._origem)}: ${_escHtml(c.tipo||'')} — ${status}`;
              }).join('<br>');
              certMsgEl.innerHTML = linhas;
              setTimeout(() => certWarnEl.classList.remove('hidden'), anivHoje.length ? 1200 : 700);
            }
          }
        } catch(_) {}
      }

      // Aviso contratos de experiência vencendo em até 3 dias
      const CONTRATO_AVISO_DIAS = 3;
      const hojeZero = new Date(); hojeZero.setHours(0,0,0,0);
      const contratoAlertas = [];
      for (const e of warnEmps) {
        if (e.inativo || !e.admissao || !(e.contrato1 || e.contrato2)) continue;
        const vencEm = dias => {
          if (!dias) return null;
          // Experiência conta do contrato de admissão; sem ele, da entrada na loja
          const d = new Date((e.admissaoContrato || e.admissao) + 'T00:00:00');
          d.setDate(d.getDate() + dias - 1); // dia da admissão conta como 1º dia do prazo
          return d;
        };
        // 2º contrato já cadastrado = prorrogação já decidida:
        // não avisa no fim do 1º, só no vencimento final (1º + 2º)
        const etapas = [
          { etapa: '1º contrato', venc: e.contrato2 ? null : vencEm(e.contrato1), acao: 'prorrogar ou desligar' },
          { etapa: '2º contrato', acao: 'efetivar ou desligar',
            venc: e.contrato1 && e.contrato2 ? vencEm(e.contrato1 + e.contrato2) : null },
        ];
        for (const et of etapas) {
          if (!et.venc) continue;
          const dias = Math.round((et.venc - hojeZero) / 86400000);
          if (dias < 0 || dias > CONTRATO_AVISO_DIAS) continue;
          contratoAlertas.push({ ...et, emp: e, dias });
        }
      }
      if (contratoAlertas.length) {
        const contratoWarnEl  = document.getElementById('contratoWarnOverlay');
        const contratoMsgEl   = document.getElementById('contratoWarnMsg');
        const contratoTitleEl = document.getElementById('contratoWarnTitle');
        if (contratoWarnEl && contratoMsgEl) {
          if (contratoTitleEl) {
            contratoTitleEl.textContent = contratoAlertas.length > 1
              ? 'Contratos de experiência vencendo' : 'Contrato de experiência vencendo';
          }
          contratoAlertas.sort((a, b) => a.dias - b.dias);
          contratoMsgEl.innerHTML = contratoAlertas.map(a => {
            const nome  = _escHtml(a.emp.apelido || a.emp.name);
            const loja  = BOARDS[a.emp.board]?.label || a.emp.board || '';
            const vStr  = `${_pad(a.venc.getDate())}/${_pad(a.venc.getMonth()+1)}`;
            const prazo = a.dias === 0
              ? `<span style="color:var(--down)">vence HOJE (${vStr})</span>`
              : `<span style="color:var(--warn)">vence em ${a.dias} dia${a.dias > 1 ? 's' : ''} (${vStr})</span>`;
            return `<strong>${nome}</strong>${loja ? ` <span style="opacity:.7">(${_escHtml(loja)})</span>` : ''}`
                 + ` · ${a.etapa} ${prazo}<br>`
                 + `<span style="opacity:.7;font-size:.9em">→ ${a.acao}</span>`;
          }).join('<br><br>');
          setTimeout(() => contratoWarnEl.classList.remove('hidden'), 1600);
        }
      }
    }
  } catch (e) {
    if (e.message.includes('401') || e.message.includes('autenticado')) { showLogin(); return; }
    c.innerHTML = '<div class="loading">Erro ao carregar. Servidor está rodando em localhost:3000?</div>';
    toast('Erro: ' + e.message, true);
  }
}

// ── Dashboard — weekly tracking ────────────────────────────────────────────
// Card de aviso da contagem quinzenal de embalagens — fica no topo do painel
// da loja. O adm vê as lojas atrasadas na linha de Pendências, logo abaixo.
function _renderContagemAviso(c) {
  if (!S.user?.board) return;
  const dias = S.embalagens?.diasContagem || 15;
  const st = _embalStatus(S.user.board);
  if (!st?.atrasada) return;
  const txt = st.geral
    ? `O escritório pediu uma <b>contagem geral hoje</b>: conte o estoque inteiro de cada item, não só o que chegou.`
    : st.ultimaData
    ? `A última foi em <b>${_fmtData(st.ultimaData)}</b> — venceu há <b>${st.diasAtraso} dia${st.diasAtraso === 1 ? '' : 's'}</b>.`
    : 'Esta loja ainda não registrou nenhuma contagem.';
  const el = document.createElement('div');
  el.className = 'ct-banner';
  el.innerHTML = `<div class="ct-banner-txt"><b>🧮 Hora de contar as embalagens.</b> ${txt} A contagem é a cada ${dias} dias e o sistema já sugere o pedido do que estiver abaixo do mínimo.</div>
    <button class="ct-banner-btn">Fazer contagem</button>`;
  el.querySelector('.ct-banner-btn').addEventListener('click', () => { _lojaAcaoTab = 'contagem'; openLojaAcaoModal(); });
  c.appendChild(el);
}

// ── Pedidos do site (NEXO) ─────────────────────────────────────────────────
// A loja que tem a peça vê o pedido no topo do painel: primeiro "separe e
// transfira para o SITE"; depois que o escritório fatura (empresa 6), a nota
// e a etiqueta aparecem para imprimir, e o pedido só sai daqui com o código
// de rastreio. Adm e escritório veem a pílula "Pedidos do site a faturar".
// Os dados vêm do robô (integracao-site), guardados 60 s para os redesenhos
// do painel não ficarem batendo lá.
let _siteCache = null;
async function _carregarSite(forcar) {
  if (!forcar && _siteCache && Date.now() - _siteCache.em < 60_000) return _siteCache;
  const adm = !S.user?.board ? !(S.user?.lojas?.length) : S.user.board === 'escritorio';
  const [ped, pend] = await Promise.all([
    S.user?.board ? apiFetch('GET', '/api/site/pedidos').catch(() => null) : Promise.resolve(null),
    adm ? apiFetch('GET', '/api/site/pendencias').catch(() => null) : Promise.resolve(null),
  ]);
  _siteCache = { em: Date.now(), lista: ped?.lista || [], pend };
  return _siteCache;
}

function _renderPedidosSite(c) {
  if (!S.user) return;
  const lugar = document.createElement('div');
  lugar.className = 'site-lugar';
  c.prepend(lugar);
  _carregarSite().then(d => _desenharPedidosSite(lugar, d)).catch(() => {});
}

function _desenharPedidosSite(lugar, d) {
  if (!lugar.isConnected) return;
  const esc = _escHtml;
  const brl = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  // Pílulas do adm/escritório: a linha de Pendências é refeita a cada aviso que
  // chega (balanço, VT…) e apagava estas — agora elas saem do cache dentro do
  // próprio desenho da linha (_avisoPedidosSite), e aqui só pede o redesenho.
  if (d.pend) _atualizarAvisosAdm();
  const lista = (d.lista || []).filter(p => p.etapa !== 'enviado' || (p.rastreio && p.souQuemPosta));
  if (!lista.length) return;
  const board = S.user.board;
  const feito = (n, k) => { try { return localStorage.getItem(`site_${n}_${k}`) === '1'; } catch { return false; } };
  // Itens do pedido; no pedido dividido, agrupados pela loja que manda cada um
  const itensPorLoja = p => {
    const linha = i => `${esc(i.qtd)} × ${esc(i.nome || '')} <code>${esc(i.sku || i.cod || '')}</code>`;
    const emp = p.empresas || [];
    if (emp.length < 2 || !(p.transferir || []).length) return (p.itens || []).map(linha).join('<br>');
    const nomeDe = id => (id === 'site' ? 'SITE (empresa 6)' : ((emp.find(e => e.id === id) || {}).nome || id));
    const deLojas = new Set(p.transferir.flatMap(t => t.itens.map(i => String(i.sku || i.cod))));
    const grupos = p.transferir.map(t => `<b>${esc(nomeDe(t.empresa))}${t.empresa === board ? ' (vocês)' : ''}</b> manda:<br>${t.itens.map(linha).join('<br>')}`);
    const doSite = (p.itens || []).filter(i => !deLojas.has(String(i.sku)));
    if (doSite.length && emp.some(e => e.id === 'site')) grupos.push(`<b>SITE (empresa 6)</b> já tem:<br>${doSite.map(linha).join('<br>')}`);
    return grupos.join('<br><br>');
  };
  // Pedido dividido (mais de uma empresa atende, SITE incluído): a loja não manda tudo
  const avisoOutrasLojas = p => {
    const emp = p.empresas || [];
    if (emp.length < 2) return '';
    const outras = emp.filter(e => e.id !== board);
    const nomes = outras.map(e => (e.id === 'site' ? 'SITE (empresa 6)' : e.nome)).join(', ');
    return `<div class="site-linha site-atencao">⚠️ <b>Atenção:</b> esse pedido possui produtos de outra loja (${esc(nomes)}).`
      + `${p.etapa === 'postar' ? ' Juntem as peças numa loja só: quem postar imprime nota e etiqueta e informa o rastreio.' : ''}</div>`;
  };
  lugar.innerHTML = `<div class="site-janela">
    <div class="site-topo"><b>🛍 Pedidos do site</b><span>${lista.filter(p => p.etapa !== 'enviado').length} em andamento</span>
      <button class="site-atualizar" title="Atualizar">↻</button></div>
    ${lista.map(p => {
      const minhaTransf = (p.transferir || []).filter(t => t.empresa === board);
      const cab = `<div class="site-ped-cab"><b>Pedido ${esc(p.numero)}</b><span>${esc(p.cliente || '')} · ${esc(p.entrega || '')} · ${esc(p.envioForma || '')} · ${brl(p.total)}</span>
        <span class="site-etapa site-etapa-${p.etapa}">${p.etapa === 'transferir' ? 'aguardando nota' : p.etapa === 'postar' ? 'pronto para postar' : 'postado'}</span></div>`
        + avisoOutrasLojas(p)
        // Mão Própria + AR aparece desde a separação, não só na hora de postar
        + (p.maoPropria && p.etapa !== 'enviado' ? '<div class="site-linha site-atencao">📮 <b>Postar com Mão Própria + Aviso de Recebimento (AR)</b> nos Correios — é a prova de entrega contra chargeback. Guarde o AR assinado quando voltar.</div>' : '');
      if (p.etapa === 'enviado') return `<div class="site-ped">${cab}<div class="site-linha ok">✓ Postado · rastreio <b>${esc(p.rastreio)}</b>${p.gravacao?.loja?.ok === false ? ' · <span class="site-erro">não atualizou na Loja Integrada — avise o escritório</span>' : ''}</div></div>`;
      if (p.etapa === 'transferir') {
        const itens = (minhaTransf.length ? minhaTransf : []).flatMap(t => t.itens);
        return `<div class="site-ped">${cab}
          ${itens.length ? `<div class="site-linha"><b>1.</b> Separe e transfira para o <b>SITE (empresa 6)</b> no Microvix:
            <ul>${itens.map(i => `<li>${esc(i.qtd)} × ${esc(i.nome || '')} <code>${esc(i.sku || i.cod)}</code></li>`).join('')}</ul></div>` : ''}
          <div class="site-linha espera">⏳ Aguardando o escritório faturar a nota. Quando sair, a nota e a etiqueta aparecem aqui.</div></div>`;
      }
      if (!p.souQuemPosta) return `<div class="site-ped">${cab}<div class="site-linha espera">Nota emitida — quem posta este pedido é ${esc(p.posta === 'escritorio' ? 'o escritório' : p.posta)}.</div></div>`;
      const check = (k, txt) => `<label class="site-check"><input type="checkbox" data-n="${p.numero}" data-k="${k}" ${feito(p.numero, k) ? 'checked' : ''}> ${txt}</label>`;
      return `<div class="site-ped">${cab}
        <div class="site-passos">
          <a class="site-btn" href="/api/site/pedidos/${p.numero}/danfe" target="_blank" rel="noopener">🧾 Imprimir nota ${esc(p.nfe?.numero || '')}</a>
          ${p.etiqueta ? `<a class="site-btn" href="/api/site/pedidos/${p.numero}/etiqueta" target="_blank" rel="noopener">🏷 Imprimir etiqueta</a>`
            : '<span class="site-btn off" title="O escritório anexa a etiqueta gerada no Microvix">🏷 Etiqueta: aguardando escritório</span>'}
          ${check('separado', 'Separado')} ${check('embalado', 'Embalado')}
        </div>
        ${p.codigoCorreios
          // Etiqueta gerada pelo robô: só os Correios finalizam (o rastro confirma a postagem).
          // O botão aqui respondia "finalizado" e o pedido voltava para a janela (27/11).
          ? `<div class="site-linha espera">📦 Etiqueta <b>${esc(p.codigoCorreios)}</b> — poste nos Correios. O pedido sai daqui sozinho quando os Correios registrarem a postagem (pode levar algumas horas).</div>`
          : `${p.maoPropria ? `<label class="site-check site-mp"><input type="checkbox" class="site-mp-ok" data-n="${p.numero}"> <b>Postei com Mão Própria + AR</b> (obrigatório para finalizar)</label>` : ''}
        <div class="site-rastreio">Postou nos Correios? Código de rastreio:
          <input maxlength="13" placeholder="AA123456789BR" data-n="${p.numero}" value="${esc(p.rastreio || '')}">
          <button class="site-finalizar" data-n="${p.numero}">Finalizar pedido</button></div>`}
        <div class="site-itens">${itensPorLoja(p)}</div></div>`;
    }).join('')}
  </div>`;
  lugar.querySelector('.site-atualizar').onclick = () => _carregarSite(true).then(nd => { lugar.innerHTML = ''; _desenharPedidosSite(lugar, nd); });
  lugar.querySelectorAll('.site-check input').forEach(cb => cb.onchange = () => {
    try { localStorage.setItem(`site_${cb.dataset.n}_${cb.dataset.k}`, cb.checked ? '1' : '0'); } catch {}
  });
  lugar.querySelectorAll('.site-finalizar').forEach(bt => bt.onclick = async () => {
    const n = bt.dataset.n;
    const cod = lugar.querySelector(`.site-rastreio input[data-n="${n}"]`).value.trim().toUpperCase();
    if (!/^[A-Z]{2}\d{9}[A-Z]{2}$/.test(cod)) return toast('Código de rastreio no formato AA123456789BR', true);
    // Antifraude pediu Mão Própria + AR: sem a confirmação o pedido não finaliza
    const mp = lugar.querySelector(`.site-mp-ok[data-n="${n}"]`);
    if (mp && !mp.checked) return toast('Este pedido exige Mão Própria + AR — marque a confirmação antes de finalizar', true);
    if (!confirm(`Finalizar o pedido ${n} com o rastreio ${cod}? O cliente recebe o código pela Loja Integrada.`)) return;
    bt.disabled = true; bt.textContent = 'Finalizando…';
    try {
      const r = await apiFetch('POST', `/api/site/pedidos/${n}/rastreio`, { codigo: cod, maoPropria: !!(mp && mp.checked) });
      toast(r.loja?.ok === false ? `Rastreio salvo, mas não atualizou na Loja Integrada — avise o escritório` : `Pedido ${n} finalizado`, r.loja?.ok === false);
      const nd = await _carregarSite(true); lugar.innerHTML = ''; _desenharPedidosSite(lugar, nd);
    } catch (e) {
      let msg = e.message; try { msg = JSON.parse(msg).error || msg; } catch {}
      toast('Não finalizou: ' + msg, true); bt.disabled = false; bt.textContent = 'Finalizar pedido';
    }
  });
}

// ── Pendências do adm ──────────────────────────────────────────────────────
// Eram uma faixa grande por aviso, e com quatro acesas elas empurravam o
// faturamento para baixo da dobra. Viraram uma linha só de pílulas: o número
// diz o tamanho, o detalhe por loja fica no title e o clique leva até onde
// resolve. Cada pílula some sozinha quando a ação foi feita — nenhuma tem
// botão de "ok, li", porque um aviso que se fecha à toa some antes de virar
// ação.
//
// Ficou fora da linha a embalagem no piso: o próprio aviso dizia que já entra
// no próximo pedido, então não pedia nada ao adm.
//
// Só quem não é loja vê: todas esperam resposta do adm, e a loja já acompanha
// o que mandou dentro do próprio Loja em Ação.
// Pedidos do site (NEXO), do cache de _carregarSite. A postar = nota e etiqueta
// prontas, falta a loja postar e informar o rastreio.
function _avisoPedidosSite(strip) {
  const p = _siteCache?.pend;
  if (!p) return;
  const aPostar = (p.pedidos || []).filter(x => x.etapa === 'postar' && x.etiqueta);
  const abrir = () => window.open('/nexo?ir=pedidos', '_blank');
  // Vendido sem peça em loja nenhuma: procurar a peça ou falar com o cliente antes de despachar
  if ((p.semPeca || []).length) _avisoPilula(strip, { icone: '⚠️', rotulo: 'Pedido do site sem peça', n: p.semPeca.length, atraso: true,
    detalhe: p.semPeca.map(x => `Pedido ${x.numero}: ${x.itens.map(i => `${i.qtd} × ${i.nome || i.cod}${i.sku ? ` (${i.sku})` : ''}`).join(', ')}`).join(' · ')
      + ' — nenhuma loja tinha a peça quando o pedido entrou. Procure a peça nas lojas ou fale com o cliente.', acao: abrir });
  if (p.aFaturar) _avisoPilula(strip, { icone: '🧾', rotulo: 'Pedidos do site a faturar', n: p.aFaturar, atraso: true,
    detalhe: (p.pedidos || []).filter(x => x.etapa === 'transferir').map(x => `Pedido ${x.numero}`).join(' · '), acao: abrir });
  if (p.semEtiqueta) _avisoPilula(strip, { icone: '🏷', rotulo: 'Pedidos do site sem etiqueta', n: p.semEtiqueta,
    detalhe: (p.pedidos || []).filter(x => x.etapa === 'postar' && !x.etiqueta).map(x => `Pedido ${x.numero}`).join(' · '), acao: abrir });
  if (aPostar.length) _avisoPilula(strip, { icone: '📮', rotulo: 'Pedidos do site a postar', n: aPostar.length,
    detalhe: aPostar.map(x => `Pedido ${x.numero}`).join(' · '), acao: abrir });
  // Saldo pré-pago do Google Ads acabando (estimado no NEXO: saldo informado − gasto
  // do script). Acende com 3 dias ou menos; some quando o saldo novo é informado no NEXO.
  const ads = p.adsSaldo;
  if (ads && ads.baixo) {
    const brl = v => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
    const dias = ads.diasRestantes == null ? '' : ads.diasRestantes <= 0 ? 'acabou' : `~${String(ads.diasRestantes).replace('.', ',')} dia(s)`;
    _avisoPilula(strip, { icone: '📣', rotulo: 'Saldo do Google Ads baixo', n: dias || null, atraso: ads.saldo <= 0,
      detalhe: `Saldo estimado ${brl(ads.saldo)} · gasto de ${brl(ads.ritmoDia)}/dia · informado ${brl(ads.informado)} em `
        + `${new Date(ads.informadoEm).toLocaleString('pt-BR')}. Depois de recarregar, informe o saldo novo no NEXO (Painel → Anúncios → atualizar).`,
      acao: () => window.open('https://ads.google.com/aw/billing/summary', '_blank', 'noopener') });
  }
}

function _renderAvisosAdm(c) {
  // Escritório vê só os pedidos do site; o adm vê a linha toda
  const escritorio = S.user?.board === 'escritorio';
  if (S.user?.board && !escritorio) return;
  const strip = document.createElement('div');
  strip.className = 'aviso-strip';
  strip.innerHTML = '<span class="aviso-strip-lbl">Pendências</span>';
  _avisoPedidosSite(strip);
  if (escritorio) { if (strip.querySelector('.aviso-pill')) _poeLinhaAvisos(c, strip); return; }
  // Ordem pedida pelo Leonardo em 30/09/2026.
  _avisoEstoqueSite(strip);
  _avisoVt(strip);
  _avisoNotas(strip);
  _avisoNotasSemBaixa(strip);
  _avisoBalanco(strip);
  _avisoLojaAcao(strip);
  _avisoContagem(strip);
  _avisoPauta(strip);
  _avisoDadosFolha(strip);
  _avisoContratosLocacao(strip);
  _avisoFechamentoMes(strip);
  if (strip.querySelector('.aviso-pill')) _poeLinhaAvisos(c, strip);
}
// Sempre no topo do painel, logo abaixo do quadro dos pedidos do site (quando houver)
function _poeLinhaAvisos(c, strip) {
  const site = c.querySelector(':scope > .site-lugar');
  site ? site.after(strip) : c.prepend(strip);
}

// O alerta do VT chega depois do painel já desenhado (vem de outra chamada),
// então a linha é refeita no lugar quando ele chega.
function _atualizarAvisosAdm() {
  const c = document.getElementById('boardContainer');
  if (!c?.querySelector('.dash-sector-panel')) return;
  c.querySelector('.aviso-strip:not(.aviso-strip-loja)')?.remove();
  _renderAvisosAdm(c);
}

// ── Balanço em andamento ───────────────────────────────────────────────────
// Adm: fotos da recontagem esperando conferência e itens ainda com a loja.
// Loja: o que falta ela fazer no balanço aberto. Vem de /api/balancos-pendencias,
// guardado 2 min para os redesenhos do painel não ficarem pedindo.
let _balPend = { em: 0, dados: null, chave: '' };
function _balancoPendencias() {
  const chave = (S.user?.username || '') + '|' + (S.user?.board || '');
  if (_balPend.chave === chave && Date.now() - _balPend.em < 120_000) return _balPend.dados;
  if (_balPend.carregando === chave) return _balPend.chave === chave ? _balPend.dados : null;
  _balPend.carregando = chave;
  apiFetch('GET', '/api/balancos-pendencias').then(d => {
    _balPend = { em: Date.now(), dados: d || [], chave };
    _atualizarAvisosAdm(); _atualizarAvisosLoja();
  }).catch(() => { _balPend.carregando = null; });
  return _balPend.chave === chave ? _balPend.dados : null;
}
const _abrirBalanco = id => window.open('/balanco' + (id ? '?id=' + id : ''), '_blank');
function _avisoBalanco(strip) {
  const lista = (_balancoPendencias() || []).filter(b => _avisoLojas().includes(b.board));
  if (!lista.length) return;
  const fotos = lista.reduce((s, b) => s + (b.aConferir || 0), 0);
  const detalhe = lista.map(b => `${_avisoNomeLoja(b.board)} (${b.data.split('-').reverse().join('/')}): ${b.status === 'processando' ? 'processando'
    : [b.aConferir ? `${b.aConferir} foto(s) para conferir` : '', b.comLoja ? `${b.comLoja} item(ns) com a loja` : ''].filter(Boolean).join(', ') || 'pronto para finalizar'}`).join(' · ');
  const alvo = lista.slice().sort((a, b) => (b.aConferir || 0) - (a.aConferir || 0))[0];
  _avisoPilula(strip, {
    icone: '📋', rotulo: fotos ? 'Balanço: fotos para conferir' : 'Balanço em andamento', n: fotos || lista.length, atraso: !!fotos,
    detalhe, acao: () => _abrirBalanco(alvo.id),
  });
}
// Nota autorizada há mais de 15 dias e a loja não deu baixa (armazenou): ou a
// mercadoria não chegou e alguém precisa cobrar, ou chegou e ficou sem baixa —
// e aí o balanço conta a nota como trânsito à toa. Conta da autorização (statusAt).
const NF_DIAS_SEM_BAIXA = 15;
function _notasSemBaixa(lojas) {
  const limite = Date.now() - NF_DIAS_SEM_BAIXA * 864e5;
  return (S.nfItems || []).filter(x => !x.archived && x.status === 'autorizado' && lojas.includes(x.board)
    && new Date(x.statusAt || x.addedAt || 0).getTime() < limite);
}
function _avisoNotasSemBaixa(strip, lojas = _avisoLojas()) {
  const itens = _notasSemBaixa(lojas);
  if (!itens.length) return;
  const dias = x => Math.floor((Date.now() - new Date(x.statusAt || x.addedAt).getTime()) / 864e5);
  const grupos = _avisoPorLoja(itens, lojas);
  _avisoPilula(strip, {
    icone: '🧾', rotulo: `Nota autorizada há +${NF_DIAS_SEM_BAIXA} dias sem baixa`, n: itens.length, atraso: true,
    detalhe: [...grupos].map(([b, l]) => `${_avisoNomeLoja(b)}: ${l.map(x => `${String(x.text || '').split('/')[0].trim()} (${dias(x)} dias)`).join(', ')}`).join(' · ')
      + ' — se a mercadoria chegou, dê baixa; se não, cobre o fornecedor.',
    acao: () => _irParaCard('nfCardBody', [...grupos.keys()][0]),
  });
}

// A loja não tinha linha de pendências; o balanço é o primeiro aviso dela aqui
function _renderAvisosLoja(c) {
  const b = S.user?.board;
  if (!b || b === 'escritorio') return;
  const lista = (_balancoPendencias() || []).filter(x => x.board === b && (x.comLoja || x.status === 'processando'));
  const strip = document.createElement('div');
  strip.className = 'aviso-strip aviso-strip-loja';
  strip.innerHTML = '<span class="aviso-strip-lbl">Pendências</span>';
  _avisoNotasSemBaixa(strip, [b]);
  if (!lista.length && !strip.querySelector('.aviso-pill')) return;
  for (const x of lista) {
    _avisoPilula(strip, {
      icone: '📋', rotulo: x.status === 'processando' ? 'Balanço sendo preparado' : 'Balanço: recontar', n: x.status === 'processando' ? null : x.comLoja,
      atraso: x.status !== 'processando',
      detalhe: x.status === 'processando' ? 'O escritório está processando o balanço.' : `${x.comLoja} item(ns) para recontar, com foto. Clique para abrir a recontagem.`,
      acao: () => _abrirBalanco(x.id),
    });
  }
  const depois = c.querySelector('.ct-banner');
  depois ? depois.after(strip) : c.prepend(strip);
}
function _atualizarAvisosLoja() {
  const c = document.getElementById('boardContainer');
  if (!c?.querySelector('.dash-sector-panel')) return;
  c.querySelector('.aviso-strip-loja')?.remove();
  _renderAvisosLoja(c);
}

// Lojas que este usuário enxerga — supervisor vê as dele, adm vê todas.
function _avisoLojas() {
  const lojas = S.user?.lojas;
  return lojas?.length ? NF_STORES.filter(b => lojas.includes(b)) : NF_STORES;
}

const _avisoNomeLoja = b => BOARDS[b]?.label || b;

// Agrupa por loja na ordem das abas dos cards, para a primeira loja do
// detalhe ser a mesma da primeira aba que o clique abre.
function _avisoPorLoja(itens, lojas) {
  const m = new Map();
  for (const b of lojas) {
    const doBoard = itens.filter(x => x.board === b);
    if (doBoard.length) m.set(b, doBoard);
  }
  return m;
}

// atraso: número em vermelho — é o que trava processo. O resto é "chegou
// coisa", sem cor, para o vermelho continuar valendo o que vale.
function _avisoPilula(strip, { icone, rotulo, n, detalhe, atraso, acao }) {
  const el = document.createElement('button');
  el.className = 'aviso-pill' + (atraso ? ' aviso-pill-atraso' : '');
  el.title = detalhe;
  el.innerHTML = `<span class="aviso-pill-ico">${icone}</span>${rotulo}${n != null ? `<b>${n}</b>` : ''}`;
  el.addEventListener('click', () => acao(el));
  strip.appendChild(el);
  return el;
}

// Leva até o card que resolve o aviso e pisca a borda: o card fica lá embaixo,
// na faixa 02, e avisar sem dizer onde é só metade do recado.
function _irParaCard(bodyId, board) {
  const card = document.getElementById(bodyId)?.closest('.main-card');
  if (!card) return;
  if (board) card.querySelector(`.nf-tab[data-board="${board}"]`)?.click();
  card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  card.classList.add('card-alvo');
  setTimeout(() => card.classList.remove('card-alvo'), 1800);
}

// Estoque da empresa 6 (SITE) tem que estar zerado. A checagem automática do
// servidor (09:30 e 17:30) grava a lista; aqui ela vira pílula com o que falta
// fazer, e o clique abre a janela (abrirEstoqueSite). Some quando tudo está feito.
function _avisoEstoqueSite(strip) {
  const abertos = (S.estoqueSite?.itens || []).filter(x => !x.feito);
  if (!abertos.length) return;
  const n = t => abertos.filter(x => x.tipo === t).length;
  const partes = [
    n('venda') ? `${n('venda')} venda(s) do site sem transferência` : '',
    n('boleta') ? `${n('boleta')} sem venda — verificar boleta` : '',
    n('sobra') ? `${n('sobra')} sobrando` : '',
  ].filter(Boolean);
  _avisoPilula(strip, {
    icone: '📦', rotulo: 'Estoque do SITE fora do zero', n: abertos.length, atraso: true,
    detalhe: partes.join(' · '),
    acao: () => abrirEstoqueSite(),
  });
}

// Só do dono: do dia 2 em diante, até finalizar todas as lojas do mês anterior
function _avisoFechamentoMes(strip) {
  if (!S.user?.dono) return;
  if (S.fechamentoMes === undefined) {
    S.fechamentoMes = null;
    apiFetch('GET', '/api/dre-resultados/pendencia').then(d => { S.fechamentoMes = d; _atualizarAvisosAdm(); }).catch(() => {});
    return;
  }
  const d = S.fechamentoMes;
  if (!d?.abertas?.length) return;
  _avisoPilula(strip, {
    icone: '📊', rotulo: `Fechamento de ${d.mes.split('-').reverse().join('/')}`, n: d.abertas.length, atraso: true,
    detalhe: 'Falta finalizar: ' + d.abertas.join(' · '),
    acao: () => window.open('/dre-resultados', '_blank'),
  });
}

function _avisoContagem(strip) {
  const late = _embalStoreBoards().filter(b => _embalStatus(b)?.atrasada);
  if (!late.length) return;
  _avisoPilula(strip, {
    icone: '🧮', rotulo: 'Contagem de embalagem atrasada', n: late.length, atraso: true,
    detalhe: late.map(_avisoNomeLoja).join(' · '),
    acao: () => { _lojaAcaoTab = 'contagem'; openLojaAcaoModal(); },
  });
}

// Pedido de loja parado esperando o adm. Requisição em separação já teve
// resposta e sai daqui — senão a pílula ficaria acesa do pedido até a entrega.
function _avisoLojaAcao(strip) {
  const lojas = _avisoLojas();
  const tipos = [
    { tab: 'req',          sing: 'requisição',   plur: 'requisições',   itens: (S.requisicoes   || []).filter(x => x.status === 'pendente') },
    { tab: 'retirada',     sing: 'retirada',     plur: 'retiradas',     itens: (S.retiradas     || []).filter(x => x.status === 'pendente') },
    { tab: 'adiantamento', sing: 'adiantamento', plur: 'adiantamentos', itens: (S.adiantamentos || []).filter(x => x.status === 'pendente') },
  ];
  const naLoja = t => t.itens.filter(x => lojas.includes(x.board));
  const total  = tipos.reduce((s, t) => s + naLoja(t).length, 0);
  if (!total) return;

  const detalhe = lojas.map(b => {
    const partes = tipos.map(t => [t, t.itens.filter(x => x.board === b).length]).filter(([, n]) => n);
    if (!partes.length) return '';
    return `${_avisoNomeLoja(b)}: ${partes.map(([t, q]) => `${q} ${q === 1 ? t.sing : t.plur}`).join(', ')}`;
  }).filter(Boolean).join(' · ');

  // Abre na aba de quem tem mais coisa parada, que é onde o trabalho está.
  const maior = tipos.slice().sort((a, b) => naLoja(b).length - naLoja(a).length)[0];
  _avisoPilula(strip, {
    icone: '🛎', rotulo: 'Pedidos de loja', n: total, detalhe,
    acao: () => { _lojaAcaoTab = maior.tab; openLojaAcaoModal(); },
  });
}

// Nota lançada e ainda sem decisão. Enquanto está pendente a loja nem
// consegue dar baixa — o check só abre depois de autorizada.
function _avisoNotas(strip) {
  const lojas = _avisoLojas();
  const pend  = (S.nfItems || []).filter(x =>
    !x.archived && x.status === 'pendente' && lojas.includes(x.board));
  if (!pend.length) return;

  const grupos = _avisoPorLoja(pend, lojas);
  const primeira = [...grupos.keys()][0];
  _avisoPilula(strip, {
    icone: '🧾', rotulo: 'Notas para conferir', n: pend.length,
    detalhe: [...grupos].map(([b, itens]) => `${_avisoNomeLoja(b)}: ${itens.length}`).join(' · '),
    acao: () => _irParaCard('nfCardBody', primeira),
  });
}

function _avisoContratosLocacao(strip) {
  const itens = S.contratosLocacaoAlerta || [];
  if (!itens.length) return;
  _avisoPilula(strip, {
    icone: '🏬', rotulo: 'Contratos de locação', n: itens.length,
    atraso: itens.some(c => c.faixa === 'vencido' || c.faixa === 'prazo'),
    detalhe: itens.map(c => `${c.loja} (${c.shopping}): ${c.marco === 'prazo' ? 'negociar até' : 'fim em'} ${c.alvo.split('-').reverse().join('/')}`).join(' · '),
    acao: () => window.open('/contratos-locacao', '_blank'),
  });
}

// Recarga do VT: a pílula abre a tela do VT; o ✓ ao lado marca a recarga
// como feita, e o aviso só volta na do mês seguinte.
function _avisoVt(strip) {
  const a = S.vtAlerta;
  if (!a) return;
  const pill = _avisoPilula(strip, {
    icone: '🚌', rotulo: a.hoje ? 'Recarga do VT hoje' : a.passou ? 'Recarga do VT pendente' : 'Recarga do VT',
    atraso: a.passou, detalhe: a.texto,
    acao: () => window.open('/vale-transporte', '_blank'),
  });
  const ok = document.createElement('button');
  ok.className = 'aviso-pill-ok';
  ok.textContent = '✓ Já fiz';
  ok.title = 'Marcar a recarga como feita';
  ok.addEventListener('click', async () => {
    if (!await _vtMarcarFeito(a.dia)) return;
    ok.remove(); pill.remove();
    if (!strip.querySelector('.aviso-pill')) strip.remove();
  });
  pill.after(ok);
}

// Lojas que ainda não marcaram o envio dos Dados p/ Folha do mês passado.
// Site não tem folha própria na Estação, fica fora.
function _avisoDadosFolha(strip) {
  const p = S.folhaPend;
  if (!p) return;
  const falta = _avisoLojas().filter(b => b !== 'site' && !p.enviados[b]);
  if (!falta.length) return;
  _avisoPilula(strip, {
    icone: '📋', rotulo: `Dados p/ Folha de ${_MESES_PT[p.month - 1]}`, n: falta.length,
    detalhe: 'Falta enviar: ' + falta.map(_avisoNomeLoja).join(' · '),
    acao: () => _abrirDadosFolhaMes(p.year, p.month, falta[0]),
  });
}

// Item que a loja escreveu na pauta depois da última vez que este usuário
// abriu a pauta. O fim do aviso é ter olhado, e não o item estar resolvido:
// pauta só fecha na reunião do mês, e a pílula ficaria acesa quatro semanas.
function _avisoPauta(strip) {
  const lojas = _avisoLojas();
  const desde = S.pautaVisto || '';
  const novos = (S.meetingItems || []).filter(x =>
    x.origin === 'loja' && !x.archived && lojas.includes(x.board) && (x.addedAt || '') > desde);
  if (!novos.length) return;

  const grupos = _avisoPorLoja(novos, lojas);
  const primeira = [...grupos.keys()][0];
  _avisoPilula(strip, {
    icone: '📌', rotulo: 'Novo na pauta', n: novos.length,
    detalhe: [...grupos].map(([b, itens]) => `${_avisoNomeLoja(b)}: ${itens.map(i => i.text).join(', ')}`).join(' · '),
    acao: async el => {
      const strip = el.parentElement;
      el.remove();
      if (!strip.querySelector('.aviso-pill')) strip.remove();
      const r = await apiFetch('POST', '/api/pauta-visto').catch(() => null);
      S.pautaVisto = r?.at || new Date().toISOString();
      _irParaCard('mtgCardBody', primeira);
    },
  });
}

// ── Faixa de resumo ─────────────────────────────────────────────────────────
// O painel começava direto na tabela do dia. Aqui vêm antes os quatro números
// que decidem se o mês está de pé — e as barras do mês contra a linha da meta,
// que é o que mostra a forma do mês, não só o ponto de hoje.
function _renderResumoRede(panel, ctx) {
  const { visible, byBoard, prefix, cutoff, daysInMonth, defW } = ctx;
  let { weightAccum } = ctx;
  const pad2 = n => String(n).padStart(2, '0');

  let metaMes = 0, realizado = 0;
  const porDia = {};
  const metaPorLoja = {};
  for (const [bk] of visible) {
    for (const emp of (byBoard[bk] || [])) {
      const vs = S.vsales[emp.id] || {};
      metaMes += vs.meta?.mensal || 0;
      metaPorLoja[bk] = (metaPorLoja[bk] || 0) + (vs.meta?.mensal || 0);
      for (const [dia, ent] of Object.entries(vs.entries || {})) {
        if (!dia.startsWith(prefix)) continue;
        const v = ent.value || 0;
        realizado += v;
        porDia[dia] = (porDia[dia] || 0) + v;
      }
    }
  }
  // Sem meta e sem venda não há resumo — some em vez de mostrar quatro traços.
  if (metaMes <= 0 && realizado <= 0) return;

  // Cada loja com o seu peso (o SITE não vende no peso de loja física)
  const metaDe   = d => Object.entries(metaPorLoja).reduce((s, [bk, mm]) => s + mm * (pesosDaLoja(bk)[d] ?? defW) / 100, 0);
  if (metaMes > 0) weightAccum = Object.entries(metaPorLoja).reduce((s, [bk, mm]) => s + mm * pesoAcumulado(bk, cutoff), 0) / metaMes;
  const projecao = weightAccum > 0 ? realizado / (weightAccum / 100) : null;
  const pctProj = metaMes   > 0 && projecao != null ? projecao / metaMes * 100 : null;
  const falta   = projecao != null ? metaMes - projecao : null;

  const dias = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${S.year}-${pad2(S.month)}-${pad2(d)}`;
    dias.push({ ds, dia: d, valor: porDia[ds] || 0, meta: metaDe(ds), passado: ds <= cutoff, hoje: ds === cutoff });
  }

  const fRS  = v => 'R$ ' + Math.round(v || 0).toLocaleString('pt-BR');
  const fRS2 = v => 'R$ ' + (v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const cls  = (p, alvo = 100) => p == null ? '' : p >= alvo ? 'kpi-pos' : 'kpi-neg';
  const rede = visible.length === 1 ? (visible[0][1].label || 'Loja') : 'Rede';
  const diasCorridos = dias.filter(d => d.passado).length;

  const tile = (rot, val, pe, larg, clsBarra) => `
    <div class="rs-kpi">
      <span class="rs-rot">${rot}</span>
      <span class="rs-val">${val}</span>
      <span class="rs-pe">${pe}</span>
      <span class="rs-meter"><i class="${clsBarra || ''}" style="width:${Math.max(0, Math.min(100, larg || 0)).toFixed(1)}%"></i></span>
    </div>`;

  const el = document.createElement('section');
  el.className = 'dash-resumo';
  // O dia fica no card de Faturamento Diário, que tem o total grande e as
  // lojas embaixo. Aqui a faixa fala do mês, para não dizer a mesma coisa duas
  // vezes na mesma tela.
  el.innerHTML =
    tile('Mês até aqui', fRS(realizado),
         `${diasCorridos} dia${diasCorridos === 1 ? '' : 's'} corrido${diasCorridos === 1 ? '' : 's'} · ${weightAccum.toFixed(1)}% do peso do mês`,
         weightAccum, '') +
    tile('Projeção de fechamento', projecao == null ? '—' : fRS(projecao),
         pctProj == null
           ? 'ainda sem peso corrido para projetar'
           : `<span class="rs-tag ${cls(pctProj)}">${pctProj.toFixed(1)}% da meta</span> ${falta > 0 ? 'faltam ' + fRS(falta) : 'sobram ' + fRS(-falta)}`,
         pctProj, pctProj != null && pctProj < 100 ? 'abaixo' : '') +
    tile('Meta do mês', fRS(metaMes),
         `${rede} · ${daysInMonth} dias`, 100, 'quieta') +
    `<div class="rs-chart-wrap">
       <div class="rs-chart-hdr">
         <span class="rs-rot">Faturamento diário · ${MONTHS_PT[S.month - 1].toLowerCase()}</span>
         <span class="rs-legend">
           <span><i class="rs-sw"></i>faturado</span>
           <span><svg width="16" height="4" aria-hidden="true"><line x1="0" y1="2" x2="16" y2="2" stroke="var(--muted)" stroke-width="1.5" stroke-dasharray="3 2"></line></svg>meta do dia</span>
         </span>
       </div>
       <div class="rs-chart" id="rsChart"><div class="rs-tip" id="rsTip"></div></div>
     </div>`;
  panel.appendChild(el);

  // ── O gráfico ──────────────────────────────────────────────────────────
  // Desenhado no tamanho real do card (viewBox = pixels): assim texto e barra
  // não esticam junto com a coluna. As cores saem de var(), então a troca de
  // tema não precisa redesenhar nada.
  const box = el.querySelector('#rsChart');
  const tip = el.querySelector('#rsTip');
  const teto = Math.max(...dias.map(d => Math.max(d.valor, d.meta)), 1) * 1.08;

  let _ultimo = '';
  function desenha() {
    const W = Math.max(160, box.clientWidth), H = Math.max(60, box.clientHeight);
    if (`${W}x${H}` === _ultimo) return;   // observer não redesenha o que não mudou
    _ultimo = `${W}x${H}`;
    const base = H - 12, topo = 6;
    const passo = W / dias.length;
    const larg  = Math.max(2, Math.min(14, passo - 2.5));
    const y = v => topo + (base - topo) - (v / teto) * (base - topo);

    const barras = dias.filter(d => d.valor > 0).map(d => {
      const cx = (d.dia - 1) * passo + passo / 2;
      const alt = Math.max(2, (d.valor / teto) * (base - topo));
      return `<rect x="${(cx - larg / 2).toFixed(1)}" y="${(base - alt).toFixed(1)}" width="${larg.toFixed(1)}" height="${alt.toFixed(1)}" rx="2" fill="${d.hoje ? 'var(--chart-now)' : 'var(--chart-bar)'}"></rect>`;
    }).join('');

    const linha = dias.map(d => `${((d.dia - 1) * passo + passo / 2).toFixed(1)},${y(d.meta).toFixed(1)}`).join(' ');

    const marcos = dias.filter(d => d.dia === 1 || d.dia % 7 === 0 || d.hoje).map(d =>
      `<text x="${((d.dia - 1) * passo + passo / 2).toFixed(1)}" y="${H - 1}" fill="var(--muted)" font-size="8.5" text-anchor="middle" font-family="IBM Plex Mono, monospace">${d.dia}</text>`
    ).join('');

    const alvos = dias.map(d =>
      `<rect class="rs-hit" data-i="${d.dia - 1}" x="${((d.dia - 1) * passo).toFixed(1)}" y="0" width="${passo.toFixed(1)}" height="${H}" fill="transparent"></rect>`
    ).join('');

    box.querySelectorAll('svg').forEach(s => s.remove());
    box.insertAdjacentHTML('afterbegin',
      `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Faturamento de cada dia do mês contra a meta do dia">
         ${barras}
         <polyline points="${linha}" fill="none" stroke="var(--muted)" stroke-width="1.3" stroke-dasharray="3 2.5" stroke-linejoin="round"></polyline>
         ${marcos}${alvos}
       </svg>`);

    box.querySelectorAll('.rs-hit').forEach(alvo => {
      alvo.addEventListener('mouseenter', () => {
        const d = dias[+alvo.dataset.i];
        const pct = d.meta > 0 ? Math.round(d.valor / d.meta * 100) : null;
        tip.innerHTML = `<b>${pad2(d.dia)}/${pad2(S.month)}</b> · <b>${d.valor > 0 ? fRS2(d.valor) : 'sem venda'}</b>`
          + `<br>meta ${fRS(d.meta)}${pct != null && d.valor > 0 ? ' · ' + pct + '%' : ''}`;
        tip.style.left = ((d.dia - 0.5) / dias.length * 100).toFixed(2) + '%';
        tip.classList.add('on');
      });
      alvo.addEventListener('mouseleave', () => tip.classList.remove('on'));
    });
  }

  desenha();
  // Um observer só, trocado a cada render do painel — sem empilhar listeners.
  if (_resumoObs) _resumoObs.disconnect();
  _resumoObs = new ResizeObserver(() => desenha());
  _resumoObs.observe(box);
}
let _resumoObs = null;

// ── Barra de lojas ──────────────────────────────────────────────────────────
// A faixa de chips no topo saiu a pedido do Leonardo: o painel já mostra todas
// as lojas e a faixa do dia dá o número de cada uma. DASH_BOARD_FILTER continua
// existindo e vazio, que é o mesmo que "todas" — visibleBoards() segue igual.

// ── Pesos diários por loja ────────────────────────────────────────────────
// O peso global é de loja física. O SITE tem os seus (regra de dia útil do
// NEXO, pesosSiteRegra no server.js, ou o que o admin salvou no modal do SITE).
// Mês da tela → S; outro mês (card do dia) → DASH_DAY.
function pesosDaLoja(board, y = S.year, m = S.month) {
  const daTela = y === S.year && m === S.month;
  if (board === 'site') return (daTela ? S.siteWeights : DASH_DAY.siteWeights) || {};
  return (daTela ? S.weights : DASH_DAY.weights) || {};
}
// Soma dos pesos do mês da tela até 'ate' (inclusive)
function pesoAcumulado(board, ate) {
  const dias = new Date(S.year, S.month, 0).getDate();
  const defW = +(100 / dias).toFixed(6);
  const w = pesosDaLoja(board);
  let acc = 0;
  for (let d = 1; d <= dias; d++) {
    const ds = `${S.year}-${String(S.month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (!ate || ds > ate) break;
    acc += (w[ds] ?? defW);
  }
  return acc;
}

function renderDashboard() {
  if (_dayCardTimer) { clearInterval(_dayCardTimer); _dayCardTimer = null; }
  const c = document.getElementById('boardContainer');
  // Abrir uma loja na Performance, ordenar coluna, salvar boleta... tudo
  // redesenha o painel inteiro. Sem isto a página encolhe por um instante
  // (cards que carregam depois, como o Comparativo) e o navegador joga a
  // rolagem para o topo — no celular, sempre. Guarda a posição da página e
  // a rolagem lateral de cada card, e segura a altura até tudo assentar.
  const _redesenho = c.querySelector('.dash-sector-panel') ? {
    y: window.scrollY,
    lados: new Map([...c.querySelectorAll('[data-card-id]')].map(card =>
      [card.dataset.cardId, [...card.querySelectorAll('*')].filter(el => el.scrollLeft > 0 && typeof el.className === 'string').map(el => [el.className, el.scrollLeft])])),
  } : null;
  if (_redesenho) {
    c.style.minHeight = c.offsetHeight + 'px';
    clearTimeout(c._soltaAltura);
    c._soltaAltura = setTimeout(() => { c.style.minHeight = ''; }, 2500);
  }
  c.innerHTML = '';
  _renderContagemAviso(c);
  _renderAvisosAdm(c);
  _renderAvisosLoja(c);
  _renderPedidosSite(c);

  const pad = n => String(n).padStart(2, '0');
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth()+1)}-${pad(today.getDate())}`;

  const fBRL = v => v == null || v === 0 ? '—' : new Intl.NumberFormat('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v);
  const fPct = v => v == null ? '—' : v.toFixed(1)+'%';
  const fDec = v => v == null ? '—' : v.toFixed(2);

  const vendedores = S.employees.filter(e => isVend(e));
  const byBoard = {};
  for (const emp of vendedores) {
    if (!byBoard[emp.board]) byBoard[emp.board] = [];
    byBoard[emp.board].push(emp);
  }

  const visible = visibleBoards();
  if (!visible.some(([bk]) => (byBoard[bk] || []).length > 0) && S.user?.board !== 'escritorio') {
    c.insertAdjacentHTML('beforeend', '<div class="loading">Nenhum vendedor cadastrado. Acesse Funcionários para adicionar.</div>');
    return;
  }

  const isAdmin = !S.user?.board; // admin or supervisor — controls collapsible rows/grand total

  const daysInMonth = new Date(S.year, S.month, 0).getDate();
  const defW = +(100 / daysInMonth).toFixed(6);

  // Último dia com lançamento no mês (mesma base do Comparativo por Loja)
  const prefix = `${S.year}-${pad(S.month)}-`;
  let lastFilledDay = null;
  for (const emp of S.employees) {
    for (const date of Object.keys((S.vsales[emp.id] || {}).entries || {})) {
      if (date.startsWith(prefix) && (lastFilledDay === null || date > lastFilledDay)) lastFilledDay = date;
    }
  }
  const isCurrentMonth = S.year === today.getFullYear() && S.month === today.getMonth() + 1;
  const cutoff = isCurrentMonth ? todayStr : (lastFilledDay || todayStr);

  // Performance Mensal usa D-1 (dados sempre completos)
  const _yBRT = new Date(Date.now() - 3 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000);
  const yesterdayStr = `${_yBRT.getUTCFullYear()}-${pad(_yBRT.getUTCMonth()+1)}-${pad(_yBRT.getUTCDate())}`;
  const perfCutoff = isCurrentMonth ? yesterdayStr : (lastFilledDay || yesterdayStr);
  const perfCutoffLabel = `dados até ${perfCutoff.slice(8)}/${perfCutoff.slice(5,7)}`;

  let weightAccum = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${S.year}-${pad(S.month)}-${pad(d)}`;
    if (ds > cutoff) break;
    weightAccum += (S.weights[ds] ?? defW);
  }

  let perfWeightAccum = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${S.year}-${pad(S.month)}-${pad(d)}`;
    if (ds > perfCutoff) break;
    perfWeightAccum += (S.weights[ds] ?? defW);
  }


  // ── Onde cada card entra ─────────────────────────────────────────────────
  // Uma tela só para todo mundo — loja, escritório, supervisor e admin. As
  // abas por setor foram substituídas por este arranjo, montado pelo que se
  // olha junto no dia a dia. Cada perfil já vê só os cards a que tem direito
  // (as próprias funções render* filtram), então o admin usa o mesmo layout,
  // só com mais cards dentro dos mesmos lugares.
  const _col = () => {
    const el = document.createElement('div');
    el.className = 'sector-grid-col';
    return el;
  };

  const panel = document.createElement('div');
  panel.className = 'dash-sector-panel active';
  panel.dataset.sectorPanel = 'unico';
  c.appendChild(panel);

  // A tela é lida por setor, não como um monte de card solto: o dia abre, o
  // mês vem em seguida, e o resto entra em faixas numeradas — Vendas, Ação,
  // Pessoas, Operação. Dentro de cada faixa os cards se acomodam em masonry,
  // que é o que evita vão morto quando um card é bem mais curto que o vizinho.
  const dayCol = _col();
  dayCol.className = 'dash-hero-col';
  panel.appendChild(dayCol);

  _renderResumoRede(panel, { visible, byBoard, prefix, cutoff, daysInMonth, defW, weightAccum, isCurrentMonth, todayStr });

  const _masonries = [];
  const _lane = (idx, titulo, colunas) => {
    const sec = document.createElement('section');
    sec.className = 'lane';
    sec.innerHTML = `<div class="lane-hdr"><span class="lane-idx">${idx}</span><h2>${titulo}</h2><span class="lane-rule"></span></div>`;
    const grid = document.createElement('div');
    grid.className = 'lane-cols c' + colunas;
    sec.appendChild(grid);
    panel.appendChild(sec);
    _masonries.push(grid);
    return grid;
  };
  const _slotEm = grid => { const el = _col(); grid.appendChild(el); return el; };

  const laneVendas   = _lane('01', 'Vendas',   2);
  const perfCol      = _slotEm(laneVendas);
  const weekCol      = _slotEm(laneVendas);
  const compCol      = _slotEm(laneVendas);
  const margemCol    = userIsAdmin(S.user) ? _slotEm(laneVendas) : null;
  const crmCol       = _slotEm(laneVendas);

  const laneAcao     = _lane('02', 'Ação',     2);
  const midCol       = _slotEm(laneAcao);      // Pendências + Reunião
  const caixaCol     = _slotEm(laneAcao);      // Conferência + NF
  const pagDiaCol    = userIsAdmin(S.user) ? _slotEm(laneAcao) : null; // A pagar × a receber

  const lanePessoas  = _lane('03', 'Pessoas',  3);
  const anivCol      = _slotEm(lanePessoas);
  const rightCol     = _slotEm(lanePessoas);
  const folgasCol    = _slotEm(lanePessoas);

  const laneOperacao = _lane('04', 'Operação', 2);
  const caixaColB    = _slotEm(laneOperacao);  // Fechamento de Caixa
  const defeitosCol  = _slotEm(laneOperacao);  // Defeitos

  // A barra de chips para filtrar lojas saiu da tela a pedido do Leonardo.
  // DASH_BOARD_FILTER continua existindo e vazio, que é o mesmo que "todas" —
  // então visibleBoards() segue devolvendo tudo, sem depender da barra.

  // ── CARD: Faturamento Diário ─────────────────────────────────────────────
  {
    const pad2 = n => String(n).padStart(2, '0');
    const monthStart = `${S.year}-${pad2(S.month)}-01`;
    // Navegação vai até o fim do mês: dias futuros não têm Realizado, mas a
    // Meta Dia é calculável (peso do dia + meta da loja), então dá para consultar.
    const monthEnd = `${S.year}-${pad2(S.month)}-${pad2(daysInMonth)}`;
    // Abre sempre no cutoff (hoje / último dia com dados); só reposiciona se o
    // dia guardado não pertence ao mês visualizado.
    if (!DASH_DAY.refDate || DASH_DAY.refDate < monthStart || DASH_DAY.refDate > monthEnd) DASH_DAY.refDate = cutoff;

    const dayCard = document.createElement('div');
    dayCard.className = 'main-card';
    dayCard.dataset.cardId = 'card-dia';
    dayCard.innerHTML = `
      <div class="main-card-hdr dia-hdr-topo">
        <span class="dia-eyebrow" id="dayCardEyebrow">Faturamento</span>
        <div class="dash-wk-nav">
          <button class="dash-wk-btn" id="dayCardPrev" title="Dia anterior">&#8592;</button>
          <span class="dash-wk-label" id="dayCardLabel"></span>
          <button class="dash-wk-btn" id="dayCardNext" title="Próximo dia">&#8594;</button>
          <button class="dash-wk-btn dash-fds-btn" id="dayCardFds" title="Último final de semana (Sex–Dom)">FDS</button>
        </div>
        <span class="dia-sub" id="dayCardSync">dados Microvix</span>
      </div>
      <div class="main-card-body" id="dayCardBody"></div>
    `;
    dayCol.appendChild(dayCard);

    async function _updateDayCard() {
      const fdsBtnEl = document.getElementById('dayCardFds');
      if (DASH_DAY.mode === 'weekend') {
        const dates = _lastWeekendDates();
        const fri = dates[0], sun = dates[2];
        const friYear = parseInt(fri.slice(0, 4)), friMonth = parseInt(fri.slice(5, 7));
        if (friYear !== S.year || friMonth !== S.month) {
          if (!DASH_DAY.weightsKey || DASH_DAY.weightsKey !== `${friYear}-${friMonth}`) {
            [DASH_DAY.weights, DASH_DAY.dailySalesMeta, DASH_DAY.siteWeights] = await Promise.all([
              apiFetch('GET', `/api/weights/${friYear}/${friMonth}`).catch(() => ({})),
              apiFetch('GET', `/api/dailysales-meta/${friYear}/${friMonth}`).catch(() => ({})),
              apiFetch('GET', `/api/weights/${friYear}/${friMonth}?board=site`).catch(() => ({})),
            ]);
            DASH_DAY.weightsKey = `${friYear}-${friMonth}`;
          }
        }
        const month = sun.slice(5, 7);
        document.getElementById('dayCardLabel').textContent = `Sex-Dom · ${fri.slice(8)}-${sun.slice(8)}/${month}`;
        document.getElementById('dayCardPrev').disabled = true;
        document.getElementById('dayCardNext').disabled = true;
        fdsBtnEl.classList.add('dash-fds-active');
        _renderWeekendCardBody(document.getElementById('dayCardBody'), dates);
        return;
      }
      fdsBtnEl.classList.remove('dash-fds-active');
      const d = DASH_DAY.refDate;
      const lbl = d === todayStr ? `Hoje · ${d.slice(8)}/${d.slice(5,7)}` : `${d.slice(8)}/${d.slice(5,7)}`;
      const lblEl = document.getElementById('dayCardLabel');
      lblEl.textContent = lbl;
      // O rótulo do card repete a data com o dia da semana, como na Torre.
      const olho = document.getElementById('dayCardEyebrow');
      if (olho) {
        const dow = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'][new Date(d + 'T00:00:00').getDay()];
        olho.textContent = `Faturamento · ${d.slice(8)}/${d.slice(5, 7)} ${dow}`;
      }
      lblEl.classList.toggle('dash-wk-label--future', d > cutoff);
      lblEl.title = d > cutoff ? 'Dia futuro — só a Meta Dia está disponível' : '';
      document.getElementById('dayCardPrev').disabled = d <= monthStart;
      document.getElementById('dayCardNext').disabled = d >= monthEnd;
      // Se o dia exibido pertence a um mês diferente do visualizado, carrega pesos desse mês
      const cardYear  = parseInt(d.slice(0, 4));
      const cardMonth = parseInt(d.slice(5, 7));
      if (cardYear !== S.year || cardMonth !== S.month) {
        if (!DASH_DAY.weightsKey || DASH_DAY.weightsKey !== `${cardYear}-${cardMonth}`) {
          [DASH_DAY.weights, DASH_DAY.dailySalesMeta, DASH_DAY.siteWeights] = await Promise.all([
            apiFetch('GET', `/api/weights/${cardYear}/${cardMonth}`).catch(() => ({})),
            apiFetch('GET', `/api/dailysales-meta/${cardYear}/${cardMonth}`).catch(() => ({})),
            apiFetch('GET', `/api/weights/${cardYear}/${cardMonth}?board=site`).catch(() => ({})),
          ]);
          DASH_DAY.weightsKey = `${cardYear}-${cardMonth}`;
        }
      }
      _renderDayCardBody(document.getElementById('dayCardBody'), d);
    }

    document.getElementById('dayCardPrev').addEventListener('click', () => {
      DASH_DAY.mode = 'day';
      const d = new Date(DASH_DAY.refDate + 'T00:00:00');
      d.setDate(d.getDate() - 1);
      DASH_DAY.refDate = `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`;
      if (DASH_DAY.refDate < monthStart) DASH_DAY.refDate = monthStart;
      _updateDayCard();
    });
    document.getElementById('dayCardNext').addEventListener('click', () => {
      DASH_DAY.mode = 'day';
      const d = new Date(DASH_DAY.refDate + 'T00:00:00');
      d.setDate(d.getDate() + 1);
      DASH_DAY.refDate = `${d.getFullYear()}-${pad2(d.getMonth()+1)}-${pad2(d.getDate())}`;
      if (DASH_DAY.refDate > monthEnd) DASH_DAY.refDate = monthEnd;
      _updateDayCard();
    });
    document.getElementById('dayCardFds').addEventListener('click', () => {
      DASH_DAY.mode = DASH_DAY.mode === 'weekend' ? 'day' : 'weekend';
      _updateDayCard();
    });

    _updateDayCard();
    _startDayCardAutoRefresh();
  }

  // ── CARD: Conferência de Caixa → aba Caixa (a própria função já filtra
  // por perfil: admin/supervisor/escritório; demais não veem nada aqui) ────
  renderConferenciaStatusCard(caixaCol);

  // ── CARD: Performance Mensal ────────────────────────────────────────────
  const leftCard = document.createElement('div');
  leftCard.className = 'main-card';
  // Data mais recente com syncedAt no mês atual
  let lastSyncedDate = '';
  for (const vs of Object.values(S.vsales || {})) {
    for (const [date, entry] of Object.entries(vs.entries || {})) {
      if (entry.syncedAt && date > lastSyncedDate) lastSyncedDate = date;
    }
  }
  const syncDateLabel = lastSyncedDate
    ? ` · dados de ${lastSyncedDate.slice(8)}/${lastSyncedDate.slice(5,7)}`
    : '';

  leftCard.dataset.cardId = 'card-perf';
  leftCard.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>
        </svg>
        Performance Mensal
      </span>
      <span class="main-card-sub">${['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'][S.month-1]} ${S.year}<span class="main-card-sync-date">${perfCutoffLabel}</span></span>
    </div>
    <div class="main-card-body"></div>
  `;
  perfCol.appendChild(leftCard);
  const leftBody = leftCard.querySelector('.main-card-body');

  // Monthly table
  const DASH_COLS = [
    { key:'name',     label:'Vendedor',  cls:'' },
    { key:'mensal',   label:'Meta Mês',  cls:'dash-th-r' },
    { key:'valor',    label:'Realizado', cls:'dash-th-r' },
    { key:'pctMeta',  label:'% Meta',    cls:'dash-th-r' },
    { key:'projecao', label:'Projeção',  cls:'dash-th-r' },
    { key:'pctProj',  label:'% Projeção',cls:'dash-th-r' },
    { key:'pa',       label:'PA',        cls:'dash-th-r' },
    { key:'tm',       label:'TM',        cls:'dash-th-r' },
    { key:'conv',     label:'Conv',      cls:'dash-th-r' },
  ];
  const headHtml = DASH_COLS.map(c => {
    const active = DASH_SORT.col === c.key;
    const arr = active ? (DASH_SORT.dir > 0 ? '↑' : '↓') : '⇅';
    return `<th class="dash-th ${c.cls} dash-th-sort" data-col="${c.key}">${c.label}<span class="sort-arr${active?' sort-arr-on':''}">${arr}</span></th>`;
  }).join('');

  const table = document.createElement('table');
  table.className = 'dash-table';
  table.innerHTML = `<thead><tr class="dash-thead-tr">${headHtml}</tr></thead>`;
  const tbody = document.createElement('tbody');
  table.appendChild(tbody);

  // Pre-compute rowData and aggregates for all boards (needed for store-group sorting)
  const _boardRowData = {};
  const _boardAgg = {};
  for (const [bk] of visible) {
    const emps = byBoard[bk] || [];
    if (emps.length === 0) continue;
    const rowData = emps.map(emp => {
      const vsale  = S.vsales[emp.id] || { meta: { mensal: 0 }, entries: {} };
      const mensal = vsale.meta?.mensal || 0;
      const entries= vsale.entries || {};
      let valor=0, pecas=0, atend=0;
      for (let d=1; d<=daysInMonth; d++) {
        const ds = `${S.year}-${pad(S.month)}-${pad(d)}`;
        if (ds > perfCutoff) break;
        const e = entries[ds];
        if (e) { valor += e.value||0; pecas += e.pecas||0; atend += e.atendimentos||0; }
      }
      const metaAccum = mensal * pesoAcumulado(bk, perfCutoff) / 100;
      const pctMeta   = mensal > 0 ? valor / mensal * 100 : null;
      const projecao  = (valor > 0 && metaAccum > 0) ? valor/metaAccum*mensal : null;
      const pctProj   = projecao != null && mensal > 0 ? projecao / mensal * 100 : null;
      const pa        = (pecas > 0 && atend > 0) ? pecas/atend : null;
      const tm        = (valor > 0 && atend > 0) ? valor/atend : null;
      const iStats    = S.indevaStats?.[emp.board]?.monthly?.[String(emp.id)];
      const conv      = iStats?.total > 0 ? iStats.conv / iStats.total * 100 : null;
      return { emp, valor, pecas, atend, mensal, pctMeta, projecao, pctProj, pa, tm, conv };
    });
    _boardRowData[bk] = rowData;
    let totV=0, totP=0, totA=0, totM=0;
    for (const d of rowData) { totV+=d.valor; totP+=d.pecas; totA+=d.atend; totM+=d.mensal; }
    const ma = totM * pesoAcumulado(bk, perfCutoff) / 100;
    const bFluxo = Object.values(S.storeFluxo?.[bk] || {}).reduce((s, v) => s + (v || 0), 0);
    const bIndevaM = S.indevaStats?.[bk]?.monthly || {};
    let biTotal = 0, biConv = 0;
    for (const s of Object.values(bIndevaM)) { biTotal += s.total; biConv += s.conv; }
    const bIndevaConv = biTotal > 0 ? biConv / biTotal * 100 : (bFluxo > 0 && totA > 0 ? totA / bFluxo * 100 : null);
    const bProj = (totV>0 && ma>0) ? totV/ma*totM : null;
    _boardAgg[bk] = {
      valor: totV, mensal: totM, fluxo: bFluxo,
      pctMeta:  totM > 0 ? totV/totM*100 : null,
      projecao: bProj,
      pctProj:  bProj != null && totM > 0 ? bProj/totM*100 : null,
      pa: (totP>0 && totA>0) ? totP/totA : null,
      tm: (totV>0 && totA>0) ? totV/totA : null,
      conv: bIndevaConv,
    };
  }

  // Sort store groups by aggregate KPI when sort is active
  let sortedVisible = [...visible];
  if (DASH_SORT.col) {
    sortedVisible.sort(([bkA, bcA], [bkB, bcB]) => {
      const ka = DASH_SORT.col === 'name' ? bcA.label : (_boardAgg[bkA]?.[DASH_SORT.col] ?? null);
      const kb = DASH_SORT.col === 'name' ? bcB.label : (_boardAgg[bkB]?.[DASH_SORT.col] ?? null);
      if (ka == null && kb == null) return 0;
      if (ka == null) return 1;
      if (kb == null) return -1;
      if (typeof ka === 'string') return DASH_SORT.dir * ka.localeCompare(kb, 'pt-BR');
      return DASH_SORT.dir * (ka - kb);
    });
  }

  let grandValor=0, grandPecas=0, grandAtend=0, grandMeta=0, grandFluxo=0, grandMetaAccum=0;

  for (const [bk, bc] of sortedVisible) {
    const emps = byBoard[bk] || [];
    if (emps.length === 0) continue;

    const rowData = _boardRowData[bk];

    if (DASH_SORT.col) {
      rowData.sort((a, b) => {
        const ka = DASH_SORT.col === 'name' ? a.emp.name : a[DASH_SORT.col];
        const kb = DASH_SORT.col === 'name' ? b.emp.name : b[DASH_SORT.col];
        if (ka == null && kb == null) return 0;
        if (ka == null) return 1;
        if (kb == null) return -1;
        if (typeof ka === 'string') return DASH_SORT.dir * ka.localeCompare(kb, 'pt-BR');
        return DASH_SORT.dir * (ka - kb);
      });
    }

    // Compute totals before rendering (needed for collapsed header)
    let totValor=0, totPecas=0, totAtend=0, totMeta=0;
    for (const d of rowData) { totValor += d.valor; totPecas += d.pecas; totAtend += d.atend; totMeta += d.mensal; }
    const totMetaAccum = totMeta * pesoAcumulado(bk, perfCutoff) / 100;
    const totPctMeta = totMeta > 0 ? totValor/totMeta*100 : null;
    const totProj  = (totValor > 0 && totMetaAccum > 0) ? totValor/totMetaAccum*totMeta : null;
    const totPctProj = totProj != null && totMeta > 0 ? totProj/totMeta*100 : null;
    const totPa   = (totPecas > 0 && totAtend > 0) ? totPecas/totAtend : null;
    const totTm   = (totValor > 0 && totAtend > 0) ? totValor/totAtend : null;
    const totFluxo = Object.values(S.storeFluxo?.[bk] || {}).reduce((s, v) => s + (v || 0), 0);
    const totIndevaM = S.indevaStats?.[bk]?.monthly || {};
    let tiTotal = 0, tiConv = 0;
    for (const s of Object.values(totIndevaM)) { tiTotal += s.total; tiConv += s.conv; }
    const totConv = tiTotal > 0 ? tiConv / tiTotal * 100 : (totFluxo > 0 && totAtend > 0 ? totAtend / totFluxo * 100 : null);
    const tpProjCls = totPctProj == null ? '' : totPctProj >= 100 ? 'kpi-pos' : totPctProj >= 80 ? 'kpi-warn' : 'kpi-neg';

    grandValor += totValor; grandPecas += totPecas; grandAtend += totAtend; grandMeta += totMeta; grandFluxo += totFluxo; grandMetaAccum += totMetaAccum;

    const metaKey = `${bk}-${S.year}-${S.month}`;
    if (totMeta > 0 && totValor >= totMeta && !META_ACHIEVED.has(metaKey)) {
      META_ACHIEVED.add(metaKey);
      setTimeout(() => triggerMetaCelebration(bc.label, bc.color), 350);
    }

    const isExp = isAdmin ? _perfExpanded.has(bk) : true;

    // Store header row
    const storeRow = document.createElement('tr');
    if (isAdmin) {
      storeRow.className = 'dash-store-hdr dash-store-collapse';
      if (isExp) {
        storeRow.innerHTML = `<td colspan="9" class="dash-store-hdr-td" style="border-left:3px solid ${bc.color};">
          <span class="dia-chevron">▾</span>
          <span class="dash-store-dot" style="background:${bc.color}"></span><strong>${bc.label}</strong>
        </td>`;
      } else {
        storeRow.innerHTML = `
          <td class="dash-td dash-store-hdr-td" style="border-left:3px solid ${bc.color};">
            <span class="dia-chevron">▸</span>
            <span class="dash-store-dot" style="background:${bc.color}"></span><strong>${bc.label}</strong>
          </td>
          <td class="dash-td dash-td-num">${fBRL(totMeta||null)}</td>
          <td class="dash-td dash-td-num">${fBRL(totValor||null)}</td>
          <td class="dash-td dash-td-num">${fPct(totPctMeta)}</td>
          <td class="dash-td dash-td-num">${fBRL(totProj)}</td>
          <td class="dash-td dash-td-num ${tpProjCls}">${fPct(totPctProj)}</td>
          <td class="dash-td dash-td-num${totPa!=null?(totPa>=1.8?' pa-ok':' pa-low'):''}">${totPa!=null?totPa.toFixed(2):'—'}</td>
          <td class="dash-td dash-td-num">${fBRL(totTm)}</td>
          <td class="dash-td dash-td-num">${totConv!=null?totConv.toFixed(1)+'%':'—'}</td>`;
      }
      storeRow.style.cursor = 'pointer';
      storeRow.addEventListener('click', () => {
        if (_perfExpanded.has(bk)) _perfExpanded.delete(bk); else _perfExpanded.add(bk);
        renderDashboard();
      });
    } else {
      storeRow.className = 'dash-store-hdr';
      storeRow.innerHTML = `<td colspan="9" class="dash-store-hdr-td" style="border-left:3px solid ${bc.color};">
        <span class="dash-store-dot" style="background:${bc.color}"></span><strong>${bc.label}</strong>
      </td>`;
    }
    tbody.appendChild(storeRow);

    // Vendor rows + total (only when expanded or non-admin)
    if (!isAdmin || isExp) {
      for (const { emp, valor, pecas, atend, mensal, pctMeta, projecao, pctProj, pa, tm, conv } of rowData) {
        const pctProjCls = pctProj == null ? '' : pctProj >= 100 ? 'kpi-pos' : pctProj >= 80 ? 'kpi-warn' : 'kpi-neg';
        const row = document.createElement('tr');
        row.className = 'dash-row';
        row.innerHTML = `
          <td class="dash-td dash-td-name">${emp.apelido || emp.name}</td>
          <td class="dash-td dash-td-num">${fBRL(mensal || null)}</td>
          <td class="dash-td dash-td-num">${fBRL(valor || null)}</td>
          <td class="dash-td dash-td-num">${fPct(pctMeta)}</td>
          <td class="dash-td dash-td-num">${fBRL(projecao)}</td>
          <td class="dash-td dash-td-num ${pctProjCls}">${fPct(pctProj)}</td>
          <td class="dash-td dash-td-num${pa != null ? (pa >= 1.8 ? ' pa-ok' : ' pa-low') : ''}">${fDec(pa)}</td>
          <td class="dash-td dash-td-num">${fBRL(tm)}</td>
          <td class="dash-td dash-td-num">${conv != null ? conv.toFixed(1) + '%' : '—'}</td>
        `;
        tbody.appendChild(row);
      }

      const totalRow = document.createElement('tr');
      totalRow.className = 'dash-total-row';
      totalRow.innerHTML = `
        <td class="dash-td">Total <strong>${bc.label}</strong></td>
        <td class="dash-td dash-td-num">${fBRL(totMeta || null)}</td>
        <td class="dash-td dash-td-num">${fBRL(totValor || null)}</td>
        <td class="dash-td dash-td-num">${fPct(totPctMeta)}</td>
        <td class="dash-td dash-td-num">${fBRL(totProj)}</td>
        <td class="dash-td dash-td-num ${tpProjCls}">${fPct(totPctProj)}</td>
        <td class="dash-td dash-td-num${totPa != null ? (totPa >= 1.8 ? ' pa-ok' : ' pa-low') : ''}">${totPa != null ? totPa.toFixed(2) : '—'}</td>
        <td class="dash-td dash-td-num">${fBRL(totTm)}</td>
        <td class="dash-td dash-td-num">${totConv != null ? totConv.toFixed(1) + '%' : '—'}</td>
      `;
      tbody.appendChild(totalRow);
    }
  }

  if (isAdmin && [...visible].length > 1 && (grandValor > 0 || grandMeta > 0)) {
    const gMetaAccum = grandMetaAccum;
    const gPctMeta = grandMeta > 0 ? grandValor / grandMeta * 100 : null;
    const gProj  = (grandValor > 0 && gMetaAccum > 0) ? grandValor / gMetaAccum * grandMeta : null;
    const gPctProj = gProj != null && grandMeta > 0 ? gProj / grandMeta * 100 : null;
    const gPa    = (grandPecas > 0 && grandAtend > 0) ? grandPecas / grandAtend : null;
    const gTm    = (grandValor > 0 && grandAtend > 0) ? grandValor / grandAtend : null;
    let grandITotal = 0, grandIConv = 0;
    for (const board of Object.keys(S.indevaStats || {})) {
      for (const s of Object.values(S.indevaStats[board]?.monthly || {})) { grandITotal += s.total; grandIConv += s.conv; }
    }
    const gConv = grandITotal > 0 ? grandIConv / grandITotal * 100 : (grandFluxo > 0 && grandAtend > 0 ? grandAtend / grandFluxo * 100 : null);
    const gProjCls = gPctProj == null ? '' : gPctProj >= 100 ? 'kpi-pos' : gPctProj >= 80 ? 'kpi-warn' : 'kpi-neg';
    const grandRow = document.createElement('tr');
    grandRow.className = 'dash-grand-total';
    grandRow.innerHTML = `
      <td class="dash-td"><strong>Total Geral</strong></td>
      <td class="dash-td dash-td-num">${fBRL(grandMeta || null)}</td>
      <td class="dash-td dash-td-num">${fBRL(grandValor || null)}</td>
      <td class="dash-td dash-td-num">${fPct(gPctMeta)}</td>
      <td class="dash-td dash-td-num">${fBRL(gProj)}</td>
      <td class="dash-td dash-td-num ${gProjCls}">${fPct(gPctProj)}</td>
      <td class="dash-td dash-td-num${gPa != null ? (gPa >= 1.8 ? ' pa-ok' : ' pa-low') : ''}">${gPa != null ? gPa.toFixed(2) : '—'}</td>
      <td class="dash-td dash-td-num">${fBRL(gTm)}</td>
      <td class="dash-td dash-td-num">${gConv != null ? gConv.toFixed(1) + '%' : '—'}</td>
    `;
    tbody.appendChild(grandRow);
  }

  leftBody.appendChild(table);

  // Wire sort clicks
  table.querySelectorAll('.dash-th-sort').forEach(th =>
    th.addEventListener('click', () => {
      const col = th.dataset.col;
      if (DASH_SORT.col === col) DASH_SORT.dir *= -1;
      else { DASH_SORT.col = col; DASH_SORT.dir = 1; }
      renderDashboard();
    })
  );

  // ── CARD: Semana (with nav arrows) ──────────────────────────────────────
  if (!DASH_WEEK.refDate) DASH_WEEK.refDate = todayStr;
  const week = getWeekForDate(DASH_WEEK.refDate);
  const isCurrentWeek = week.startStr <= todayStr && todayStr <= week.endStr;

  const rightCard = document.createElement('div');
  rightCard.className = 'main-card';
  rightCard.id = 'dashWeekCard';
  rightCard.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <rect x="3" y="4" width="18" height="18" rx="2"/>
          <line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/>
          <line x1="3" y1="10" x2="21" y2="10"/>
        </svg>
        Meta Semanal
      </span>
      <div class="dash-wk-nav">
        <button class="dash-wk-btn" id="dashWkPrev" title="Semana anterior">&#8592;</button>
        <span id="dashWkLabel" class="dash-wk-label">${week.label}${isCurrentWeek ? ' <span class="main-card-badge">Atual</span>' : ''}</span>
        <button class="dash-wk-btn" id="dashWkNext" title="Próxima semana">&#8594;</button>
      </div>
    </div>
    <div class="main-card-body" id="dashWeekBody"></div>
  `;
  weekCol.appendChild(rightCard);
  _refreshDashWeek();

  document.getElementById('dashWkPrev').addEventListener('click', () => {
    const _p = n => String(n).padStart(2,'0');
    const d = new Date(DASH_WEEK.refDate + 'T00:00:00');
    d.setDate(d.getDate() - 7);
    DASH_WEEK.refDate = `${d.getFullYear()}-${_p(d.getMonth()+1)}-${_p(d.getDate())}`;
    _refreshDashWeek();
  });
  document.getElementById('dashWkNext').addEventListener('click', () => {
    const _p = n => String(n).padStart(2,'0');
    const d = new Date(DASH_WEEK.refDate + 'T00:00:00');
    d.setDate(d.getDate() + 7);
    DASH_WEEK.refDate = `${d.getFullYear()}-${_p(d.getMonth()+1)}-${_p(d.getDate())}`;
    _refreshDashWeek();
  });

  // Escritório não vê faturamento/performance/semana (era o leftCol removido)
  if (S.user?.board === 'escritorio') { dayCol.remove(); perfCol.remove(); weekCol.remove(); }

  // ── CARD: Campanha Ativa (mini ranking top 5) — aba Vendas ───────────────
  const userBoard = S.user?.board || null;
  const activeCampaigns = (S.campaigns || []).filter(c =>
    c.startDate <= todayStr && c.endDate >= todayStr &&
    (!userBoard || c.scope === 'rede' || c.stores.includes(userBoard))
  );
  // Todas as campanhas ativas da loja num card só (as com prêmios primeiro),
  // cada uma com o top 5 e, quando tem prêmios, quem está no ritmo de ganhar.
  let campDashCard = null;
  if (activeCampaigns.length > 0) {
    const campFmt = d => d.split('-').reverse().join('/');
    const medals  = ['🥇','🥈','🥉'];
    const ordem   = activeCampaigns.slice().sort((a, b) =>
      (b.premios?.ativo ? 1 : 0) - (a.premios?.ativo ? 1 : 0) || (b.createdAt || '').localeCompare(a.createdAt || ''));

    const linhasRanking = (camp, ranking) => {
      const porLoja = isKpiLoja(camp.kpi);
      const top5    = ranking.slice(0, 5);
      const maxVal  = top5.length ? Math.max(...top5.map(r => r.kpiValue), 0.001) : 0.001;
      return top5.map((r, i) => {
        // KPI de loja: menor é melhor, então a barra cheia é o 1º colocado
        const pct   = porLoja
          ? (r.kpiValue > 0 ? (top5[0].kpiValue / r.kpiValue) * 100 : 100)
          : (maxVal > 0 ? (r.kpiValue / maxVal * 100) : 0);
        const board = porLoja ? r.board : r.emp.board;
        const color = BOARDS[board]?.color || 'var(--muted)';
        const name  = porLoja ? (BOARDS[board]?.label || board) : (r.emp.apelido || r.emp.name.split(' ')[0]);
        return `<div class="camp-dash-row">
          <span class="camp-dash-pos">${i < 3 && r.kpiValue > 0 ? medals[i] : `<span class="camp-dash-num">${i+1}</span>`}</span>
          <span class="camp-dash-name">${name}</span>
          <div class="camp-dash-bar-wrap"><div class="camp-dash-bar" style="width:${Math.min(100, pct).toFixed(1)}%;background:${color}"></div></div>
          <span class="camp-dash-val">${formatKpiValue(camp.kpi, r.kpiValue)}</span>
        </div>`;
      }).join('') || '<div style="color:var(--muted);font-size:.8rem;padding:.3rem 0">Sem dados no período</div>';
    };

    // Ranking rápido só com S.vsales (vendas, peças, atendimentos, PA); o resto vem de calcCampaignRanking
    const rapido = camp => {
      if (!['vendas', 'pecas', 'atendimentos', 'pa'].includes(camp.kpi)) return null;
      return S.employees.filter(e => isVend(e) && !e.inativo && participaCamp(camp, e.board)).map(emp => {
        let v = 0, p = 0, a = 0;
        for (const [date, en] of Object.entries((S.vsales[emp.id] || {}).entries || {}))
          if (date >= camp.startDate && date <= camp.endDate) { v += en.value || 0; p += en.pecas || 0; a += en.atendimentos || 0; }
        const kpiValue = camp.kpi === 'vendas' ? v : camp.kpi === 'pecas' ? p : camp.kpi === 'atendimentos' ? a : (a > 0 ? p / a : 0);
        return { emp, kpiValue };
      }).sort((x, y) => y.kpiValue - x.kpiValue);
    };

    campDashCard = document.createElement('div');
    campDashCard.className = 'main-card camp-dash-card';
    campDashCard.dataset.cardId = 'card-camp';
    campDashCard.innerHTML = `
      <div class="main-card-hdr">
        <span class="main-card-title">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6"/><path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18"/>
            <path d="M4 22h16"/>
            <path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22"/>
            <path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22"/>
            <path d="M18 2H6v7a6 6 0 0 0 12 0V2Z"/>
          </svg>
          ${ordem.length === 1 ? ordem[0].name : 'Campanhas'}
        </span>
        <span class="main-card-sub">${ordem.length === 1 ? `${campFmt(ordem[0].startDate)} → ${campFmt(ordem[0].endDate)}` : `${ordem.length} ativas`}</span>
      </div>
      <div class="main-card-body">${ordem.map((camp, i) => `
        <div class="camp-dash-sec" data-camp="${camp.id}">
          ${ordem.length > 1 ? `<div class="camp-dash-sec-tit">${camp.name}${camp.premios?.ativo ? ' 🏆' : ''}</div>` : ''}
          <div class="camp-dash-kpi-lbl">${KPI_LABELS[camp.kpi] || camp.kpi}${camp.kpi === 'pct_meta' && camp.endDate >= todayStr ? ' · projeção do mês' : ''}</div>
          <div class="camp-dash-rank">${rapido(camp) ? linhasRanking(camp, rapido(camp)) : '<div style="color:var(--muted);font-size:.8rem;padding:.3rem 0">Calculando…</div>'}</div>
          ${camp.kpi === 'pct_meta' && camp.premios?.ativo ? '<div class="camp-dash-prem"></div>' : ''}
        </div>`).join('')}
      </div>`;

    // Clique numa campanha abre o ranking completo dela
    campDashCard.addEventListener('click', e => {
      const sec  = e.target.closest('.camp-dash-sec');
      const camp = (sec && ordem.find(c => String(c.id) === sec.dataset.camp)) || ordem[0];
      openCampanhasModal();
      setTimeout(() => renderCampaignRanking(camp), 60);
    });

    for (const camp of ordem) {
      const sec = campDashCard.querySelector(`.camp-dash-sec[data-camp="${camp.id}"]`);
      const singleMonth = camp.startDate.slice(0, 7) === camp.endDate.slice(0, 7);
      // Sem ranking rápido (% da meta, KPI de loja, CRM) ou campanha de mais de 1 mês: busca o completo
      if (!rapido(camp) || !singleMonth) {
        calcCampaignRanking(camp).then(r => { sec.querySelector('.camp-dash-rank').innerHTML = linhasRanking(camp, r); })
          .catch(() => { sec.querySelector('.camp-dash-rank').innerHTML = '<div style="color:var(--muted);font-size:.8rem;padding:.3rem 0">Não foi possível calcular</div>'; });
      }
      // Prêmios: quem está no ritmo (mês em curso) ou ganhou (mês fechado)
      const prem = sec.querySelector('.camp-dash-prem');
      if (prem) apiFetch('GET', `/api/campaigns/${camp.id}/premios`).then(d => {
        if (!d || d.erro || d.semPremios) return;
        const lista = d.premios || [];
        const tipo = { primeiro: '1º lugar', acima: 'meta', gerente: 'gerente', caixa: 'caixa' };
        // O total somado (todos os prêmios da loja) confundia o gerente, que achava que
        // ia ganhar tudo (05/12/2026): na loja, cada nome mostra só o próprio valor; o
        // total fica para adm e escritório.
        const veTotal = !S.user?.board || S.user.board === 'escritorio';
        prem.innerHTML = `${linhaLojaPremio(d)}<div class="camp-dash-prem-tit">${d.fechado ? 'Ganharam' : 'No ritmo para ganhar'}${veTotal ? ` · total ${fmtBRL(d.total || 0)}` : ''}</div>
          <div class="camp-dash-prem-lst">${lista.length
            ? lista.map(p => `${p.nome} <span style="color:var(--muted)">(${tipo[p.tipo] || p.tipo}${p.valor ? ' ' + fmtBRL(p.valor) : ''})</span>`).join(' · ')
            : `<span style="color:var(--muted)">Ninguém ${d.fechado ? 'atingiu' : 'no ritmo de atingir'} ${d.config?.limiar || 100}% da meta ainda</span>`}</div>`;
      }).catch(() => {});
    }
  }

  // ── CARD: Aniversariantes do Mês ─────────────────────────────────────────
  renderAniversariantesCard(anivCol);

  // ── CARD: Contratos de Experiência ───────────────────────────────────────
  renderContratoCard(rightCol);

  // ── CARD: Folgas ──────────────────────────────────────────────────────────
  const folgasCard = document.createElement('div');
  folgasCard.className = 'main-card';
  folgasCard.dataset.cardId = 'card-folgas';
  folgasCard.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <rect x="3" y="4" width="18" height="18" rx="2"/>
          <line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/>
          <line x1="3" y1="10" x2="21" y2="10"/>
        </svg>
        Folgas
      </span>
      <span class="main-card-sub">${MONTHS_PT[S.month-1]} ${S.year}</span>
    </div>
    <div class="main-card-body" id="dashFolgasBody"></div>
  `;
  folgasCol.appendChild(folgasCard);
  _renderDashFolgas(folgasCard.querySelector('#dashFolgasBody'));

  // ── CARD: Comparativo por Loja → aba Vendas, coluna secundária ───────────
  const compCard = document.createElement('div');
  compCard.className = 'main-card';
  compCard.dataset.cardId = 'card-comp';
  compCard.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>
        </svg>
        Comparativo por Loja
      </span>
      <span class="main-card-sub" id="compCardSub">${MONTHS_PT[S.month-1]} ${S.year}</span>
    </div>
    <div class="main-card-body" id="compCardBody">
      <div style="padding:.85rem;text-align:center;font-size:.78rem;color:var(--muted)">Carregando...</div>
    </div>
  `;
  // Comparativo ficava escondido pro escritório antes (dentro da coluna que
  // era removida) — mantém a mesma visibilidade agora que virou aba própria.
  if (S.user?.board !== 'escritorio') {
    compCol.appendChild(compCard);
    _loadCompCard(compCard.querySelector('#compCardBody')).catch(e => console.error(e));
  }

  // ── CARD: Margem por Loja (foto diária das 08:00) — só adm ───────────────
  if (margemCol) renderMargemCard(margemCol);

  // ── CARD: CRM — cadastro nas vendas e campanhas (resumo do /crm) ─────────
  renderCrmCard(crmCol);

  // ── CARD: Pagamentos do dia — a pagar × venda a receber, por empresa ─────
  if (pagDiaCol) renderPagamentosDiaCard(pagDiaCol);

  // ── CARD: Pendências ─────────────────────────────────────────────────────
  renderPendenciasCard(midCol);

  // ── CARD: Reunião Mensal ──────────────────────────────────────────────────
  renderMeetingCard(midCol);

  // ── CARD: Recebimento de NF → aba Caixa ───────────────────────────────────
  renderNFCard(caixaCol);

  // ── CARD: Boletas de Defeito (Defeitos) → aba Gestão da Loja, col. secundária
  renderBoletasCard(defeitosCol);

  // ── CARD: Fechamento de Caixa → aba Caixa, coluna secundária ─────────────
  renderCaixaCard(caixaColB);

  // Campanha Ativa fica junto do Comparativo por Loja
  if (campDashCard) compCol.appendChild(campDashCard);

  // Coluna vazia deixaria um buraco no meio da linha e linha vazia deixaria um
  // vão — o escritório, por exemplo, não vê nada de faturamento. Some com a
  // coluna primeiro, para o card que sobrou ocupar a esquerda.
  c.querySelectorAll('.sector-grid-col').forEach(col => {
    if (!col.querySelector('.main-card')) col.remove();
  });
  c.querySelectorAll('.sector-grid').forEach(row => {
    if (!row.querySelector('.main-card')) row.remove();
  });
  // Faixa sem card deixaria o título órfão na tela — some junto.
  c.querySelectorAll('.lane').forEach(sec => {
    if (!sec.querySelector('.main-card')) sec.remove();
  });
  _masonries.forEach(_initMasonry);

  if (_redesenho) {
    for (const [id, lados] of _redesenho.lados) {
      const card = c.querySelector(`[data-card-id="${id}"]`);
      for (const [cls, x] of lados) {
        const el = cls && card?.getElementsByClassName(cls.split(' ')[0])[0];
        if (el) el.scrollLeft = x;
      }
    }
    window.scrollTo(0, _redesenho.y);
  }
}

// Masonry sem biblioteca: o container é um grid de linhas finas e cada card
// ocupa quantas linhas couberem na sua altura. Assim o card curto não obriga o
// vizinho a descer. Recalcula quando um card muda de tamanho (abrir uma loja no
// Faturamento, o Comparativo chegar do backend) e quando a janela redimensiona.
const MASONRY_ROW_PX = 4;
const MASONRY_GAP_PX = 20; // 1.25rem — mesmo respiro das colunas
function _initMasonry(container) {
  const slots = () => Array.from(container.children);
  const gap = MASONRY_GAP_PX;

  const layout = () => {
    for (const slot of slots()) {
      const h = slot.getBoundingClientRect().height;
      if (!h) continue;
      slot.style.gridRowEnd = `span ${Math.max(1, Math.ceil((h + gap) / MASONRY_ROW_PX))}`;
    }
  };

  layout();
  // Duas passadas: fontes e o corpo de alguns cards só assentam no frame seguinte
  requestAnimationFrame(layout);

  if (container._masonryRO) container._masonryRO.disconnect();
  const ro = new ResizeObserver(layout);
  slots().forEach(s => ro.observe(s));
  container._masonryRO = ro;
}


// Margem por Loja do Dashboard da Conferência, trazida para o painel do adm.
// Lê a foto que o servidor tira às 08:00 (do dia 1º até ontem) — nunca
// consulta o Microvix daqui, porque o painel se redesenha a cada clique. A foto
// fica guardada na página depois da primeira leitura pelo mesmo motivo.
let _margemFoto; // undefined = ainda não buscou; null = servidor não tem foto
// Ordenação do card — fica guardada entre os redesenhos do painel.
let _margemSort = { key: 'margemPerc', dir: -1 };
const MARGEM_COLS = [
  { key: 'loja',         label: 'Loja' },
  { key: 'vlrLiquido',   label: 'Venda líq.' },
  { key: 'percDesconto', label: '% Desc.' },
  { key: 'cmvPerc',      label: 'CMV %' },
  { key: 'taxaPercLiquido', label: 'Taxa %' },
  { key: 'margemPerc',   label: 'Margem %' },
  { key: 'margemVlr',    label: 'Margem R$' },
];
function renderMargemCard(col) {
  const card = document.createElement('div');
  card.className = 'main-card';
  card.dataset.cardId = 'card-margem';
  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <line x1="19" y1="5" x2="5" y2="19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/>
        </svg>
        Margem por Loja
      </span>
      <span class="main-card-sub" id="margemCardSub"></span>
    </div>
    <div class="main-card-body" id="margemCardBody"></div>`;
  col.appendChild(card);
  const body = card.querySelector('#margemCardBody');
  const sub  = card.querySelector('#margemCardSub');

  const desenhar = foto => {
    if (!foto?.lojas?.length) {
      body.innerHTML = '<div class="folga-mini-empty">A foto da margem sai todo dia às 08:00.</div>';
      return;
    }
    const pad = n => String(n).padStart(2, '0');
    const dm  = iso => `${iso.slice(8, 10)}/${iso.slice(5, 7)}`;
    const ger = new Date(foto.geradoEm);
    sub.textContent = `${dm(foto.dtIni)} a ${dm(foto.dtFin)} · atualizado ${pad(ger.getDate())}/${pad(ger.getMonth()+1)} ${pad(ger.getHours())}:${pad(ger.getMinutes())}`;

    const fR = v => 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    // Mesma conta do Dashboard da Conferência: CMV% e Taxa% são sobre a venda
    // líquida e somam; o % de desconto é sobre o bruto, só como indicador.
    const { key, dir } = _margemSort;
    const linhas = foto.lojas.map(l => ({
      ...l,
      loja:       BOARDS[l.board]?.label || l.board,
      margemPerc: 100 - (l.cmvPerc || 0) - (l.taxaPercLiquido || 0),
      margemVlr:  l.vlrLiquido - l.vlrCusto - (l.vlrTaxa || 0),
    })).sort((a, b) => key === 'loja'
      ? dir * a.loja.localeCompare(b.loja, 'pt-BR')
      : dir * ((a[key] || 0) - (b[key] || 0)));
    const tot = linhas.reduce((s, l) => ({
      liq: s.liq + l.vlrLiquido, bruto: s.bruto + l.vlrBruto, desc: s.desc + l.vlrDesconto,
      custo: s.custo + l.vlrCusto, taxa: s.taxa + (l.vlrTaxa || 0),
    }), { liq: 0, bruto: 0, desc: 0, custo: 0, taxa: 0 });
    const totCmv = tot.liq ? tot.custo / tot.liq * 100 : 0;
    const totTx  = tot.liq ? tot.taxa / tot.liq * 100 : 0;
    const totMg  = 100 - totCmv - totTx;
    // Cor relativa à média da rede, como na Conferência: quem puxa para cima/baixo
    const corMg = m => m >= totMg + 1.5 ? 'kpi-pos' : m <= totMg - 1.5 ? 'kpi-neg' : '';

    body.innerHTML = `
      <table class="dash-table">
        <thead><tr class="dash-thead-tr">${MARGEM_COLS.map(c => `
          <th class="dash-th" data-sort="${c.key}" title="Clique para ordenar">${c.label}<span class="dash-sort-arrow">${c.key === key ? (dir > 0 ? '↑' : '↓') : '⇅'}</span></th>`).join('')}
        </tr></thead>
        <tbody>${linhas.map(l => `
          <tr class="dash-row">
            <td class="dash-td dash-td-name"><span class="dash-store-dot" style="display:inline-block;background:${BOARDS[l.board]?.color || 'var(--muted)'}"></span> ${BOARDS[l.board]?.label || l.board}</td>
            <td class="dash-td dash-td-num">${fR(l.vlrLiquido)}</td>
            <td class="dash-td dash-td-num" style="color:var(--muted)">${(l.percDesconto || 0).toFixed(1)}%</td>
            <td class="dash-td dash-td-num">${(l.cmvPerc || 0).toFixed(1)}%</td>
            <td class="dash-td dash-td-num">${l.vlrCartao ? (l.taxaPercLiquido || 0).toFixed(2) + '%' : '—'}</td>
            <td class="dash-td dash-td-num ${corMg(l.margemPerc)}"><strong>${l.margemPerc.toFixed(1)}%</strong></td>
            <td class="dash-td dash-td-num">${fR(l.margemVlr)}</td>
          </tr>`).join('')}
          <tr class="dash-total-row">
            <td class="dash-td"><strong>Consolidado</strong></td>
            <td class="dash-td dash-td-num"><strong>${fR(tot.liq)}</strong></td>
            <td class="dash-td dash-td-num" style="color:var(--muted)">${(tot.bruto ? tot.desc / tot.bruto * 100 : 0).toFixed(1)}%</td>
            <td class="dash-td dash-td-num">${totCmv.toFixed(1)}%</td>
            <td class="dash-td dash-td-num">${totTx.toFixed(2)}%</td>
            <td class="dash-td dash-td-num"><strong>${totMg.toFixed(1)}%</strong></td>
            <td class="dash-td dash-td-num"><strong>${fR(tot.liq - tot.custo - tot.taxa)}</strong></td>
          </tr>
        </tbody>
      </table>
      <div class="margem-nota">${linhas.length} lojas Microvix · sem Lez a Lez · antes de aluguel, folha e impostos</div>`;

    // Clicar de novo na mesma coluna inverte; coluna nova começa do maior
    // (ou de A a Z, na Loja). Só o card se redesenha, não o painel.
    body.querySelectorAll('th[data-sort]').forEach(th => th.addEventListener('click', () => {
      const k = th.dataset.sort;
      _margemSort = k === _margemSort.key ? { key: k, dir: -_margemSort.dir } : { key: k, dir: k === 'loja' ? 1 : -1 };
      desenhar(foto);
    }));
  };

  if (_margemFoto !== undefined) return desenhar(_margemFoto);
  body.innerHTML = '<div class="folga-mini-empty">Carregando…</div>';
  apiFetch('GET', '/api/margem-snapshot')
    .then(f => { _margemFoto = f; desenhar(f); })
    .catch(() => { body.innerHTML = '<div class="folga-mini-empty">Erro ao carregar a margem</div>'; });
}

// Resumo do CRM no painel: cadastro nas vendas contra a meta (90%) e o
// andamento das campanhas, por loja — ou por vendedor, para quem vê uma loja
// só. Os números vêm do app crm-lojas pelo /api/crm/dashboard; ficam
// guardados por mês porque o painel se redesenha a cada clique.
const CRM_META = 0.9, CRM_PISO = 0.8;
let _crmResumo = { chave: null, dados: null };
// Próximo dia útil: o que vence (faturas sem baixa do Microvix) e o que entra
// (venda do dia útil anterior, já sem a taxa de cartão). Na segunda junta os
// pagamentos de sáb–seg e a venda de sex–dom. Mesma regra de /fluxo-caixa.
let _pagDia = null; // { em, dados } — 5 min de cache
function renderPagamentosDiaCard(col) {
  const card = document.createElement('div');
  card.className = 'main-card';
  card.dataset.cardId = 'card-pagamentos-dia';
  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><rect x="2" y="5" width="20" height="14" rx="2"/><line x1="2" y1="10" x2="22" y2="10"/></svg>
        Pagamentos do dia
      </span>
      <span class="main-card-sub" id="pagDiaSub"></span>
    </div>
    <div class="main-card-body" id="pagDiaBody"></div>`;
  col.appendChild(card);
  const body = card.querySelector('#pagDiaBody');
  const DOW = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];
  const dm = d => d.slice(8, 10) + '/' + d.slice(5, 7);
  const dow = d => DOW[new Date(d + 'T12:00:00Z').getUTCDay()];
  const faixa = ds => ds.length === 1 ? `${dow(ds[0])} ${dm(ds[0])}` : `${dow(ds[0]).slice(0, 3)} a ${dow(ds[ds.length - 1]).slice(0, 3)} (${dm(ds[0])}–${dm(ds[ds.length - 1])})`;
  const brl = v => (v < 0 ? '−' : '') + 'R$ ' + Math.abs(Math.round(v)).toLocaleString('pt-BR');
  const brl2 = v => 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = t => String(t ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const abertos = new Set();

  const desenhar = d => {
    card.querySelector('#pagDiaSub').textContent = `${dow(d.alvo)} ${dm(d.alvo)}`;
    const linhas = d.boards.map(b => ({ b, ...d.empresas[b] })).filter(e => e.venda || e.paga);
    const tot = linhas.reduce((t, e) => ({ venda: t.venda + e.venda, entra: t.entra + e.entra, paga: t.paga + e.paga }), { venda: 0, entra: 0, paga: 0 });
    const linha = e => {
      const saldo = e.entra - e.paga, ab = abertos.has(e.b);
      let h = `<tr class="dash-row" data-b="${e.b}" style="cursor:${e.contas.length ? 'pointer' : 'default'}">
        <td class="dash-td dash-td-name"><span class="dash-store-dot" style="display:inline-block;background:${BOARDS[e.b]?.color || 'var(--muted)'}"></span> ${esc(e.empresa)} <span style="color:var(--muted);font-size:11px">${esc(d.labels[e.b])}</span>${e.contas.length ? ` <span style="color:var(--muted);font-size:10px">${ab ? '▾' : '▸'} ${e.contas.length}</span>` : ''}</td>
        <td class="dash-td dash-td-num kpi-pos" title="venda ${brl2(e.venda)} − taxa ${(e.taxa * 100).toFixed(2).replace('.', ',')}%">${e.entra ? brl(e.entra) : '—'}</td>
        <td class="dash-td dash-td-num ${e.paga ? 'kpi-neg' : ''}">${e.paga ? brl(e.paga) : '—'}</td>
        <td class="dash-td dash-td-num ${saldo < 0 ? 'kpi-neg' : 'kpi-pos'}"><strong>${brl(saldo)}</strong></td></tr>`;
      if (ab) h += e.contas.map(c => `<tr class="dash-row"><td class="dash-td" colspan="2" style="padding-left:26px;font-size:11px;color:var(--muted)">${esc(c.forn)}${c.parc ? ' · ' + esc(c.parc) : ''}${d.pagar.length > 1 ? ' · vence ' + dm(c.venc) : ''}</td><td class="dash-td dash-td-num" style="font-size:11px">${brl2(c.v)}</td><td></td></tr>`).join('');
      return h;
    };
    body.innerHTML = linhas.length ? `
      <table class="dash-table">
        <thead><tr class="dash-thead-tr">
          <th class="dash-th">Empresa</th>
          <th class="dash-th" title="Venda de ${faixa(d.venda)}, já sem a taxa média de cartão">Entra</th>
          <th class="dash-th" title="Faturas sem baixa no Microvix que vencem em ${faixa(d.pagar)}">A pagar</th>
          <th class="dash-th">Saldo</th>
        </tr></thead>
        <tbody>${linhas.map(linha).join('')}
          <tr class="dash-total-row"><td class="dash-td"><strong>Total</strong></td>
            <td class="dash-td dash-td-num kpi-pos"><strong>${brl(tot.entra)}</strong></td>
            <td class="dash-td dash-td-num kpi-neg"><strong>${brl(tot.paga)}</strong></td>
            <td class="dash-td dash-td-num ${tot.entra - tot.paga < 0 ? 'kpi-neg' : 'kpi-pos'}"><strong>${brl(tot.entra - tot.paga)}</strong></td></tr>
        </tbody>
      </table>
      <div class="margem-nota">Entra: venda de ${faixa(d.venda)} (${brl(tot.venda)} bruto) · A pagar: vencimentos de ${faixa(d.pagar)} · clique na empresa para ver as contas · <a href="/fluxo-caixa" target="_blank" style="color:var(--accent)">abrir o fluxo →</a></div>`
      : '<div class="folga-mini-empty">Nada a pagar nem a receber.</div>';
  };

  body.addEventListener('click', e => {
    const tr = e.target.closest('tr[data-b]'); if (!tr || !_pagDia) return;
    abertos.has(tr.dataset.b) ? abertos.delete(tr.dataset.b) : abertos.add(tr.dataset.b);
    desenhar(_pagDia.dados);
  });

  if (_pagDia && Date.now() - _pagDia.em < 5 * 60e3) return desenhar(_pagDia.dados);
  body.innerHTML = '<div class="folga-mini-empty">Carregando…</div>';
  apiFetch('GET', '/api/fluxo-caixa/dia')
    .then(d => { _pagDia = { em: Date.now(), dados: d }; desenhar(d); })
    .catch(() => { body.innerHTML = '<div class="folga-mini-empty">Indisponível agora</div>'; });
}

function renderCrmCard(col) {
  const card = document.createElement('div');
  card.className = 'main-card';
  card.dataset.cardId = 'card-crm';
  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>
        </svg>
        CRM
      </span>
      <span class="main-card-sub">Últimos 30 dias · meta de cadastro 90%</span>
    </div>
    <div class="main-card-body" id="crmCardBody"></div>`;
  col.appendChild(card);
  const body = card.querySelector('#crmCardBody');

  const pad = n => String(n).padStart(2, '0');
  // Sempre os últimos 30 dias (hoje e os 29 anteriores), independente do mês escolhido no painel
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const hoje = new Date(), ate = iso(hoje);
  const de = iso(new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate() - 29));
  // Inclui quem está logado: o logout não recarrega a página e o próximo login não pode ver o cache do anterior
  const chave = `${S.user?.username || ''}|${S.user?.board || ''}|${de}|${ate}`;

  const pct = (n, d) => d ? (n / d * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '%' : '—';
  // Status da meta: célula colorida, e o número escrito (nunca só a cor)
  const cls = x => x == null ? '' : x >= CRM_META ? 'kpi-pos' : x >= CRM_PISO ? 'kpi-warn' : 'kpi-neg';

  const desenhar = d => {
    if (d.semLojas) { card.remove(); return; }
    // Login de loja só vê a própria loja
    const lojaDoLogin = S.user?.board && S.user.board !== 'escritorio' ? S.user.board : null;
    if (lojaDoLogin) d = { ...d, vendedores: (d.vendedores || []).filter(v => v.board === lojaDoLogin), lojas: (d.lojas || []).filter(l => l.board === lojaDoLogin) };
    const vs = d.vendedores || [];
    const umaLoja = (d.lojas || []).length === 1;
    // Uma linha por loja (ou por vendedor, quando é uma loja só)
    const grupos = new Map();
    for (const v of vs) {
      if (umaLoja && !v.vendas && !v.publico && !v.agora) continue;
      const k = umaLoja ? `${v.board}|${v.empId}` : v.board;
      const g = grupos.get(k) || { board: v.board, nome: umaLoja ? v.nome : (BOARDS[v.board]?.label || v.board), vendas: 0, sem: 0, publico: 0, contatados: 0, agora: 0, atrasados: 0, influ: 0, influR: 0, fat: 0 };
      g.fat += v.faturamento || 0;
      g.vendas += v.vendas; g.sem += v.semCadastro; g.publico += v.publico; g.contatados += v.contatados; g.agora += v.agora; g.atrasados += v.atrasados;
      g.influ += v.compraramAposContato || 0; g.influR += v.faturamentoCampApos || 0;
      grupos.set(k, g);
    }
    const linhas = [...grupos.values()].sort((a, b) => b.vendas - a.vendas);
    if (!linhas.length) { body.innerHTML = '<div class="folga-mini-empty">Sem vendas no mês.</div>'; return; }
    const tot = linhas.reduce((t, g) => { for (const k of ['vendas', 'sem', 'publico', 'contatados', 'agora', 'atrasados', 'influ', 'influR', 'fat']) t[k] += g[k]; return t; },
      { vendas: 0, sem: 0, publico: 0, contatados: 0, agora: 0, atrasados: 0, influ: 0, influR: 0, fat: 0 });
    const brl0 = v => 'R$ ' + Math.round(v).toLocaleString('pt-BR');
    const linha = (g, total) => {
      const x = g.vendas ? 1 - g.sem / g.vendas : null;
      return `<tr class="${total ? 'dash-total-row' : 'dash-row'}">
        <td class="dash-td ${total ? '' : 'dash-td-name'}">${total ? '<strong>' + (umaLoja ? 'Loja' : 'Rede') + '</strong>'
          : `${umaLoja ? '' : `<span class="dash-store-dot" style="display:inline-block;background:${BOARDS[g.board]?.color || 'var(--muted)'}"></span> `}${g.nome}`}</td>
        <td class="dash-td dash-td-num ${cls(x)}" title="${g.sem} de ${g.vendas} vendas em consumidor final ou sem cliente"><strong>${x == null ? '—' : pct(g.vendas - g.sem, g.vendas)}</strong></td>
        <td class="dash-td dash-td-num" title="${g.contatados} de ${g.publico} clientes da agenda chamados">${g.publico ? pct(g.contatados, g.publico) : '—'}</td>
        <td class="dash-td dash-td-num">${g.agora || '—'}</td>
        <td class="dash-td dash-td-num ${g.atrasados ? 'kpi-neg' : ''}">${g.atrasados || '—'}</td>
        <td class="dash-td dash-td-num" title="${g.influ} clientes chamados compraram até 30 dias depois da mensagem">${g.influR ? brl0(g.influR) : '—'}</td>
        <td class="dash-td dash-td-num" title="${brl0(g.influR)} influenciadas de ${brl0(g.fat)} vendidos nos últimos 30 dias">${g.influR && g.fat ? pct(g.influR, g.fat) : '—'}</td>
      </tr>`;
    };
    body.innerHTML = `
      <table class="dash-table">
        <thead><tr class="dash-thead-tr">
          <th class="dash-th">${umaLoja ? 'Vendedor' : 'Loja'}</th>
          <th class="dash-th" title="% das vendas com o cliente cadastrado. Meta 90%">Cadastro</th>
          <th class="dash-th" title="Dos clientes da agenda (campanhas, aniversário e pós-venda), quantos % foram chamados">Agenda</th>
          <th class="dash-th" title="Aniversário e pós-venda para chamar hoje">Fila hoje</th>
          <th class="dash-th" title="Aniversário e pós-venda que passaram do prazo sem contato, no mês">Atrasados</th>
          <th class="dash-th" title="Compras dos clientes chamados, em qualquer loja, até 30 dias depois da mensagem">Influenciadas</th>
          <th class="dash-th" title="Influenciadas ÷ venda total da loja nos últimos 30 dias">% da venda</th>
        </tr></thead>
        <tbody>${linhas.map(g => linha(g)).join('')}${linhas.length > 1 ? linha(tot, true) : ''}</tbody>
      </table>
      <div class="margem-nota">Cadastro: verde a partir de 90%, amarelo de 80% a 90%, vermelho abaixo · Influenciadas: vendas até 30 dias após a mensagem; % da venda = influenciadas ÷ venda total da loja no período · <a href="/crm" target="_blank" style="color:var(--accent)">abrir o CRM →</a></div>`;
  };

  if (_crmResumo.chave === chave && _crmResumo.dados) return desenhar(_crmResumo.dados);
  body.innerHTML = '<div class="folga-mini-empty">Carregando…</div>';
  apiFetch('GET', `/api/crm/dashboard?de=${de}&ate=${ate}`)
    .then(d => { _crmResumo = { chave, dados: d }; desenhar(d); })
    .catch(() => { body.innerHTML = '<div class="folga-mini-empty">CRM indisponível agora</div>'; });
}

function renderAniversariantesCard(col) {
  const pad = n => String(n).padStart(2, '0');
  const today = new Date();
  const todayDay   = today.getDate();
  const todayMonth = today.getMonth() + 1;
  const isCurrentMonth = S.year === today.getFullYear() && S.month === today.getMonth() + 1;

  const monthPad = pad(S.month);
  const aniversariantes = S.employees
    .filter(e => !e.inativo && e.nascimento && e.nascimento.slice(5, 7) === monthPad)
    .sort((a, b) => parseInt(a.nascimento.slice(8, 10)) - parseInt(b.nascimento.slice(8, 10)));

  const card = document.createElement('div');
  card.className = 'main-card';
  card.dataset.cardId = 'card-aniversariantes';
  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M12 2c0 0-4 4-4 8a4 4 0 0 0 8 0c0-4-4-8-4-8z"/>
          <rect x="4" y="14" width="16" height="8" rx="1"/>
          <line x1="8" y1="14" x2="8" y2="22"/>
          <line x1="12" y1="14" x2="12" y2="22"/>
          <line x1="16" y1="14" x2="16" y2="22"/>
        </svg>
        Aniversariantes
      </span>
      <span class="main-card-sub">${MONTHS_PT[S.month-1]} ${S.year}</span>
    </div>
    <div class="main-card-body" id="anivCardBody"></div>
  `;
  col.appendChild(card);

  const body = card.querySelector('#anivCardBody');

  if (!aniversariantes.length) {
    body.innerHTML = '<div class="folga-mini-empty">Nenhum aniversariante este mês</div>';
    return;
  }

  body.innerHTML = aniversariantes.map(e => {
    const day = parseInt(e.nascimento.slice(8, 10));
    const isToday = isCurrentMonth && day === todayDay && S.month === todayMonth;
    const storeColor = BOARDS[e.board]?.color || 'var(--muted)';
    const storeLabel = BOARDS[e.board]?.label || e.board;
    const displayName = e.apelido || e.name;
    return `<div class="aniv-item${isToday ? ' aniv-item--today' : ''}">
      <span class="aniv-day">${pad(day)}</span>
      <div class="aniv-info">
        <span class="aniv-name">${_escHtml(displayName)}${isToday ? ' 🎂' : ''}</span>
        <span class="aniv-meta"><i class="loja-tarja" style="background:${storeColor}"></i>${storeLabel}</span>
      </div>
    </div>`;
  }).join('');
}

// O calendário do mês inteiro é bom de ler, mas para o adm, com todas as lojas,
// vira uma parede. Ele abre na mesma grade só com a semana (ontem + 6 dias) e
// só com quem folga nela; o mês inteiro fica a um clique. A loja segue vendo o
// mês direto, porque é nele que ela monta a escala.
function _renderDashFolgas(body) {
  const today = new Date();
  const isCurrentMonth = S.year === today.getFullYear() && S.month === today.getMonth() + 1;
  if (S.user?.board || !isCurrentMonth) return _renderDashFolgasMes(body);

  const dias = [];
  for (let i = -1; i <= 5; i++) { const d = new Date(today); d.setDate(today.getDate() + i); dias.push(d); }
  const botao = (rotulo, fn) => ({ rotulo, fn });
  const semana = folgas => _folgasGrade(body, dias, folgas,
    botao('Ver o mês inteiro', () => _folgasGrade(body, _diasDoMes(), S.folgas, botao('Ver só a semana', () => semana(folgas)))));

  // S.folgas só traz o mês aberto: perto do fim do mês a semana entra no
  // mês seguinte, que é buscado à parte.
  const ultimo = dias[dias.length - 1];
  if (ultimo.getMonth() === today.getMonth()) return semana(S.folgas);
  body.innerHTML = '<div class="folga-mini-empty">Carregando…</div>';
  apiFetch('GET', `/api/folgas/${ultimo.getFullYear()}/${ultimo.getMonth()+1}`)
    .then(prox => semana([...S.folgas, ...prox]))
    .catch(() => semana(S.folgas));
}

function _renderDashFolgasMes(body) {
  _folgasGrade(body, _diasDoMes(), S.folgas);
}

function _diasDoMes() {
  const n = new Date(S.year, S.month, 0).getDate();
  return Array.from({ length: n }, (_, i) => new Date(S.year, S.month - 1, i + 1));
}

// Grade de folgas: uma coluna por dia de `dias`, uma linha por pessoa que
// folga em algum deles, agrupada por loja. `botao` (opcional) vai embaixo.
function _folgasGrade(body, dias, folgas, botao) {
  const pad = n => String(n).padStart(2,'0');
  const iso = d => `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
  const DAY_SHORT = ['D','S','T','Q','Q','S','S'];
  const todayStr = iso(new Date());
  const noPeriodo = new Set(dias.map(iso));

  const empFolgas = {};
  for (const f of folgas) {
    if (!noPeriodo.has(f.date)) continue;
    if (!empFolgas[f.employeeId]) empFolgas[f.employeeId] = new Set();
    empFolgas[f.employeeId].add(f.date);
  }

  const empsWithFolga = S.employees.filter(e => empFolgas[e.id]);
  const byBoard = {};
  for (const emp of empsWithFolga) {
    if (!byBoard[emp.board]) byBoard[emp.board] = [];
    byBoard[emp.board].push(emp);
  }

  const colCls = (d, base) => {
    const dow = d.getDay();
    let cls = base;
    if (dow === 0 || dow === 6) cls += ' folga-mini-we';
    if (iso(d) === todayStr) cls += base === 'folga-mini-day-h' ? ' folga-mini-today-col' : ' folga-mini-today-cell';
    return cls;
  };

  let html;
  if (!empsWithFolga.length) {
    html = '<div class="folga-mini-empty">Sem folgas programadas</div>';
  } else {
    html = '<div class="folga-mini-wrap"><table class="folga-mini-tbl"><thead><tr><th class="folga-mini-name-h"></th>';
    for (const d of dias) html += `<th class="${colCls(d, 'folga-mini-day-h')}">${d.getDate()}<span class="folga-mini-dow">${DAY_SHORT[d.getDay()]}</span></th>`;
    html += '</tr></thead><tbody>';
    for (const [bk, emps] of Object.entries(byBoard)) {
      const bc = BOARDS[bk] || { label: bk, color: 'var(--muted)' };
      html += `<tr class="folga-mini-store-row">
        <td colspan="${1 + dias.length}" class="folga-mini-store-td" style="background:${bc.color}22;border-left:3px solid ${bc.color}">
          <strong>${bc.label}</strong>
        </td></tr>`;
      for (const emp of emps) {
        html += `<tr><td class="folga-mini-name-td">${emp.apelido || emp.name.split(' ')[0]}</td>`;
        for (const d of dias) {
          const has = empFolgas[emp.id].has(iso(d));
          html += `<td class="${colCls(d, 'folga-mini-cell')}"${has ? ` style="background:${bc.color}28;"` : ''}>${has ? `<span class="folga-mini-mark" style="background:${bc.color}"></span>` : ''}</td>`;
        }
        html += '</tr>';
      }
    }
    html += '</tbody></table></div>';
  }
  if (botao) html += `<button class="bol-resumo-todas folga-grade-btn">${botao.rotulo}</button>`;
  body.innerHTML = html;
  if (botao) body.querySelector('.folga-grade-btn').addEventListener('click', botao.fn);

  // O mês inteiro não cabe no card, então sem isto a tabela sempre abre no
  // dia 1. Centraliza o scroll no dia de hoje, descontando a coluna de nome
  // (sticky) da largura visível.
  const wrap = body.querySelector('.folga-mini-wrap');
  const todayCol = body.querySelector('.folga-mini-today-col');
  if (wrap && todayCol) {
    const stickyW = body.querySelector('.folga-mini-name-h')?.offsetWidth || 0;
    const target = todayCol.offsetLeft + todayCol.offsetWidth / 2 - stickyW - (wrap.clientWidth - stickyW) / 2;
    wrap.scrollLeft = Math.max(0, target);
  }
}

// Barra de progresso da célula da faixa: mesma faixa de cor do %, então a
// barra e o número contam a mesma história.
function _tickBarra(pct, pctCls) {
  const larg = pct == null ? 0 : Math.max(2, Math.min(100, pct));
  const tom  = pct == null ? '' : pctCls === 'dia-pct-ok' ? 'ok' : pctCls === 'dia-pct-warn' ? 'warn' : 'bad';
  return `<span class="tick-bar">
      <span class="tick-track"><i class="tick-fill ${tom || 'vazio'}" style="width:${larg.toFixed(0)}%"></i></span>
      <span class="tick-pct ${tom}">${pct != null ? pct.toFixed(1) + '%' : '—'}</span>
    </span>`;
}

function _renderDayCardBody(body, dateStr) {
  const fV = v => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  // Usa o mês/ano do próprio dateStr (não do mês visualizado)
  const cardYear  = parseInt(dateStr.slice(0, 4));
  const cardMonth = parseInt(dateStr.slice(5, 7));
  const daysInMonth = new Date(cardYear, cardMonth, 0).getDate();
  const defW = +(100 / daysInMonth).toFixed(6);
  // Pesos: usa S.weights se o mês bate, senão DASH_DAY.weights (carregado para o mês do card)
  const cardWeights = (cardYear === S.year && cardMonth === S.month)
    ? S.weights
    : (DASH_DAY.weights || {});
  const dayWeight = cardWeights[dateStr] ?? defW;

  const vendedores = S.employees.filter(e =>
    isVend(e) && _naLojaNoDia(e, e.board, dateStr)
  );
  const byBoard = {};
  for (const emp of vendedores) {
    if (!byBoard[emp.board]) byBoard[emp.board] = [];
    byBoard[emp.board].push(emp);
  }

  // O total do dia abre o card; embaixo, a faixa de lojas lado a lado; clicar
  // numa delas abre os vendedores daquela loja. Tudo é preenchido no fim,
  // quando os totais já existem.
  body.innerHTML = `
    <div class="dia-hero" id="diaHero"></div>
    <div class="dia-ticker" id="diaTicker"></div>
    <div class="dia-detalhe" id="diaDetalhe"></div>`;

  let anyData = false;
  let grandVal = 0, grandMeta = 0, grandPecas = 0, grandAtend = 0, grandFluxo = 0;
  const lojasDoDia = [];

  for (const [bk, bc] of visibleBoards()) {
    const emps = (byBoard[bk] || []).filter(e => {
      const vsale = S.vsales[e.id] || {};
      return (vsale.meta?.mensal || 0) > 0 || (vsale.entries?.[dateStr]?.value || 0) > 0;
    });
    if (!emps.length) continue;

    anyData = true;
    let storeTotalVal = 0, storeTotalMeta = 0, storeTotalPecas = 0, storeTotalAtend = 0;
    const vendorRowsHtml = [];

    const _cardDailySalesMeta = (cardYear === S.year && cardMonth === S.month)
      ? S.dailySalesMeta
      : (DASH_DAY.dailySalesMeta || {});
    const metaLoja = _cardDailySalesMeta?.[bk] || 0;

    for (const emp of emps) {
      const vsale   = S.vsales[emp.id] || { meta: { mensal: 0 }, entries: {} };
      const entry   = vsale.entries?.[dateStr] || {};
      const valor   = entry.value || 0;
      const pecas   = entry.pecas || 0;
      const atend   = entry.atendimentos || 0;
      const metaDia = sellerDayGoal({
        dateStr,
        dayWeight: pesosDaLoja(bk, cardYear, cardMonth)[dateStr] ?? defW,
        metaLoja,
        onVacation:      (vsale.meta?.vacationDays || []).includes(dateStr),
        boardVendors:    byBoard[bk],
        vsalesForMonth:  S.vsales,
        individualMensal: vsale.meta?.mensal || 0,
        isOmni:          !!emp.omniChannel,
      }).goal;
      const pa      = atend > 0 ? pecas / atend : null;
      const pct     = metaDia > 0 ? valor / metaDia * 100 : null;

      storeTotalVal   += valor;
      storeTotalMeta  += metaDia;
      storeTotalPecas += pecas;
      storeTotalAtend += atend;

      const iDay   = S.indevaStats?.[emp.board]?.daily?.[dateStr]?.[String(emp.id)];
      const empConv = iDay?.total > 0 ? iDay.conv / iDay.total * 100 : null;
      const pctCls  = pct == null ? '' : pct >= 100 ? 'dia-pct-ok' : pct >= 70 ? 'dia-pct-warn' : 'dia-pct-bad';
      const cCls    = empConv == null ? '' : empConv >= 50 ? 'dia-conv-ok' : empConv >= 30 ? 'dia-conv-warn' : 'dia-conv-bad';
      vendorRowsHtml.push({
        nome: emp.apelido || emp.name.split(' ')[0],
        valor, meta: metaDia, pa, pct, pctCls,
      });
    }

    grandVal   += storeTotalVal;
    grandMeta  += storeTotalMeta;
    grandPecas += storeTotalPecas;
    grandAtend += storeTotalAtend;

    const storePa    = storeTotalAtend > 0 ? storeTotalPecas / storeTotalAtend : null;
    const storePct   = storeTotalMeta > 0 ? storeTotalVal / storeTotalMeta * 100 : null;
    const storeFluxo = S.storeFluxo?.[bk]?.[dateStr] || 0;
    const sDayIndeva = S.indevaStats?.[bk]?.daily?.[dateStr] || {};
    let sdTotal = 0, sdConv = 0;
    for (const s of Object.values(sDayIndeva)) { sdTotal += s.total; sdConv += s.conv; }
    const storeConv = sdTotal > 0 ? sdConv / sdTotal * 100 : (storeFluxo > 0 && storeTotalAtend > 0 ? storeTotalAtend / storeFluxo * 100 : null);
    const sPctCls    = storePct == null ? '' : storePct >= 100 ? 'dia-pct-ok' : storePct >= 70 ? 'dia-pct-warn' : 'dia-pct-bad';
    const sConvCls   = storeConv == null ? '' : storeConv >= 30 ? 'dia-conv-ok' : storeConv >= 15 ? 'dia-conv-warn' : 'dia-conv-bad';
    grandFluxo += storeFluxo;
    lojasDoDia.push({
      bk, label: bc.label, color: bc.color,
      valor: storeTotalVal, meta: storeTotalMeta,
      pa: storePa, pct: storePct, pctCls: sPctCls,
      vendedores: vendorRowsHtml,
    });
  }

  // ── O total do dia, em cima ────────────────────────────────────────────
  // Realizado grande, meta do dia ao lado e o quanto disso foi atingido. À
  // direita, quem puxou: as três lojas que mais venderam no dia.
  const heroEl = body.querySelector('#diaHero');
  if (heroEl) {
    const pct = grandMeta > 0 ? grandVal / grandMeta * 100 : null;
    const cls = pct == null ? '' : pct >= 100 ? 'dia-pct-ok' : pct >= 80 ? 'dia-pct-warn' : 'dia-pct-bad';
    const cheio = fV(grandVal);                       // "49.441,48"
    const inteiro = cheio.slice(0, -3), centavos = cheio.slice(-3);
    const maiores = lojasDoDia.filter(l => l.valor > 0).sort((a, b) => b.valor - a.valor).slice(0, 3);

    // Dia ainda sem venda — o dia seguinte, por exemplo — continua mostrando a
    // meta da loja: é justamente o número que se abre para ver. O card só diz
    // "sem lançamento" quando não há nem meta para aquele dia.
    const semLanc = !anyData || grandVal <= 0;
    heroEl.innerHTML = semLanc && grandMeta <= 0
      ? '<div class="dia-hero-vazio">Sem lançamento para este dia.</div>'
      : semLanc
      ? `<div class="dia-hero-num">
           <span class="dia-hero-val"><i>R$</i>—</span>
           <span class="dia-hero-lbl">Realizado${DASH_DAY.mode === 'weekend' ? ' no FDS' : ''}</span>
         </div>
         <div class="dia-hero-meta">
           <span class="dia-hero-val2">${fV(grandMeta)}</span>
           <span class="dia-hero-lbl">Meta do dia</span>
         </div>
         <div class="dia-hero-pct">
           <span class="dia-hero-badge">—</span>
           <span class="dia-hero-lbl">Sem lançamento ainda</span>
         </div>`
      : `<div class="dia-hero-num">
           <span class="dia-hero-val"><i>R$</i>${inteiro}<em>${centavos}</em></span>
           <span class="dia-hero-lbl">Realizado${DASH_DAY.mode === 'weekend' ? ' no FDS' : ''}</span>
         </div>
         <div class="dia-hero-meta">
           <span class="dia-hero-val2">${grandMeta > 0 ? fV(grandMeta) : '—'}</span>
           <span class="dia-hero-lbl">Meta do dia</span>
         </div>
         <div class="dia-hero-pct">
           <span class="dia-hero-badge ${cls}">${pct != null ? pct.toFixed(1) + '%' : '—'}</span>
           <span class="dia-hero-lbl">da meta atingida</span>
         </div>
         ${maiores.length > 1 ? `<div class="dia-hero-top">
           <span class="dia-hero-lbl">Maiores do dia</span>
           ${maiores.map(l => `<span class="dia-hero-top-row">
             <i class="loja-tarja" style="background:${l.color}"></i>
             <span class="nome">${_escHtml(l.label)}</span>
             <span class="valor">${fV(l.valor).slice(0, -3)}</span>
           </span>`).join('')}
         </div>` : ''}`;
  }

  // ── A faixa de lojas ───────────────────────────────────────────────────
  // Uma célula por loja: nome, vendido, meta do dia com rótulo próprio e uma
  // barra de progresso com o % à direita — dá para ver quanto falta sem
  // comparar dois números. Quem enxerga uma loja só recebe a faixa já com os
  // vendedores dela — não há o que expandir.
  const tickerEl = body.querySelector('#diaTicker');
  const detalheEl = body.querySelector('#diaDetalhe');
  const podeAbrir = !!S.user?.board === false;   // admin e supervisor

  if (tickerEl) {
    if (!anyData) {
      tickerEl.innerHTML = '';
    } else if (podeAbrir) {
      tickerEl.innerHTML = lojasDoDia.map(l => {
        const aberta = _dayCardExpanded.has(l.bk);
        return `<button class="tick${aberta ? ' open' : ''}" data-loja="${l.bk}" type="button">
          <span class="tick-nome">
            <span class="tick-chev">${aberta ? '▾' : '▸'}</span>
            <i class="loja-tarja" style="background:${l.color}"></i>${_escHtml(l.label)}
            ${l.pct != null && l.pct >= 100 ? '<span class="tick-bateu" title="bateu a meta do dia">🎉</span>' : ''}
          </span>
          <span class="tick-vm">${l.valor > 0 ? fV(l.valor) : '—'}</span>
          <span class="tick-sub">
            <span>meta ${l.meta > 0 ? fV(l.meta) : '—'}</span>
            <span>PA ${l.pa != null ? l.pa.toFixed(2) : '—'}</span>
          </span>
          ${_tickBarra(l.pct, l.pctCls)}
        </button>`;
      }).join('');

      tickerEl.querySelectorAll('[data-loja]').forEach(btn => {
        btn.addEventListener('click', () => {
          const k = btn.dataset.loja;
          if (_dayCardExpanded.has(k)) _dayCardExpanded.delete(k);
          else _dayCardExpanded.add(k);
          _renderDayCardBody(body, dateStr);
        });
      });
    } else {
      // Loja: a faixa já é a equipe — não há nível para abrir.
      const eu = lojasDoDia[0];
      tickerEl.innerHTML = (eu?.vendedores || []).map(v => `<span class="tick">
          <span class="tick-nome">${_escHtml(v.nome)}</span>
          <span class="tick-vm">${v.valor > 0 ? fV(v.valor) : '—'}</span>
          <span class="tick-sub">
            <span>meta ${v.meta > 0 ? fV(v.meta) : '—'}</span>
            <span>PA ${v.pa != null ? v.pa.toFixed(2) : '—'}</span>
          </span>
          ${_tickBarra(v.pct, v.pctCls)}
        </span>`).join('');
    }
  }

  // ── O detalhe das lojas abertas ────────────────────────────────────────
  if (detalheEl) {
    const abertas = podeAbrir ? lojasDoDia.filter(l => _dayCardExpanded.has(l.bk)) : [];
    detalheEl.innerHTML = !anyData
      ? '<div class="dia-hero-vazio" style="padding:.6rem 0">Sem lançamentos para este dia.</div>'
      : abertas.length
        ? `<div class="dia-hdr"><span>Vendedor</span><span class="num">Realizado</span><span class="num">Meta dia</span><span class="num">PA</span><span class="num">%</span></div>`
          + abertas.map(l => `
            <div class="dia-row store">
              <span class="nm"><i class="loja-tarja" style="background:${l.color}"></i>${_escHtml(l.label)}</span>
              <span class="num">${l.valor > 0 ? fV(l.valor) : '—'}</span>
              <span class="num">${l.meta > 0 ? fV(l.meta) : '—'}</span>
              <span class="num">${l.pa != null ? l.pa.toFixed(2) : '—'}</span>
              <span class="num ${l.pctCls}">${l.pct != null ? l.pct.toFixed(1) + '%' : '—'}</span>
            </div>` + l.vendedores.map(v => `
            <div class="dia-row vend">
              <span class="nm">${_escHtml(v.nome)}</span>
              <span class="num">${v.valor > 0 ? fV(v.valor) : '—'}</span>
              <span class="num">${v.meta > 0 ? fV(v.meta) : '—'}</span>
              <span class="num">${v.pa != null ? v.pa.toFixed(2) : '—'}</span>
              <span class="num ${v.pctCls}">${v.pct != null ? v.pct.toFixed(1) + '%' : '—'}</span>
            </div>`).join('')).join('')
        : '';
  }
}

function _lastWeekendDates() {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const dow = today.getDay(); // 0=Dom, 1=Seg, ..., 5=Sex, 6=Sáb
  const daysToLastSun = dow === 0 ? 7 : dow;
  const sun = new Date(today); sun.setDate(today.getDate() - daysToLastSun);
  const sat = new Date(sun);   sat.setDate(sun.getDate() - 1);
  const fri = new Date(sun);   fri.setDate(sun.getDate() - 2);
  const fmt = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  return [fmt(fri), fmt(sat), fmt(sun)];
}

function _renderWeekendCardBody(body, dates) {
  const fV = v => v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  function _getWeight(dateStr, bk) {
    const yr = parseInt(dateStr.slice(0, 4));
    const mo = parseInt(dateStr.slice(5, 7));
    const defW = +(100 / new Date(yr, mo, 0).getDate()).toFixed(6);
    return pesosDaLoja(bk, yr, mo)[dateStr] ?? defW;
  }

  function _getMetaLoja(dateStr, bk) {
    const yr = parseInt(dateStr.slice(0, 4));
    const mo = parseInt(dateStr.slice(5, 7));
    const dsm = (yr === S.year && mo === S.month) ? S.dailySalesMeta : (DASH_DAY.dailySalesMeta || {});
    return dsm?.[bk] || 0;
  }

  // Janela do período (Sex–Dom): só entra quem estava na casa em pelo menos um dos dias.
  // Usa a lista completa (não filtrada por "inativo no mês atual"), igual à Meta Semanal,
  // para que o divisor da meta continue certo em fins de semana já passados.
  const _wkStart = dates.reduce((a, b) => (b < a ? b : a));
  const _wkEnd   = dates.reduce((a, b) => (b > a ? b : a));
  const _activeOn = (e, ds) => _naLojaNoDia(e, e.board, ds);
  const vendedores = (S.allEmployees || S.employees).filter(e =>
    isVend(e) && _vinculoNoPeriodo(e, _wkStart, _wkEnd)
  );
  const byBoard = {};
  for (const emp of vendedores) {
    if (!byBoard[emp.board]) byBoard[emp.board] = [];
    byBoard[emp.board].push(emp);
  }

  body.innerHTML = `
    <div class="dia-col-hdr">
      <span></span>
      <span>Realizado</span>
      <span>Meta FDS</span>
      <span>PA</span>
      <span>%</span>
    </div>`;

  let anyData = false;
  let grandVal = 0, grandMeta = 0, grandPecas = 0, grandAtend = 0;

  for (const [bk, bc] of visibleBoards()) {
    const emps = (byBoard[bk] || []).filter(e => {
      const vsale = S.vsales[e.id] || {};
      return (vsale.meta?.mensal || 0) > 0 || dates.some(d => (vsale.entries?.[d]?.value || 0) > 0);
    });
    if (!emps.length) continue;

    anyData = true;
    let storeTotalVal = 0, storeTotalMeta = 0, storeTotalPecas = 0, storeTotalAtend = 0;
    const vendorRowsHtml = [];

    for (const emp of emps) {
      const vsale = S.vsales[emp.id] || { meta: { mensal: 0 }, entries: {} };
      let empVal = 0, empMeta = 0, empPecas = 0, empAtend = 0;

      for (const d of dates) {
        const entry = vsale.entries?.[d] || {};
        empVal   += entry.value || 0;
        empPecas += entry.pecas || 0;
        empAtend += entry.atendimentos || 0;
        empMeta  += sellerDayGoal({
          dateStr:          d,
          dayWeight:        _getWeight(d, bk),
          metaLoja:         _getMetaLoja(d, bk),
          // Dia fora da janela de admissão/desligamento do PRÓPRIO vendedor → sem meta naquele dia.
          // sellerDayGoal só zera por férias; sem isso, quem não estava na casa no dia ainda
          // recebia uma fatia da meta (e ela era somada no total da loja), enquanto o divisor
          // nActive já o excluía — inflando a Meta FDS da loja.
          onVacation:       (vsale.meta?.vacationDays || []).includes(d) || !_activeOn(emp, d),
          boardVendors:     byBoard[bk],
          vsalesForMonth:   S.vsales,
          individualMensal: vsale.meta?.mensal || 0,
          isOmni:           !!emp.omniChannel,
        }).goal;
      }

      storeTotalVal   += empVal;
      storeTotalMeta  += empMeta;
      storeTotalPecas += empPecas;
      storeTotalAtend += empAtend;

      const pa     = empAtend > 0 ? empPecas / empAtend : null;
      const pct    = empMeta  > 0 ? empVal   / empMeta  * 100 : null;
      const pctCls = pct == null ? '' : pct >= 100 ? 'dia-pct-ok' : pct >= 70 ? 'dia-pct-warn' : 'dia-pct-bad';
      vendorRowsHtml.push(`
        <div class="dia-row dia-vendor-row">
          <span class="dia-name">${emp.apelido || emp.name.split(' ')[0]}</span>
          <span class="dia-val">${empVal > 0 ? fV(empVal) : '—'}</span>
          <span class="dia-meta">${empMeta > 0 ? fV(empMeta) : '—'}</span>
          <span class="dia-pa">${pa != null ? pa.toFixed(2) : '—'}</span>
          <span class="dia-pct ${pctCls}">${pct != null ? pct.toFixed(1) + '%' : '—'}</span>
        </div>`);
    }

    grandVal   += storeTotalVal;
    grandMeta  += storeTotalMeta;
    grandPecas += storeTotalPecas;
    grandAtend += storeTotalAtend;

    const storePa  = storeTotalAtend > 0 ? storeTotalPecas / storeTotalAtend : null;
    const storePct = storeTotalMeta  > 0 ? storeTotalVal   / storeTotalMeta  * 100 : null;
    const sPctCls  = storePct == null ? '' : storePct >= 100 ? 'dia-pct-ok' : storePct >= 70 ? 'dia-pct-warn' : 'dia-pct-bad';
    const isAdmin  = !S.user?.board;
    const isExp    = !isAdmin || _dayCardExpanded.has(bk);

    const storeRow = document.createElement('div');
    storeRow.className = 'dia-row dia-store-row' + (isExp ? ' dia-store-expanded' : '');
    storeRow.innerHTML = `
      <span class="dia-name dia-store-label">
        ${isAdmin ? `<span class="dia-chevron">${isExp ? '▾' : '▸'}</span>` : ''}
        <span class="dash-store-dot" style="background:${bc.color}"></span>
        ${bc.label}
      </span>
      <span class="dia-val">${storeTotalVal > 0 ? fV(storeTotalVal) : '—'}</span>
      <span class="dia-meta">${storeTotalMeta > 0 ? fV(storeTotalMeta) : '—'}</span>
      <span class="dia-pa">${storePa != null ? storePa.toFixed(2) : '—'}</span>
      <span class="dia-pct ${sPctCls}">${storePct != null ? storePct.toFixed(1) + '%' : '—'}</span>`;
    if (isAdmin) {
      storeRow.style.cursor = 'pointer';
      storeRow.addEventListener('click', () => {
        if (_dayCardExpanded.has(bk)) _dayCardExpanded.delete(bk);
        else _dayCardExpanded.add(bk);
        _renderWeekendCardBody(body, dates);
      });
    }
    body.appendChild(storeRow);

    if (isExp) {
      const wrap = document.createElement('div');
      wrap.innerHTML = vendorRowsHtml.join('');
      while (wrap.firstChild) body.appendChild(wrap.firstChild);
    }
  }

  if (!anyData) {
    body.insertAdjacentHTML('beforeend',
      '<div style="padding:.85rem 1rem;font-size:.78rem;color:var(--muted)">Sem lançamentos para este período.</div>');
  } else {
    const grandPa  = grandAtend > 0 ? grandPecas / grandAtend : null;
    const grandPct = grandMeta  > 0 ? grandVal   / grandMeta  * 100 : null;
    const gPctCls  = grandPct  == null ? '' : grandPct  >= 100 ? 'dia-pct-ok' : grandPct  >= 70 ? 'dia-pct-warn' : 'dia-pct-bad';
    body.insertAdjacentHTML('beforeend', `
      <div class="dia-row dia-grand-total">
        <span class="dia-name">TOTAL GERAL</span>
        <span class="dia-val">${grandVal > 0 ? fV(grandVal) : '—'}</span>
        <span class="dia-meta">${grandMeta > 0 ? fV(grandMeta) : '—'}</span>
        <span class="dia-pa">${grandPa != null ? grandPa.toFixed(2) : '—'}</span>
        <span class="dia-pct ${gPctCls}">${grandPct != null ? grandPct.toFixed(1) + '%' : '—'}</span>
      </div>`);
  }
}

function _renderDashWeekBody(body, week, extraData) {
  const fBRL = v => v == null || v === 0 ? '—' : new Intl.NumberFormat('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v);
  const fPct = v => v == null ? '—' : v.toFixed(1)+'%';
  const fDec = v => v == null ? '—' : v.toFixed(2);

  const isAdmin = !S.user?.board;
  const vendedores = weekEligibleEmployees(week).filter(e => isVend(e));
  const byBoard = {};
  for (const emp of vendedores) {
    if (!byBoard[emp.board]) byBoard[emp.board] = [];
    byBoard[emp.board].push(emp);
  }
  const visible = visibleBoards();
  const _today0 = new Date();
  const _pad0 = n => String(n).padStart(2,'0');
  const todayStr = `${_today0.getFullYear()}-${_pad0(_today0.getMonth()+1)}-${_pad0(_today0.getDate())}`;
  const refIsFuture = week.startStr > todayStr;
  const refIsComplete = week.endStr < todayStr;

  // Prêmio da loja: verde só quando foi ganho. O resto — ainda em aberto ou
  // perdido — fica neutro, para a cor da tela significar resultado e não
  // decoração. O ✓ e o ✗ continuam dizendo o que aconteceu.
  function _gerenteChips(sHitMeta, sHitPA, refIsFuture, refIsComplete) {
    const n = v => new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
    const chip = (ganho, txt, marca, dica) =>
      `<span class="dw-p ${ganho ? 'dw-p-ok' : 'dw-p-neutro'}"${dica ? ` title="${dica}"` : ''}>${txt}${marca}</span>`;
    if (refIsFuture) return '<span class="dw-premio-loja"><span class="dw-p-pending">—</span></span>';

    const paGanho = sHitMeta && sHitPA;
    const paPerdido = sHitPA && !sHitMeta;
    const html = refIsComplete
      ? chip(sHitMeta, n(PREMIO_GERENTE_VENDAS), sHitMeta ? ' ✓' : ' ✗')
        + chip(paGanho, '+' + n(PREMIO_PA), paGanho ? ' ✓' : ' ✗')
      : chip(sHitMeta, n(PREMIO_GERENTE_VENDAS), sHitMeta ? ' ✓' : '')
        + chip(paGanho, '+' + n(PREMIO_PA), paGanho ? ' ✓' : paPerdido ? ' ✗' : '',
               paPerdido ? 'PA atingido, mas a meta de venda não' : '');
    return `<span class="dw-premio-loja">${html}</span>`;
  }

  // Admin: single table with one header row + one collapsible row per store
  if (isAdmin) {
    const table = document.createElement('table');
    table.className = 'dw-table';
    table.innerHTML = `<thead><tr class="dw-thead-tr">
      <th class="dw-th">Loja</th>
      <th class="dw-th dw-th-r">Meta Sem.</th>
      <th class="dw-th dw-th-r">Realizado</th>
      <th class="dw-th dw-th-r">% Meta</th>
      <th class="dw-th dw-th-r">Projeção</th>
      <th class="dw-th dw-th-r">% Projeção</th>
      <th class="dw-th dw-th-r">PA</th>
      <th class="dw-th dw-th-r">Prêmio</th>
    </tr></thead>`;
    const tbody = document.createElement('tbody');
    let grandTotValor=0, grandTotMeta=0, grandTotPecas=0, grandTotAtend=0, grandTotPremio=0, grandTotProjecao=0, grandHasProj=false;

    for (const [bk, bc] of visible) {
      if (bk === 'site') continue;
      const allEmps = byBoard[bk] || [];
      if (allEmps.length === 0) continue;

      let totValor=0, totPecas=0, totAtend=0, totMeta=0, totPremio=0, totProjecao=0, hasProj=false;
      const kpiMap = new Map();
      for (const emp of allEmps) {
        const k = calcWeekKpis(emp, week, extraData);
        kpiMap.set(emp.id, k);
        totValor += k.valor; totPecas += k.pecas; totAtend += k.atend; totMeta += k.wMeta;
        if (k.projecao != null) { totProjecao += k.projecao; hasProj = true; }
      }
      const sHitMeta = totMeta > 0 && totValor >= totMeta;
      const sPaVal   = totPecas > 0 && totAtend > 0 ? totPecas / totAtend : null;
      const sHitPA   = sPaVal != null && sPaVal > PA_THRESHOLD;

      const gerentePremio = !refIsFuture ? (sHitMeta ? PREMIO_GERENTE_VENDAS : 0) + (sHitMeta && sHitPA ? PREMIO_PA : 0) : 0;
      totPremio += gerentePremio;

      const vendorRows = [];
      for (const emp of allEmps) {
        const k = kpiMap.get(emp.id);
        const elegivel2 = k.trabalhouSemanaInteira;
        const paEarned  = k.hitMeta && k.hitPA && elegivel2;
        const pVendas   = !k.isFuture ? (k.hitMeta && elegivel2 ? PREMIO_VENDAS : 0) : null;
        const pPA       = !k.isFuture ? (paEarned ? PREMIO_PA : 0) : null;
        const pTotal    = pVendas != null ? pVendas + (pPA||0) : null;
        if (pTotal != null) totPremio += pTotal;

        const pctCls     = k.pctMeta  == null ? '' : k.pctMeta  >= 100 ? 'kpi-pos' : k.pctMeta  >= 80 ? 'kpi-warn' : 'kpi-neg';
        const pctProjCls = k.pctProj  == null ? '' : k.pctProj  >= 100 ? 'kpi-pos' : k.pctProj  >= 80 ? 'kpi-warn' : 'kpi-neg';
        const projCls    = k.projecao == null ? '' : k.projecao >= k.wMeta ? 'kpi-pos' : 'kpi-neg';
        const premioHtml = !elegivel2
          ? '<span class="dw-p dw-p-warn" style="font-style:italic;opacity:.7">sem direito</span>'
          : k.isFuture
          ? '<span class="dw-p-pending">—</span>'
          : `<span class="dw-p ${k.hitMeta?'dw-p-ok':'dw-p-warn'}">${fBRL(PREMIO_VENDAS)}${k.hitMeta?' ✓':''}</span>
             <span class="dw-p ${paEarned?'dw-p-ok':k.hitPA&&!k.hitMeta?'dw-p-no':'dw-p-warn'}" title="${k.hitPA&&!k.hitMeta?'PA atingido mas meta venda não':''}">+${fBRL(PREMIO_PA)}${paEarned?' ✓':k.hitPA&&!k.hitMeta?' ✗':''}</span>`;

        vendorRows.push(`<tr class="dw-row">
          <td class="dw-td dw-td-name" style="padding-left:1.4rem">${emp.apelido || emp.name}
            <span class="dw-premio-bloco">${premioHtml}</span></td>
          <td class="dw-td dw-td-num">${fBRL(k.wMeta||null)}</td>
          <td class="dw-td dw-td-num">${fBRL(k.valor||null)}</td>
          <td class="dw-td dw-td-num">${fPct(k.pctMeta)}</td>
          <td class="dw-td dw-td-num">${fBRL(k.projecao)}</td>
          <td class="dw-td dw-td-num ${pctProjCls}">${fPct(k.pctProj)}</td>
          <td class="dw-td dw-td-num${k.pa!=null?(k.pa>=1.8?' pa-ok':' pa-low'):''}">${fDec(k.pa)}</td>
          <td class="dw-td dw-td-num">${pTotal != null ? 'R$ ' + pTotal.toLocaleString('pt-BR',{minimumFractionDigits:2}) : '—'}</td>
        </tr>`);
      }

      const totPct     = (totMeta>0&&totValor>0) ? totValor/totMeta*100 : null;
      const totPctProj = (totMeta>0&&hasProj) ? totProjecao/totMeta*100 : null;
      const totPa      = (totPecas>0&&totAtend>0) ? totPecas/totAtend : null;
      const tpCls      = totPct==null?'': totPct>=100?'kpi-pos': totPct>=80?'kpi-warn':'kpi-neg';
      const tpProjCls  = totPctProj==null?'': totPctProj>=100?'kpi-pos': totPctProj>=80?'kpi-warn':'kpi-neg';
      const tprojCls   = !hasProj?'': totProjecao>=totMeta?'kpi-pos':'kpi-neg';
      const isExp     = _weekExpanded.has(bk);

      // Store summary row — prize column shows gerente chips
      const storeRow = document.createElement('tr');
      storeRow.className = 'dw-store-collapse-row';
      storeRow.innerHTML = `
        <td class="dw-td dw-td-name" style="border-left:3px solid ${bc.color}">
          <span class="dia-chevron">${isExp?'▾':'▸'}</span>
          <span class="dw-store-dot" style="background:${bc.color}"></span>
          <strong>${bc.label}</strong>
          ${_gerenteChips(sHitMeta, sHitPA, refIsFuture, refIsComplete)}
        </td>
        <td class="dw-td dw-td-num">${fBRL(totMeta||null)}</td>
        <td class="dw-td dw-td-num">${fBRL(totValor||null)}</td>
        <td class="dw-td dw-td-num">${fPct(totPct)}</td>
        <td class="dw-td dw-td-num">${hasProj?fBRL(totProjecao):'—'}</td>
        <td class="dw-td dw-td-num ${tpProjCls}">${fPct(totPctProj)}</td>
        <td class="dw-td dw-td-num${totPa!=null?(totPa>=1.8?' pa-ok':' pa-low'):''}">${totPa!=null?totPa.toFixed(2):'—'}</td>
        <td class="dw-td dw-td-num">R$ ${totPremio.toLocaleString('pt-BR',{minimumFractionDigits:2})}</td>`;
      storeRow.style.cursor = 'pointer';
      storeRow.addEventListener('click', () => {
        if (_weekExpanded.has(bk)) _weekExpanded.delete(bk); else _weekExpanded.add(bk);
        _refreshDashWeek();
      });
      tbody.appendChild(storeRow);

      // Vendor rows + total (only when expanded)
      if (isExp) {
        const wrap = document.createElement('tbody');
        wrap.innerHTML = vendorRows.join('') + `<tr class="dw-total-row">
          <td class="dw-td">Total</td>
          <td class="dw-td dw-td-num">${fBRL(totMeta||null)}</td>
          <td class="dw-td dw-td-num">${fBRL(totValor||null)}</td>
          <td class="dw-td dw-td-num">${fPct(totPct)}</td>
          <td class="dw-td dw-td-num">${hasProj?fBRL(totProjecao):'—'}</td>
          <td class="dw-td dw-td-num ${tpProjCls}">${fPct(totPctProj)}</td>
          <td class="dw-td dw-td-num${totPa!=null?(totPa>=1.8?' pa-ok':' pa-low'):''}">${totPa!=null?totPa.toFixed(2):'—'}</td>
          <td class="dw-td dw-td-num">R$ ${totPremio.toLocaleString('pt-BR',{minimumFractionDigits:2})}</td>
        </tr>`;
        while (wrap.firstChild) tbody.appendChild(wrap.firstChild);
      }

      grandTotValor += totValor; grandTotMeta += totMeta;
      grandTotPecas += totPecas; grandTotAtend += totAtend;
      grandTotPremio += totPremio;
      if (hasProj) { grandTotProjecao += totProjecao; grandHasProj = true; }
    }

    table.appendChild(tbody);

    if (grandTotValor > 0) {
      const gPct     = grandTotMeta>0 ? grandTotValor/grandTotMeta*100 : null;
      const gPctProj = (grandTotMeta>0 && grandHasProj) ? grandTotProjecao/grandTotMeta*100 : null;
      const gPa      = (grandTotPecas>0 && grandTotAtend>0) ? grandTotPecas/grandTotAtend : null;
      const gpCls    = gPct==null?'': gPct>=100?'kpi-pos': gPct>=80?'kpi-warn':'kpi-neg';
      const gpProjCls= gPctProj==null?'': gPctProj>=100?'kpi-pos': gPctProj>=80?'kpi-warn':'kpi-neg';
      const gprojCls = !grandHasProj?'': grandTotProjecao>=grandTotMeta?'kpi-pos':'kpi-neg';
      const gTfoot   = document.createElement('tfoot');
      gTfoot.innerHTML = `<tr class="dw-total-row">
        <td class="dw-td">Total Geral</td>
        <td class="dw-td dw-td-num">${fBRL(grandTotMeta||null)}</td>
        <td class="dw-td dw-td-num">${fBRL(grandTotValor||null)}</td>
        <td class="dw-td dw-td-num">${fPct(gPct)}</td>
        <td class="dw-td dw-td-num">${grandHasProj?fBRL(grandTotProjecao):'—'}</td>
        <td class="dw-td dw-td-num ${gpProjCls}">${fPct(gPctProj)}</td>
        <td class="dw-td dw-td-num${gPa!=null?(gPa>=1.8?' pa-ok':' pa-low'):''}">${gPa!=null?gPa.toFixed(2):'—'}</td>
        <td class="dw-td dw-td-num">R$ ${grandTotPremio.toLocaleString('pt-BR',{minimumFractionDigits:2})}</td>
      </tr>`;
      table.appendChild(gTfoot);
    }

    body.appendChild(table);
    return;
  }

  // Non-admin: per-store section with its own table
  for (const [bk, bc] of visible) {
    if (bk === 'site') continue;
    const allEmps = byBoard[bk] || [];
    if (allEmps.length === 0) continue;

    let totValor=0, totPecas=0, totAtend=0, totMeta=0, totPremio=0, totProjecao=0, hasProj=false;
    const kpiMap = new Map();
    for (const emp of allEmps) {
      const k = calcWeekKpis(emp, week, extraData);
      kpiMap.set(emp.id, k);
      totValor += k.valor; totPecas += k.pecas; totAtend += k.atend; totMeta += k.wMeta;
      if (k.projecao != null) { totProjecao += k.projecao; hasProj = true; }
    }
    const sHitMeta = totMeta > 0 && totValor >= totMeta;
    const sPaVal   = totPecas > 0 && totAtend > 0 ? totPecas / totAtend : null;
    const sHitPA   = sPaVal != null && sPaVal > PA_THRESHOLD;

    const gerentePremio = !refIsFuture ? (sHitMeta ? PREMIO_GERENTE_VENDAS : 0) + (sHitMeta && sHitPA ? PREMIO_PA : 0) : 0;
    totPremio += gerentePremio;

    const rows = allEmps.map(emp => {
      const k = kpiMap.get(emp.id);
      // Mesma regra da visão do admin: quem não trabalhou a semana inteira não tem direito ao prêmio
      const elegivel  = k.trabalhouSemanaInteira;
      const paEarned  = k.hitMeta && k.hitPA && elegivel;
      const pVendas   = !k.isFuture ? (k.hitMeta && elegivel ? PREMIO_VENDAS : 0) : null;
      const pPA       = !k.isFuture ? (paEarned ? PREMIO_PA : 0) : null;
      const pTotal    = pVendas != null ? pVendas + (pPA||0) : null;
      if (pTotal != null) totPremio += pTotal;

      const pctCls     = k.pctMeta  == null ? '' : k.pctMeta  >= 100 ? 'kpi-pos' : k.pctMeta  >= 80 ? 'kpi-warn' : 'kpi-neg';
      const pctProjCls = k.pctProj  == null ? '' : k.pctProj  >= 100 ? 'kpi-pos' : k.pctProj  >= 80 ? 'kpi-warn' : 'kpi-neg';
      const projCls = k.projecao == null ? '' : k.projecao >= k.wMeta ? 'kpi-pos' : 'kpi-neg';
      const premioHtml = !elegivel
        ? '<span class="dw-p dw-p-warn" title="Não trabalhou a semana inteira (férias ou admissão no meio da semana)" style="font-style:italic;opacity:.7">sem direito</span>'
        : k.isFuture
        ? '<span class="dw-p-pending">—</span>'
        : `<span class="dw-p ${k.hitMeta?'dw-p-ok':'dw-p-warn'}">${fBRL(PREMIO_VENDAS)}${k.hitMeta?' ✓':''}</span>
           <span class="dw-p ${paEarned?'dw-p-ok':k.hitPA&&!k.hitMeta?'dw-p-no':'dw-p-warn'}" title="${k.hitPA&&!k.hitMeta?'PA atingido mas meta venda não':''}">+${fBRL(PREMIO_PA)}${paEarned?' ✓':k.hitPA&&!k.hitMeta?' ✗':''}</span>`;

      return `<tr class="dw-row">
        <td class="dw-td dw-td-name">${emp.apelido || emp.name}
          <span class="dw-premio-bloco">${premioHtml}</span></td>
        <td class="dw-td dw-td-num">${fBRL(k.wMeta||null)}</td>
        <td class="dw-td dw-td-num">${fBRL(k.valor||null)}</td>
        <td class="dw-td dw-td-num">${fPct(k.pctMeta)}</td>
        <td class="dw-td dw-td-num">${fBRL(k.projecao)}</td>
        <td class="dw-td dw-td-num ${pctProjCls}">${fPct(k.pctProj)}</td>
        <td class="dw-td dw-td-num${k.pa != null ? (k.pa >= 1.8 ? ' pa-ok' : ' pa-low') : ''}">${fDec(k.pa)}</td>
        <td class="dw-td dw-td-num">${pTotal != null ? 'R$ ' + pTotal.toLocaleString('pt-BR',{minimumFractionDigits:2}) : '—'}</td>
      </tr>`;
    }).join('');

    const totPct     = (totMeta>0&&totValor>0) ? totValor/totMeta*100 : null;
    const totPctProj = (totMeta>0&&hasProj) ? totProjecao/totMeta*100 : null;
    const totPa      = (totPecas>0&&totAtend>0) ? totPecas/totAtend : null;
    const tpCls      = totPct==null?'': totPct>=100?'kpi-pos': totPct>=80?'kpi-warn':'kpi-neg';
    const tpProjCls  = totPctProj==null?'': totPctProj>=100?'kpi-pos': totPctProj>=80?'kpi-warn':'kpi-neg';
    const tprojCls   = !hasProj?'': totProjecao>=totMeta?'kpi-pos':'kpi-neg';

    // A loja entra como linha da tabela, e não como faixa solta em cima: assim
    // meta, realizado e prêmio dela caem nas mesmas colunas dos vendedores,
    // igual à visão do admin.
    const sec = document.createElement('div');
    sec.innerHTML = `
      <table class="dw-table">
        <thead><tr class="dw-thead-tr">
          <th class="dw-th">Vendedor</th>
          <th class="dw-th dw-th-r">Meta Sem.</th>
          <th class="dw-th dw-th-r">Realizado</th>
          <th class="dw-th dw-th-r">% Meta</th>
          <th class="dw-th dw-th-r">Projeção</th>
          <th class="dw-th dw-th-r">% Projeção</th>
          <th class="dw-th dw-th-r">PA</th>
          <th class="dw-th dw-th-r">Prêmio</th>
        </tr></thead>
        <tbody>
          <tr class="dw-store-row">
            <td class="dw-td dw-td-name" style="border-left:3px solid ${bc.color}">
              <span class="dw-store-dot" style="background:${bc.color}"></span>
              <strong>${bc.label}</strong>
              ${_gerenteChips(sHitMeta, sHitPA, refIsFuture, refIsComplete)}
            </td>
            <td class="dw-td dw-td-num">${fBRL(totMeta||null)}</td>
            <td class="dw-td dw-td-num">${fBRL(totValor||null)}</td>
            <td class="dw-td dw-td-num">${fPct(totPct)}</td>
            <td class="dw-td dw-td-num">${hasProj ? fBRL(totProjecao) : '—'}</td>
            <td class="dw-td dw-td-num ${tpProjCls}">${fPct(totPctProj)}</td>
            <td class="dw-td dw-td-num${totPa!=null?(totPa>=1.8?' pa-ok':' pa-low'):''}">${totPa!=null?totPa.toFixed(2):'—'}</td>
            <td class="dw-td dw-td-num">R$ ${totPremio.toLocaleString('pt-BR',{minimumFractionDigits:2})}</td>
          </tr>
          ${rows}
        </tbody>
      </table>`;
    body.appendChild(sec);
  }
}

async function _refreshDashWeek() {
  const pad = n => String(n).padStart(2,'0');
  const t = new Date();
  const todayStr = `${t.getFullYear()}-${pad(t.getMonth()+1)}-${pad(t.getDate())}`;
  const week = getWeekForDate(DASH_WEEK.refDate || todayStr);
  const isCurrentWeek = week.startStr <= todayStr && todayStr <= week.endStr;

  const labelEl = document.getElementById('dashWkLabel');
  if (labelEl) {
    labelEl.innerHTML = week.label + (isCurrentWeek ? ' <span class="main-card-badge">Atual</span>' : '');
  }

  const curKey = `${S.year}-${pad(S.month)}`;
  const extraData = {};
  const startDate = new Date(week.startStr + 'T00:00:00');
  const toLoad = new Set();
  for (let i = 0; i < 7; i++) {
    const d = new Date(startDate); d.setDate(d.getDate() + i);
    const mk = `${d.getFullYear()}-${pad(d.getMonth()+1)}`;
    if (mk !== curKey) toLoad.add(mk);
  }
  for (const mk of toLoad) {
    const [y, m] = mk.split('-').map(Number);
    extraData[mk] = await loadMonthData(y, m);
  }

  const body = document.getElementById('dashWeekBody');
  if (!body) return;
  body.innerHTML = '';
  _renderDashWeekBody(body, week, Object.keys(extraData).length ? extraData : undefined);
}

function _getCompMonths() {
  let m1y = S.year, m1m = S.month - 1;
  if (m1m === 0) { m1y--; m1m = 12; }
  let m2y = S.year, m2m = S.month - 2;
  if (m2m <= 0) { m2y--; m2m += 12; }
  const lyY = S.year - 1, lyM = S.month;
  return {
    m1: { year: m1y, month: m1m, label: MONTHS_PT[m1m-1].slice(0,3)+'/'+String(m1y).slice(2) },
    m2: { year: m2y, month: m2m, label: MONTHS_PT[m2m-1].slice(0,3)+'/'+String(m2y).slice(2) },
    ly: { year: lyY, month: lyM, label: MONTHS_PT[lyM-1].slice(0,3)+'/'+String(lyY).slice(2) },
  };
}

async function _loadCompCard(body) {
  const pad = n => String(n).padStart(2,'0');
  const fV  = v => !v ? '—' : new Intl.NumberFormat('pt-BR',{minimumFractionDigits:0,maximumFractionDigits:0}).format(Math.round(v));
  const fPct = v => v == null ? '—' : (v >= 0 ? '+' : '') + v.toFixed(1) + '%';

  const daysInCur = new Date(S.year, S.month, 0).getDate();
  const prefix    = `${S.year}-${pad(S.month)}-`;

  // Lojas visíveis: login individual vê só a sua, supervisor vê as suas lojas
  const ALL_STORE_KEYS = ['delrey', 'minas', 'contagem', 'estacao', 'tommy', 'lez', 'site'];
  const isAdmin = !S.user?.board;
  const STORE_KEYS = userIsAdmin(S.user) ? ALL_STORE_KEYS
    : isAdmin ? ALL_STORE_KEYS.filter(k => (S.user.lojas || []).includes(k))
    : ALL_STORE_KEYS.filter(k => k === S.user.board);
  const mi = S.month - 1;

  // D-1 BRT (igual ao Performance Mensal)
  const _todayBRT = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const _yestBRT  = new Date(Date.now() - 3 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000);
  const todayBRTStr = `${_todayBRT.getUTCFullYear()}-${pad(_todayBRT.getUTCMonth()+1)}-${pad(_todayBRT.getUTCDate())}`;
  const yesterdayBRTStr = `${_yestBRT.getUTCFullYear()}-${pad(_yestBRT.getUTCMonth()+1)}-${pad(_yestBRT.getUTCDate())}`;
  const isCurrentMonth = S.year === _todayBRT.getUTCFullYear() && S.month === _todayBRT.getUTCMonth() + 1;

  let lastDay = null;
  for (const emp of S.employees) {
    for (const date of Object.keys((S.vsales[emp.id] || {}).entries || {})) {
      if (date.startsWith(prefix) && (lastDay === null || date > lastDay)) lastDay = date;
    }
  }
  // Mês atual: usa D-1 BRT como cutoff (igual ao Performance Mensal)
  const cutoff = isCurrentMonth ? yesterdayBRTStr : lastDay;

  const defW = +(100 / daysInCur).toFixed(6);
  let wAccum = 0;
  if (cutoff) {
    for (let d = 1; d <= daysInCur; d++) {
      const ds = `${S.year}-${pad(S.month)}-${pad(d)}`;
      if (ds > cutoff) break;
      wAccum += (S.weights[ds] ?? defW);
    }
  }

  // Realizado por loja até o último dia preenchido
  const realized = Object.fromEntries(STORE_KEYS.map(k => [k, 0]));
  for (const emp of S.employees.filter(e => isVend(e))) {
    if (!STORE_KEYS.includes(emp.board)) continue;
    const entries = (S.vsales[emp.id] || {}).entries || {};
    for (let d = 1; d <= daysInCur; d++) {
      const ds = `${S.year}-${pad(S.month)}-${pad(d)}`;
      if (cutoff && ds > cutoff) break;
      const e = entries[ds];
      if (e) realized[emp.board] += e.value || 0;
    }
  }

  // Atualiza subtítulo com base no cutoff (D-1 para mês atual)
  const subEl = document.getElementById('compCardSub');
  if (subEl && cutoff) {
    const [,, dd] = cutoff.split('-');
    subEl.textContent = `dados até ${parseInt(dd)}/${pad(S.month)}`;
  }

  const mesLabel = MONTHS_PT[mi].slice(0,3) + '/' + String(S.year).slice(2);
  const lyLabel  = MONTHS_PT[mi].slice(0,3) + '/' + String(S.year - 1).slice(2);

  // Uma linha por loja — projeção do mês vs. mesmo mês do ano anterior
  const rows = STORE_KEYS.map(k => {
    const real  = realized[k];
    const wLoja = cutoff ? pesoAcumulado(k, cutoff) : 0;
    const proj  = wLoja > 0 && real > 0 ? real / wLoja * 100 : (real || null);
    const ly    = PERF_HIST[k]?.[S.year - 1]?.[mi] || null;
    return { k, bc: BOARDS[k], proj, ly, delta: proj && ly ? (proj - ly) / ly * 100 : null };
  });

  const sumOf = (list, f) => list.reduce((s, r) => s + (r[f] || 0), 0);
  const sumProj = sumOf(rows, 'proj'), sumLY = sumOf(rows, 'ly');

  // Subtotal Surfers (Del Rey + Minas + Contagem + Estação + Site) — só quando
  // todas as lojas do grupo estão visíveis, senão o subtotal seria enganoso.
  const showSurfers = SURFERS_STORES.every(k => STORE_KEYS.includes(k));
  const surfRows = rows.filter(r => SURFERS_STORES.includes(r.k));
  const surfProj = sumOf(surfRows, 'proj'), surfLY = sumOf(surfRows, 'ly');

  // Ordenação: sem coluna ativa mantém a ordem padrão das lojas
  if (COMP_SORT.col) {
    rows.sort((a, b) => {
      if (COMP_SORT.col === 'name') return COMP_SORT.dir * a.bc.label.localeCompare(b.bc.label, 'pt-BR');
      const ka = a[COMP_SORT.col], kb = b[COMP_SORT.col];
      if (ka == null && kb == null) return 0;
      if (ka == null) return 1;   // sem dado sempre no fim
      if (kb == null) return -1;
      return COMP_SORT.dir * (ka - kb);
    });
  }

  const COMP_COLS = [
    { key:'name',  label:'Loja',              cls:'' },
    { key:'proj',  label:`${mesLabel} proj.`, cls:'comp-th-r' },
    { key:'ly',    label:lyLabel,             cls:'comp-th-r' },
    { key:'delta', label:'Δ% a.a.',           cls:'comp-th-r' },
  ];
  const headHtml = COMP_COLS.map(c => {
    const active = COMP_SORT.col === c.key;
    const arr = active ? (COMP_SORT.dir > 0 ? '↑' : '↓') : '⇅';
    return `<th class="comp-th ${c.cls} dash-th-sort" data-col="${c.key}">${c.label}<span class="sort-arr${active?' sort-arr-on':''}">${arr}</span></th>`;
  }).join('');

  const subtotalRow = (label, color, p, l, cls) => {
    const d   = p && l ? (p - l) / l * 100 : null;
    const dCls = d == null ? '' : d >= 0 ? 'kpi-pos' : 'kpi-neg';
    return `<tr class="comp-row ${cls}">
      <td class="comp-td comp-td-name"${color ? ` style="border-left:3px solid ${color};padding-left:.5rem"` : ''}><strong>${label}</strong></td>
      <td class="comp-td comp-td-num comp-val-cur">${fV(p || null)}</td>
      <td class="comp-td comp-td-num">${fV(l || null)}</td>
      <td class="comp-td comp-td-num ${dCls}">${fPct(d)}</td>
    </tr>`;
  };

  let html = `<table class="comp-table">
    <thead><tr class="comp-thead-tr">${headHtml}</tr></thead><tbody>`;

  for (const r of rows) {
    const dCls = r.delta == null ? '' : r.delta >= 0 ? 'kpi-pos' : 'kpi-neg';
    html += `<tr class="comp-row">
      <td class="comp-td comp-td-name" style="border-left:3px solid ${r.bc.color};padding-left:.5rem"><strong>${r.bc.label}</strong></td>
      <td class="comp-td comp-td-num comp-val-cur">${fV(r.proj)}</td>
      <td class="comp-td comp-td-num">${fV(r.ly)}</td>
      <td class="comp-td comp-td-num ${dCls}">${fPct(r.delta)}</td>
    </tr>`;
  }

  if (showSurfers) html += subtotalRow(BOARDS.surfers.label, BOARDS.surfers.color, surfProj, surfLY, 'comp-row-surfers');
  // Com uma loja só (login de loja), o total repetiria a própria linha acima.
  if (rows.length > 1) html += subtotalRow('TOTAL', null, sumProj, sumLY, 'comp-row-cur');
  html += '</tbody></table>';

  body.innerHTML = html;

  body.querySelectorAll('.dash-th-sort').forEach(th => {
    th.addEventListener('click', () => {
      const col = th.dataset.col;
      if (COMP_SORT.col !== col)      { COMP_SORT.col = col; COMP_SORT.dir = col === 'name' ? 1 : -1; }
      else if (COMP_SORT.dir === -1)  { COMP_SORT.dir = 1; }
      else                            { COMP_SORT.col = null; COMP_SORT.dir = 1; } // 3º clique volta à ordem padrão
      _loadCompCard(body);
    });
  });
}




// ── Utilities ──────────────────────────────────────────────────────────────
function el(tag, attrs = {}) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else e.setAttribute(k, v);
  }
  return e;
}

function autoResize(ta) {
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 'px';
}

function fileIcon(mime, name) {
  if (!mime && !name) return '📎';
  if (mime?.includes('pdf')) return '📄';
  if (mime?.includes('sheet') || mime?.includes('excel') || /\.xlsx?$/i.test(name)) return '📊';
  if (mime?.includes('word') || /\.docx?$/i.test(name)) return '📝';
  if (mime?.startsWith('image/')) return '🖼️';
  if (mime?.includes('zip') || /\.rar$/i.test(name)) return '🗜️';
  if (mime?.includes('presentation') || /\.pptx?$/i.test(name)) return '📊';
  return '📎';
}

function fmtSize(bytes) {
  if (!bytes) return '';
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function openImg(url) {
  document.getElementById('imgModalSrc').src = url;
  document.getElementById('imgModal').classList.remove('hidden');
}

// ── Performance dashboard data ─────────────────────────────────────────────
const PERF_MONTHS = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
const PERF_AVAIL  = new Set(['total','surfers','delrey','minas','contagem','estacao','tommy','lez','site']);
const SURFERS_STORES = ['delrey','minas','contagem','estacao','site'];
const _brtNow     = new Date(Date.now() - 3 * 60 * 60 * 1000);
const PERF_CUR    = _brtNow.getUTCMonth(); // mês corrente BRT (0=Jan … 11=Dez)
const PERF_LAST3  = [PERF_CUR-3, PERF_CUR-2, PERF_CUR-1]; // últimos 3 meses completos

// PERF_HIST e _ALL_STORES_FOR_TOTAL vivem em public/perf-hist.js (carregado antes deste arquivo),
// porque o servidor usa a mesma tabela para calcular o mínimo de embalagem.

// PERF_2026 (jan–abr/2026 fechados à mão) vive em public/perf-hist.js — o fluxo de caixa usa no servidor.

function fmtBRL(n)  { if (n === null || n === undefined) return '—'; return 'R$ ' + Math.round(n).toLocaleString('pt-BR'); }
function fmtBRLk(n) {
  if (n >= 1e6) return 'R$ ' + (n/1e6).toFixed(1).replace('.',',') + 'M';
  if (n >= 1e3) return 'R$ ' + (n/1e3).toFixed(0) + 'k';
  return fmtBRL(n);
}

// Computa projeção real do mês atual (D-1 BRT) a partir dos vsales do board
// Usa S (estado principal do dashboard) que já está carregado
function computeCurMonthProj(board) {
  const pad = n => String(n).padStart(2, '0');
  const todayBRT = new Date(Date.now() - 3 * 60 * 60 * 1000);
  if (S.year !== todayBRT.getUTCFullYear() || S.month !== todayBRT.getUTCMonth() + 1) return null;

  // Até o dia 15: retorna null → calcPerfMetrics projeta com a média YoY dos 3 meses (avgD)
  if (todayBRT.getUTCDate() <= 15) return null;

  // Após o dia 15: projeção por ritmo (realizado / peso acumulado × 100)
  const yestBRT = new Date(Date.now() - 3 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000);
  const perfCutoff = `${yestBRT.getUTCFullYear()}-${pad(yestBRT.getUTCMonth()+1)}-${pad(yestBRT.getUTCDate())}`;
  const daysInMonth = new Date(S.year, S.month, 0).getDate();
  const defW = 100 / daysInMonth;
  let wAccum = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const ds = `${S.year}-${pad(S.month)}-${pad(d)}`;
    if (ds > perfCutoff) break;
    wAccum += (S.weights[ds] ?? defW);
  }
  if (wAccum === 0) return null;
  const boards = board === 'total' ? _ALL_STORES_FOR_TOTAL : board === 'surfers' ? SURFERS_STORES : [board];
  // Cada loja projeta com o próprio peso corrido (o SITE tem o seu)
  const realPorLoja = {};
  for (const emp of S.employees) {
    if (!boards.includes(emp.board) || !isVend(emp)) continue;
    const entries = (S.vsales[emp.id] || {}).entries || {};
    for (let d = 1; d <= daysInMonth; d++) {
      const ds = `${S.year}-${pad(S.month)}-${pad(d)}`;
      if (ds > perfCutoff) break;
      realPorLoja[emp.board] = (realPorLoja[emp.board] || 0) + (entries[ds]?.value || 0);
    }
  }
  let proj = 0, realized = 0;
  for (const [b, r] of Object.entries(realPorLoja)) {
    realized += r;
    const wb = pesoAcumulado(b, perfCutoff);
    proj += wb > 0 ? r * 100 / wb : r;
  }
  return realized > 0 ? Math.round(proj) : null;
}

function calcPerfMetrics(k, curMonthOverride = null) {
  const d25 = PERF_HIST[k][2025];
  const d26 = PERF_2026[k].slice(); // cópia para não mutar o original
  if (curMonthOverride !== null) d26[PERF_CUR] = curMonthOverride;
  const yoyReal = d26.map((v,i) => v !== null && d25[i] !== null && d25[i] !== 0 ? (v - d25[i]) / d25[i] * 100 : null);
  // Até o dia 15 (sem ritmo do mês atual): usa os 3 últimos meses fechados.
  // Após o dia 15 (curMonthOverride != null): usa os 2 últimos meses fechados + projeção por ritmo do mês atual.
  const last3idx    = curMonthOverride !== null ? [PERF_CUR-2, PERF_CUR-1, PERF_CUR] : PERF_LAST3;
  const last3      = last3idx.map(i => yoyReal[i]);
  const last3valid = last3.filter(v => v !== null);
  const avgD       = last3valid.length > 0 ? last3valid.reduce((a,b) => a+b, 0) / last3valid.length : 0;
  const proj    = PERF_MONTHS.map((_,i) => {
    if (d26[i] !== null) return d26[i];
    if (d25[i] === null) return null;
    return Math.round(d25[i] * (1 + avgD/100));
  });
  const yoyFull = proj.map((v,i) => v !== null && d25[i] !== null && d25[i] !== 0 ? (v - d25[i]) / d25[i] * 100 : null);
  const realAcum = d26.slice(0, PERF_CUR).reduce((a,v) => a+(v||0), 0);
  const projRest = proj.slice(PERF_CUR).reduce((a,v) => a+(v||0), 0);
  const projTotal = realAcum + projRest;
  const total25 = d25.reduce((a,b) => a+(b||0), 0);
  return { d25, d26, yoyReal, yoyFull, last3, last3idx, avgD, proj, realAcum, projTotal, total25, curMonthOverride };
}

// Projeção 2027 (mesma regra da programação anual): 2026 mês a mês (realizado
// + projetado) × (1 + média dos últimos 3 meses) da própria loja. Total e
// Surfers somam as lojas, cada uma com a sua variação.
// Lojas que fecham em 31/12/2026: projeção 2027 zerada (Minas fecha 31/12/2026).
const PERF_CLOSED_2027 = new Set(['minas']);

function calcPerf2027(k) {
  if (PERF_CLOSED_2027.has(k)) return PERF_MONTHS.map(() => 0);
  const lojas = k === 'total' ? _ALL_STORES_FOR_TOTAL : k === 'surfers' ? SURFERS_STORES : null;
  if (lojas) {
    const partes = lojas.filter(b => PERF_2026[b] && PERF_HIST[b]).map(calcPerf2027);
    return PERF_MONTHS.map((_, i) => partes.every(p => p[i] === null) ? null : partes.reduce((s, p) => s + (p[i] || 0), 0));
  }
  const m = calcPerfMetrics(k, computeCurMonthProj(k));
  return m.proj.map(v => v === null ? null : Math.round(v * (1 + m.avgD / 100)));
}

// Same Store: compara só as lojas que faturaram nos DOIS períodos, mês a mês.
// Loja que abriu depois (sem 2025) ou que fechou (Minas em 2027) sai daquele mês
// dos dois lados, então a variação mede só quem existia nos dois anos.
function calcSameStore(k) {
  const lojas = (k === 'total' ? _ALL_STORES_FOR_TOTAL : SURFERS_STORES).filter(b => PERF_2026[b] && PERF_HIST[b]);
  const series = lojas.map(b => {
    const m = calcPerfMetrics(b, computeCurMonthProj(b));
    return { b, v25: m.d25, v26: m.proj, v27: calcPerf2027(b) };
  });
  const pair = (i, fa, fb) => {
    let a = 0, c = 0; const fora = [];
    for (const s of series) {
      const x = s[fa][i], y = s[fb][i];
      if (x > 0 && y > 0) { a += x; c += y; } else fora.push(s.b);
    }
    return { a, b: c, fora, d: a > 0 ? (c - a) / a * 100 : null };
  };
  const months = PERF_MONTHS.map((_, i) => ({ y26: pair(i, 'v25', 'v26'), y27: pair(i, 'v26', 'v27') }));
  const tot = f => {
    const a = months.reduce((s, r) => s + r[f].a, 0), b = months.reduce((s, r) => s + r[f].b, 0);
    return { a, b, d: a > 0 ? (b - a) / a * 100 : null };
  };
  return { months, t26: tot('y26'), t27: tot('y27') };
}

let perfChart = null, perfAnnualChart = null;

const ALL_STORES = ['delrey','minas','contagem','estacao','tommy','lez','site'];
const PD = {
  board: null, year: null, month: null, data: null, metaLoja: 0,
  activeEmpId: null, employees: [], allVsales: {}, weights: {}, fluxo: {},
  container: null, boardSettings: {},
};

function _perfActiveView() {
  return document.querySelector('.perf-view-tab.active')?.dataset.view || 'analise';
}

const _perfFetched = {};
async function fetchMissingPerfData(board) {
  if (board === 'total') {
    // Busca dados faltantes de cada store individual e recalcula o total
    await Promise.all(_ALL_STORES_FOR_TOTAL.map(b => fetchMissingPerfData(b)));
    PERF_2026.total = Array.from({length:12}, (_,i) => {
      const vals = _ALL_STORES_FOR_TOTAL.map(b => PERF_2026[b][i]);
      return vals.every(v => v === null) ? null : vals.reduce((s,v) => s + (v||0), 0);
    });
    return;
  }
  // A projeção 2027 do Surfers soma as lojas, então elas precisam estar carregadas
  if (board === 'surfers') await Promise.all(SURFERS_STORES.map(b => fetchMissingPerfData(b)));
  if (!PERF_2026[board]) return;
  for (let i = 0; i < PERF_CUR; i++) {
    if (PERF_2026[board][i] !== null) continue;
    const ck = board + '-' + i;
    if (_perfFetched[ck]) continue;
    try {
      const r = await apiFetch('GET', '/api/perf-monthly-total/' + board + '/2026/' + (i + 1));
      if (r.total > 0) PERF_2026[board][i] = r.total;
      _perfFetched[ck] = true;
    } catch { /* silently skip */ }
  }
}

async function openPerfModal() {
  document.getElementById('perfOverlay').classList.remove('hidden');
  const defaultStore = S.user?.board ? S.user.board : 'total';
  PD.board = defaultStore;
  PD.year  = S.year;
  PD.month = S.month;
  buildPerfTabs();
  document.querySelectorAll('.perf-view-tab').forEach(b => b.classList.toggle('active', b.dataset.view === 'analise'));
  await fetchMissingPerfData(defaultStore);
  renderPerfStore(defaultStore);
}

function closePerfModal() {
  document.getElementById('perfOverlay').classList.add('hidden');
  if (perfChart) { perfChart.destroy(); perfChart = null; }
  if (perfAnnualChart) { perfAnnualChart.destroy(); perfAnnualChart = null; }
}

// ── Transferências view ────────────────────────────────────────────────────
const TRANS_BOARDS = ['delrey','minas','contagem','estacao'];
let _transDias      = 30;
let _transCompraFrom = '';  // ISO "YYYY-MM-DD"
let _transSetor     = '';   // setor selecionado para filtro automático
let _transMarca     = '';   // marca selecionada para filtro automático
let _transLojaFilter = '';  // board key
let _transTipoFilter = '';  // 'enviar' | 'receber' | ''
let _transTab       = 'microvix'; // 'microvix' | 'excel'

function openTransModal() {
  document.getElementById('transOverlay').classList.remove('hidden');
  renderGestaoHub();
}
function closeTransModal() {
  const ov = document.getElementById('transOverlay');
  ov.classList.add('hidden');
  ov.classList.remove('cad-overlay-fullscreen');
}

function _gestaoSetTitle(icon, text) {
  document.getElementById('transHdrTitle').innerHTML = `${icon} ${text}`;
}
function _gestaoShowBack(show) {
  document.getElementById('transBackBtn').classList.toggle('hidden', !show);
}

function renderGestaoHub() {
  document.getElementById('transOverlay')?.classList.remove('cad-overlay-fullscreen');
  document.getElementById('transBody')?.classList.remove('cad-fullscreen-body');
  _gestaoShowBack(false);
  _gestaoSetTitle(`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>`, 'Gestão de Produtos');
  const body = document.getElementById('transBody');
  body.innerHTML = `
    <div class="gestao-hub">
      <button class="gestao-hub-card" id="hubTransferencia">
        <span class="gestao-hub-icon">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/>
            <polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>
          </svg>
        </span>
        <span class="gestao-hub-label">Sugestão de Transferência</span>
        <span class="gestao-hub-desc">Redistribuição de estoque entre lojas</span>
      </button>
      <button class="gestao-hub-card" id="hubPromocao">
        <span class="gestao-hub-icon">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/>
            <line x1="7" y1="7" x2="7.01" y2="7"/>
          </svg>
        </span>
        <span class="gestao-hub-label">Sugestão de Promoção</span>
        <span class="gestao-hub-desc">Produtos com baixo giro para promover</span>
      </button>
      <button class="gestao-hub-card" id="hubReposicao">
        <span class="gestao-hub-icon">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/>
            <line x1="3" y1="6" x2="21" y2="6"/>
            <path d="M16 10a4 4 0 0 1-8 0"/>
          </svg>
        </span>
        <span class="gestao-hub-label">Sugestão de Reposição</span>
        <span class="gestao-hub-desc">SKUs com ruptura de estoque para repor</span>
      </button>
      <button class="gestao-hub-card" id="hubCadastro">
        <span class="gestao-hub-icon">
          <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
            <polyline points="14 2 14 8 20 8"/>
            <line x1="12" y1="18" x2="12" y2="12"/>
            <line x1="9" y1="15" x2="15" y2="15"/>
          </svg>
        </span>
        <span class="gestao-hub-label">Cadastro de Produto</span>
        <span class="gestao-hub-desc">Importar planilha de fornecedor e cadastrar no Microvix</span>
      </button>
    </div>`;
  body.querySelector('#hubTransferencia').addEventListener('click', renderTransView);
  body.querySelector('#hubPromocao').addEventListener('click', renderPromocaoView);
  body.querySelector('#hubReposicao').addEventListener('click', renderReposicaoView);
  body.querySelector('#hubCadastro').addEventListener('click', renderCadastroProdView);
}

function renderTransView() {
  fetch('/api/transferencias/preload').catch(() => {});
  _gestaoShowBack(true);
  _gestaoSetTitle(`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>`, 'Sugestão de Transferência');
  const body = document.getElementById('transBody');
  body.innerHTML = `
    <div class="trans-mode-tabs">
      <button class="trans-mode-tab${_transTab === 'microvix' ? ' active' : ''}" data-tab="microvix">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>
        Automático (Microvix)
      </button>
      <button class="trans-mode-tab${_transTab === 'excel' ? ' active' : ''}" data-tab="excel">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
        Importar Excel
      </button>
    </div>
    <div id="transTabContent"></div>`;

  function switchTab(tab) {
    _transTab = tab;
    body.querySelectorAll('.trans-mode-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    renderTransTabContent(body.querySelector('#transTabContent'));
  }

  body.querySelectorAll('.trans-mode-tab').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  renderTransTabContent(body.querySelector('#transTabContent'));
}

function renderPromocaoView() {
  _gestaoShowBack(true);
  _gestaoSetTitle(`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>`, 'Sugestão de Promoção');

  const d120 = new Date(); d120.setDate(d120.getDate() - 120);
  const defaultDate = d120.toISOString().slice(0, 10);

  const body = document.getElementById('transBody');
  body.innerHTML = `
    <div class="trans-tab-panel">
      <div class="trans-upload-row" style="flex-wrap:wrap;gap:.5rem;align-items:flex-end">
        <label class="trans-upload-label" style="flex:1;min-width:180px">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
            <polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
          </svg>
          <span id="promFileName">Escolher arquivo .xls / .xlsx</span>
          <input type="file" id="promInput" accept=".xls,.xlsx" style="display:none">
        </label>
        <label class="trans-compra-filter-label">
          <span>Sem reposição desde:</span>
          <input type="date" id="promDataCorte" class="trans-compra-date-input" value="${defaultDate}">
        </label>
        <label class="trans-compra-filter-label">
          <span>% vendido &lt;:</span>
          <input type="number" id="promPct" class="trans-compra-date-input" value="30" min="1" max="99" style="width:65px">
        </label>
        <button class="trans-calc-btn" id="promCalcBtn" disabled>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
          </svg>
          Calcular sugestões
        </button>
      </div>
      <div id="promResult" style="padding:.5rem 0"></div>
    </div>`;

  const input   = body.querySelector('#promInput');
  const nameEl  = body.querySelector('#promFileName');
  const calcBtn = body.querySelector('#promCalcBtn');
  const result  = body.querySelector('#promResult');

  input.addEventListener('change', () => {
    nameEl.textContent = input.files[0]?.name || 'Escolher arquivo .xls / .xlsx';
    calcBtn.disabled = !input.files[0];
  });

  calcBtn.addEventListener('click', async () => {
    if (!input.files[0]) return;
    calcBtn.disabled = true;
    const dataCorte = body.querySelector('#promDataCorte').value;
    const pctCorte  = (parseFloat(body.querySelector('#promPct').value) || 30) / 100;
    try {
      result.innerHTML = '<div class="trans-loading">Lendo arquivo…</div>';
      const wb = window.XLSX.read(await input.files[0].arrayBuffer(), { type: 'array' });
      const XL = window.XLSX;

      const normH = h => String(h||'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().trim();
      function detectBd(name) {
        const n = name.toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g,'');
        if (n.includes('CONTAGEM')) return 'contagem';
        if (n.includes('MINAS'))    return 'minas';
        if (n.includes('ESTAC'))    return 'estacao';
        if (n.includes('TOMMY'))    return 'tommy';
        if (n.includes('LEZ'))      return 'lez';
        if (n.includes('CONCEPT') || n.includes('DEL')) return 'delrey';
        return null;
      }
      function parseDate(val) {
        if (!val && val !== 0) return null;
        if (typeof val === 'number') {
          try { const d = XL.SSF.parse_date_code(val); if (d?.y > 2000) return `${d.y}-${String(d.m).padStart(2,'0')}-${String(d.d).padStart(2,'0')}`; } catch {}
          return null;
        }
        const s = String(val).trim();
        if (!s || s === '-') return null;
        if (s.includes('/')) { const [d,m,y] = s.split('/'); return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`; }
        if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0,10);
        return null;
      }

      // Detecta header e lojas
      let companies = [], hIdx = -1, cCod = 0, cDesc = 1, cRef = 2, cComp = 8;
      for (let i = 0; i < wb.SheetNames.length; i++) {
        const rows = XL.utils.sheet_to_json(wb.Sheets[wb.SheetNames[i]], { header: 1 });
        const hRow = rows.findIndex(r => Array.isArray(r) && r.some(c => typeof c === 'string' && normH(c) === 'codigo'));
        if (hRow === -1) continue;
        hIdx = i;
        const hr = rows[hRow], cr = hRow > 0 ? rows[hRow - 1] : [];
        hr.forEach((h, idx) => {
          const n = normH(h);
          if (n === 'codigo') cCod = idx;
          else if (n.includes('descri')) cDesc = idx;
          else if (n.includes('ref') && idx < 5) cRef = idx;
          else if (n.includes('compra') || n.includes('entrada') || n.includes('ultima')) cComp = idx;
        });
        const sc = hr.findIndex((h, idx) => idx >= 2 && typeof cr[idx] === 'string' && detectBd(cr[idx]));
        for (let c = (sc !== -1 ? sc : 9); c < hr.length; c += 2) {
          const b = detectBd(String(cr[c]||'').trim());
          if (b) companies.push({ board: b, vendaCol: c, saldoCol: c + 1 });
        }
        break;
      }
      if (!companies.length) throw new Error('Formato não reconhecido — não encontrei colunas de lojas.');

      // Extrai produtos
      result.innerHTML = '<div class="trans-loading">Extraindo produtos…</div>';
      const products = {};
      let setor = '';
      for (let i = hIdx + 1; i < wb.SheetNames.length; i++) {
        for (const r of XL.utils.sheet_to_json(wb.Sheets[wb.SheetNames[i]], { header: 1, raw: true })) {
          if (!r?.length) continue;
          if (typeof r[0] === 'string' && r[0].includes('Setor')) { setor = r[0].replace(/^SetorSetor:\s*/i,'').replace(/\s*\(\d+\)\s*$/,'').trim(); continue; }
          const rawCod = r[cCod];
          const cod = typeof rawCod === 'number' ? String(rawCod) : (typeof rawCod === 'string' && /^\d+$/.test(rawCod.trim()) ? rawCod.trim() : null);
          if (!cod) continue;
          if (!products[cod]) {
            products[cod] = { cod, descricao: String(r[cDesc]||'').trim(), referencia: String(r[cRef]||'').trim().replace(/^="(.+)"$/, '$1'), setor, ultimaCompra: parseDate(r[cComp]), stocks: {}, giro: {} };
          }
          for (const c of companies) {
            products[cod].stocks[c.board] = (products[cod].stocks[c.board]||0) + (parseInt(r[c.saldoCol])||0);
            products[cod].giro[c.board]   = (products[cod].giro[c.board]  ||0) + (parseInt(r[c.vendaCol])||0);
          }
        }
      }
      if (!Object.keys(products).length) throw new Error('Nenhum produto encontrado no Excel.');

      // Agrupa por nome-base + cor, independente de tamanho
      // Formato Microvix: "NOME ... TAMANHO COR" → cor = última palavra, tamanho = penúltima
      result.innerHTML = '<div class="trans-loading">Agrupando por produto + cor…</div>';
      const groups = {};
      for (const p of Object.values(products)) {
        const parts   = p.descricao.trim().split(/\s+/);
        const cor     = parts[parts.length - 1] || '';
        const descBase = parts.slice(0, -2).join(' '); // remove tamanho (penúltimo) e cor (último)
        const key     = `${descBase}|${cor}`;
        if (!groups[key]) groups[key] = { referencia: p.referencia, cor, descBase, setor: p.setor, ultimaCompra: null, totalStock: 0, totalGiro: 0, cods: [] };
        const g = groups[key];
        if (p.ultimaCompra && (!g.ultimaCompra || p.ultimaCompra > g.ultimaCompra)) g.ultimaCompra = p.ultimaCompra;
        g.totalStock += Object.values(p.stocks).reduce((s, v) => s + v, 0);
        g.totalGiro  += Object.values(p.giro).reduce((s, v) => s + v, 0);
        if (!g.cods.includes(p.cod)) g.cods.push(p.cod);
      }

      // Filtra: sem reposição desde dataCorte E vendido < pctCorte
      const sugestoes = Object.values(groups).filter(g => {
        if (!g.ultimaCompra || g.ultimaCompra >= dataCorte) return false;
        const total = g.totalGiro + g.totalStock;
        return total > 0 && (g.totalGiro / total) < pctCorte;
      }).sort((a, b) => {
        const ss = (a.setor||'').localeCompare(b.setor||'', 'pt-BR');
        if (ss !== 0) return ss;
        const pa = a.totalGiro / (a.totalGiro + a.totalStock);
        const pb = b.totalGiro / (b.totalGiro + b.totalStock);
        return pa - pb;
      });

      if (!sugestoes.length) {
        const fmtD = iso => iso ? iso.slice(0,10).split('-').reverse().join('/') : '—';
        result.innerHTML = `<div class="trans-empty">Nenhuma sugestão de promoção encontrada.<br><span style="color:var(--muted);font-size:.78rem">Sem reposição desde ${fmtD(dataCorte)} e vendido &lt; ${Math.round(pctCorte*100)}%.</span></div>`;
        return;
      }

      // Enriquece com preços do catálogo Microvix (busca apenas os códigos necessários)
      result.innerHTML = '<div class="trans-loading">Buscando preços no Microvix…</div>';
      const promCodes = [...new Set(sugestoes.flatMap(g => g.cods))];
      const catalog = promCodes.length
        ? await apiFetch('POST', '/api/catalog-codes', { codes: promCodes }).catch(() => ({}))
        : {};
      for (const g of sugestoes) {
        let precoCheio = 0;
        for (const cod of g.cods) {
          const cat = catalog[cod];
          if (cat && (cat.preco_venda || cat.preco_cheio) > precoCheio)
            precoCheio = cat.preco_venda || cat.preco_cheio;
        }
        g.precoCheio = precoCheio;
        g.precoPromo = 0;
      }

      // Renderiza tabela
      const fmtD = iso => iso ? iso.slice(0,10).split('-').reverse().join('/') : '—';
      const tableRows = sugestoes.map(g => {
        const base  = g.totalGiro + g.totalStock; // saldo anterior + recebimentos
        const pct   = base > 0 ? g.totalGiro / base : 0;
        const pctStr = `${Math.round(pct * 100)}%`;
        const pctColor = pct < 0.10 ? 'var(--down)' : pct < 0.20 ? 'var(--warn)' : 'var(--muted)';
        const fmtR = v => v > 0 ? `R$ ${v.toFixed(2).replace('.',',')}` : '—';
        return `<tr>
          <td class="trans-td" style="font-size:.72rem;color:var(--muted)">${_escHtml(g.setor||'—')}</td>
          <td class="trans-td trans-cod">${_escHtml(g.referencia)}</td>
          <td class="trans-td" style="font-weight:600">${_escHtml(g.cor)}</td>
          <td class="trans-td" style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${_escHtml(g.descBase)}">${_escHtml(g.descBase)}</td>
          <td class="trans-td trans-td-c">${g.totalGiro}</td>
          <td class="trans-td trans-td-c" style="color:var(--muted)">${base}</td>
          <td class="trans-td trans-td-c" style="color:${pctColor};font-weight:700">${pctStr}</td>
          <td class="trans-td trans-td-c">${fmtR(g.precoCheio)}</td>
          <td class="trans-td trans-td-c" style="color:var(--up)">${fmtR(g.precoPromo)}</td>
          <td class="trans-td">${fmtD(g.ultimaCompra)}</td>
        </tr>`;
      }).join('');

      result.innerHTML = `
        <div class="trans-summary">
          <span class="trans-total"><strong>${sugestoes.length}</strong> referência${sugestoes.length>1?'s':''} sugeridas para promoção · sem reposição desde ${fmtD(dataCorte)} · vendido &lt; ${Math.round(pctCorte*100)}%</span>
          <button id="promExportBtn" class="trans-export-btn">↓ Exportar Excel</button>
        </div>
        <div style="overflow-x:auto">
          <table class="trans-table">
            <thead><tr>
              <th class="trans-th">Setor</th><th class="trans-th">Referência</th><th class="trans-th">Cor</th>
              <th class="trans-th">Descrição</th>
              <th class="trans-th trans-td-c" title="Total de peças vendidas no período">Vendido</th>
              <th class="trans-th trans-td-c" title="Saldo anterior + recebimentos (base do cálculo)">Base</th>
              <th class="trans-th trans-td-c">% Vendido</th>
              <th class="trans-th trans-td-c">Preço Cheio</th>
              <th class="trans-th trans-td-c">Preço Promo</th>
              <th class="trans-th">Última Entrada</th>
            </tr></thead>
            <tbody>${tableRows}</tbody>
          </table>
        </div>`;

      result.querySelector('#promExportBtn').addEventListener('click', () => _exportPromocaoExcel(sugestoes, dataCorte, Math.round(pctCorte*100)));

    } catch (e) {
      result.innerHTML = `<div class="trans-error">Erro: ${_escHtml(e.message)}</div>`;
    } finally {
      calcBtn.disabled = false;
    }
  });
}

function _exportPromocaoExcel(sugestoes, dataCorte, pct) {
  const XL = window.XLSX;
  if (!XL) { alert('Biblioteca SheetJS não carregada.'); return; }
  const fmtD = iso => iso ? iso.slice(0,10).split('-').reverse().join('/') : '—';
  const header = ['Setor','Referência','Cor','Descrição','Vendido','Base (Sal.Ant+Rec.)','% Vendido','Preço Cheio','Preço Promo','Última Entrada'];
  const fmtR = v => v > 0 ? v.toFixed(2).replace('.',',') : '—';
  const rows = sugestoes.map(g => {
    const base = g.totalGiro + g.totalStock;
    return [g.setor||'—', g.referencia, g.cor, g.descBase, g.totalGiro, base,
            base > 0 ? `${Math.round(g.totalGiro/base*100)}%` : '—',
            fmtR(g.precoCheio||0), fmtR(g.precoPromo||0), fmtD(g.ultimaCompra)];
  });
  const ws = XL.utils.aoa_to_sheet([header, ...rows]);
  ws['!cols'] = [{wch:20},{wch:12},{wch:8},{wch:36},{wch:7},{wch:8},{wch:10},{wch:12},{wch:12},{wch:14}];
  ws['!pageSetup'] = { paperSize: 9, orientation: 'landscape', fitToPage: 1, fitToWidth: 1, fitToHeight: 0 };
  ws['!sheetPr']   = { pageSetUpPr: { fitToPage: 1 } };
  ws['!margins']   = { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 };
  const wb = XL.utils.book_new();
  XL.utils.book_append_sheet(wb, ws, 'Promoção');
  if (!wb.Workbook) wb.Workbook = {};
  if (!wb.Workbook.Names) wb.Workbook.Names = [];
  wb.Workbook.Names.push({ Name: '_xlnm.Print_Area', Ref: `Promoção!$A$1:$J$${rows.length+1}` });
  XL.writeFile(wb, 'sugestao-promocao.xlsx');
}

function renderReposicaoView() {
  _gestaoShowBack(true);
  _gestaoSetTitle(`<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 2L3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>`, 'Sugestão de Reposição');
  document.getElementById('transBody').innerHTML = `<div class="gestao-placeholder"><span>Em breve</span><p>Análise de SKUs com ruptura de estoque para sugestão de reposição.</p></div>`;
}

// ── CADASTRO DE PRODUTO ─────────────────────────────────────────────────

const CAMPOS_MX = [
  { key: 'referencia',   label: 'Referência',     required: true },
  { key: 'nome',         label: 'Nome/Descrição',  required: true },
  { key: 'cod_barra',    label: 'Cód. de Barras' },
  { key: 'desc_marca',   label: 'Marca' },
  { key: 'desc_setor',   label: 'Setor' },
  { key: 'desc_cor',     label: 'Cor' },
  { key: 'desc_tamanho', label: 'Tamanho' },
  { key: 'preco_custo',  label: 'Custo c/ICMS' },
  { key: 'preco_venda',  label: 'Preço Venda' },
];

const CORES_CAD = ['PRETO','BRANCO','AZUL','VERMELHO','VERDE','AMARELO','LARANJA','ROSA',
  'ROXO','CINZA','MARROM','BEGE','NUDE','KHAKI','BORDO','NAVY','CARAMELO','AREIA',
  'MENTA','CORAL','TURQUESA','VINHO','DOURADO','PRATA','OFF WHITE','NATURAL',
  'BLACK','WHITE','BLUE','RED','GREEN','YELLOW','ORANGE','PINK','PURPLE','GREY','GRAY','BROWN','BEIGE'];
const TAMS_LETRA = ['GGG','GG','XS/S','S/M','M/L','L/XL','PP','XS','S','M','L','XL','XXL','XXXL','P','G','U'];
const TAMS_NUM   = ['33','34','35','36','37','38','39','40','41','42','43','44','45','46',
                    '6 7/8','7','7 1/8','7 1/4','7 3/8','7 1/2','7 5/8','7 3/4','7 7/8','8'];

const SETOR_OPTS = ['Moda Masculina','Moda Feminina','Infantil','Calçados','Acessórios','TS Basica','Regata','Moda'];
const LINHA_OPTS = ['Unisex','Masculino','Feminino','Infantil'];
const NCM_OPTS = [
  { v:'6109.10.00', l:'Camiseta / Regata' },
  { v:'6205.20.00', l:'Camisa' },
  { v:'6103.41.00', l:'Calça / Short' },
  { v:'6104.43.00', l:'Vestido' },
  { v:'6106.10.00', l:'Blusa' },
  { v:'6110.20.10', l:'Moletom / Agasalho' },
  { v:'6201.92.00', l:'Jaqueta / Casaco' },
  { v:'6104.53.00', l:'Saia' },
  { v:'6402.99.90', l:'Calçados' },
  { v:'6505.00.29', l:'Bone / Cap' },
  { v:'4202.12.20', l:'Bolsa / Mochila' },
  { v:'6211.33.00', l:'Vestuário Geral' },
];

const _cad = {
  file: null, headers: [], rawRows: [], mapping: {},
  modeloRef: '{REF}', modeloDesc: '{NOME}',
  priceMode: 'markup', markup: 100, manualPrice: '',
  ncm: '', products: [], checkResult: [],
  mxSetores: [], mxCores: [],
};

// Carrega setores e cores registrados no Microvix (lazy, uma vez por sessão)
async function _cadLoadMxOpts() {
  if (_cad.mxSetores.length) return;
  try {
    const r = await apiFetch('GET', '/api/cadastro-produto/catalogo-opts');
    if (r.setores?.length) _cad.mxSetores = r.setores;
    if (r.cores?.length)   _cad.mxCores   = r.cores;
  } catch (_) {}
}

function _cadExtractCor(text) {
  const up = text.toUpperCase();
  return CORES_CAD.find(c => c.split(' ').every(p => new RegExp('\\b' + p + '\\b').test(up))) || '';
}

// Retorna TODAS as cores encontradas no texto
function _cadExtractAllCors(text) {
  const up = text.toUpperCase();
  return CORES_CAD.filter(c => c.split(' ').every(p => new RegExp('\\b' + p + '\\b').test(up)));
}

// Divide valor por separadores comuns e filtra tamanhos válidos
function _cadSplitTams(val) {
  if (!val) return [];
  const parts = val.toUpperCase().split(/[\/,;\s|+]+/).map(s => s.trim()).filter(Boolean);
  return parts.filter(p => TAMS_LETRA.includes(p) || TAMS_NUM.includes(p));
}

// Divide valor por separadores comuns e filtra cores válidas
function _cadSplitCors(val) {
  if (!val) return [];
  const up = val.toUpperCase();
  // Tenta split por separadores
  const parts = up.split(/[\/,;|+]+/).map(s => s.trim()).filter(Boolean);
  const found = parts.filter(p => CORES_CAD.includes(p));
  if (found.length) return found;
  // Fallback: extrai todas do texto completo
  return _cadExtractAllCors(val);
}

function _cadExtractTam(text) {
  const up = text.toUpperCase().replace(/[^A-Z0-9\/]/g, ' ');
  for (const sz of TAMS_LETRA) {
    if (new RegExp('(^|\\s)' + sz.replace('/', '\\/') + '(\\s|$)').test(up)) return sz;
  }
  const m = up.match(/\b(3[3-9]|4[0-6])\b/);
  return m ? m[0] : '';
}

function _cadSuggestSetor(texts) {
  const t = texts.join(' ').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (/\bregata\b/.test(t)) return 'Regata';
  if (/camiseta|t-shirt|tshirt/.test(t)) return 'TS Basica';
  if (/feminino|fem\b|woman|blusa|saia|vestido/.test(t)) return 'Moda Feminina';
  if (/masculino|masc\b|\bmn\b|\bman\b/.test(t)) return 'Moda Masculina';
  if (/infantil|kids|bebe|crianca/.test(t)) return 'Infantil';
  if (/calcado|tenis|sandalia|sapato|bota|chinelo|sneaker|skate.*shoe|chukka|slip.?on|loafer|boot|slipper/.test(t)) return 'Calçados';
  if (/acessorio|bolsa|mochila|bone|oculos|relogio|meia|carteira|cinto/.test(t)) return 'Acessórios';
  return 'Moda';
}

// Remove prefixo de quantidade do formato "QTD/TAMANHO" (ex: "1/35" → "35", "2/M" → "M")
// Preserva frações de chapéu como "1/4", "3/8", "7/8" (denominador em [2,4,8] e numerador < denominador)
function _cadCleanTamanho(v) {
  const m = v.match(/^(\d+)\/(.+)$/);
  if (!m) return v;
  const num = parseInt(m[1]), den = parseInt(m[2]);
  if ([2, 4, 8].includes(den) && !isNaN(num) && num < den) return v;
  return m[2].trim();
}

function _cadSuggestNcm(setor, textos) {
  const t = (setor + ' ' + textos.join(' ')).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  if (/calcado|tenis|sandalia|sapato|bota|chinelo/.test(t)) return '6402.99.90';
  if (/camiseta|t-shirt|regata/.test(t)) return '6109.10.00';
  if (/camisa(?!eta)/.test(t)) return '6205.20.00';
  if (/calca|short/.test(t)) return '6103.41.00';
  if (/vestido/.test(t)) return '6104.43.00';
  if (/blusa/.test(t)) return '6106.10.00';
  if (/moletom|agasalho/.test(t)) return '6110.20.10';
  if (/jaqueta|casaco/.test(t)) return '6201.92.00';
  if (/saia/.test(t)) return '6104.53.00';
  if (/bone|cap|viseira/.test(t)) return '6505.00.29';
  if (/bolsa|mochila/.test(t)) return '4202.12.20';
  return '6211.33.00';
}

function _cadApplyTemplate(tmpl, p) {
  return (tmpl || '')
    .replace(/\{REF\}/g,   p.referencia    || '')
    .replace(/\{NOME\}/g,  p.nome          || '')
    .replace(/\{COR\}/g,   p.desc_cor      || '')
    .replace(/\{TAM\}/g,   p.desc_tamanho  || '')
    .replace(/\{MARCA\}/g, p.desc_marca    || '')
    .replace(/\{SETOR\}/g, p.desc_setor    || '')
    .trim();
}

function _cadCalcPreco(custo) {
  if (_cad.priceMode === 'markup') {
    const c = parseFloat(String(custo).replace(',', '.')) || 0;
    return c > 0 ? (c * (1 + parseFloat(_cad.markup) / 100)).toFixed(2).replace('.', ',') : '';
  }
  if (_cad.priceMode === 'manual') return String(_cad.manualPrice);
  return '';
}

function _cadAutoMatch(headers) {
  const n = s => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
  const al = {
    referencia:   ['ref','referencia','codigo','cod','sku','codprod'],
    nome:         ['nome','descricao','produto','item','descbasica','desc'],
    cod_barra:    ['codbarra','ean','barra','barcode','gtin'],
    desc_marca:   ['marca','brand','fabricante'],
    desc_setor:   ['setor','departamento','categoria','grupo','tipo','divisao','divisao','secao','classe','segmento','colecao'],
    desc_cor:     ['cor','color','colour','descricaocor','codcor','codigocor'],
    desc_tamanho: ['tamanho','tam','size','grade'],
    preco_custo:  ['precocusto','custo','pcusto','fob','custoproduto','precofob'],
    preco_venda:  ['precovenda','preco','pvenda','price','vlvenda'],
  };
  const map = {};
  for (const [f, words] of Object.entries(al)) {
    for (const h of headers) {
      const hn = n(h);
      if (words.some(w => hn === w || hn.includes(w))) { if (!map[f]) map[f] = h; break; }
    }
  }
  return map;
}

function _cadBuildProducts() {
  const all = _cad.rawRows.flatMap(row => {
    const p = {};
    for (const [mxField, supCol] of Object.entries(_cad.mapping)) {
      const idx = _cad.headers.indexOf(supCol);
      if (idx >= 0) p[mxField] = String(row[idx] ?? '').trim();
    }
    if (!p.referencia && !p.nome) return [];
    const txt   = (p.referencia || '') + ' ' + (p.nome || '');
    const rawSetor = (p.desc_setor || '').trim();
    const setor = (() => {
      if (rawSetor) {
        const n = rawSetor.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
        if (/camiseta|t-shirt|tshirt/.test(n)) return 'TS Basica';
        return rawSetor;
      }
      return _cadSuggestSetor([txt]);
    })();
    const custo = p.preco_custo || '';

    // Se a coluna foi mapeada diretamente, usa o valor bruto (01K, Y28, 7.0, etc.)
    // sem filtrar pela lista interna de cores/tamanhos conhecidos.
    // O filtro é só para extração de texto livre onde o valor pode conter ruído.
    // "/" não é separador: S/M é um tamanho único, não dois. Usa só ,;|+ e espaço.
    // Protege tamanhos fracionários tipo "7 1/4", "6 7/8" antes de separar por espaço
    const splitRaw = v => {
      const s = v.replace(/(\d)\s+(\d\/\d+)/g, '$1\x00$2');
      return s.split(/[,;\s|+]+/).map(t => t.replace(/\x00/g, ' ').trim()).filter(Boolean);
    };
    const hasMappedCor = !!(p.desc_cor      && _cad.mapping.desc_cor);
    const hasMappedTam = !!(p.desc_tamanho  && _cad.mapping.desc_tamanho);

    const cors = hasMappedCor  ? splitRaw(p.desc_cor)
               : _cadSplitCors(p.desc_cor  || '').length ? _cadSplitCors(p.desc_cor)
               : _cadExtractAllCors(txt).length           ? _cadExtractAllCors(txt)
               : [''];
    const tams = hasMappedTam  ? splitRaw(p.desc_tamanho).map(_cadCleanTamanho)
               : _cadSplitTams(p.desc_tamanho || '').length ? _cadSplitTams(p.desc_tamanho)
               : _cadExtractTam(txt)                         ? [_cadExtractTam(txt)]
               : ['Único'];

    // Produto cartesiano: uma linha por combinação cor × tamanho
    const rows = [];
    for (const cor of cors) {
      for (const tam of tams) {
        const precoAuto = (p.preco_venda && _cad.priceMode === 'auto') ? p.preco_venda : _cadCalcPreco(custo);
        rows.push({
          ...p, desc_cor: cor, desc_tamanho: tam, desc_setor: setor,
          _ref_final:  _cadApplyTemplate(_cad.modeloRef,  { ...p, desc_cor: cor, desc_tamanho: tam }),
          _desc_final: _cadApplyTemplate(_cad.modeloDesc, { ...p, desc_cor: cor, desc_tamanho: tam }),
          _custo: custo, _preco: precoAuto, _ncm: p._ncm || _cadSuggestNcm(setor, [txt]),
          linha: 'Unisex',
        });
      }
    }
    return rows;
  });
  // Remove duplicatas com mesma referência + cor + tamanho
  const seen = new Set();
  return all.filter(p => {
    const key = `${(p._ref_final||p.referencia||'').toUpperCase()}|${(p.desc_cor||'').toUpperCase()}|${(p.desc_tamanho||'').toUpperCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function renderCadastroProdView() {
  _gestaoShowBack(true);
  _gestaoSetTitle(
    `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>`,
    'Cadastro de Produto'
  );
  _cadLoadMxOpts(); // carrega setores/cores do Microvix em background
  const body = document.getElementById('transBody');
  _cadRenderUpload(body);
}

function _cadRenderUpload(body) {
  const fname = _cad.file ? _escHtml(_cad.file.name) : 'Escolher .xls / .xlsx / .pdf';
  body.innerHTML = `
    <div class="cad-panel">
      <div class="cad-top-row">
        <div class="cad-field-group">
          <label class="cad-field-label">Arquivo do pedido do fornecedor (.xls, .xlsx, .pdf)</label>
          <label class="trans-excel-upload-btn" style="min-width:280px">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
            <span id="cadFileName">${fname}</span>
            <input type="file" id="cadFileInput" accept=".xls,.xlsx,.pdf" style="display:none">
          </label>
        </div>
        <button class="trans-calc-btn" id="cadAnalyzeBtn" ${_cad.file ? '' : 'disabled'} style="align-self:flex-end">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
          Analisar arquivo
        </button>
        <button class="trans-calc-btn" id="cadAiSuggestBtn" ${_cad.file ? '' : 'disabled'} style="align-self:flex-end;background:var(--col-lez);border-color:var(--col-lez)">
          ✦ Sugerir com IA
        </button>
      </div>
      <div class="cad-hint" style="margin-top:.5rem;color:var(--muted)">Fornecedor, marca, coleção e formato de código de barras são informados diretamente na tela de importação do Microvix.</div>
      <div id="cadContent" style="margin-top:1.25rem"></div>
    </div>`;

  const fi = body.querySelector('#cadFileInput');
  fi.addEventListener('change', () => {
    _cad.file = fi.files[0] || null;
    body.querySelector('#cadFileName').textContent = _cad.file ? _cad.file.name : 'Escolher .xls / .xlsx / .pdf';
    body.querySelector('#cadAnalyzeBtn').disabled = !_cad.file;
    body.querySelector('#cadAiSuggestBtn').disabled = !_cad.file;
  });
  body.querySelector('#cadAnalyzeBtn').addEventListener('click', () => _cadParseFile(body));
  body.querySelector('#cadAiSuggestBtn').addEventListener('click', () => _cadAiSuggest(body));
}


async function _cadParseFile(body) {
  const content = body.querySelector('#cadContent');
  content.innerHTML = '<div class="trans-loading">Lendo arquivo…</div>';
  const file = _cad.file;
  const ext = (file.name.split('.').pop() || '').toLowerCase();
  try {
    if (ext === 'pdf') {
      const fd = new FormData(); fd.append('file', file);
      const d = await fetch('/api/cadastro-produto/parse-pdf', { method: 'POST', body: fd }).then(r => r.json());
      if (d.error) throw new Error(d.error);
      _cad.headers = ['nome']; // PDF é texto livre — mapeia direto para nome
      _cad.rawRows = (d.rows || []).map(r => [String(r[0] || '').trim()]).filter(r => r[0].length > 2);
    } else {
      if (!window.XLSX) throw new Error('Biblioteca Excel não carregada. Recarregue a página.');
      const buf = await file.arrayBuffer();
      const wb = window.XLSX.read(buf, { type: 'array' });
      const sh = wb.Sheets[wb.SheetNames[0]];
      const data = window.XLSX.utils.sheet_to_json(sh, { header: 1, defval: '' });
      if (data.length < 2) throw new Error('Planilha vazia ou sem dados');
      _cad.headers = data[0].map(h => String(h ?? '').trim());
      _cad.rawRows = data.slice(1).filter(r => r.some(c => c != null && c !== ''));
    }
    if (!_cad.rawRows.length) throw new Error('Nenhuma linha de dados encontrada');
    _cad._wizStep = 0;
    _cad.mapping  = null; // força auto-detect no wizard
    _cadRenderConfigAndMapping(content);
  } catch (e) {
    content.innerHTML = `<div class="trans-error">Erro ao ler arquivo: ${_escHtml(e.message)}</div>`;
  }
}

async function _cadAiSuggest(body) {
  const content = body.querySelector('#cadContent');
  const btn = body.querySelector('#cadAiSuggestBtn');
  const origText = btn.textContent;
  btn.disabled = true; btn.textContent = '✦ Analisando com IA…';
  content.innerHTML = '<div class="trans-loading">A IA está lendo o pedido e mapeando os produtos…</div>';
  try {
    // 1) Lê o arquivo localmente
    if (!window.XLSX) throw new Error('Biblioteca Excel não carregada. Recarregue a página.');
    const buf2 = await _cad.file.arrayBuffer();
    const wb = window.XLSX.read(buf2, { type: 'array' });
    const sh = wb.Sheets[wb.SheetNames[0]];
    const sheetData = window.XLSX.utils.sheet_to_json(sh, { header: 1, defval: '' });
    if (sheetData.length < 2) throw new Error('Planilha vazia ou sem dados');
    _cad.headers = sheetData[0].map(h => String(h ?? '').trim());
    _cad.rawRows = sheetData.slice(1).filter(r => r.some(c => c != null && c !== ''));
    if (!_cad.rawRows.length) throw new Error('Nenhuma linha de dados encontrada');

    // 2) Pede à IA apenas o mapeamento de colunas (chamada rápida, sem timeout)
    const fd = new FormData();
    fd.append('file', _cad.file);
    const httpRes = await fetch('/api/cadastro-produto/ai-suggest', { method: 'POST', body: fd });
    const resJson = await httpRes.json().catch(async () => {
      throw new Error(`Resposta inválida do servidor (${httpRes.status})`);
    });
    if (!httpRes.ok) throw new Error(resJson.error || httpRes.statusText);

    // 3) Aplica mapeamento e abre o wizard com colunas pré-selecionadas
    _cad.mapping = resJson.mapping || {};
    _cad._wizStep = 0;
    _cadRenderConfigAndMapping(content);
    content.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (e) {
    content.innerHTML = `<div class="trans-error">Erro: ${_escHtml(e.message)}</div>`;
  } finally {
    btn.disabled = false; btn.textContent = origText;
  }
}

function _cadRenderConfigAndMapping(content) {
  const autoMap = _cadAutoMatch(_cad.headers);
  const descIdx = _cad.headers.findIndex(h => {
    const n = h.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]/g,'');
    return ['descricao','nome','produto','item','desc'].some(k => n.includes(k));
  });
  const sampleTexts = _cad.rawRows.slice(0,40).map(r => String(r[descIdx>=0?descIdx:0]??'')).filter(Boolean);
  if (!_cad.ncm) _cad.ncm = _cadSuggestNcm(_cadSuggestSetor(sampleTexts), sampleTexts);

  // Wizard state — persiste entre re-renders
  if (!_cad._wizStep) _cad._wizStep = 0;

  // Inicializa mapeamento com auto-detect
  if (!_cad.mapping) {
    _cad.mapping = {};
    for (const f of CAMPOS_MX) { const a = autoMap[f.key]; if (a) _cad.mapping[f.key] = a; }
  }

  // Passos do wizard na ordem pedida
  const STEPS = [
    { key:'referencia',   label:'Referência',     icon:'🔖', desc:'Qual coluna contém o código de referência do produto?',          required:true,  hasTemplate:true,  templateKey:'modeloRef',  templateLabel:'Modelo de referência', templatePlaceholder:'{REF}' },
    { key:'nome',         label:'Descrição',       icon:'📝', desc:'Qual coluna contém o nome ou descrição do produto?',             required:true,  hasTemplate:true,  templateKey:'modeloDesc', templateLabel:'Modelo de descrição',  templatePlaceholder:'{NOME} {COR} {TAM}' },
    { key:'desc_cor',     label:'Cor',             icon:'🎨', desc:'Qual coluna contém a cor do produto?',                          required:false, hasTemplate:false },
    { key:'desc_tamanho', label:'Tamanho',         icon:'📐', desc:'Qual coluna contém o tamanho do produto?',                      required:false, hasTemplate:false },
    { key:'desc_setor',   label:'Setor',           icon:'🗂️', desc:'Qual coluna contém o setor / departamento do produto?',        required:false, hasTemplate:false },
    { key:'preco_custo',  label:'Custo c/ICMS',    icon:'💰', desc:'Qual coluna contém o custo do produto com ICMS?',               required:false, hasTemplate:false },
    { key:'preco_venda',  label:'Preço de Venda',  icon:'🏷️', desc:'Como calcular o preço de venda?',                              required:false, hasTemplate:false, isPriceStep:true },
    { key:'__preview',    label:'Prévia',           icon:'✅', desc:'Revise como ficará o cadastro e gere a tabela de produtos.',   required:false, isPreview:true },
  ];

  const tokBtns = (targetId, step) =>
    ['REF','NOME','COR','TAM'].map(t =>
      `<button class="cad-token" data-token="{${t}}" data-target="${targetId}">{${t}}</button>`).join('');

  function colSamples(colName) {
    if (!colName) return [];
    const idx = _cad.headers.indexOf(colName);
    if (idx < 0) return [];
    return [...new Set(_cad.rawRows.slice(0,80).map(r => String(r[idx]??'').trim()).filter(Boolean))].slice(0,6);
  }

  function buildStepHTML(stepIdx) {
    const step   = STEPS[stepIdx];
    const total  = STEPS.length;
    const pct    = Math.round((stepIdx / (total-1)) * 100);

    // ── Progress bar ──
    const dots = STEPS.map((s,i) => {
      const cls = i < stepIdx ? 'cad-wiz-dot done' : i === stepIdx ? 'cad-wiz-dot active' : 'cad-wiz-dot';
      return `<div class="${cls}" title="${s.label}"></div>`;
    }).join('');

    let body = '';

    if (step.isPreview) {
      // ── Final step: preview ──
      const map = _cad.mapping || {};
      const sampleP = {};
      for (const [f, col] of Object.entries(map)) {
        const ci = _cad.headers.indexOf(col);
        if (ci >= 0) sampleP[f] = String(_cad.rawRows[0]?.[ci]??'').trim();
      }
      const txt = (sampleP.referencia||'') + ' ' + (sampleP.nome||'');
      sampleP.desc_cor     = sampleP.desc_cor     || _cadExtractCor(txt);
      sampleP.desc_tamanho = sampleP.desc_tamanho || _cadExtractTam(txt);
      const refPrev  = _cadApplyTemplate(_cad.modeloRef,  sampleP) || '—';
      const descPrev = _cadApplyTemplate(_cad.modeloDesc, sampleP) || '—';
      const priceLabel = _cad.priceMode === 'markup' ? `Mark-up ${_cad.markup}%`
                       : _cad.priceMode === 'manual' ? `Manual R$ ${_cad.manualPrice}`
                       : 'Do pedido';

      body = `
        <div class="cad-wiz-preview-card">
          <div class="cad-wiz-preview-title">Como ficará o primeiro produto</div>
          <div class="cad-wiz-preview-grid">
            <div class="cad-wiz-prow"><span class="cad-wiz-plbl">Referência</span><span class="cad-wiz-pval" style="font-weight:700;color:var(--accent)">${_escHtml(refPrev)}</span></div>
            <div class="cad-wiz-prow"><span class="cad-wiz-plbl">Descrição</span><span class="cad-wiz-pval">${_escHtml(descPrev)}</span></div>
            <div class="cad-wiz-prow"><span class="cad-wiz-plbl">Cor</span><span class="cad-wiz-pval">${_escHtml(sampleP.desc_cor||'—')}</span></div>
            <div class="cad-wiz-prow"><span class="cad-wiz-plbl">Tamanho</span><span class="cad-wiz-pval">${_escHtml(sampleP.desc_tamanho||'—')}</span></div>
            <div class="cad-wiz-prow"><span class="cad-wiz-plbl">Setor</span><span class="cad-wiz-pval">${_escHtml(sampleP.desc_setor||_cadSuggestSetor([descPrev])||'—')}</span></div>
            <div class="cad-wiz-prow"><span class="cad-wiz-plbl">Custo c/ICMS</span><span class="cad-wiz-pval">${_escHtml(sampleP.preco_custo||'—')}</span></div>
            <div class="cad-wiz-prow"><span class="cad-wiz-plbl">Preço de Venda</span><span class="cad-wiz-pval">${_escHtml(priceLabel)}</span></div>
            <div class="cad-wiz-prow"><span class="cad-wiz-plbl">Linha</span><span class="cad-wiz-pval">Unisex</span></div>
            <div class="cad-wiz-prow"><span class="cad-wiz-plbl">NCM</span><span class="cad-wiz-pval"><input type="text" id="cadNcm" class="cad-input-sm" value="${_escHtml(_cad.ncm)}" placeholder="0000.00.00" style="width:110px"></span></div>
          </div>
          <div style="margin-top:1.25rem;font-size:.75rem;color:var(--muted)">${_cad.rawRows.length} linhas no arquivo · ${Object.keys(_cad.mapping||{}).length} campos mapeados</div>
        </div>`;
    } else if (step.isPriceStep) {
      // ── Preço de venda ──
      const priceColOpts = ['', ..._cad.headers].map(h =>
        `<option value="${_escHtml(h)}"${h===(_cad.mapping?.preco_venda||'')?' selected':''}>${h||'— selecionar coluna —'}</option>`).join('');
      const autoSamples = colSamples(_cad.mapping?.preco_venda || '');
      body = `
        <div class="cad-wiz-price-opts">
          <label class="cad-wiz-price-opt${_cad.priceMode==='markup'?' sel':''}">
            <input type="radio" name="wizPrice" value="markup"${_cad.priceMode==='markup'?' checked':''}> Mark-up
            <input type="number" id="cadMarkup" class="cad-input-sm" value="${_cad.markup}" min="0" max="9999" style="width:65px;margin-left:.5rem"> %
          </label>
          <label class="cad-wiz-price-opt${_cad.priceMode==='manual'?' sel':''}">
            <input type="radio" name="wizPrice" value="manual"${_cad.priceMode==='manual'?' checked':''}> Manual R$
            <input type="text" id="cadManualPrice" class="cad-input-sm" value="${_escHtml(_cad.manualPrice)}" placeholder="0,00" style="width:80px;margin-left:.5rem">
          </label>
          <label class="cad-wiz-price-opt${_cad.priceMode==='auto'?' sel':''}">
            <input type="radio" name="wizPrice" value="auto"${_cad.priceMode==='auto'?' checked':''}> Do pedido (coluna)
          </label>
        </div>
        <div id="wizPriceColWrap" style="margin-top:.85rem;${_cad.priceMode!=='auto'?'display:none':''}">
          <label class="cad-field-label" style="font-size:.78rem;margin-bottom:.35rem;display:block">Qual coluna contém o preço?</label>
          <select class="cad-input" id="wizPriceCol" style="width:100%">${priceColOpts}</select>
          <div class="cad-wiz-samples" id="wizPriceSamples">
            ${autoSamples.length ? autoSamples.map(s=>`<span class="cad-wiz-sample">${_escHtml(s)}</span>`).join('') : ''}
          </div>
        </div>`;
    } else {
      // ── Passo normal: seletor de coluna ──
      const current  = _cad.mapping?.[step.key] || '';
      const samples  = colSamples(current);
      const selOpts  = ['', ..._cad.headers].map(h =>
        `<option value="${_escHtml(h)}"${h===current?' selected':''}>${h||'— não usar —'}</option>`).join('');

      body = `
        <div class="cad-wiz-col-wrap">
          <label class="cad-field-label" style="font-size:.8rem;margin-bottom:.4rem;display:block">Coluna do arquivo</label>
          <select class="cad-input cad-wiz-colsel" style="width:100%;font-size:.9rem" data-key="${step.key}">${selOpts}</select>
          <div class="cad-wiz-samples" id="wizSamples">
            ${samples.length
              ? samples.map(s => `<span class="cad-wiz-sample">${_escHtml(s)}</span>`).join('')
              : '<span style="color:var(--muted);font-size:.75rem;font-style:italic">— sem exemplos —</span>'}
          </div>
        </div>`;

      if (step.hasTemplate) {
        const tval = step.templateKey === 'modeloRef' ? _cad.modeloRef : _cad.modeloDesc;
        const prevId = step.templateKey === 'modeloRef' ? 'cadRefPrev' : 'cadDescPrev';
        const sampleP = {};
        for (const [f, col] of Object.entries(_cad.mapping||{})) {
          const ci = _cad.headers.indexOf(col); if (ci>=0) sampleP[f]=String(_cad.rawRows[0]?.[ci]??'').trim();
        }
        const txt2 = (sampleP.referencia||'')+ ' '+(sampleP.nome||'');
        sampleP.desc_cor=sampleP.desc_cor||_cadExtractCor(txt2);
        sampleP.desc_tamanho=sampleP.desc_tamanho||_cadExtractTam(txt2);
        const prev = _cadApplyTemplate(tval, sampleP) || '(aguardando mapeamento)';
        body += `
          <div style="margin-top:1rem">
            <label class="cad-field-label" style="font-size:.8rem;margin-bottom:.4rem;display:block">${_escHtml(step.templateLabel)}</label>
            <div class="cad-tmpl-row">
              <input type="text" id="cadTmpl_${step.templateKey}" class="cad-input" value="${_escHtml(tval)}" placeholder="${_escHtml(step.templatePlaceholder)}" style="flex:1">
              <div class="cad-tokens">${tokBtns('cadTmpl_'+step.templateKey, step)}</div>
            </div>
            <div class="cad-prev-line" style="margin-top:.35rem">Prévia: <span id="${prevId}" class="cad-prev-val">${_escHtml(prev)}</span></div>
          </div>`;
      }
    }

    const isLast  = stepIdx === total - 1;
    const isFirst = stepIdx === 0;

    return `
      <div class="cad-wizard" id="cadWizard">
        <div class="cad-wiz-header">
          <div class="cad-wiz-dots">${dots}</div>
          <div class="cad-wiz-step-info">${stepIdx+1} / ${total}</div>
        </div>
        <div class="cad-wiz-body">
          <div class="cad-wiz-icon">${step.icon}</div>
          <div class="cad-wiz-field-name">${_escHtml(step.label)}${step.required?'<span class="cad-required"> *</span>':''}</div>
          <div class="cad-wiz-field-desc">${_escHtml(step.desc)}</div>
          ${body}
        </div>
        <div class="cad-wiz-footer">
          <button class="cad-wiz-btn cad-wiz-back" id="wizBack" ${isFirst?'style="visibility:hidden"':''}>← Voltar</button>
          ${isLast
            ? `<button class="trans-calc-btn" id="cadGenerateBtn">
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>
                Gerar tabela de produtos
               </button>`
            : `<button class="cad-wiz-btn cad-wiz-next" id="wizNext">Próximo →</button>`}
        </div>
      </div>
      <div id="cadProdSection" style="margin-top:1.5rem;display:none"></div>`;
  }

  function renderStep(stepIdx) {
    _cad._wizStep = stepIdx;
    content.innerHTML = buildStepHTML(stepIdx);
    const step = STEPS[stepIdx];

    // Seletor de coluna
    const colSel = content.querySelector('.cad-wiz-colsel');
    if (colSel) {
      colSel.addEventListener('change', () => {
        if (!_cad.mapping) _cad.mapping = {};
        _cad.mapping[step.key] = colSel.value;
        // Atualiza amostras
        const samplesEl = content.querySelector('#wizSamples');
        if (samplesEl) {
          const s = colSamples(colSel.value);
          samplesEl.innerHTML = s.length
            ? s.map(v => `<span class="cad-wiz-sample">${_escHtml(v)}</span>`).join('')
            : '<span style="color:var(--muted);font-size:.75rem;font-style:italic">— sem exemplos —</span>';
        }
        // Atualiza prévia de template se existir
        if (step.hasTemplate) _cadRefreshWizPrev(content, stepIdx, STEPS);
      });
    }

    // Tokens de template
    content.querySelectorAll('.cad-token').forEach(btn => {
      btn.addEventListener('click', () => {
        const inp = content.querySelector('#' + btn.dataset.target);
        if (!inp) return;
        const s = inp.selectionStart, e2 = inp.selectionEnd;
        inp.value = inp.value.slice(0,s) + btn.dataset.token + inp.value.slice(e2);
        inp.focus();
        _cadRefreshWizPrev(content, stepIdx, STEPS);
      });
    });

    // Input de template
    const tmplInp = content.querySelector(`#cadTmpl_${step.templateKey}`);
    if (tmplInp) {
      tmplInp.addEventListener('input', () => {
        _cad[step.templateKey] = tmplInp.value;
        _cadRefreshWizPrev(content, stepIdx, STEPS);
      });
    }

    // Preço
    content.querySelectorAll('[name="wizPrice"]').forEach(r => {
      r.addEventListener('change', () => {
        _cad.priceMode = r.value;
        content.querySelectorAll('.cad-wiz-price-opt').forEach(l => l.classList.toggle('sel', l.contains(r)));
        const colWrap = content.querySelector('#wizPriceColWrap');
        if (colWrap) colWrap.style.display = r.value === 'auto' ? '' : 'none';
      });
    });
    const mkpInp = content.querySelector('#cadMarkup');
    if (mkpInp) mkpInp.addEventListener('input', () => { _cad.markup = mkpInp.value; });
    const manInp = content.querySelector('#cadManualPrice');
    if (manInp) manInp.addEventListener('input', () => { _cad.manualPrice = manInp.value; });
    const priceColSel = content.querySelector('#wizPriceCol');
    if (priceColSel) {
      priceColSel.addEventListener('change', () => {
        if (!_cad.mapping) _cad.mapping = {};
        _cad.mapping.preco_venda = priceColSel.value;
        const samplesEl = content.querySelector('#wizPriceSamples');
        if (samplesEl) {
          const s = colSamples(priceColSel.value);
          samplesEl.innerHTML = s.map(v => `<span class="cad-wiz-sample">${_escHtml(v)}</span>`).join('');
        }
      });
    }

    // NCM (na prévia)
    const ncmInp = content.querySelector('#cadNcm');
    if (ncmInp) ncmInp.addEventListener('input', () => { _cad.ncm = ncmInp.value; });

    // Navegação
    content.querySelector('#wizBack')?.addEventListener('click', () => renderStep(stepIdx - 1));
    content.querySelector('#wizNext')?.addEventListener('click', () => {
      if (step.required && !_cad.mapping?.[step.key]) {
        toast(`Mapeie a coluna de ${step.label} antes de continuar`, true); return;
      }
      renderStep(stepIdx + 1);
    });

    // Gerar tabela
    content.querySelector('#cadGenerateBtn')?.addEventListener('click', () => {
      if (!_cad.mapping?.referencia && !_cad.mapping?.nome) { toast('Mapeie pelo menos Referência ou Nome', true); return; }
      _cad.products = _cadBuildProducts();
      if (!_cad.products.length) { toast('Nenhum produto encontrado com o mapeamento atual', true); return; }
      const sec = content.querySelector('#cadProdSection');
      _cadRenderProdSection(sec);
      sec.style.display = '';
      sec.scrollIntoView({ behavior:'smooth', block:'start' });
    });
  }

  renderStep(_cad._wizStep);
}

function _cadRefreshWizPrev(content, stepIdx, STEPS) {
  const step = STEPS[stepIdx];
  if (!step?.hasTemplate) return;
  const sampleP = {};
  for (const [f, col] of Object.entries(_cad.mapping||{})) {
    const ci = _cad.headers.indexOf(col); if (ci>=0) sampleP[f]=String(_cad.rawRows[0]?.[ci]??'').trim();
  }
  const txt = (sampleP.referencia||'')+ ' '+(sampleP.nome||'');
  sampleP.desc_cor=sampleP.desc_cor||_cadExtractCor(txt);
  sampleP.desc_tamanho=sampleP.desc_tamanho||_cadExtractTam(txt);
  const tmplInp = content.querySelector(`#cadTmpl_${step.templateKey}`);
  if (tmplInp) _cad[step.templateKey] = tmplInp.value;
  const val   = _cad[step.templateKey] || '';
  const prevId = step.templateKey === 'modeloRef' ? 'cadRefPrev' : 'cadDescPrev';
  const el = content.querySelector('#' + prevId);
  if (el) el.textContent = _cadApplyTemplate(val, sampleP) || '(aguardando mapeamento)';
}

function _cadRefreshPrev(content) {
  const map = {};
  content.querySelectorAll('.cad-map-select').forEach(sel => { if (sel.value) map[sel.dataset.mx] = sel.value; });
  const p = {};
  for (const [f, col] of Object.entries(map)) {
    const idx = _cad.headers.indexOf(col);
    if (idx >= 0) p[f] = String(_cad.rawRows[0]?.[idx] ?? '').trim();
  }
  const txt = (p.referencia||'') + ' ' + (p.nome||'');
  p.desc_cor = p.desc_cor || _cadExtractCor(txt);
  p.desc_tamanho = p.desc_tamanho || _cadExtractTam(txt);
  const mr = content.querySelector('#cadModeloRef')?.value  || _cad.modeloRef;
  const md = content.querySelector('#cadModeloDesc')?.value || _cad.modeloDesc;
  const rp = content.querySelector('#cadRefPrev');
  const dp = content.querySelector('#cadDescPrev');
  if (rp) rp.textContent = _cadApplyTemplate(mr, p) || '(aguardando mapeamento)';
  if (dp) dp.textContent = _cadApplyTemplate(md, p) || '(aguardando mapeamento)';
}

function _cadMkSetorSel(val, i) {
  // Usa setores do Microvix se já carregados, senão cai na lista interna
  const baseOpts = _cad.mxSetores.length ? _cad.mxSetores : SETOR_OPTS;
  const extraOpts = val && !baseOpts.includes(val) ? [val] : [];
  const opts = ['', ...baseOpts, ...extraOpts].map(s =>
    `<option value="${s}"${val === s ? ' selected' : ''}>${s || '— setor —'}</option>`).join('');
  return `<select class="cad-ci cad-ci-sel" data-f="desc_setor" data-i="${i}">${opts}</select>`;
}
function _cadMkLinhaSel(val, i) {
  const opts = ['', ...LINHA_OPTS].map(l =>
    `<option value="${l}"${(val||'') === l ? ' selected' : ''}>${l || '— linha —'}</option>`).join('');
  return `<select class="cad-ci cad-ci-sel" data-f="linha" data-i="${i}">${opts}</select>`;
}
function _cadMkNcmSel(val, i) {
  const known = NCM_OPTS.find(n => n.v === val);
  const extra = val && !known ? `<option value="${_escHtml(val)}" selected>${_escHtml(val)}</option>` : '';
  const opts = NCM_OPTS.map(n =>
    `<option value="${n.v}"${val === n.v ? ' selected' : ''}>${n.v} — ${n.l}</option>`).join('');
  return `<select class="cad-ci cad-ci-sel" data-f="_ncm" data-i="${i}" style="min-width:200px">
    <option value="">— NCM —</option>${extra}${opts}</select>`;
}

// Ícone de status por coluna: ✓ verde = ok, ⚠ amarelo = atenção, vazio = sem dado
function _cadFieldIcon(suggested, original) {
  if (!suggested && !original) return '';
  if (!suggested) return '';
  const s = (suggested||'').toString().trim().toUpperCase();
  const o = (original||'').toString().trim().toUpperCase();
  if (!o || s === o) return '<span class="cad-col-ok">✓</span>';
  return '<span class="cad-col-warn">⚠</span>';
}

// Célula de campo sugerível: valor editável + hint do original abaixo
function _cadSugCell(inputHtml, origVal, suggested) {
  const icon   = _cadFieldIcon(suggested, origVal);
  const hint   = origVal && suggested && (origVal.trim().toUpperCase() !== (suggested||'').trim().toUpperCase())
    ? `<div class="cad-orig-hint">do pedido: ${_escHtml(origVal)}</div>` : '';
  return `<div class="cad-sug-wrap">${icon}${inputHtml}${hint}</div>`;
}

function _cadRenderProdSection(sec) {
  const prods = _cad.products;
  // Ativa tela cheia
  document.getElementById('transBody')?.classList.add('cad-fullscreen-body');
  document.getElementById('transOverlay')?.classList.add('cad-overlay-fullscreen');

  sec.innerHTML = `
    <div class="cad-section-header" style="margin-bottom:.75rem">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/></svg>
      Produtos extraídos
      <span class="cad-section-sub">${prods.length} itens · edite os campos antes de exportar</span>
    </div>
    <div style="overflow-x:auto">
      <table class="trans-table cad-prod-table">
        <thead><tr>
          <th class="trans-th" style="width:24px">#</th>
          <th class="trans-th" style="width:70px">Status</th>
          <th class="trans-th">Referência</th>
          <th class="trans-th" style="min-width:180px">Descrição</th>
          <th class="trans-th" style="min-width:130px">Setor</th>
          <th class="trans-th" style="min-width:100px">Cor</th>
          <th class="trans-th" style="width:80px">Tam.</th>
          <th class="trans-th" style="width:90px">Custo</th>
          <th class="trans-th" style="width:90px">Preço</th>
          <th class="trans-th" style="min-width:190px">NCM</th>
          <th class="trans-th" style="width:20px"></th>
        </tr></thead>
        <tbody>
          ${prods.map((p, i) => {
            const isNew = !p._microvixExists;
            return `<tr data-idx="${i}" class="${isNew ? 'cad-row-new' : 'cad-row-exists'}">
              <td class="trans-td cad-td-num">${i+1}</td>
              <td class="trans-td"><span class="cad-badge cad-badge-new">NOVO</span></td>
              <td class="trans-td">${_cadSugCell(
                `<input class="cad-ci" data-f="_ref_final" data-i="${i}" value="${_escHtml(p._ref_final)}">`,
                p._origRef || '', p._ref_final)}</td>
              <td class="trans-td"><input class="cad-ci" data-f="_desc_final" data-i="${i}" value="${_escHtml(p._desc_final)}"></td>
              <td class="trans-td">${_cadSugCell(_cadMkSetorSel(p.desc_setor, i), p._origSetor || '', p.desc_setor)}</td>
              <td class="trans-td">${_cadSugCell(
                `<input class="cad-ci cad-ci-sm" data-f="desc_cor" data-i="${i}" value="${_escHtml(p.desc_cor)}" style="width:90px">`,
                p._origCor || '', p.desc_cor)}</td>
              <td class="trans-td">${_cadSugCell(
                `<input class="cad-ci cad-ci-sm" data-f="desc_tamanho" data-i="${i}" value="${_escHtml(p.desc_tamanho)}" style="width:55px">`,
                p._origTam || '', p.desc_tamanho)}</td>
              <td class="trans-td"><input class="cad-ci cad-ci-sm" data-f="_custo" data-i="${i}" value="${_escHtml(p._custo)}" style="width:75px"></td>
              <td class="trans-td"><input class="cad-ci cad-ci-sm" data-f="_preco" data-i="${i}" value="${_escHtml(p._preco)}" style="width:75px"></td>
              <td class="trans-td">${_cadMkNcmSel(p._ncm, i)}</td>
              <td class="trans-td"><button class="cad-del-btn" data-i="${i}" title="Remover">×</button></td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
    <div class="cad-prod-actions">
      <span class="cad-hint-sm">${prods.length} produtos · <span class="cad-count-new">0 novos</span> · <span class="cad-count-exists">0 já cadastrados</span></span>
      <button class="trans-calc-btn" id="cadCheckBtn">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        Verificar no Microvix
      </button>
      <button class="trans-calc-btn" id="cadAiMatchBtn" style="background:var(--col-lez);border-color:var(--col-lez)">
        ✦ Sugerir Match com IA
      </button>
    </div>`;

  sec.querySelectorAll('.cad-ci').forEach(inp => {
    inp.addEventListener('change', () => { if (_cad.products[+inp.dataset.i]) _cad.products[+inp.dataset.i][inp.dataset.f] = inp.value; });
  });
  sec.querySelectorAll('select.cad-ci-sel').forEach(sel => {
    sel.addEventListener('change', () => { if (_cad.products[+sel.dataset.i]) _cad.products[+sel.dataset.i][sel.dataset.f] = sel.value; });
  });
  sec.querySelectorAll('.cad-del-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.getElementById('transBody')?.classList.remove('cad-fullscreen-body');
      _cad.products.splice(+btn.dataset.i, 1);
      _cadRenderProdSection(sec);
    });
  });
  sec.querySelector('#cadCheckBtn').addEventListener('click', () => _cadCheckAndExport(sec));
  sec.querySelector('#cadAiMatchBtn').addEventListener('click', () => _cadAiMatch(sec));
}

async function _cadCheckAndExport(sec) {
  const btn = sec.querySelector('#cadCheckBtn');
  btn.disabled = true; btn.textContent = 'Verificando no Microvix…';
  sec.querySelectorAll('.cad-ci').forEach(inp => { if (_cad.products[+inp.dataset.i]) _cad.products[+inp.dataset.i][inp.dataset.f] = inp.value; });
  try {
    const rows = _cad.products.map(p => ({
      referencia:   p._ref_final  || p.referencia || '',
      nome:         p._desc_final || p.nome       || '',
      cod_barra:    p.cod_barra   || '',
      desc_setor:   p.desc_setor  || '',
      desc_cor:     p.desc_cor    || '',
      desc_tamanho: p.desc_tamanho || '',
      preco_custo:  p._custo      || '',
      preco_venda:  p._preco      || '',
      ncm:          p._ncm        || _cad.ncm,
      markup:       _cad.priceMode === 'markup' ? String(_cad.markup) : '',
    }));
    const _checkRes = await apiFetch('POST', '/api/cadastro-produto/check', { rows });
    const result = _checkRes.result;
    _cad.checkResult = result;
    if (_checkRes._catalogNotReady) {
      toast('Catálogo Microvix ainda carregando — todos marcados como NOVO. Aguarde 1 min e verifique novamente.', true);
    }

    sec.querySelectorAll('tbody tr').forEach((tr, i) => {
      const res       = result[i] || {};
      const st        = res._status || 'new';
      const isNew     = st === 'new';
      const hasColors = Array.isArray(res._corsDisponiveis) && res._corsDisponiveis.length > 0;
      const corMatch  = res._corMatch || '';

      // Referência não existe → NOVO (sem dropdown)
      // Referência existe + cor match → ✓ dimmed (com dropdown pré-selecionado)
      // Referência existe + sem match → ? (com dropdown vazio, usuário escolhe)
      tr.style.opacity = (!isNew && corMatch) ? '.45' : '1';

      // td[0]=# td[1]=status td[2]=ref td[3]=desc td[4]=setor td[5]=cor td[6]=tam td[7]=custo td[8]=preco td[9]=ncm td[10]=×
      const tds      = tr.querySelectorAll('td');
      const label    = isNew ? 'NOVO' : (corMatch ? '✓' : '?');
      const badgeCls = isNew ? 'cad-badge-new' : (corMatch ? 'cad-badge-existing' : 'cad-badge-warn');
      if (tds[1]) tds[1].innerHTML = `<span class="cad-badge ${badgeCls}">${label}</span>`;

      // Código combinado (ex: "VN00066XY28CASA"): atualiza ref e cor na tabela
      if (res._parsedRef && _cad.products[i]) {
        _cad.products[i]._ref_final = res._parsedRef;
        _cad.products[i].desc_cor   = res._parsedCor || '';
        if (tds[2]) { const inp = tds[2].querySelector('input'); if (inp) inp.value = res._parsedRef; }
      }

      if (!isNew && hasColors) {
        if (tds[5]) {
          const origCor = res._parsedRef ? `${res._parsedRef}+${res._parsedCor||''}` : (_cad.products[i]?.desc_cor || '');
          tds[5].innerHTML = _cadSugCell(
            `<select class="cad-sku-sel" data-i="${i}" data-field="desc_cor">
               <option value="">— cor —</option>
               ${res._corsDisponiveis.map(c => `<option value="${_escHtml(c)}"${c===corMatch?' selected':''}>${_escHtml(c)}</option>`).join('')}
             </select>`,
            origCor, corMatch);
        }
      }

      // Mostra o valor da planilha abaixo de cada coluna respectiva para facilitar match
      const p = _cad.products[i];
      if (p) {
        const addHint = (td, val) => {
          if (!td || !val) return;
          td.querySelector('.cad-planilha-hint')?.remove();
          const hint = document.createElement('div');
          hint.className = 'cad-planilha-hint';
          hint.style.cssText = 'font-size:10px;color:var(--muted);margin-top:3px;opacity:.75;white-space:nowrap';
          hint.textContent = val;
          td.appendChild(hint);
        };
        addHint(tds[4], p.desc_setor   || '');
        addHint(tds[5], p.desc_cor     || '');
        addHint(tds[6], p.desc_tamanho || '');
      }
    });

    sec.querySelectorAll('.cad-sku-sel').forEach(sel => {
      sel.addEventListener('change', () => {
        const i   = +sel.dataset.i;
        const val = sel.value;
        if (_cad.products[i]) _cad.products[i][sel.dataset.field] = val;
        const newSt = val ? 'existing' : 'new';
        if (_cad.checkResult[i]) _cad.checkResult[i]._status = newSt;
        const tr = sec.querySelector(`tr[data-idx="${i}"]`);
        if (tr) {
          tr.style.opacity = newSt === 'existing' ? '.45' : '1';
          const tds2 = tr.querySelectorAll('td');
          if (tds2[1]) tds2[1].innerHTML = `<span class="cad-badge cad-badge-${newSt}">${newSt === 'new' ? 'NOVO' : '✓'}</span>`;
        }
        _cadUpdateExportActions(sec);
      });
    });

    _cadUpdateExportActions(sec);
  } catch (e) {
    toast('Erro: ' + e.message, true);
    btn.disabled = false;
    btn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg> Verificar no Microvix`;
  }
}

async function _cadAiMatch(sec) {
  const btn = sec.querySelector('#cadAiMatchBtn');
  btn.disabled = true;
  btn.textContent = '✦ Consultando IA…';

  sec.querySelectorAll('.cad-ci').forEach(inp => {
    if (_cad.products[+inp.dataset.i]) _cad.products[+inp.dataset.i][inp.dataset.f] = inp.value;
  });

  const refs = _cad.products.map(p => ({
    ref:  p._ref_final  || p.referencia || '',
    desc: p._desc_final || p.nome       || '',
  }));

  try {
    const res = await apiFetch('POST', '/api/cadastro-produto/ai-match', { refs });
    const matches = res.matches || [];
    let matchCount = 0;

    matches.forEach((m, i) => {
      const p  = _cad.products[i];
      const tr = sec.querySelector(`tr[data-idx="${i}"]`);
      if (!p || !tr) return;
      const tds = tr.querySelectorAll('td');

      if (!m?.suggestedRef) return;

      const origRef   = refs[i]?.ref || '';
      const sameRef   = origRef.trim().toUpperCase() === m.suggestedRef.trim().toUpperCase();
      matchCount++;

      // ── Guarda originais (para o hint "do pedido") ──
      if (!p._origRef)   p._origRef   = origRef;
      if (!p._origSetor) p._origSetor = p.desc_setor || '';
      if (!p._origCor)   p._origCor   = p.desc_cor   || '';
      if (!p._origTam)   p._origTam   = p.desc_tamanho || '';

      // ── Status ──
      p._microvixExists = true;
      tr.classList.remove('cad-row-new');
      tr.classList.add('cad-row-exists');
      if (tds[1]) tds[1].innerHTML = `<span class="cad-badge cad-badge-existing" style="opacity:${sameRef?'.6':'1'}">✓</span>`;

      // ── Referência ──
      p._ref_final = m.suggestedRef;
      if (tds[2]) tds[2].innerHTML = _cadSugCell(
        `<input class="cad-ci" data-f="_ref_final" data-i="${i}" value="${_escHtml(m.suggestedRef)}">`,
        sameRef ? '' : origRef, m.suggestedRef);

      // ── Setor do catálogo ──
      const setor = m.catalogSetor || p.desc_setor || '';
      p.desc_setor = setor;
      if (tds[4]) {
        tds[4].innerHTML = _cadSugCell(_cadMkSetorSel(setor, i), p._origSetor, setor);
        tds[4].querySelector('select')?.addEventListener('change', e => { p.desc_setor = e.target.value; });
      }

      // ── Cor do catálogo ──
      const catalogCores = (Array.isArray(m.catalogCores) ? m.catalogCores : []).filter(Boolean);
      const origCor = (p._origCor || '').trim();
      const corMatch = catalogCores.find(c => c.toUpperCase() === origCor.toUpperCase())
                    || catalogCores[0]
                    || origCor
                    || '';
      if (corMatch) p.desc_cor = corMatch;
      if (tds[5]) {
        const corInput = catalogCores.length
          ? `<select class="cad-ci cad-ci-sel" data-f="desc_cor" data-i="${i}">
               <option value="">— cor —</option>
               ${catalogCores.map(c => `<option value="${_escHtml(c)}"${c.toUpperCase()===corMatch.toUpperCase()?' selected':''}>${_escHtml(c)}</option>`).join('')}
             </select>`
          : `<input class="cad-ci cad-ci-sm" data-f="desc_cor" data-i="${i}" value="${_escHtml(corMatch)}" style="width:90px">`;
        const sameCorOrig = !origCor || corMatch.toUpperCase() === origCor.toUpperCase();
        tds[5].innerHTML = _cadSugCell(corInput, sameCorOrig ? '' : origCor, corMatch);
        tds[5].querySelector('select,input')?.addEventListener('change', e => { p.desc_cor = e.target.value; });
      }

      // ── NCM do catálogo ──
      if (m.catalogNcm) {
        p._ncm = m.catalogNcm;
        if (tds[9]) tds[9].innerHTML = _cadMkNcmSel(m.catalogNcm, i);
      }

      // ── Re-bind inputs novos ──
      tds[2]?.querySelector('input')?.addEventListener('change', e => { p._ref_final = e.target.value; });

      // ── Destaque amarelo se houver algum campo com ⚠ ──
      tr.classList.toggle('cad-row-warn', !!tr.querySelector('.cad-col-warn'));
    });

    // ── Limpa tamanho formato "QTD/TAM" em todos os produtos ──
    _cad.products.forEach((p, i) => {
      const cleaned = _cadCleanTamanho(p.desc_tamanho || '');
      if (cleaned !== p.desc_tamanho) {
        p.desc_tamanho = cleaned;
        const tr = sec.querySelector(`tr[data-idx="${i}"]`);
        if (tr) {
          const inp = tr.querySelectorAll('td')[6]?.querySelector('input');
          if (inp) inp.value = cleaned;
        }
      }
    });

    // Atualiza contadores
    const newC  = _cad.products.filter(p => !p._microvixExists).length;
    const exiC  = _cad.products.filter(p =>  p._microvixExists).length;
    const cntEl = sec.querySelector('.cad-count-new');  if (cntEl) cntEl.textContent = `${newC} novos`;
    const cntEx = sec.querySelector('.cad-count-exists'); if (cntEx) cntEx.textContent = `${exiC} já cadastrados`;

    toast(`IA concluída — ${matchCount} matches encontrados de ${matches.length} produtos`);
    _cadUpdateExportActionsAfterAi(sec);
  } catch (e) {
    toast('Erro IA: ' + e.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = '✦ Sugerir Match com IA';
  }
}

function _cadUpdateExportActionsAfterAi(sec) {
  const newProds      = _cad.products.filter(p => !p._microvixExists);
  const existingProds = _cad.products.filter(p =>  p._microvixExists);
  const newCount      = newProds.length;
  const existingCount = existingProds.length;

  const exportRows = newProds.map(p => ({
    referencia:   p._ref_final  || p.referencia || '',
    nome:         p._desc_final || p.nome       || '',
    cod_barra:    p.cod_barra   || '',
    desc_marca:   p.desc_marca  || '',
    desc_setor:   p.desc_setor  || '',
    linha:        p.linha       || '',
    desc_cor:     p.desc_cor    || '',
    desc_tamanho: p.desc_tamanho || '',
    preco_custo:  p._custo      || '',
    preco_venda:  p._preco      || '',
    ncm:          p._ncm        || '',
    markup:       _cad.priceMode === 'markup' ? String(_cad.markup) : '',
  }));

  const actEl = sec.querySelector('.cad-prod-actions');
  actEl.innerHTML = `
    <div class="cad-summary-row" style="margin:0;flex:1">
      <div class="cad-summary-card cad-summary-new" style="padding:.4rem .8rem;min-width:70px">
        <span class="cad-summary-num">${newCount}</span><span class="cad-summary-lbl">novos</span>
      </div>
      <div class="cad-summary-card cad-summary-exists" style="padding:.4rem .8rem;min-width:70px">
        <span class="cad-summary-num">${existingCount}</span><span class="cad-summary-lbl">já no Microvix</span>
      </div>
    </div>
    <div style="display:flex;gap:.4rem;align-items:center">
      <button class="trans-calc-btn" id="cadRecheckBtn" style="background:transparent;border:1px solid rgba(88,166,255,.3);color:var(--muted);padding:.28rem .6rem">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
      </button>
      <button class="trans-calc-btn" id="cadAiMatchBtn" style="background:var(--col-lez);border-color:var(--col-lez)">✦ Sugerir Match com IA</button>
      ${newCount > 0
        ? `<button class="trans-calc-btn" id="cadExportBtn">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 16 12 21 17 16"/><line x1="12" y1="3" x2="12" y2="21"/></svg>
            Baixar cadastro Microvix (${newCount} produtos)
          </button>`
        : `<span style="color:var(--up);font-size:.8rem">✓ Todos já estão no Microvix</span>`}
    </div>`;

  const eb = actEl.querySelector('#cadExportBtn');
  if (eb) eb.addEventListener('click', () => _cadExport(eb, exportRows));
  const rb = actEl.querySelector('#cadRecheckBtn');
  if (rb) rb.addEventListener('click', () => _cadCheckAndExport(sec));
  const ab = actEl.querySelector('#cadAiMatchBtn');
  if (ab) ab.addEventListener('click', () => _cadAiMatch(sec));
}

function _cadUpdateExportActions(sec) {
  const cr            = _cad.checkResult;
  const newCount      = cr.filter(r => r?._status === 'new').length;
  const existingCount = cr.filter(r => r?._status === 'existing').length;
  const pendingCount  = cr.filter(r => r?._status === 'needs_cor' || r?._status === 'needs_tam').length;

  // Exporta: novos + needs_cor sem cor selecionada (usa cor da planilha)
  const exportRows = _cad.products
    .filter((_, i) => cr[i]?._status === 'new' || cr[i]?._status === 'needs_cor')
    .map(p => ({
      referencia:   p._ref_final  || p.referencia || '',
      nome:         p._desc_final || p.nome       || '',
      cod_barra:    p.cod_barra   || '',
      desc_marca:   p.desc_marca  || '',
      desc_setor:   p.desc_setor  || '',
      linha:        p.linha       || '',
      desc_cor:     p.desc_cor    || '',
      desc_tamanho: p.desc_tamanho || '',
      preco_custo:  p._custo      || '',
      preco_venda:  p._preco      || '',
      ncm:          p._ncm        || '',
      markup:       _cad.priceMode === 'markup' ? String(_cad.markup) : '',
    }));

  const actEl = sec.querySelector('.cad-prod-actions');
  actEl.innerHTML = `
    <div class="cad-summary-row" style="margin:0;flex:1">
      <div class="cad-summary-card cad-summary-new" style="padding:.4rem .8rem;min-width:70px">
        <span class="cad-summary-num">${newCount}</span><span class="cad-summary-lbl">novos</span>
      </div>
      <div class="cad-summary-card cad-summary-exists" style="padding:.4rem .8rem;min-width:70px">
        <span class="cad-summary-num">${existingCount}</span><span class="cad-summary-lbl">já no Microvix</span>
      </div>
      ${pendingCount > 0 ? `<div class="cad-summary-card cad-summary-warn" style="padding:.4rem .8rem;min-width:70px">
        <span class="cad-summary-num">${pendingCount}</span><span class="cad-summary-lbl">cor da planilha</span>
      </div>` : ''}
    </div>
    <div style="display:flex;gap:.4rem;align-items:center">
      <button class="trans-calc-btn" id="cadRecheckBtn" style="background:transparent;border:1px solid rgba(88,166,255,.3);color:var(--muted);padding:.28rem .6rem">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
      </button>
      <button class="trans-calc-btn" id="cadAiMatchBtn" style="background:var(--col-lez);border-color:var(--col-lez)">✦ Sugerir Match com IA</button>
      ${exportRows.length > 0
        ? `<button class="trans-calc-btn" id="cadExportBtn">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 16 12 21 17 16"/><line x1="12" y1="3" x2="12" y2="21"/></svg>
            Baixar cadastro Microvix (${exportRows.length} produtos)
          </button>`
        : `<span style="color:var(--up);font-size:.8rem">✓ Todos já estão no Microvix</span>`}
    </div>`;

  const eb = actEl.querySelector('#cadExportBtn');
  if (eb) eb.addEventListener('click', () => _cadExport(eb, exportRows));
  const rb = actEl.querySelector('#cadRecheckBtn');
  if (rb) rb.addEventListener('click', () => _cadCheckAndExport(sec));
  const ab = actEl.querySelector('#cadAiMatchBtn');
  if (ab) ab.addEventListener('click', () => _cadAiMatch(sec));
}

async function _cadExport(btn, rows) {
  btn.disabled = true; btn.textContent = 'Gerando…';
  try {
    const payload = rows;
    const res = await fetch('/api/cadastro-produto/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows: payload }),
    });
    if (!res.ok) throw new Error(await res.text());
    const blob = await res.blob();
    const date = new Date().toISOString().slice(0,10);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = `cadastro_microvix_${date}.xlsx`; a.click();
    URL.revokeObjectURL(a.href);
    toast(`Arquivo gerado com ${rows.length} produto(s)`);
  } catch (e) { toast('Erro: ' + e.message, true); }
  finally { btn.disabled = false; btn.textContent = `Baixar cadastro Microvix (${rows.length} produtos)`; }
}

// ── fim CADASTRO DE PRODUTO ───────────────────────────────────────────────


function renderTransTabContent(container) {
  if (_transTab === 'excel') {
    renderTransExcelTab(container);
    return;
  }
  // Modo automático: limpa filtros herdados do Excel
  _transCompraFrom = '';
  _transSetor = '';
  _transMarca = '';
  container.innerHTML = `
    <div class="trans-toolbar">
      <label class="trans-label">Período para giro:</label>
      <div class="trans-dias-group">
        ${[30,60,90].map(d => `<button class="trans-dias-btn${d===_transDias?' active':''}" data-dias="${d}">${d} dias</button>`).join('')}
      </div>
      <div class="trans-compra-filter">
        <label class="trans-label">Última entrada desde:</label>
        <input type="date" id="transCompraFrom" class="trans-date-input" value="${_transCompraFrom}">
      </div>
      <div class="trans-compra-filter">
        <label class="trans-label">Setor:</label>
        <select id="transSetorSel" class="trans-date-input" style="min-width:130px">
          <option value="">Todos</option>
        </select>
      </div>
      <div class="trans-compra-filter">
        <label class="trans-label">Marca:</label>
        <select id="transMarcaSel" class="trans-date-input" style="min-width:130px">
          <option value="">Todas</option>
        </select>
      </div>
      <button class="trans-calc-btn" id="transCalcBtn">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
        </svg>
        Calcular sugestões
      </button>
    </div>
    <div id="transResult" style="padding:.5rem 0"></div>`;

  // Carrega setores e marcas via saldo atual das lojas
  const setorSel = container.querySelector('#transSetorSel');
  const marcaSel = container.querySelector('#transMarcaSel');

  function _preencherFiltros(setores, marcas) {
    const curSetor = setorSel.value;
    const curMarca = marcaSel.value;
    setorSel.innerHTML = '<option value="">Todos</option>';
    marcaSel.innerHTML = '<option value="">Todas</option>';
    setores.forEach(s => {
      const opt = document.createElement('option');
      opt.value = s; opt.textContent = s;
      if (s === (curSetor || _transSetor)) opt.selected = true;
      setorSel.appendChild(opt);
    });
    marcas.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m; opt.textContent = m;
      if (m === (curMarca || _transMarca)) opt.selected = true;
      marcaSel.appendChild(opt);
    });
  }

  setorSel.insertAdjacentHTML('afterend', ''); // força reflow
  fetch('/api/transferencias/filtros')
    .then(r => r.json())
    .then(({ setores = [], marcas = [] }) => _preencherFiltros(setores, marcas))
    .catch(() => {});

  setorSel.addEventListener('change', () => { _transSetor = setorSel.value; });
  marcaSel.addEventListener('change', () => { _transMarca = marcaSel.value; });

  container.querySelectorAll('.trans-dias-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      _transDias = parseInt(btn.dataset.dias);
      container.querySelectorAll('.trans-dias-btn').forEach(b => b.classList.toggle('active', b === btn));
    });
  });

  container.querySelector('#transCompraFrom').addEventListener('change', e => {
    _transCompraFrom = e.target.value;
    const result = container.querySelector('#transResult');
    if (result.querySelector('#transDataTable')) applyTransCompraFilter(result);
  });

  container.querySelector('#transCalcBtn').addEventListener('click', () => loadTransSugestoes(container.querySelector('#transResult')));
}

function renderTransExcelTab(container) {
  container.innerHTML = `
    <div class="trans-toolbar">
      <label class="trans-label">Importar Excel (CompraVendasSaldoPorEmpresa):</label>
      <label class="trans-excel-upload-btn" id="transExcelLabel">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>
          <polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>
        </svg>
        <span id="transExcelFileName">Escolher arquivo .xls / .xlsx</span>
        <input type="file" id="transExcelInput" accept=".xls,.xlsx" style="display:none">
      </label>
      <label class="trans-compra-filter-label">
        <span>Última entrada a partir de:</span>
        <input type="text" id="transExcelCompraFrom" class="trans-compra-date-input" placeholder="DD/MM/AAAA" maxlength="10">
      </label>
      <button class="trans-calc-btn" id="transExcelCalcBtn" disabled>
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
        </svg>
        Calcular sugestões
      </button>
      <div class="trans-compra-filter" id="transExcelMarcaWrap" style="display:none">
        <label class="trans-label">Marca:</label>
        <select id="transExcelMarcaSel" class="trans-date-input" style="min-width:130px">
          <option value="">Todas</option>
        </select>
      </div>
    </div>
    <div id="transExcelResult" style="padding:.5rem 0"></div>`;

  const input     = container.querySelector('#transExcelInput');
  const nameEl    = container.querySelector('#transExcelFileName');
  const calcBtn   = container.querySelector('#transExcelCalcBtn');
  const dateInput = container.querySelector('#transExcelCompraFrom');
  const result    = container.querySelector('#transExcelResult');

  function dateInputToISO() {
    const [d, m, y] = (dateInput.value || '').split('/');
    if (!d || !m || !y || y.length < 4) return null;
    return `${y}-${m.padStart(2,'0')}-${d.padStart(2,'0')}`;
  }

  const updateCalcBtn = () => {
    calcBtn.disabled = !(input.files[0] && dateInputToISO());
  };

  input.addEventListener('change', () => {
    if (input.files[0]) nameEl.textContent = input.files[0].name;
    updateCalcBtn();
  });

  // Máscara DD/MM/AAAA
  dateInput.addEventListener('input', () => {
    let v = dateInput.value.replace(/\D/g, '').slice(0, 8);
    if (v.length > 4) v = v.slice(0,2) + '/' + v.slice(2,4) + '/' + v.slice(4);
    else if (v.length > 2) v = v.slice(0,2) + '/' + v.slice(2);
    dateInput.value = v;
    updateCalcBtn();
  });

  calcBtn.addEventListener('click', async () => {
    const compraMinDate = dateInput.value; // DD/MM/YYYY — mesmo formato da planilha
    if (!input.files[0] || !compraMinDate || compraMinDate.length < 10) return;
    calcBtn.disabled = true;
    try {
      // Passo 1: lê e parseia o Excel no browser (evita upload de arquivo grande)
      result.innerHTML = '<div class="trans-loading">Lendo arquivo…</div>';
      const buffer = await input.files[0].arrayBuffer();
      const XLSX_LOCAL = window.XLSX;
      if (!XLSX_LOCAL) throw new Error('Biblioteca de leitura de Excel não carregada. Recarregue a página.');

      // Detecta se é HTML disfarçado de XLS (padrão Microvix)
      const isHtmlXls = new Uint8Array(buffer.slice(0, 1))[0] === 0x3C; // '<'

      // Para HTML: usa DOMParser para extrair células como texto puro (sem conversão de datas)
      // Para XLSX binário: usa XLSX normalmente
      function readAsSheets(buf) {
        if (isHtmlXls) {
          const text = new TextDecoder('utf-8').decode(buf);
          const doc = new DOMParser().parseFromString(text, 'text/html');
          const sheetMap = {};
          doc.querySelectorAll('table').forEach((tbl, i) => {
            const name = tbl.getAttribute('name') || String(i);
            const rows = [];
            tbl.querySelectorAll('tr').forEach(tr => {
              const cells = [];
              tr.querySelectorAll('td,th').forEach(td => {
                const span = parseInt(td.getAttribute('colspan') || '1', 10) || 1;
                const text = td.textContent.trim();
                for (let s = 0; s < span; s++) cells.push(text);
              });
              rows.push(cells);
            });
            sheetMap[name] = rows;
          });
          return { names: Object.keys(sheetMap), sheets: sheetMap };
        } else {
          const wb2 = XLSX_LOCAL.read(buf, { type: 'array', cellDates: false, raw: false });
          const sheetMap = {};
          wb2.SheetNames.forEach(n => {
            sheetMap[n] = XLSX_LOCAL.utils.sheet_to_json(wb2.Sheets[n], { header: 1, raw: false, defval: '' });
          });
          return { names: wb2.SheetNames, sheets: sheetMap };
        }
      }

      const { names: sheetNames, sheets: sheetData } = readAsSheets(buffer);

      // Extrai período do Excel (Sheet1: "Período:" → "01/01/2025 à 31/05/2026")
      let periodDays = 365;
      try {
        const s1 = sheetData[sheetNames[0]];
        const periodRow = s1.find(r => Array.isArray(r) && String(r[0]||'').includes('ríodo'));
        const periodStr = String(periodRow?.[1] || '');
        const [startStr, endStr] = periodStr.split(' à ');
        if (startStr && endStr) {
          const [sd, sm, sy] = startStr.trim().split('/');
          const [ed, em, ey] = endStr.trim().split('/');
          const diff = new Date(+ey, +em-1, +ed) - new Date(+sy, +sm-1, +sd);
          if (diff > 0) periodDays = Math.round(diff / 86400000);
        }
      } catch {}

      function detectBoard(name) {
        const n = name.toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
        if (n.includes('CONTAGEM')) return 'contagem';
        if (n.includes('MINAS'))    return 'minas';
        if (n.includes('ESTAC'))    return 'estacao';
        if (n.includes('TOMMY'))    return 'tommy';
        if (n.includes('LEZ'))      return 'lez';
        if (n.includes('CONCEPT') || n.includes('DEL')) return 'delrey';
        return null;
      }

      // Localiza aba com header de colunas
      const normH = h => String(h||'').normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase().trim();
      let companies = [], headerSheetIdx = -1, headerColRowIdx = -1;
      let colCodigo = 0, colDescricao = 1, colRef = 2, colUltimaCompra = 8;
      for (let i = 0; i < sheetNames.length; i++) {
        const rows = sheetData[sheetNames[i]];
        const colRowIdx = rows.findIndex(r => Array.isArray(r) &&
          r.some(c => typeof c === 'string' && normH(c) === 'codigo'));
        if (colRowIdx === -1) continue;
        headerSheetIdx = i;
        headerColRowIdx = colRowIdx;
        const headerRow  = rows[colRowIdx];
        const companyRow = colRowIdx > 0 ? rows[colRowIdx - 1] : [];

        // Detecta índices de colunas fixas pelo header
        headerRow.forEach((h, idx) => {
          const n = normH(h);
          if (n === 'codigo') colCodigo = idx;
          else if (n.includes('descri')) colDescricao = idx;
          else if (n.includes('ref') && idx < 5) colRef = idx;
          else if (n.includes('compra') || n.includes('entrada') || n.includes('ult.') || n.includes('ultima')) colUltimaCompra = idx;
        });

        const startCol = headerRow.findIndex((h, idx) => idx >= 2 && typeof companyRow[idx] === 'string' && detectBoard(companyRow[idx]));
        for (let c = (startCol !== -1 ? startCol : 9); c < headerRow.length; c += 2) {
          const raw = String(companyRow[c] || '').trim();
          if (!raw) continue;
          const board = detectBoard(raw);
          if (board) companies.push({ board, vendaCol: c, saldoCol: c + 1 });
        }
        break;
      }
      if (!companies.length) throw new Error('Formato não reconhecido — não encontrei colunas de lojas no Excel.');

      // Retorna DD/MM/YYYY — células chegam como strings puras (sem conversão XLSX)
      function parseExcelDate(val) {
        if (!val) return null;
        const s = String(val).trim();
        if (!s || s === '-') return null;
        if (/^\d{2}\/\d{2}\/\d{4}$/.test(s)) return s; // já DD/MM/YYYY
        // fallback ISO YYYY-MM-DD
        const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (iso) return `${iso[3]}/${iso[2]}/${iso[1]}`;
        return null;
      }

      // Compara datas DD/MM/YYYY: retorna negativo/0/positivo
      const todayUTC = Date.now();
      function cmpDateBR(a, b) {
        const toMs = d => { const [dd,mm,yy] = d.split('/'); return Date.UTC(+yy,+mm-1,+dd); };
        return toMs(a) - toMs(b);
      }


      // Passo 2: extrai dados — suporta aba única (dados na mesma aba do header) e multi-aba
      result.innerHTML = '<div class="trans-loading">Extraindo produtos…</div>';
      const products = {};
      let currentSetor = '';

      function processDataRows(rows, startIdx) {
        for (let ri = startIdx; ri < rows.length; ri++) {
          const r = rows[ri];
          if (!r || !r.length) continue;
          if (typeof r[0] === 'string' && /^Setor/i.test(r[0])) {
            const raw = r[0].replace(/^Setor:\s*/i, '').replace(/\s*\(\d+\)\s*$/, '').trim();
            if (raw && normH(raw) !== 'setor') currentSetor = raw;
            continue;
          }
          const rawCod = r[colCodigo];
          const cod = typeof rawCod === 'number'
            ? String(rawCod)
            : (typeof rawCod === 'string' && /^\d+$/.test(rawCod.trim()) ? rawCod.trim() : null);
          if (!cod) continue;
          if (!products[cod]) {
            const ultimaCompra = parseExcelDate(r[colUltimaCompra]);
            const rawRef = String(r[colRef] || '').trim().replace(/^="(.+)"$/, '$1');
            products[cod] = { cod, descricao: String(r[colDescricao] || '').trim(), referencia: rawRef, setor: currentSetor, ultimaCompra, stocks: {}, giro: {} };
          }
          for (const c of companies) {
            products[cod].stocks[c.board] = (products[cod].stocks[c.board] || 0) + (parseInt(r[c.saldoCol]) || 0);
            products[cod].giro[c.board]   = (products[cod].giro[c.board]   || 0) + (parseInt(r[c.vendaCol]) || 0);
          }
        }
      }

      // Aba do header
      processDataRows(sheetData[sheetNames[headerSheetIdx]], headerColRowIdx + 1);

      // Abas seguintes (formato multi-aba legado)
      for (let i = headerSheetIdx + 1; i < sheetNames.length; i++) {
        processDataRows(sheetData[sheetNames[i]], 0);
      }

      // Passo 3: filtra produtos sem entrada recente (obrigatório)
      const totalBruto = Object.keys(products).length;
      if (!totalBruto) throw new Error(`Nenhum produto encontrado no Excel. Colunas detectadas: código=${colCodigo}, descrição=${colDescricao}, ref=${colRef}, última compra=${colUltimaCompra}. Verifique se o relatório está no formato correto.`);


      for (const cod of Object.keys(products)) {
        const p = products[cod];
        if (!p.ultimaCompra || cmpDateBR(p.ultimaCompra, compraMinDate) < 0) delete products[cod];
      }
      const excluidos = totalBruto - Object.keys(products).length;
      if (!Object.keys(products).length) throw new Error(`Todos os ${totalBruto} produtos foram filtrados pela data de entrada (a partir de ${compraMinDate}). Tente uma data de entrada anterior ou verifique se o relatório tem a coluna "Última Compra" (col. ${colUltimaCompra+1}).`);

      // Passo 4: busca entradas do catálogo apenas para os produtos do Excel
      result.innerHTML = '<div class="trans-loading">Buscando catálogo Microvix…</div>';
      const transCodes = Object.keys(products);
      const catalog = transCodes.length
        ? await apiFetch('POST', '/api/catalog-codes', { codes: transCodes }).catch(() => ({}))
        : {};

      result.innerHTML = '<div class="trans-loading">Calculando sugestões…</div>';
      const boards = companies.map(c => c.board);

      function calcProporcional(boards, stocks, giro, ultimaCompra) {
        const totalGiro  = boards.reduce((s, b) => s + (giro[b]   || 0), 0);
        const totalStock = boards.reduce((s, b) => s + (stocks[b] || 0), 0);
        if (!totalGiro || !totalStock) return null;
        const parts = boards.map(b => {
          const exact = totalStock * (giro[b] || 0) / totalGiro;
          return { b, floor: Math.floor(exact), rem: exact % 1 };
        });
        let assigned = parts.reduce((s, x) => s + x.floor, 0);
        parts.sort((a, c) => c.rem - a.rem);
        for (let i = 0; i < totalStock - assigned; i++) parts[i].floor++;
        const ideal = {};
        for (const { b, floor } of parts) ideal[b] = floor;
        const delta = {};
        for (const b of boards) delta[b] = (stocks[b] || 0) - ideal[b];
        // Regra 1: doadora só envia se estoque > 1
        const donors = boards
          .filter(b => (stocks[b] || 0) > 1 && delta[b] > 0)
          .sort((a, b) => delta[b] - delta[a]);
        // Regra 2: receptora recebe se tem déficit, tem vendas E cobertura atual < 1.5 meses
        const MIN_COB_RECEIVER = 1.5;
        const receivers = boards
          .filter(b => {
            if (delta[b] >= 0 || (giro[b] || 0) <= 0) return false;
            const giroMensal = (giro[b] / periodDays) * 30;
            const cobertura  = giroMensal > 0 ? (stocks[b] || 0) / giroMensal : Infinity;
            return cobertura < MIN_COB_RECEIVER;
          })
          .sort((a, b) => delta[a] - delta[b]);
        if (!donors.length || !receivers.length) return null;

        // Proteção por tempo de exposição (Excel: usa ultimaCompra global para todos os boards)
        const PROTECTION_DAYS = 90;
        const todayMs = Date.now();
        const maxDonation = {};
        for (const don of donors) {
          let maxCanDonate = delta[don];
          if (ultimaCompra) {
            const parseDateBR = d => { const m = String(d).match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? Date.UTC(+m[3],+m[2]-1,+m[1]) : Date.parse(d); };
            const diasDesdeCompra = Math.floor((todayMs - parseDateBR(ultimaCompra)) / 86400_000);
            if (diasDesdeCompra < PROTECTION_DAYS) {
              maxCanDonate = Math.ceil(delta[don] * (diasDesdeCompra / PROTECTION_DAYS));
            }
          }
          maxDonation[don] = Math.min(maxCanDonate, (stocks[don] || 0) - 1);
        }
        const donated = {};
        for (const don of donors) donated[don] = 0;

        // Regra 4: receptora não pode ficar com mais de MAX_COB_AFTER meses de cobertura pós-transferência
        const MAX_COB_AFTER = 3;
        const maxReceive = {};
        for (const rec of receivers) {
          const giroMensal = (giro[rec] / periodDays) * 30;
          const maxStock   = Math.ceil(giroMensal * MAX_COB_AFTER);
          maxReceive[rec]  = Math.max(0, maxStock - (stocks[rec] || 0));
        }

        const workStocks = { ...stocks };
        const workDelta  = { ...delta };
        const transfers  = [];
        const received   = {};
        for (const rec of receivers) received[rec] = 0;
        for (const rec of receivers) {
          let needed = Math.min(-workDelta[rec], maxReceive[rec] - received[rec]);
          if (needed <= 0) continue;
          for (const don of donors) {
            if (workDelta[don] <= 0) continue;
            const remaining = maxDonation[don] - donated[don];
            if (remaining <= 0) continue;
            const qty = Math.min(needed, remaining);
            if (qty <= 0) continue;
            transfers.push({ de: don, para: rec, qty });
            workStocks[don] -= qty; workStocks[rec] += qty;
            workDelta[don]  -= qty; workDelta[rec]  += qty;
            donated[don]    += qty;
            received[rec]   += qty;
            needed -= qty;
            if (needed <= 0) break;
          }
        }
        if (!transfers.length) return null;
        return { transfers, workStocks, ideal };
      }

      const sugestoes = [];
      for (const p of Object.values(products)) {
        const calc = calcProporcional(boards, p.stocks, p.giro, p.ultimaCompra);
        if (!calc) continue;
        const { transfers, workStocks, ideal } = calc;
        const cat = catalog[p.cod] || {};
        // Extrai tamanho e cor da descrição do Excel (formato Microvix: "NOME TAMANHO COR")
        const _parts = (p.descricao || '').trim().split(/\s+/);
        const _cor = _parts.length >= 1 ? _parts[_parts.length - 1] : '';
        const _tam = _parts.length >= 2 ? _parts[_parts.length - 2] : '';
        sugestoes.push({
          cod_produto:  p.cod,
          referencia:   p.referencia || '—',
          descricao:    cat.nomeBase || cat.nome || p.descricao || '—',
          desc_tamanho: _tam || '—',
          desc_cor:     cat.desc_cor || _cor || '—',
          setor:        cat.setor    || p.setor || '—',
          marca:        cat.marca    || '—',
          stocks:       p.stocks,
          ideal,
          giro:         p.giro,
          transfers,
          stocksAfter:  workStocks,
          ultimaCompra: p.ultimaCompra || null,
        });
      }
      sugestoes.sort((a, b) => {
        const ss = (a.setor || '').localeCompare(b.setor || '', 'pt-BR');
        if (ss !== 0) return ss;
        const sm = (a.marca || '').localeCompare(b.marca || '', 'pt-BR');
        if (sm !== 0) return sm;
        return String(a.referencia).localeCompare(String(b.referencia), 'pt-BR', { numeric: true });
      });

      // Guarda todas as sugestões para filtro por marca
      const _allSugestoes = sugestoes;

      // Popula select de marcas
      const marcaWrap = container.querySelector('#transExcelMarcaWrap');
      const marcaSel  = container.querySelector('#transExcelMarcaSel');
      const marcas = [...new Set(sugestoes.map(s => s.marca).filter(m => m && m !== '—'))].sort((a,b) => a.localeCompare(b,'pt-BR'));
      marcaSel.innerHTML = '<option value="">Todas</option>';
      marcas.forEach(m => { const o = document.createElement('option'); o.value = m; o.textContent = m; marcaSel.appendChild(o); });
      marcaWrap.style.display = '';

      const renderFiltered = () => {
        const sel = marcaSel.value;
        const filtrado = sel ? _allSugestoes.filter(s => s.marca === sel) : _allSugestoes;
        renderTransTable(result, { boards, dias: null, total: filtrado.length, totalAnalisados: totalBruto, sugestoes: filtrado, source: 'excel', excluidos, compraMinDate });
      };

      marcaSel.addEventListener('change', renderFiltered);
      renderFiltered();
    } catch (e) {
      let msg = e.message || e.toString() || 'Erro desconhecido';
      try { const j = JSON.parse(msg); msg = j.error || msg; } catch {}
      msg = msg.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
      console.error('[Excel]', e);
      result.innerHTML = `<div class="trans-error">Erro: ${msg}</div>`;
    } finally {
      calcBtn.disabled = false;
    }
  });
}

async function loadTransSugestoes(container) {
  container.innerHTML = '<div class="trans-loading">Buscando estoque e vendas no Microvix…</div>';
  try {
    const lojas = TRANS_BOARDS.join(',');
    const setorParam = _transSetor ? `&setor=${encodeURIComponent(_transSetor)}` : '';
    const marcaParam = _transMarca ? `&marca=${encodeURIComponent(_transMarca)}` : '';
    const r = await fetch(`/api/transferencias?dias=${_transDias}&lojas=${lojas}${setorParam}${marcaParam}`);
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      throw new Error(`HTTP ${r.status}${txt ? ': ' + txt.slice(0, 120) : ''}`);
    }
    const data = await r.json();
    if (data.cacheLoading) {
      let secs = 20;
      container.innerHTML = `<div class="trans-loading">Preparando dados… aguarde <span id="transCountdown">${secs}</span>s</div>`;
      const iv = setInterval(() => {
        const el = document.getElementById('transCountdown');
        if (el) el.textContent = --secs;
      }, 1000);
      setTimeout(() => { clearInterval(iv); loadTransSugestoes(container); }, 20000);
      return;
    }
    renderTransTable(container, data);
    // Após calcular, atualiza dropdowns com valores reais do cache
    _reloadTransFiltros();
  } catch (e) {
    container.innerHTML = `<div class="trans-error">Erro: ${e.message}</div>`;
  }
}

function _reloadTransFiltros() {
  const setorSel = document.getElementById('transSetorSel');
  const marcaSel = document.getElementById('transMarcaSel');
  if (!setorSel || !marcaSel) return;
  fetch('/api/transferencias/filtros')
    .then(r => r.json())
    .then(({ setores = [], marcas = [] }) => {
      const curSetor = setorSel.value;
      const curMarca = marcaSel.value;
      setorSel.innerHTML = '<option value="">Todos</option>';
      marcaSel.innerHTML = '<option value="">Todas</option>';
      setores.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s; opt.textContent = s;
        if (s === curSetor) opt.selected = true;
        setorSel.appendChild(opt);
      });
      marcas.forEach(m => {
        const opt = document.createElement('option');
        opt.value = m; opt.textContent = m;
        if (m === curMarca) opt.selected = true;
        marcaSel.appendChild(opt);
      });
    }).catch(() => {});
}

function renderTransTable(container, data) {
  const { boards, dias, total, totalAnalisados, sugestoes, excluidos, compraMinDate } = data;
  if (!total) {
    container.innerHTML = `<div class="trans-empty">Nenhuma sugestão de transferência encontrada para os últimos ${dias} dias.<br><span style="color:var(--muted);font-size:.78rem">Todas as lojas já têm estoque mínimo de 1 peça por SKU.</span></div>`;
    return;
  }

  const fN = v => v != null ? v : 0;
  const boardLabel = k => BOARDS[k]?.label || k;
  const boardColor = k => BOARDS[k]?.color || 'var(--muted)';
  const fmtDate    = d => d ? d : '—'; // já em DD/MM/YYYY

  // Resumo por par De→Para
  const pairCount = {};
  for (const s of sugestoes)
    for (const t of s.transfers) {
      const pk = `${t.de}→${t.para}`;
      pairCount[pk] = (pairCount[pk] || 0) + 1;
    }
  const pairSummary = Object.entries(pairCount).sort((a,b) => b[1]-a[1]).map(([pk,n]) => {
    const [de, para] = pk.split('→');
    return `<span class="trans-pair-chip">
      <span style="color:${boardColor(de)}">${boardLabel(de)}</span>
      <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>
      <span style="color:${boardColor(para)}">${boardLabel(para)}</span>
      <strong>${n} SKU${n>1?'s':''}</strong>
    </span>`;
  }).join('');

  // Montar linhas
  const buildRows = list => list.map(s => {
    const senders   = [...new Set(s.transfers.map(t => t.de))];
    const receivers = [...new Set(s.transfers.map(t => t.para))];
    const compraBR = s.ultimaCompra || '';

    const enviarHtml = s.transfers.map(t =>
      `<span class="trans-sc trans-sc-send" data-de="${t.de}" data-para="${t.para}">
        <span class="trans-sc-name">${boardLabel(t.para)}</span>
        <span class="trans-sc-qty">${t.qty}</span>
      </span>`
    ).join('');

    const receberHtml = s.transfers.map(t =>
      `<span class="trans-sc trans-sc-recv" data-de="${t.de}" data-para="${t.para}">
        <span class="trans-sc-name">${boardLabel(t.de)}</span>
        <span class="trans-sc-qty">${t.qty}</span>
      </span>`
    ).join('');

    return `<tr class="trans-row"
        data-enviar="${senders.join(',')}"
        data-receber="${receivers.join(',')}"
        data-ultima-compra="${compraBR}"
        data-setor="${s.setor || ''}">
      <td class="trans-td trans-cod">${s.cod_produto}</td>
      <td class="trans-td trans-setor">${s.setor || '—'}</td>
      <td class="trans-td trans-setor">${s.marca || '—'}</td>
      <td class="trans-td trans-ref">${s.referencia || '—'}</td>
      <td class="trans-td">${s.descricao || '—'}${(s.desc_cor && s.desc_cor !== '—') || (s.desc_tamanho && s.desc_tamanho !== '—') ? `<br><span style="font-size:.75rem;color:var(--muted)">${[s.desc_cor, s.desc_tamanho].filter(v => v && v !== '—').join(' / ')}</span>` : ''}</td>
      <td class="trans-td trans-td-c trans-date">${fmtDate(compraBR)}</td>
      <td class="trans-td trans-td-chips trans-col-send">${enviarHtml}</td>
      <td class="trans-td trans-td-chips trans-col-recv">${receberHtml}</td>
    </tr>`;
  }).join('');

  // Totais de peças por loja (enviar + receber)
  const boardTotals = {};
  for (const b of boards) boardTotals[b] = { envia: 0, recebe: 0 };
  for (const s of sugestoes)
    for (const t of s.transfers) {
      if (boardTotals[t.de])   boardTotals[t.de].envia   += t.qty;
      if (boardTotals[t.para]) boardTotals[t.para].recebe += t.qty;
    }

  const lojasBtns = boards.map(b => {
    const { envia, recebe } = boardTotals[b] || {};
    const parts = [];
    if (envia)  parts.push(`<span class="trans-btn-send">↑${envia}</span>`);
    if (recebe) parts.push(`<span class="trans-btn-recv">↓${recebe}</span>`);
    const cnt = parts.length ? ` <span class="trans-btn-cnt">${parts.join('')}</span>` : '';
    return `<button class="trans-filter-btn trans-loja-btn${_transLojaFilter===b?' active':''}" data-loja="${b}" style="--fc:${boardColor(b)}">${boardLabel(b)}${cnt}</button>`;
  }).join('');

  const html = `
    <div class="trans-summary">
      <span class="trans-total"><strong>${total}</strong> SKU${total>1?'s':''} com sugestão${totalAnalisados ? ` <span style="color:var(--muted);font-weight:400">de ${totalAnalisados} analisados</span>` : ''}${dias ? ` · últimos ${dias} dias` : ''}${compraMinDate ? ` · entrada ≥ ${compraMinDate}` : ''}${excluidos ? ` <span class="trans-excluidos">(${excluidos} excluídos por data)</span>` : ''}</span>
      <button id="transExportBtn" class="trans-export-btn">↓ Exportar Excel</button>
      <div class="trans-pairs">${pairSummary}</div>
    </div>
    <div class="trans-filter-bar">
      <div class="trans-filter-row">
        <span class="trans-filter-label">Loja:</span>
        <button class="trans-filter-btn trans-loja-btn${!_transLojaFilter?' active':''}" data-loja="">Todas</button>
        ${lojasBtns}
      </div>
      <div class="trans-filter-row">
        <span class="trans-filter-label">Tipo:</span>
        <button class="trans-tipo-btn${!_transTipoFilter?' active':''}" data-tipo="">Todas</button>
        <button class="trans-tipo-btn trans-tipo-send${_transTipoFilter==='enviar'?' active':''}" data-tipo="enviar">↑ Enviar</button>
        <button class="trans-tipo-btn trans-tipo-recv${_transTipoFilter==='receber'?' active':''}" data-tipo="receber">↓ Receber</button>
      </div>
    </div>
    <div style="overflow-x:auto">
    <table class="trans-table" id="transDataTable">
      <thead><tr>
        <th class="trans-th">Código</th>
        <th class="trans-th">Setor</th>
        <th class="trans-th">Marca</th>
        <th class="trans-th">Ref.</th>
        <th class="trans-th">Produto</th>
        <th class="trans-th trans-th-c">Últ. Entrada</th>
        <th class="trans-th trans-th-send trans-col-send">↑ Enviar</th>
        <th class="trans-th trans-th-recv trans-col-recv">↓ Receber</th>
      </tr></thead>
      <tbody id="transTableBody">${buildRows(sugestoes)}</tbody>
    </table></div>`;

  container.innerHTML = html;
  applyTransFilter(container);

  const exportBtn = container.querySelector('#transExportBtn');
  if (exportBtn) exportBtn.addEventListener('click', () => _exportTransExcel(sugestoes));

  // Filtro loja
  container.querySelectorAll('.trans-loja-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      _transLojaFilter = btn.dataset.loja;
      container.querySelectorAll('.trans-loja-btn').forEach(b => b.classList.toggle('active', b === btn));
      applyTransFilter(container);
    });
  });

  // Filtro tipo
  container.querySelectorAll('.trans-tipo-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      _transTipoFilter = btn.dataset.tipo;
      container.querySelectorAll('.trans-tipo-btn').forEach(b => b.classList.toggle('active', b === btn));
      applyTransFilter(container);
    });
  });
}

async function _exportTransExcel(sugestoes) {
  try {
    const today = new Date().toLocaleDateString('pt-BR');
    const res = await fetch('/api/transferencias/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sugestoes }),
    });
    if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || res.status); }
    const blob = await res.blob();
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `transferencias-${today.replace(/\//g,'-')}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    alert('Erro ao exportar: ' + e.message);
  }
}

function applyTransFilter(container) {
  const table = container.querySelector('#transDataTable');
  const focusSend = _transTipoFilter === 'enviar'  && !!_transLojaFilter;
  const focusRecv = _transTipoFilter === 'receber' && !!_transLojaFilter;

  // Oculta coluna oposta quando loja + tipo estão selecionados
  if (table) {
    table.classList.toggle('trans-hide-recv', focusSend);
    table.classList.toggle('trans-hide-send', focusRecv);
  }

  container.querySelectorAll('#transTableBody .trans-row').forEach(row => {
    const enviar  = (row.dataset.enviar  || '').split(',');
    const receber = (row.dataset.receber || '').split(',');
    const compra  = row.dataset.ultimaCompra || '';

    let lojaOk = true;
    if (_transLojaFilter) {
      if (_transTipoFilter === 'enviar')   lojaOk = enviar.includes(_transLojaFilter);
      else if (_transTipoFilter === 'receber') lojaOk = receber.includes(_transLojaFilter);
      else lojaOk = enviar.includes(_transLojaFilter) || receber.includes(_transLojaFilter);
    } else if (_transTipoFilter === 'enviar') {
      lojaOk = enviar.length > 0;
    } else if (_transTipoFilter === 'receber') {
      lojaOk = receber.length > 0;
    }

    const compraOk = !_transCompraFrom || !compra || compra >= _transCompraFrom;
    const visible  = lojaOk && compraOk;
    row.style.display = visible ? '' : 'none';

    if (!visible) return;

    // Filtra chips individuais quando loja+tipo selecionados
    row.querySelectorAll('.trans-sc-send').forEach(chip => {
      chip.style.display = focusSend ? (chip.dataset.de === _transLojaFilter ? '' : 'none') : '';
    });
    row.querySelectorAll('.trans-sc-recv').forEach(chip => {
      chip.style.display = focusRecv ? (chip.dataset.para === _transLojaFilter ? '' : 'none') : '';
    });
  });
}

function applyTransCompraFilter(container) {
  applyTransFilter(container);
}

function buildPerfTabs() {
  const tabs = document.getElementById('perfStoreTabs');
  tabs.innerHTML = '';
  const isAdmin = !S.user?.board;
  const show = isAdmin ? ['total', 'surfers', ...ALL_STORES] : [S.user.board];
  if (show.length <= 1) return;
  show.forEach(k => {
    const btn = document.createElement('button');
    btn.className = 'perf-tab-btn';
    btn.dataset.store = k;
    btn.textContent = BOARDS[k]?.label || k;
    btn.style.borderColor = BOARDS[k]?.color || cssVar('--muted');
    btn.style.color = BOARDS[k]?.color || 'var(--muted)';
    btn.addEventListener('click', () => {
      PD.board = k;
      fetchMissingPerfData(k).then(() => renderPerfStore(k));
    });
    tabs.appendChild(btn);
  });
}

function renderPerfStore(k) {
  PD.board = k;
  // Update tab active state
  const color = BOARDS[k]?.color || 'var(--muted)';
  document.querySelectorAll('.perf-tab-btn').forEach(btn => {
    const active = btn.dataset.store === k;
    btn.classList.toggle('active', active);
    btn.style.background = active ? color : 'transparent';
    btn.style.color = active ? 'var(--on-accent)' : (BOARDS[btn.dataset.store]?.color || 'var(--muted)');
  });

  const body = document.getElementById('perfBody');

  if (!PERF_AVAIL.has(k)) {
    body.innerHTML = `<div class="perf-no-data">Dados de performance não disponíveis para esta loja.<br>O dashboard cobre: Del Rey, Minas, Contagem e Estação.</div>`;
    return;
  }

  const curProj = computeCurMonthProj(k);
  const m = calcPerfMetrics(k, curProj);
  const pProj = (m.projTotal - m.total25) / m.total25 * 100;
  const sign  = n => n > 0 ? '+' : '';
  const cls   = n => n >= 0 ? 'pf-pos' : 'pf-neg';
  const p27   = calcPerf2027(k);
  const tot27 = p27.reduce((a, v) => a + (v || 0), 0);
  const p2726 = m.projTotal ? (tot27 - m.projTotal) / m.projTotal * 100 : null;
  const base27 = PERF_CLOSED_2027.has(k) ? 'loja fecha em 31/12/2026'
    : (k === 'total' || k === 'surfers') ? 'soma das lojas' : `2026 ${sign(m.avgD)}${m.avgD.toFixed(1)}% (média 3 meses)`;

  // ── KPI badges ──────────────────────────────────────────────────────────
  const exportBtnHtml = (k === 'surfers' || k === 'total')
    ? `<button id="perfExportBtn" class="trans-export-btn" style="margin-bottom:10px">↓ Exportar Excel (todas as lojas)</button>`
    : '';
  const kpiHtml = `
    ${exportBtnHtml}
    <div class="perf-kpis">
      <div class="perf-kpi">
        <div class="perf-kpi-label">Total 2025</div>
        <div class="perf-kpi-value">${fmtBRLk(m.total25)}</div>
        <div class="perf-kpi-sub">referência</div>
      </div>
      <div class="perf-kpi">
        <div class="perf-kpi-label">Acumulado Jan–${PERF_MONTHS[PERF_CUR-1]}/26</div>
        <div class="perf-kpi-value">${fmtBRLk(m.realAcum)}</div>
        <div class="perf-kpi-sub">dados reais</div>
      </div>
      <div class="perf-kpi" style="border-color:${m.avgD < -10 ? 'var(--down)' : 'var(--border)'}">
        <div class="perf-kpi-label">Média últimos 3 meses</div>
        <div class="perf-kpi-value ${cls(m.avgD)}">${sign(m.avgD)}${m.avgD.toFixed(1)}%</div>
        <div class="perf-kpi-sub">${m.last3idx.map((idx,j) => m.last3[j] !== null ? `${PERF_MONTHS[idx]}${idx === PERF_CUR ? ' (proj)' : ''} ${m.last3[j].toFixed(1)}%` : null).filter(Boolean).join(' · ')}</div>
      </div>
      <div class="perf-kpi" style="border-color:rgba(var(--warn-rgb),.33)">
        <div class="perf-kpi-label">Projeção 2026 (ano)</div>
        <div class="perf-kpi-value">${fmtBRLk(m.projTotal)}</div>
        <div class="perf-kpi-sub ${cls(pProj)}">${sign(pProj)}${pProj.toFixed(1)}% vs 2025</div>
      </div>
      <div class="perf-kpi" style="border-color:rgba(var(--accent-rgb),.4)">
        <div class="perf-kpi-label">Projeção 2027 (ano)</div>
        <div class="perf-kpi-value">${fmtBRLk(tot27)}</div>
        <div class="perf-kpi-sub">${p2726 !== null ? `<span class="${cls(p2726)}">${sign(p2726)}${p2726.toFixed(1)}% vs 2026</span> · ` : ''}${base27}</div>
      </div>
    </div>`;

  // ── Annual history ────────────────────────────────────────────────────────
  const HIST_YEARS = [2022, 2023, 2024, 2025];
  const annualTotals = HIST_YEARS.map(y => PERF_HIST[k][y].reduce((a,b) => a+(b||0), 0));
  const annualYoY    = annualTotals.map((v,i) => i === 0 || annualTotals[i-1] === 0 ? null : (v - annualTotals[i-1]) / annualTotals[i-1] * 100);

  // ── Projection table ─────────────────────────────────────────────────────
  let tableHtml = `
    <div class="perf-chart-box">
      <div class="perf-chart-title">Histórico Mensal (R$) — 2022 a 2026 · Projeção 2027</div>
      <div style="overflow-x:auto">
      <table class="perf-proj-table">
        <thead><tr>
          <th>Mês</th>
          <th>2022</th><th>Δ</th>
          <th>2023</th><th>Δ</th>
          <th>2024</th><th>Δ</th>
          <th>2025 (ref)</th><th>Δ</th>
          <th>2026</th><th>Δ 26/25</th><th style="color:var(--warn)">2027 (proj)</th><th>Δ 27/26</th>
          <th class="d26-sep">Δ 26/24</th><th class="d26">Δ 26/23</th><th class="d26">Δ 26/22</th>
        </tr></thead><tbody>`;
  // Sem "R$" nas células: com 2027 a tabela ficou larga e os valores quebravam em duas linhas
  const fmtN = n => n == null ? '—' : Math.round(n).toLocaleString('pt-BR');
  const histYears = [2022, 2023, 2024, 2025];
  let colTotals = { 2022:0, 2023:0, 2024:0, 2025:0, v26:0 };
  // Meses com venda em cada coluna: a média do ano divide só por eles (loja que abriu no meio do ano)
  const colMeses = { 2022:0, 2023:0, 2024:0, 2025:0, v26:0, v27:0 };
  PERF_MONTHS.forEach((mn, i) => {
    const h = histYears.map(y => PERF_HIST[k][y][i]);
    const real = m.d26[i];
    const proj = m.proj[i];
    const v26  = real !== null ? real : proj;
    const isProj = (real === null || i === PERF_CUR) && v26 !== null;
    histYears.forEach(y => { colTotals[y] += PERF_HIST[k][y][i] || 0; if (PERF_HIST[k][y][i]) colMeses[y]++; });
    if (v26 !== null) colTotals.v26 += v26;
    if (v26) colMeses.v26++;
    if (p27[i]) colMeses.v27++;
    const deltas = histYears.map((y,j) => j === 0 || h[j] === null || h[j-1] === null || h[j-1] === 0 ? null : (h[j] - h[j-1]) / h[j-1] * 100);
    const d2625  = v26 !== null && h[3] !== null ? (v26 - h[3]) / h[3] * 100 : null;
    const d2624  = v26 !== null && h[2] !== null ? (v26 - h[2]) / h[2] * 100 : null;
    const d2623  = v26 !== null && h[1] !== null ? (v26 - h[1]) / h[1] * 100 : null;
    const d2622  = v26 !== null && h[0] !== null ? (v26 - h[0]) / h[0] * 100 : null;
    const dCell  = (d, extra='') => d !== null
      ? `<td class="${cls(d)} ${extra}" style="font-size:.72rem;white-space:nowrap">${sign(d)+d.toFixed(1)}%</td>`
      : `<td class="${extra}" style="font-size:.72rem;color:var(--muted)">—</td>`;
    const projTag = isProj ? ' <span style="color:var(--warn);font-size:.62rem">proj</span>' : '';
    tableHtml += `<tr>
      <td style="white-space:nowrap">${mn}${projTag}</td>
      ${h.map((v, j) => `
        <td style="white-space:nowrap">${fmtN(v)}</td>
        <td class="${deltas[j] !== null ? cls(deltas[j]) : ''}" style="font-size:.72rem;white-space:nowrap">
          ${deltas[j] !== null ? sign(deltas[j])+deltas[j].toFixed(1)+'%' : '—'}
        </td>`).join('')}
      <td style="white-space:nowrap;color:${isProj?'var(--warn)':'inherit'}">${fmtN(v26)}</td>
      ${dCell(d2625)}
      <td style="white-space:nowrap;color:var(--warn)">${fmtN(p27[i])}</td>
      ${dCell(p27[i] !== null && v26 ? (p27[i] - v26) / v26 * 100 : null)}
      ${dCell(d2624,'d26-sep')}${dCell(d2623,'d26')}${dCell(d2622,'d26')}
    </tr>`;
  });
  // Totals row
  const totDeltas = histYears.map((y,j) => j === 0 || colTotals[histYears[j-1]] === 0 ? null : (colTotals[y]-colTotals[histYears[j-1]])/colTotals[histYears[j-1]]*100);
  const tot2625 = colTotals[2025] !== 0 ? (colTotals.v26 - colTotals[2025]) / colTotals[2025] * 100 : null;
  const tot2624 = colTotals[2024] !== 0 ? (colTotals.v26 - colTotals[2024]) / colTotals[2024] * 100 : null;
  const tot2623 = colTotals[2023] !== 0 ? (colTotals.v26 - colTotals[2023]) / colTotals[2023] * 100 : null;
  const tot2622 = colTotals[2022] !== 0 ? (colTotals.v26 - colTotals[2022]) / colTotals[2022] * 100 : null;
  const totDCell = (d, extra='') => d !== null
    ? `<td class="${cls(d)} ${extra}" style="font-size:.72rem">${sign(d)+d.toFixed(1)}%</td>`
    : `<td class="${extra}" style="font-size:.72rem;color:var(--muted)">—</td>`;
  tableHtml += `</tbody><tfoot><tr class="total-row">
    <td>TOTAL</td>
    ${histYears.map((y,j) => `
      <td style="white-space:nowrap">${fmtN(colTotals[y])}</td>
      <td class="${totDeltas[j]!==null?cls(totDeltas[j]):''}" style="font-size:.72rem">${totDeltas[j]!==null?sign(totDeltas[j])+totDeltas[j].toFixed(1)+'%':'—'}</td>
    `).join('')}
    <td style="white-space:nowrap">${fmtN(colTotals.v26)}</td>
    ${totDCell(tot2625)}
    <td style="white-space:nowrap;color:var(--warn)">${fmtN(tot27)}</td>
    ${totDCell(colTotals.v26 ? (tot27 - colTotals.v26) / colTotals.v26 * 100 : null)}
    ${totDCell(tot2624,'d26-sep')}${totDCell(tot2623,'d26')}${totDCell(tot2622,'d26')}
  </tr>${(() => {
    // Média mensal do ano, com a variação entre as médias
    const med = c => colMeses[c] ? (c === 'v27' ? tot27 : colTotals[c]) / colMeses[c] : null;
    const vr = (a, b) => a != null && b ? (a - b) / b * 100 : null;
    const mH = histYears.map(med), m26 = med('v26'), m27 = med('v27');
    return `<tr class="total-row perf-media-row">
    <td style="white-space:nowrap">MÉDIA/MÊS</td>
    ${histYears.map((y, j) => `<td style="white-space:nowrap">${fmtN(mH[j])}</td>${totDCell(j === 0 ? null : vr(mH[j], mH[j - 1]))}`).join('')}
    <td style="white-space:nowrap">${fmtN(m26)}</td>
    ${totDCell(vr(m26, mH[3]))}
    <td style="white-space:nowrap;color:var(--warn)">${fmtN(m27)}</td>
    ${totDCell(vr(m27, m26))}
    ${totDCell(vr(m26, mH[2]),'d26-sep')}${totDCell(vr(m26, mH[1]),'d26')}${totDCell(vr(m26, mH[0]),'d26')}`;
  })()}
  </tr></tfoot></table></div></div>`;

  // ── Same Store (só Total e Surfers) ──────────────────────────────────────
  let ssHtml = '';
  if (k === 'total' || k === 'surfers') {
    const ss = calcSameStore(k);
    const lbl = b => BOARDS[b]?.label || b;
    const dC = d => d !== null
      ? `<td class="${cls(d)}" style="font-size:.72rem;white-space:nowrap">${sign(d)+d.toFixed(1)}%</td>`
      : `<td style="font-size:.72rem;color:var(--muted)">—</td>`;
    const foraC = f => `<td style="text-align:left;font-size:.68rem;color:var(--muted)">${f.length ? f.map(lbl).join(', ') : '—'}</td>`;
    const all2625 = (m.projTotal - m.total25) / m.total25 * 100;
    ssHtml = `
    <div class="perf-chart-box">
      <div class="perf-chart-title">Same Store — só as lojas que faturaram nos dois períodos</div>
      <div class="perf-chart-sub">Mês a mês, loja sem faturamento em um dos anos sai das duas colunas daquele mês.
        26/25: <span class="${cls(ss.t26.d)}">${sign(ss.t26.d)}${ss.t26.d?.toFixed(1)}%</span> same store
        (${sign(all2625)}${all2625.toFixed(1)}% com todas) ·
        27/26: <span class="${cls(ss.t27.d)}">${sign(ss.t27.d)}${ss.t27.d?.toFixed(1)}%</span> same store
        (${p2726 !== null ? `${sign(p2726)}${p2726.toFixed(1)}%` : '—'} com todas)</div>
      <div style="overflow-x:auto">
      <table class="perf-proj-table">
        <thead><tr>
          <th>Mês</th><th>2025</th><th>2026</th><th>Δ 26/25</th><th style="text-align:left">Fora</th>
          <th class="d26-sep">2026</th><th style="color:var(--warn)">2027 (proj)</th><th>Δ 27/26</th><th style="text-align:left">Fora</th>
        </tr></thead><tbody>
        ${PERF_MONTHS.map((mn, i) => {
          const r = ss.months[i];
          return `<tr>
            <td style="white-space:nowrap">${mn}</td>
            <td>${fmtN(r.y26.a || null)}</td><td>${fmtN(r.y26.b || null)}</td>${dC(r.y26.d)}${foraC(r.y26.fora)}
            <td class="d26-sep">${fmtN(r.y27.a || null)}</td><td style="color:var(--warn)">${fmtN(r.y27.b || null)}</td>${dC(r.y27.d)}${foraC(r.y27.fora)}
          </tr>`;
        }).join('')}
        </tbody><tfoot><tr class="total-row">
          <td>TOTAL</td>
          <td>${fmtN(ss.t26.a)}</td><td>${fmtN(ss.t26.b)}</td>${dC(ss.t26.d)}<td></td>
          <td class="d26-sep">${fmtN(ss.t27.a)}</td><td style="color:var(--warn)">${fmtN(ss.t27.b)}</td>${dC(ss.t27.d)}<td></td>
        </tr></tfoot></table></div></div>`;
  }

  body.innerHTML = kpiHtml + tableHtml + ssHtml + `
    <div class="perf-chart-box">
      <div class="perf-chart-title">${BOARDS[k]?.label} — Histórico Anual (2022–2026 proj. · 2027 proj.)</div>
      <div class="perf-chart-sub">Barras: total anual · Linha: variação % vs ano anterior</div>
      <div class="perf-chart-wrap" style="height:220px"><canvas id="perfAnnualCanvas"></canvas></div>
    </div>
    <div class="perf-chart-box">
      <div class="perf-chart-title">${BOARDS[k]?.label} — 2026 vs 2025 (mensal)</div>
      <div class="perf-chart-sub">Barras: faturamento real (Jan–${PERF_MONTHS[PERF_CUR-1]}) e projetado (${PERF_MONTHS[PERF_CUR]}–Dez) · Linha: variação % vs 2025 · Pontos âmbar = base da projeção</div>
      <div class="perf-chart-wrap"><canvas id="perfChartCanvas"></canvas></div>
    </div>`;

  const perfExportBtn = body.querySelector('#perfExportBtn');
  if (perfExportBtn) perfExportBtn.addEventListener('click', _exportPerfExcel);

  if (perfChart)       { perfChart.destroy();       perfChart = null; }
  if (perfAnnualChart) { perfAnnualChart.destroy(); perfAnnualChart = null; }

  // ── Annual chart ───────────────────────────────────────────────────────
  const annualLabels = [...HIST_YEARS.map(String), '2026 proj', '2027 proj'];
  const annualValues = [...annualTotals, m.projTotal, tot27];
  const annualColors = [cssVar('--border2'),cssVar('--border2'),cssVar('--border2'),color+'99',`${color}55`,`${color}22`];
  const annualBorders= [cssVar('--border2'),cssVar('--border2'),cssVar('--border2'),color,color,color];
  const annualYoYFull= annualValues.map((v,i) => i===0?null:(v-annualValues[i-1])/annualValues[i-1]*100);

  perfAnnualChart = new Chart(document.getElementById('perfAnnualCanvas'), {
    type: 'bar',
    data: {
      labels: annualLabels,
      datasets: [
        { type:'bar', label:'Receita anual', data: annualValues,
          backgroundColor: annualColors, borderColor: annualBorders,
          borderWidth: 1, borderRadius: 4, yAxisID:'y', order:2 },
        { type:'line', label:'Δ% vs ano ant.', data: annualYoYFull,
          borderColor:cssVar('--muted'), fill:false, yAxisID:'y2',
          pointRadius:5, pointBackgroundColor: annualYoYFull.map(v=>v===null?'transparent':v>=0?cssVar('--up'):cssVar('--down')),
          pointBorderColor: annualYoYFull.map(v=>v===null?'transparent':v>=0?cssVar('--up'):cssVar('--down')),
          tension:.3, borderWidth:1.5, spanGaps:false, order:1 },
      ]
    },
    options: {
      responsive:true, maintainAspectRatio:false,
      interaction:{mode:'index',intersect:false},
      plugins:{
        legend:{labels:{color:cssVar('--muted'),boxWidth:10,boxHeight:10,font:{size:11}}},
        tooltip:{callbacks:{label:ctx=>{
          if(ctx.dataset.yAxisID==='y2') return ctx.parsed.y!=null?` ${ctx.dataset.label}: ${ctx.parsed.y>0?'+':''}${ctx.parsed.y.toFixed(1)}%`:null;
          return ` ${ctx.dataset.label}: ${fmtBRL(ctx.parsed.y)}`;
        }}}
      },
      scales:{
        x:{grid:{color:'rgba(' + cssVar('--border-rgb','48,54,61') + ',.6)'},ticks:{color:cssVar('--muted'),maxRotation:0}},
        y:{position:'left',grid:{color:'rgba(' + cssVar('--border-rgb','48,54,61') + ',.6)'},ticks:{color:cssVar('--muted'),maxRotation:0,callback:v=>fmtBRLk(v)}},
        y2:{position:'right',grid:{drawOnChartArea:false},ticks:{color:cssVar('--muted'),maxRotation:0,callback:v=>`${v>0?'+':''}${v.toFixed(0)}%`}},
      }
    }
  });

  // ── Monthly chart ──────────────────────────────────────────────────────
  const barReal = PERF_MONTHS.map((_,i) => i < PERF_CUR ? m.d26[i] : null);
  const barProj = PERF_MONTHS.map((_,i) => i >= PERF_CUR ? m.proj[i] : null);
  const lineReal = PERF_MONTHS.map((_,i) => i < PERF_CUR ? m.yoyReal[i] : null);
  const lineProj = PERF_MONTHS.map((_,i) => i >= PERF_CUR ? m.yoyFull[i] : null);
  const ptColor  = PERF_MONTHS.map((_,i) => m.last3idx.includes(i) ? cssVar('--warn') : (m.yoyReal[i]>=0?cssVar('--up'):cssVar('--down')));
  const ptSize   = PERF_MONTHS.map((_,i) => m.last3idx.includes(i) ? 7 : 3);

  const gridC = 'rgba(48,54,61,.6)';
  const tickC = { color: cssVar('--muted'), maxRotation: 0 };

  perfChart = new Chart(document.getElementById('perfChartCanvas'), {
    type: 'bar',
    data: {
      labels: PERF_MONTHS,
      datasets: [
        { type:'line', label:'2025 (ref.)', data: m.d25,
          borderColor:cssVar('--border2'), borderDash:[5,3], borderWidth:1.5,
          fill:false, yAxisID:'y', pointRadius:0, tension:.3, order:0 },
        { type:'bar', label:'2026 Real', data: barReal,
          backgroundColor: color+'CC', borderColor: color,
          borderWidth:1, borderRadius:4, yAxisID:'y', order:2 },
        { type:'bar', label:'2026 Proj.', data: barProj,
          backgroundColor:'rgba(' + cssVar('--warn-rgb') + ',.25)', borderColor:cssVar('--warn'),
          borderWidth:2, borderRadius:4, yAxisID:'y', order:3 },
        { type:'line', label:'% real', data: lineReal,
          borderColor:cssVar('--down'), fill:false, yAxisID:'y2',
          pointRadius: ptSize, pointBackgroundColor: ptColor,
          pointBorderColor: ptColor, tension:.35, borderWidth:2, spanGaps:false, order:1 },
        { type:'line', label:'% projetado', data: lineProj,
          borderColor:cssVar('--warn'), borderDash:[4,3], fill:false, yAxisID:'y2',
          pointRadius:3, pointBackgroundColor:cssVar('--warn'),
          tension:.35, borderWidth:1.5, spanGaps:false, order:1 },
      ]
    },
    options: {
      responsive: true, maintainAspectRatio: false,
      interaction: { mode:'index', intersect:false },
      plugins: {
        legend: { labels: { color:cssVar('--muted'), boxWidth:10, boxHeight:10, font:{size:11} } },
        tooltip: {
          callbacks: {
            label: ctx => {
              if (ctx.dataset.yAxisID === 'y2')
                return ctx.parsed.y != null ? ` ${ctx.dataset.label}: ${ctx.parsed.y>0?'+':''}${ctx.parsed.y.toFixed(1)}%` : null;
              return ctx.parsed.y != null ? ` ${ctx.dataset.label}: ${fmtBRL(ctx.parsed.y)}` : null;
            }
          }
        }
      },
      scales: {
        x: { grid:{color:gridC}, ticks: tickC },
        y: { position:'left', grid:{color:gridC}, ticks:{...tickC, callback:v=>fmtBRLk(v)} },
        y2: { position:'right', grid:{drawOnChartArea:false},
              ticks:{...tickC, callback:v=>`${v>0?'+':''}${v.toFixed(0)}%`} }
      }
    }
  });
}

// ── Export Excel (Performance Mensal — Total Surfers + todas as lojas) ─────
function _buildPerfStorePayload(k) {
  const curProj = computeCurMonthProj(k);
  const m = calcPerfMetrics(k, curProj);
  const sign = n => n > 0 ? '+' : '';
  const p27 = calcPerf2027(k);

  const histYears = [2022, 2023, 2024, 2025];
  let colTotals = { 2022:0, 2023:0, 2024:0, 2025:0, v26:0 };
  const rows = PERF_MONTHS.map((mn, i) => {
    const h = histYears.map(y => PERF_HIST[k][y][i]);
    const real = m.d26[i];
    const proj = m.proj[i];
    const v26  = real !== null ? real : proj;
    const isProj = (real === null || i === PERF_CUR) && v26 !== null;
    histYears.forEach(y => { colTotals[y] += PERF_HIST[k][y][i] || 0; });
    if (v26 !== null) colTotals.v26 += v26;
    const deltas = histYears.map((y,j) => j === 0 || h[j] === null || h[j-1] === null || h[j-1] === 0 ? null : (h[j] - h[j-1]) / h[j-1] * 100);
    const d2625  = v26 !== null && h[3] !== null && h[3] !== 0 ? (v26 - h[3]) / h[3] * 100 : null;
    const d2624  = v26 !== null && h[2] !== null && h[2] !== 0 ? (v26 - h[2]) / h[2] * 100 : null;
    const d2623  = v26 !== null && h[1] !== null && h[1] !== 0 ? (v26 - h[1]) / h[1] * 100 : null;
    const d2622  = v26 !== null && h[0] !== null && h[0] !== 0 ? (v26 - h[0]) / h[0] * 100 : null;
    const v27    = p27[i];
    const d2726  = v27 !== null && v26 ? (v27 - v26) / v26 * 100 : null;
    return { mes: mn, isProj, h, deltas, v26, d2625, d2624, d2623, d2622, v27, d2726 };
  });
  const tot27 = p27.reduce((a, v) => a + (v || 0), 0);
  const tot2726 = colTotals.v26 ? (tot27 - colTotals.v26) / colTotals.v26 * 100 : null;
  const totDeltas = histYears.map((y,j) => j === 0 || colTotals[histYears[j-1]] === 0 ? null : (colTotals[y]-colTotals[histYears[j-1]])/colTotals[histYears[j-1]]*100);
  const tot2625 = colTotals[2025] !== 0 ? (colTotals.v26 - colTotals[2025]) / colTotals[2025] * 100 : null;
  const tot2624 = colTotals[2024] !== 0 ? (colTotals.v26 - colTotals[2024]) / colTotals[2024] * 100 : null;
  const tot2623 = colTotals[2023] !== 0 ? (colTotals.v26 - colTotals[2023]) / colTotals[2023] * 100 : null;
  const tot2622 = colTotals[2022] !== 0 ? (colTotals.v26 - colTotals[2022]) / colTotals[2022] * 100 : null;

  const pProj = (m.projTotal - m.total25) / m.total25 * 100;
  return {
    key: k,
    label: BOARDS[k]?.label || k,
    color: BOARDS[k]?.color || 'var(--muted)',
    kpis: {
      total25: m.total25,
      acumulado: m.realAcum,
      acumuladoLabel: `Jan–${PERF_MONTHS[PERF_CUR-1]}/26`,
      mediaUltimos3: m.avgD,
      mediaDetalhe: m.last3idx.map((idx,j) => m.last3[j] !== null ? `${PERF_MONTHS[idx]}${idx === PERF_CUR ? ' (proj)' : ''} ${sign(m.last3[j])}${m.last3[j].toFixed(1)}%` : null).filter(Boolean).join(' · '),
      projecaoAno: m.projTotal,
      pProj,
      projecao2027: tot27,
      p2726: tot2726,
    },
    rows,
    totals: { ...colTotals, totDeltas, tot2625, tot2624, tot2623, tot2622, v27: tot27, tot2726 },
  };
}

async function _exportPerfExcel() {
  const btn = document.getElementById('perfExportBtn');
  const origText = btn?.textContent;
  try {
    if (btn) { btn.disabled = true; btn.textContent = '↓ Gerando...'; }
    const exportStores = PD.board === 'total'
      ? ['total', 'surfers', ..._ALL_STORES_FOR_TOTAL]
      : ['surfers', ...SURFERS_STORES];
    const stores = exportStores.map(_buildPerfStorePayload);
    const res = await fetch('/api/perf/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stores }),
    });
    if (!res.ok) { const e = await res.json().catch(() => ({})); throw new Error(e.error || res.status); }
    const blob = await res.blob();
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    const today = new Date().toLocaleDateString('pt-BR').replace(/\//g,'-');
    a.href = url;
    a.download = `performance-surfers-${today}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) {
    alert('Erro ao exportar: ' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = origText; }
  }
}

function initPerfModal() {
  document.getElementById('perfBtn').addEventListener('click', openPerfModal);
  document.getElementById('perfClose').addEventListener('click', closePerfModal);
  document.getElementById('perfOverlay').addEventListener('click', e => {
    if (e.target.id === 'perfOverlay') closePerfModal();
  });
  document.getElementById('transBtn').addEventListener('click', () => window.open('/?gestao=1', '_blank'));
  const _gestaoStandaloneTab = new URLSearchParams(location.search).get('gestao') === '1';
  document.getElementById('transClose').addEventListener('click', () => {
    if (_gestaoStandaloneTab) window.close(); else closeTransModal();
  });
  document.getElementById('transBackBtn').addEventListener('click', renderGestaoHub);
  document.getElementById('transOverlay').addEventListener('click', e => {
    if (e.target.id === 'transOverlay' && !_gestaoStandaloneTab) closeTransModal();
  });
}

// ── Daily modal ────────────────────────────────────────────────────────────
function openDailyModal() {
  document.getElementById('dailyOverlay').classList.remove('hidden');
  const isEscritorioUser = S.user?.board === 'escritorio';
  const defaultStore = (!S.user?.board || isEscritorioUser) ? 'delrey' : S.user.board;
  PD.container = document.getElementById('dailyBody');
  PD.year      = S.year;
  PD.month     = S.month;
  buildDailyStoreTabs(defaultStore);
  loadAndRenderDaily(defaultStore);
}

function closeDailyModal() {
  document.getElementById('dailyOverlay').classList.add('hidden');
}

function buildDailyStoreTabs(activeBoard) {
  const tabs = document.getElementById('dailyStoreTabs');
  tabs.innerHTML = '';
  const show = (!S.user?.board || S.user?.board === 'escritorio') ? ALL_STORES : [S.user.board];
  if (show.length <= 1) return;
  show.forEach(k => {
    const btn = document.createElement('button');
    btn.className = 'perf-tab-btn';
    btn.dataset.store = k;
    btn.textContent = BOARDS[k]?.label || k;
    const color = BOARDS[k]?.color || 'var(--muted)';
    // A aba inativa fica com a cor da própria loja sobre fundo transparente —
    // igual às outras abas do sistema. Texto branco fixo sumia no tema claro,
    // porque lá --on-accent também é branco.
    btn.style.borderColor = color;
    btn.style.background  = k === activeBoard ? color : 'transparent';
    btn.style.color       = k === activeBoard ? 'var(--on-accent)' : color;
    btn.addEventListener('click', () => {
      document.querySelectorAll('#dailyStoreTabs .perf-tab-btn').forEach(b => {
        const c = BOARDS[b.dataset.store]?.color || 'var(--muted)';
        b.style.background = b.dataset.store === k ? c : 'transparent';
        b.style.color      = b.dataset.store === k ? 'var(--on-accent)' : c;
      });
      PD.activeEmpId = null;
      loadAndRenderDaily(k);
    });
    tabs.appendChild(btn);
  });
}

function initDailyModal() {
  document.getElementById('dailyBtn').addEventListener('click', openDailyModal);
  document.getElementById('dailyClose').addEventListener('click', closeDailyModal);
  document.getElementById('dailyOverlay').addEventListener('click', e => {
    if (e.target.id === 'dailyOverlay') closeDailyModal();
  });
}

// ── Daily closing sheet ────────────────────────────────────────────────────
async function loadAndRenderDaily(board) {
  if (!board) board = PD.board || 'delrey';
  PD.board = board;
  if (perfChart)       { perfChart.destroy();       perfChart = null; }
  if (perfAnnualChart) { perfAnnualChart.destroy();  perfAnnualChart = null; }
  const body = PD.container;
  body.innerHTML = '<div style="text-align:center;padding:2.5rem;color:var(--muted)">Carregando…</div>';
  try {
    const allEmps = await apiFetch('GET', '/api/employees?historico=1');
    // Exclui quem saiu da loja (desligado ou transferido) ANTES do primeiro dia do mês
    const _firstOfMonth = `${PD.year}-${String(PD.month).padStart(2,'0')}-01`;
    PD.employees  = allEmps.filter(e =>
      isVend(e) &&
      _naLojaNoPeriodo(e, board, _firstOfMonth, '')
    ).map(e => e.board === board ? e : { ...e, board, boardAtual: e.boardAtual || e.board });
    PD.weights       = await apiFetch('GET', `/api/weights/${PD.year}/${PD.month}${board === 'site' ? '?board=site' : ''}`);
    PD.fluxo         = await apiFetch('GET', `/api/storefluxo/${PD.year}/${PD.month}/${board}`);
    PD.boardSettings = await apiFetch('GET', '/api/board-settings');
    PD.allVsales  = {};
    const dsData  = await apiFetch('GET', `/api/dailysales/${PD.year}/${PD.month}/${board}`);
    PD.metaLoja   = dsData.meta?.mensal || 0;
    await Promise.all(PD.employees.map(async emp => {
      PD.allVsales[emp.id] = await apiFetch('GET', `/api/vsales/${PD.year}/${PD.month}/${board}/${emp.id}`);
    }));
    if (!PD.activeEmpId || (!PD.employees.find(e => e.id === PD.activeEmpId) && PD.activeEmpId !== 'total'))
      PD.activeEmpId = 'total';
    renderVendedorSheet();
  } catch(e) {
    PD.container.innerHTML = `<div class="perf-no-data">Erro ao carregar: ${e.message}</div>`;
  }
}

function renderVendedorSheet() {
  const body    = PD.container;
  const isAdmin = !S.user?.board;
  const emps    = PD.employees;
  const color   = BOARDS[PD.board]?.color || 'var(--muted)';

  const totActive = PD.activeEmpId === 'total';
  let tabs = `<button class="ds-vtab ds-vtab-total${totActive ? ' ds-vtab-active' : ''}" data-empid="total">TOTAL</button>`;
  for (const emp of emps) {
    const active = PD.activeEmpId === emp.id;
    tabs += `<button class="ds-vtab${active ? ' ds-vtab-active' : ''}" data-empid="${emp.id}"
      style="${active ? `background:${color};border-color:${color};color:var(--on-accent)` : `border-color:${color};color:${color}`}"
    >${emp.apelido || emp.name}</button>`;
  }
  const syncActive = PD.boardSettings?.[PD.board]?.microvixSync === true;
  const adminBar = isAdmin
    ? `<div class="ds-admin-bar">
        <button class="ds-weights-btn" id="dsWeightsBtn">⚖ Pesos Diários %</button>
        <button class="ds-sync-toggle ${syncActive ? 'ds-sync-on' : 'ds-sync-off'}" id="dsSyncToggle" title="${syncActive ? 'Desativar sync Microvix (ativar preenchimento manual)' : 'Ativar sync Microvix'}">
          ${syncActive ? '⚡ Microvix' : '✏ Manual'}
        </button>
        <div class="ds-excel-btns">
          <a class="ds-excel-btn ds-excel-down" id="dsExcelDown" href="/api/excel/${PD.year}/${PD.month}/${PD.board}" download>⬇ Baixar Excel</a>
          <label class="ds-excel-btn ds-excel-up" id="dsExcelUpLabel">⬆ Upload Excel<input type="file" id="dsExcelUpInput" accept=".xlsx,.xls" style="display:none"></label>
        </div>
       </div>`
    : '';

  body.innerHTML = `<div class="ds-wrap">
    <div class="ds-vtabs-row">${tabs}</div>
    ${adminBar}
    <div id="dsSheetContent"></div>
  </div>`;

  if (isAdmin) {
    body.querySelector('#dsWeightsBtn')?.addEventListener('click', openWeightsModal);

    body.querySelector('#dsSyncToggle')?.addEventListener('click', async () => {
      const current = PD.boardSettings?.[PD.board]?.microvixSync === true;
      const next = !current;
      try {
        await apiFetch('PUT', `/api/board-settings/${PD.board}`, { microvixSync: next });
        if (!PD.boardSettings[PD.board]) PD.boardSettings[PD.board] = {};
        PD.boardSettings[PD.board].microvixSync = next;
        renderVendedorSheet();
        toast(next ? '⚡ Microvix sync ativado para esta loja' : '✏ Modo manual ativado');
      } catch (e) { toast('Erro: ' + e.message, true); }
    });

    // Baixa por fetch, não pelo link direto: quando o servidor dá erro, o link
    // salvava a mensagem como "lez.json" e o navegador acusava "site não disponível".
    const down = body.querySelector('#dsExcelDown');
    down?.addEventListener('click', async ev => {
      ev.preventDefault();
      if (down.dataset.baixando) return;
      down.dataset.baixando = '1';
      const rotulo = down.textContent;
      down.textContent = '⏳ Gerando…';
      try {
        const res = await fetch(down.getAttribute('href'), { credentials: 'same-origin' });
        if (!res.ok) {
          let msg = `Erro ${res.status}`;
          try { msg = (await res.json()).error || msg; } catch {}
          throw new Error(msg);
        }
        const nome = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1]
          || `fechamento-${PD.board}-${PD.month}-${PD.year}.xlsx`;
        const a = document.createElement('a');
        a.href = URL.createObjectURL(await res.blob());
        a.download = nome;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      } catch (e) {
        toast('Não foi possível gerar o Excel: ' + e.message, true);
      } finally {
        down.textContent = rotulo;
        delete down.dataset.baixando;
      }
    });

    const upInput = body.querySelector('#dsExcelUpInput');
    upInput?.addEventListener('change', async () => {
      const file = upInput.files[0];
      if (!file) return;
      const label = body.querySelector('#dsExcelUpLabel');
      label.textContent = '⏳ Enviando…';
      try {
        const fd = new FormData();
        fd.append('file', file);
        const res = await fetch(`/api/excel/${PD.year}/${PD.month}/${PD.board}`, {
          method: 'POST', body: fd, credentials: 'same-origin'
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Erro no upload');
        toast(`✓ ${data.updated} registros atualizados`);
        await loadAndRenderDaily(PD.board);
      } catch (e) {
        toast('Erro no upload: ' + e.message, true);
        label.innerHTML = '⬆ Upload Excel<input type="file" id="dsExcelUpInput" accept=".xlsx,.xls" style="display:none">';
      }
      upInput.value = '';
    });
  }

  body.querySelectorAll('.ds-vtab').forEach(btn => {
    btn.addEventListener('click', () => {
      const raw = btn.dataset.empid;
      PD.activeEmpId = raw === 'total' ? 'total' : parseInt(raw);
      renderVendedorSheet();
    });
  });

  const content = document.getElementById('dsSheetContent');
  if (PD.activeEmpId === 'total') {
    content.appendChild(buildTotalSheet(isAdmin));
  } else {
    const emp = emps.find(e => e.id === PD.activeEmpId);
    if (emp) content.appendChild(buildVendedorSheet(emp, isAdmin));
  }
}

function _dsHelpers() {
  const fBRL = v => v != null ? new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL',maximumFractionDigits:0}).format(v) : '—';
  const fPct = v => v != null ? `${v.toFixed(1)}%` : '—';
  const fNum = v => (v != null && v > 0) ? v.toLocaleString('pt-BR') : '—';
  const fDec = v => (v != null && v > 0) ? v.toFixed(2).replace('.', ',') : '—';
  return { fBRL, fPct, fNum, fDec };
}

// === Fonte única da meta diária de um vendedor ===
// Toda tela (Faturamento Diário, planilha de detalhe, cálculo da semana) deve
// usar esta função para evitar divergência de fórmula entre elas.
//   • canal Omni (isOmni)      → 0 (soma no total da loja, mas não recebe fatia da meta)
//   • dia de férias            → 0
//   • loja com metaLoja        → metaLoja * peso / 100 / nAtivos
//   • sem metaLoja (fallback)  → meta mensal individual * peso / 100
// nAtivos = vendedores da loja ativos no dia (admitidos, não demitidos, não de férias,
// não canal Omni — Omni não participa da divisão da meta dos demais).
// Retorna { goal, nActive, isVacation }.
function sellerDayGoal({ dateStr, dayWeight, metaLoja, onVacation, boardVendors, vsalesForMonth, individualMensal, isOmni }) {
  if (isOmni) return { goal: 0, nActive: 0, isVacation: false };
  if (onVacation) return { goal: 0, nActive: 0, isVacation: true };
  if (metaLoja > 0) {
    const nActive = Math.max(1, (boardVendors || []).filter(e =>
      !e.omniChannel &&
      _naLojaNoDia(e, e.board, dateStr) &&
      !((vsalesForMonth?.[e.id]?.meta?.vacationDays) || []).includes(dateStr)
    ).length);
    return { goal: metaLoja * dayWeight / 100 / nActive, nActive, isVacation: false };
  }
  return { goal: (individualMensal || 0) * dayWeight / 100, nActive: 0, isVacation: false };
}

function computeSellerDayGoals(empId) {
  const { year, month } = PD;
  if (!PD.metaLoja) return null;
  const emp    = PD.employees.find(e => e.id === empId);
  const days   = new Date(year, month, 0).getDate();
  const defW   = +(100 / days).toFixed(6);
  const vacSet = new Set(PD.allVsales[empId]?.meta?.vacationDays || []);
  const goals  = {};
  for (let d = 1; d <= days; d++) {
    const dateStr = `${year}-${String(month).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    // Fora da janela de admissão/desligamento do próprio vendedor → sem meta naquele dia
    const empActiveOnDate = !emp || _naLojaNoDia(emp, PD.board, dateStr);
    goals[dateStr] = sellerDayGoal({
      dateStr,
      dayWeight:      PD.weights[dateStr] ?? defW,
      metaLoja:       PD.metaLoja,
      onVacation:     vacSet.has(dateStr) || !empActiveOnDate,
      boardVendors:   PD.employees,
      vsalesForMonth: PD.allVsales,
      isOmni:         !!emp?.omniChannel,
    });
  }
  return goals;
}

function computeSellerMensal(empId) {
  const goals = computeSellerDayGoals(empId);
  if (!goals) return PD.allVsales[empId]?.meta?.mensal || 0;
  return Object.values(goals).reduce((s, v) => s + v.goal, 0);
}

function _dsRows(mensal, entries, weights, year, month, dayGoals) {
  const days    = new Date(year, month, 0).getDate();
  const defW    = +(100 / days).toFixed(6);
  const DAY_S   = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
  const today   = new Date();
  const todayStr= `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
  let rows = [], metaAccum = 0, realAccum = 0;
  for (let d = 1; d <= days; d++) {
    const dateStr = `${year}-${String(month).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const dow     = new Date(year, month - 1, d).getDay();
    const w       = weights[dateStr] ?? defW;
    const dg      = dayGoals?.[dateStr];
    const metaDia = dg !== undefined ? dg.goal : mensal * w / 100;
    metaAccum    += metaDia;
    const entry   = entries[dateStr] || null;
    const valor   = entry?.value || 0;
    const pecas   = entry?.pecas || 0;
    const atend   = entry?.atendimentos || 0;
    if (entry) realAccum += valor;
    const pctAting = (metaDia > 0 && entry) ? valor / metaDia * 100 : null;
    const desvio   = (metaDia > 0 && entry) ? valor - metaDia : null;
    const projecao = (metaAccum > 0 && realAccum > 0) ? realAccum / metaAccum * mensal : null;
    const pa  = (pecas > 0 && atend > 0) ? pecas / atend : null;
    const pm  = (pecas > 0 && entry)     ? valor / pecas : null;
    const tm  = (atend > 0 && entry)     ? valor / atend : null;
    rows.push({ d, dateStr, dow, w, metaDia, metaAccum, entry, valor, pecas, atend,
                realAccum, pctAting, desvio, projecao, pa, pm, tm,
                dayInfo: dg || null, isToday: dateStr === todayStr, DAY_S });
  }
  return rows;
}

function _dsGroupHeader(extraCols) {
  const mn = MONTHS_PT[PD.month - 1].toUpperCase();
  return `<tr>
    <th colspan="4" class="ds-group-th">${mn}</th>
    <th colspan="2" class="ds-group-th">DESVIOS</th>
    <th colspan="3" class="ds-group-th">REALIZADO</th>
    <th colspan="${extraCols}" class="ds-group-th">KPIs</th>
  </tr>`;
}

function buildVendedorSheet(emp, isAdmin) {
  const { year, month } = PD;
  const syncActive = PD.boardSettings?.[PD.board]?.microvixSync === true;
  const vsale    = PD.allVsales[emp.id] || { meta: { mensal: 0 }, entries: {} };
  const dayGoals = computeSellerDayGoals(emp.id);
  const mensal   = computeSellerMensal(emp.id);
  const { fBRL, fPct, fNum, fDec } = _dsHelpers();
  const rows     = _dsRows(mensal, vsale.entries || {}, PD.weights, year, month, dayGoals);

  const fmtTier      = v => v > 0 ? v.toFixed(2).replace('.',',') : '—';
  const metaInputVal = mensal > 0 ? mensal.toFixed(2).replace('.',',') : '';
  const meta2Val     = fmtTier(mensal * 1.10);
  const superMetaVal = fmtTier(mensal * 1.10 * 1.20);
  const vacDays      = vsale.meta?.vacationDays || [];

  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="ds-top-bar">
      <div class="ds-meta-name"><strong>${emp.apelido || emp.name}</strong></div>
      <div class="ds-meta-bar">
        <div class="ds-meta-seg ds-meta-seg-1">
          <span class="ds-meta-seg-lbl">META 1${emp.comissao ? ` <span class="ds-meta-com-badge">${emp.comissao}%</span>` : ''}</span>
          <div class="ds-meta-seg-val-wrap">
            <span class="ds-meta-input ds-meta-input-hl" style="cursor:default;user-select:none">${metaInputVal || '—'}</span>
          </div>
        </div>
        <div class="ds-meta-seg ds-meta-seg-2">
          <span class="ds-meta-seg-lbl">META 2 <span class="ds-meta-seg-badge">+10%</span>${emp.comissaoMeta2 ? ` <span class="ds-meta-com-badge">${emp.comissaoMeta2}%</span>` : ''}</span>
          <span class="ds-meta-seg-val" id="dsMeta2Val">${meta2Val}</span>
        </div>
        <div class="ds-meta-seg ds-meta-seg-3">
          <span class="ds-meta-seg-lbl">SUPER META <span class="ds-meta-seg-badge">+20%</span>${emp.comissaoSuper ? ` <span class="ds-meta-com-badge ds-meta-com-badge-gold">${emp.comissaoSuper}%</span>` : ''}</span>
          <span class="ds-meta-seg-val" id="dsMetaSuperVal">${superMetaVal}</span>
        </div>
      </div>
      ${isAdmin && PD.metaLoja > 0 ? (emp.omniChannel
        ? `<div class="ds-weight-hint-row"><span class="ds-weight-hint">· Canal Omni: vendas somam no total da loja, mas não recebe fatia da meta</span></div>`
        : `<div class="ds-weight-hint-row"><span class="ds-weight-hint">· Clique em <strong>Part%</strong> para marcar/desmarcar férias do dia${vacDays.length > 0 ? ` · <span style="color:var(--down)">${vacDays.length} dia(s) de férias</span>` : ''}</span></div>`
      ) : ''}
      ${isAdmin && !PD.metaLoja ? `<div class="ds-weight-hint-row"><span class="ds-weight-hint">· Configure a <strong>Meta da Loja</strong> na aba TOTAL para calcular metas automaticamente</span></div>` : ''}
    </div>
    <div class="ds-table-wrap"><table class="ds-table">
      <thead>
        ${_dsGroupHeader(5)}
        <tr>
          <th class="ds-th-dia">Data</th>
          <th class="ds-th-meta">Meta Diária</th><th class="ds-th-meta">Meta Acum</th>
          <th title="Participação % do vendedor neste dia (0% = férias)">Part%</th>
          <th>% Ating</th><th>Desvio R$</th>
          <th class="ds-th-fillable">Valor</th><th>Acumulado</th><th>Projeção</th>
          <th class="ds-th-fillable">Pç</th><th class="ds-th-fillable" title="Atendimentos">Atend</th>
          <th>PA</th><th>PM</th><th>TM</th>
        </tr>
      </thead>
      <tbody></tbody><tfoot></tfoot>
    </table></div>`;

  const tbody = wrap.querySelector('tbody');
  const tfoot = wrap.querySelector('tfoot');

  for (const r of rows) {
    const isVac  = r.dayInfo?.isVacation || false;
    const isWE   = r.dow === 0 || r.dow === 6;
    const trCls  = [isWE ? 'ds-we' : '', r.isToday ? 'ds-today' : '', isVac ? 'ds-vac-day' : ''].filter(Boolean).join(' ');
    const pCls   = r.pctAting != null ? (r.pctAting >= 100 ? 'pf-pos' : r.pctAting >= 80 ? 'ds-warn' : 'pf-neg') : '';
    const dCls   = r.desvio != null ? (r.desvio >= 0 ? 'pf-pos' : 'pf-neg') : '';
    const partPct = r.dayInfo
      ? (r.dayInfo.nActive > 0 ? `${(100 / r.dayInfo.nActive).toFixed(2)}%` : '0.00%')
      : r.w.toFixed(2) + '%';
    const tr = document.createElement('tr');
    tr.className = trCls; tr.dataset.date = r.dateStr;
    tr.innerHTML = `
      <td class="ds-td-dia">${r.d}<small class="ds-dow">${r.DAY_S[r.dow]}</small></td>
      <td class="ds-td-meta">${mensal > 0 ? fBRL(r.metaDia)    : '—'}</td>
      <td class="ds-td-meta">${mensal > 0 ? fBRL(r.metaAccum)  : '—'}</td>
      <td class="ds-td-peso${isAdmin && PD.metaLoja > 0 && !emp.omniChannel ? ' ds-editable' : ''}" data-date="${r.dateStr}" style="${isVac ? 'color:var(--down)' : ''}">${partPct}</td>
      <td class="ds-td-pct ${pCls}">${r.pctAting != null ? fPct(r.pctAting) : '—'}</td>
      <td class="${dCls}">${r.desvio != null ? fBRL(r.desvio) : '—'}</td>
      <td class="ds-td-edit ds-td-fillable${r.entry ? ' ds-has-val' : ''}${syncActive ? ' ds-sync-cell' : ''}" data-field="value"        data-date="${r.dateStr}">${r.entry ? fBRL(r.valor) : '<span class="ds-empty">—</span>'}</td>
      <td class="ds-td-calc">${r.entry ? fBRL(r.realAccum) : '—'}</td>
      <td class="ds-td-calc${r.projecao != null ? (r.projecao >= mensal ? ' pf-pos' : ' pf-neg') : ''}">${r.projecao != null ? fBRL(r.projecao) : '—'}</td>
      <td class="ds-td-edit ds-td-fillable${r.entry && r.pecas > 0 ? ' ds-has-val' : ''}${syncActive ? ' ds-sync-cell' : ''}" data-field="pecas"        data-date="${r.dateStr}">${r.entry && r.pecas > 0 ? fNum(r.pecas) : '<span class="ds-empty">—</span>'}</td>
      <td class="ds-td-edit ds-td-fillable${r.entry && r.atend > 0 ? ' ds-has-val' : ''}${syncActive ? ' ds-sync-cell' : ''}" data-field="atendimentos" data-date="${r.dateStr}">${r.entry && r.atend > 0 ? fNum(r.atend) : '<span class="ds-empty">—</span>'}</td>
      <td class="ds-td-calc${r.pa != null ? (r.pa >= 1.8 ? ' pa-ok' : ' pa-low') : ''}">${r.pa != null ? fDec(r.pa) : '—'}</td>
      <td class="ds-td-calc">${r.pm != null ? fBRL(r.pm) : '—'}</td>
      <td class="ds-td-calc">${r.tm != null ? fBRL(r.tm) : '—'}</td>`;
    tbody.appendChild(tr);
  }

  const sumReal  = rows.reduce((s,r) => s + (r.entry ? r.valor : 0), 0);
  const sumPecas = rows.reduce((s,r) => s + (r.entry ? r.pecas : 0), 0);
  const sumAtend = rows.reduce((s,r) => s + (r.entry ? r.atend : 0), 0);
  const totalW   = rows.reduce((s,r) => s + r.w, 0);
  const pctTot   = mensal > 0 && sumReal > 0 ? sumReal / mensal * 100 : null;
  const lastProj = [...rows].reverse().find(r => r.projecao != null)?.projecao ?? null;
  const totPA    = sumAtend > 0 ? sumPecas / sumAtend : null;
  const totPM    = sumPecas > 0 ? sumReal  / sumPecas : null;
  const totTM    = sumAtend > 0 ? sumReal  / sumAtend : null;
  const totPCls  = pctTot != null ? (pctTot >= 100 ? 'pf-pos' : pctTot >= 80 ? 'ds-warn' : 'pf-neg') : '';
  const tftr = document.createElement('tr');
  tftr.className = 'ds-total-row';
  tftr.innerHTML = `
    <td>TOTAL</td>
    <td>—</td><td class="ds-td-meta ds-td-meta-total">${mensal > 0 ? fBRL(mensal) : '—'}</td>
    <td>${totalW.toFixed(1)}%</td>
    <td class="${totPCls}">${pctTot != null ? fPct(pctTot) : '—'}</td>
    <td>—</td>
    <td>${sumReal > 0 ? fBRL(sumReal) : '—'}</td><td>—</td>
    <td class="${lastProj != null ? (lastProj >= mensal ? 'pf-pos' : 'pf-neg') : ''}">${lastProj != null ? fBRL(lastProj) : '—'}</td>
    <td>${fNum(sumPecas)}</td><td>${fNum(sumAtend)}</td>
    <td class="${totPA != null ? (totPA >= 1.8 ? 'pa-ok' : 'pa-low') : ''}">${totPA != null ? fDec(totPA) : '—'}</td>
    <td>${totPM != null ? fBRL(totPM) : '—'}</td>
    <td>${totTM != null ? fBRL(totTM) : '—'}</td>`;
  tfoot.appendChild(tftr);

  if (isAdmin && PD.metaLoja > 0) {
    wrap.querySelectorAll('.ds-td-peso.ds-editable').forEach(td =>
      td.addEventListener('click', () => toggleVacationDay(emp.id, td.dataset.date)));
  }
  wrap.querySelectorAll('.ds-td-edit').forEach(td =>
    td.addEventListener('click', () => startVendCellEdit(td, emp.id)));

  return wrap;
}

function buildTotalSheet(isAdmin) {
  const { year, month } = PD;
  const emps        = PD.employees;
  const { fBRL, fPct, fNum, fDec } = _dsHelpers();
  const totalMensal = PD.metaLoja > 0
    ? emps.reduce((s,e) => s + computeSellerMensal(e.id), 0)
    : emps.reduce((s,e) => s + (PD.allVsales[e.id]?.meta?.mensal || 0), 0);

  // Build merged entries per date
  const days    = new Date(year, month, 0).getDate();
  const defW    = +(100 / days).toFixed(6);
  const DAY_S   = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
  const today   = new Date();
  const todayStr= `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;

  // ── Check: soma das metas diárias dos vendedores tem que bater com a meta da loja ──
  // Detecta o caso de admissão/desligamento/férias marcado errado (ou esquecido), que faz
  // o divisor (nActive) não corresponder a quem de fato está recebendo fatia da meta naquele dia.
  const empGoals = PD.metaLoja > 0 ? emps.map(e => computeSellerDayGoals(e.id)) : null;
  const metaCheckIssues = [];
  if (empGoals) {
    for (let d = 1; d <= days; d++) {
      const dateStr   = `${year}-${String(month).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
      const w         = PD.weights[dateStr] ?? defW;
      const metaOficial = PD.metaLoja * w / 100;
      const sumIndiv  = empGoals.reduce((s, g) => s + (g?.[dateStr]?.goal || 0), 0);
      const diff      = +(sumIndiv - metaOficial).toFixed(2);
      if (Math.abs(diff) > 0.05) metaCheckIssues.push({ d, dateStr, metaOficial, sumIndiv, diff });
    }
  }

  let rows = [], metaAccum = 0, realAccum = 0;
  for (let d = 1; d <= days; d++) {
    const dateStr = `${year}-${String(month).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const dow     = new Date(year, month - 1, d).getDay();
    const w       = PD.weights[dateStr] ?? defW;
    const metaDia = totalMensal * w / 100;
    metaAccum    += metaDia;
    let valor = 0, pecas = 0, atend = 0, hasEntry = false;
    for (const emp of emps) {
      const e = PD.allVsales[emp.id]?.entries?.[dateStr];
      if (e) { valor += e.value || 0; pecas += e.pecas || 0; atend += e.atendimentos || 0; hasEntry = true; }
    }
    if (hasEntry) realAccum += valor;
    const fluxoDia = PD.fluxo[dateStr] || 0;
    const pctAting = (metaDia > 0 && hasEntry) ? valor / metaDia * 100 : null;
    const desvio   = (metaDia > 0 && hasEntry) ? valor - metaDia : null;
    const projecao = (metaAccum > 0 && realAccum > 0) ? realAccum / metaAccum * totalMensal : null;
    const txConv   = (fluxoDia > 0 && atend > 0) ? atend / fluxoDia * 100 : null;
    const pa  = (pecas > 0 && atend > 0) ? pecas / atend : null;
    const pm  = (pecas > 0 && hasEntry)  ? valor / pecas : null;
    const tm  = (atend > 0 && hasEntry)  ? valor / atend : null;
    rows.push({ d, dateStr, dow, w, metaDia, metaAccum, hasEntry, valor, pecas, atend,
                fluxoDia, realAccum, pctAting, desvio, projecao, txConv, pa, pm, tm,
                isToday: dateStr === todayStr, DAY_S });
  }

  const fmtTier = v => v > 0 ? v.toFixed(2).replace('.',',') : '—';
  const meta2Total     = fmtTier(totalMensal * 1.10);
  const superMetaTotal = fmtTier(totalMensal * 1.10 * 1.20);
  const metaLojaFmt    = PD.metaLoja > 0 ? PD.metaLoja.toFixed(2).replace('.',',') : '';

  const wrap = document.createElement('div');
  wrap.innerHTML = `
    <div class="ds-top-bar">
      <div class="ds-meta-bar">
        <div class="ds-meta-seg ds-meta-seg-1">
          <span class="ds-meta-seg-lbl">META DA LOJA</span>
          ${isAdmin
            ? `<div class="ds-meta-seg-val-wrap">
                 <input type="text" class="ds-meta-input ds-meta-input-hl" id="dsMetaLojaInput" value="${metaLojaFmt}" placeholder="0,00">
                 <button class="ds-meta-save-btn" id="dsMetaLojaSaveBtn">✓</button>
               </div>`
            : `<span class="ds-meta-seg-val">${metaLojaFmt || '—'}</span>`}
        </div>
        <div class="ds-meta-seg ds-meta-seg-2">
          <span class="ds-meta-seg-lbl">META 2 <span class="ds-meta-seg-badge">+10%</span></span>
          <span class="ds-meta-seg-val" id="dsTotalMeta2Val">${meta2Total}</span>
        </div>
        <div class="ds-meta-seg ds-meta-seg-3">
          <span class="ds-meta-seg-lbl">SUPER META <span class="ds-meta-seg-badge">+20%</span></span>
          <span class="ds-meta-seg-val" id="dsTotalSuperVal">${superMetaTotal}</span>
        </div>
      </div>
      ${isAdmin ? `<div class="ds-weight-hint-row"><span class="ds-weight-hint">· Clique em <strong>Peso%</strong> para ajustar ${PD.board === 'site' ? '(só do SITE — dia útil, fim de semana na segunda)' : '(global — vale p/ todas as lojas, menos o SITE)'}</span></div>` : ''}
      ${isAdmin && metaCheckIssues.length > 0 ? `
        <div style="margin-top:8px;padding:8px 12px;border:1px solid var(--down);border-radius:6px;background:color-mix(in srgb, var(--down) 12%, transparent);font-size:12.5px;color:var(--down)">
          ⚠️ A soma das metas diárias dos vendedores não bate com a meta da loja em ${metaCheckIssues.length} dia(s):
          ${metaCheckIssues.map(i => `dia ${i.d} (vendedores ${fBRL(i.sumIndiv)} vs loja ${fBRL(i.metaOficial)}, diff ${i.diff > 0 ? '+' : ''}${fBRL(i.diff)})`).join(' · ')}.
          Verifique férias/admissão/desligamento dos vendedores nesses dias.
        </div>` : ''}
    </div>
    <div class="ds-table-wrap"><table class="ds-table">
      <thead>
        ${_dsGroupHeader(7)}
        <tr>
          <th class="ds-th-dia">Data</th>
          <th class="ds-th-meta">Meta Diária</th><th class="ds-th-meta">Meta Acum</th>
          <th title="Peso % do dia">Peso%</th>
          <th>% Ating</th><th>Desvio R$</th>
          <th class="ds-th-fillable">Valor</th><th>Acumulado</th><th>Projeção</th>
          <th class="ds-th-fillable">Pç</th><th class="ds-th-fillable" title="Atendimentos">Atend</th>
          <th>Fluxo</th><th>Tx Conv</th>
          <th>PA</th><th>PM</th><th>TM</th>
        </tr>
      </thead>
      <tbody></tbody><tfoot></tfoot>
    </table></div>`;

  const tbody = wrap.querySelector('tbody');
  const tfoot = wrap.querySelector('tfoot');

  for (const r of rows) {
    const isWE  = r.dow === 0 || r.dow === 6;
    const trCls = [isWE ? 'ds-we' : '', r.isToday ? 'ds-today' : ''].filter(Boolean).join(' ');
    const pCls  = r.pctAting != null ? (r.pctAting >= 100 ? 'pf-pos' : r.pctAting >= 80 ? 'ds-warn' : 'pf-neg') : '';
    const dCls  = r.desvio != null ? (r.desvio >= 0 ? 'pf-pos' : 'pf-neg') : '';
    const tr = document.createElement('tr');
    tr.className = trCls; tr.dataset.date = r.dateStr;
    tr.innerHTML = `
      <td class="ds-td-dia">${r.d}<small class="ds-dow">${r.DAY_S[r.dow]}</small></td>
      <td class="ds-td-meta">${totalMensal > 0 ? fBRL(r.metaDia)   : '—'}</td>
      <td class="ds-td-meta">${totalMensal > 0 ? fBRL(r.metaAccum) : '—'}</td>
      <td class="ds-td-peso${isAdmin ? ' ds-editable' : ''}" data-date="${r.dateStr}">${r.w.toFixed(2)}%</td>
      <td class="ds-td-pct ${pCls}">${r.pctAting != null ? fPct(r.pctAting) : '—'}</td>
      <td class="${dCls}">${r.desvio != null ? fBRL(r.desvio) : '—'}</td>
      <td class="ds-td-calc ds-td-fillable${r.hasEntry ? ' ds-has-val' : ''}">${r.hasEntry ? fBRL(r.valor) : '—'}</td>
      <td class="ds-td-calc">${r.hasEntry ? fBRL(r.realAccum) : '—'}</td>
      <td class="ds-td-calc${r.projecao != null ? (r.projecao >= totalMensal ? ' pf-pos' : ' pf-neg') : ''}">${r.projecao != null ? fBRL(r.projecao) : '—'}</td>
      <td class="ds-td-calc ds-td-fillable">${r.hasEntry ? fNum(r.pecas) : '—'}</td>
      <td class="ds-td-calc ds-td-fillable">${r.hasEntry ? fNum(r.atend) : '—'}</td>
      <td class="ds-td-edit${r.fluxoDia > 0 ? ' ds-has-val' : ''}" data-field="fluxo" data-date="${r.dateStr}">${r.fluxoDia > 0 ? fNum(r.fluxoDia) : '<span class="ds-empty">—</span>'}</td>
      <td class="ds-td-calc">${r.txConv != null ? fPct(r.txConv) : '—'}</td>
      <td class="ds-td-calc${r.pa != null ? (r.pa >= 1.8 ? ' pa-ok' : ' pa-low') : ''}">${r.pa != null ? fDec(r.pa) : '—'}</td>
      <td class="ds-td-calc">${r.pm != null ? fBRL(r.pm) : '—'}</td>
      <td class="ds-td-calc">${r.tm != null ? fBRL(r.tm) : '—'}</td>`;
    tbody.appendChild(tr);
  }

  const sumReal  = rows.reduce((s,r) => s + (r.hasEntry ? r.valor : 0), 0);
  const sumPecas = rows.reduce((s,r) => s + (r.hasEntry ? r.pecas : 0), 0);
  const sumAtend = rows.reduce((s,r) => s + (r.hasEntry ? r.atend : 0), 0);
  const sumFluxo = rows.reduce((s,r) => s + r.fluxoDia, 0);
  const totalW   = rows.reduce((s,r) => s + r.w, 0);
  const pctTot   = totalMensal > 0 && sumReal > 0 ? sumReal / totalMensal * 100 : null;
  const lastProj = [...rows].reverse().find(r => r.projecao != null)?.projecao ?? null;
  const totTxConv= sumFluxo > 0 && sumAtend > 0 ? sumAtend / sumFluxo * 100 : null;
  const totPA    = sumAtend > 0 ? sumPecas / sumAtend : null;
  const totPM    = sumPecas > 0 ? sumReal  / sumPecas : null;
  const totTM    = sumAtend > 0 ? sumReal  / sumAtend : null;
  const totPCls  = pctTot != null ? (pctTot >= 100 ? 'pf-pos' : pctTot >= 80 ? 'ds-warn' : 'pf-neg') : '';
  const tftr = document.createElement('tr');
  tftr.className = 'ds-total-row';
  tftr.innerHTML = `
    <td>TOTAL</td>
    <td>—</td><td class="ds-td-meta ds-td-meta-total">${totalMensal > 0 ? fBRL(totalMensal) : '—'}</td>
    <td>${totalW.toFixed(1)}%</td>
    <td class="${totPCls}">${pctTot != null ? fPct(pctTot) : '—'}</td>
    <td>—</td>
    <td>${sumReal > 0 ? fBRL(sumReal) : '—'}</td><td>—</td>
    <td class="${lastProj != null ? (lastProj >= totalMensal ? 'pf-pos' : 'pf-neg') : ''}">${lastProj != null ? fBRL(lastProj) : '—'}</td>
    <td>${fNum(sumPecas)}</td><td>${fNum(sumAtend)}</td>
    <td>${fNum(sumFluxo)}</td>
    <td>${totTxConv != null ? fPct(totTxConv) : '—'}</td>
    <td class="${totPA != null ? (totPA >= 1.8 ? 'pa-ok' : 'pa-low') : ''}">${totPA != null ? fDec(totPA) : '—'}</td>
    <td>${totPM != null ? fBRL(totPM) : '—'}</td>
    <td>${totTM != null ? fBRL(totTM) : '—'}</td>`;
  tfoot.appendChild(tftr);

  if (isAdmin) {
    wrap.querySelector('#dsMetaLojaSaveBtn')?.addEventListener('click', () => {
      const raw = wrap.querySelector('#dsMetaLojaInput').value.replace(/[^\d,\.]/g,'').replace(',','.');
      saveMetaLoja(parseFloat(raw) || 0);
    });
    wrap.querySelectorAll('.ds-td-peso.ds-editable').forEach(td =>
      td.addEventListener('click', () => startGlobalWeightEdit(td)));
  }
  wrap.querySelectorAll('.ds-td-edit').forEach(td =>
    td.addEventListener('click', () => startFluxoCellEdit(td)));

  return wrap;
}

function _syncPDToS() {
  if (PD.year !== S.year || PD.month !== S.month) return;
  for (const [empId, data] of Object.entries(PD.allVsales)) S.vsales[empId] = data;
  if (PD.weights && Object.keys(PD.weights).length) Object.assign(PD.board === 'site' ? (S.siteWeights ||= {}) : S.weights, PD.weights);
  renderDashboard();
  _checkWeeklyCelebrations();
}

async function _checkWeeklyCelebrations() {
  const today = new Date();
  const pad = n => String(n).padStart(2,'0');
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth()+1)}-${pad(today.getDate())}`;
  const week = getWeekForDate(todayStr);
  if (week.startStr > todayStr || week.endStr < todayStr) return;

  // Load extra month data if the week spans two months
  const curKey = `${S.year}-${pad(S.month)}`;
  const extraData = {};
  const startDate = new Date(week.startStr + 'T00:00:00');
  const toLoad = new Set();
  for (let i = 0; i < 7; i++) {
    const d = new Date(startDate); d.setDate(d.getDate() + i);
    const mk = `${d.getFullYear()}-${pad(d.getMonth()+1)}`;
    if (mk !== curKey) toLoad.add(mk);
  }
  for (const mk of toLoad) {
    const [y, m] = mk.split('-').map(Number);
    extraData[mk] = await loadMonthData(y, m);
  }
  const extra = Object.keys(extraData).length ? extraData : null;

  const pending = [];

  for (const [bk, bc] of visibleBoards()) {
    const emps = S.employees.filter(e => e.board === bk && (isVend(e) || e.cargo?.toLowerCase().includes('gerente')) && !e.inativo);
    if (!emps.length) continue;
    let totValor = 0, totMeta = 0;

    for (const emp of emps) {
      const k = calcWeekKpis(emp, week, extra);
      totValor += k.valor;
      totMeta  += k.wMeta;

      if (k.hitMeta && k.wMeta > 0) {
        const empKey = `wk-emp-${emp.id}-${week.startStr}`;
        if (!META_ACHIEVED.has(empKey)) {
          META_ACHIEVED.add(empKey);
          pending.push({ label: emp.apelido || emp.name, color: bc.color });
        }
      }
    }

    if (totMeta > 0 && totValor >= totMeta) {
      const storeKey = `wk-store-${bk}-${week.startStr}`;
      if (!META_ACHIEVED.has(storeKey)) {
        META_ACHIEVED.add(storeKey);
        pending.push({ label: bc.label, color: bc.color });
      }
    }
  }

  pending.forEach((cel, i) => {
    setTimeout(() => triggerMetaCelebration(cel.label, cel.color), 350 + i * 1800);
  });
}

async function saveVendedorMeta(empId, mensal) {
  try {
    await apiFetch('POST', `/api/vsales/${PD.year}/${PD.month}/${PD.board}/${empId}/meta`, { mensal });
    if (!PD.allVsales[empId]) PD.allVsales[empId] = { meta: { mensal: 0 }, entries: {} };
    PD.allVsales[empId].meta.mensal = mensal;
    toast('Meta salva ✓');
    renderVendedorSheet();
    _syncPDToS();
  } catch(e) { toast('Erro ao salvar meta: ' + e.message, true); }
}

async function saveMetaLoja(metaLoja) {
  try {
    await apiFetch('POST', `/api/dailysales/${PD.year}/${PD.month}/${PD.board}/meta`, { mensal: metaLoja });
    PD.metaLoja = metaLoja;
    await _saveAllSellerMensals();
    toast('Meta da loja distribuída ✓');
    renderVendedorSheet();
    _syncPDToS();
  } catch(e) { toast('Erro ao salvar meta da loja: ' + e.message, true); }
}

async function _saveAllSellerMensals() {
  await Promise.all(PD.employees.map(async emp => {
    const mensal = computeSellerMensal(emp.id);
    await apiFetch('POST', `/api/vsales/${PD.year}/${PD.month}/${PD.board}/${emp.id}/meta`, { mensal });
    if (!PD.allVsales[emp.id]) PD.allVsales[emp.id] = { meta: { mensal: 0 }, entries: {} };
    PD.allVsales[emp.id].meta.mensal = mensal;
  }));
}

function toggleVacationDay(empId, dateStr) {
  if (!PD.allVsales[empId]) PD.allVsales[empId] = { meta: { mensal: 0 }, entries: {} };
  if (!PD.allVsales[empId].meta.vacationDays) PD.allVsales[empId].meta.vacationDays = [];
  const vd  = PD.allVsales[empId].meta.vacationDays;
  const idx = vd.indexOf(dateStr);
  if (idx >= 0) vd.splice(idx, 1); else vd.push(dateStr);
  saveSellerVacationDays(empId);
}

async function saveSellerVacationDays(empId) {
  const scrollTop = document.querySelector('#dailyBody .ds-table-wrap')?.scrollTop || 0;
  try {
    const vacationDays = PD.allVsales[empId]?.meta?.vacationDays || [];
    await apiFetch('POST', `/api/vsales/${PD.year}/${PD.month}/${PD.board}/${empId}/meta`, { vacationDays });
    await _saveAllSellerMensals();
    toast('Férias atualizadas ✓');
    renderVendedorSheet();
    const tw = document.querySelector('#dailyBody .ds-table-wrap');
    if (tw) tw.scrollTop = scrollTop;
    _syncPDToS();
  } catch(e) { toast('Erro ao salvar férias: ' + e.message, true); }
}

function startVendCellEdit(td, empId) {
  if (PD.boardSettings?.[PD.board]?.microvixSync === true) {
    toast('Sync Microvix ativo — clique em "Manual" para editar manualmente.', true);
    return;
  }
  const field   = td.dataset.field;
  const dateStr = td.dataset.date;
  if (!PD.allVsales[empId]) PD.allVsales[empId] = { meta: { mensal: 0 }, entries: {} };
  const existing = PD.allVsales[empId].entries[dateStr] || {};
  const isValue  = field === 'value';
  const cur      = existing[field] || 0;

  const inp = document.createElement('input');
  inp.type = 'text'; inp.className = 'ds-cell-input';
  inp.placeholder = isValue ? '0,00' : '0';
  inp.value = cur !== 0 ? (isValue ? cur.toFixed(2).replace('.',',') : cur) : '';
  td.innerHTML = ''; td.appendChild(inp);
  inp.focus(); inp.select();

  let committed = false;
  const commit = async () => {
    if (committed) return;
    committed = true;
    const userVal = inp.value;
    let val = isValue
      ? parseFloat(userVal.replace(/\./g,'').replace(',','.')) || 0
      : parseInt(userVal.replace(/\D/g,'')) || 0;
    const merged = { value: existing.value||0, pecas: existing.pecas||0, atendimentos: existing.atendimentos||0 };
    merged[field] = val;
    td.innerHTML = '<span style="opacity:.45;font-size:.75em">💾</span>';
    try {
      if (!merged.value && !merged.pecas && !merged.atendimentos) {
        await apiFetch('DELETE', `/api/vsales/${PD.year}/${PD.month}/${PD.board}/${empId}/${dateStr}`);
        delete PD.allVsales[empId].entries[dateStr];
      } else {
        await apiFetch('PUT', `/api/vsales/${PD.year}/${PD.month}/${PD.board}/${empId}/${dateStr}`, merged);
        PD.allVsales[empId].entries[dateStr] = merged;
      }
      _renderKeepScroll();
      _syncPDToS();
    } catch(e) {
      toast('Erro ao salvar — tente novamente', true);
      committed = false;
      const inp2 = document.createElement('input');
      inp2.type = 'text'; inp2.className = 'ds-cell-input';
      inp2.value = userVal;
      td.innerHTML = ''; td.appendChild(inp2);
      inp2.focus(); inp2.select();
      inp2.addEventListener('blur', commit2);
      inp2.addEventListener('keydown', e => { if (e.key==='Enter') inp2.blur(); if (e.key==='Escape') _renderKeepScroll(); });
      function commit2() { inp2.removeEventListener('blur', commit2); commit(); }
    }
  };
  inp.addEventListener('blur', commit);
  inp.addEventListener('keydown', e => { if (e.key==='Enter') { e.preventDefault(); inp.blur(); } if (e.key==='Escape') _renderKeepScroll(); });
}

function _renderKeepScroll() {
  const tw = document.querySelector('#dailyBody .ds-table-wrap');
  const scrollTop = tw?.scrollTop || 0;
  renderVendedorSheet();
  const tw2 = document.querySelector('#dailyBody .ds-table-wrap');
  if (tw2) tw2.scrollTop = scrollTop;
}

function startFluxoCellEdit(td) {
  const dateStr = td.dataset.date;
  const cur = PD.fluxo[dateStr] || 0;
  const inp = document.createElement('input');
  inp.type = 'text'; inp.className = 'ds-cell-input';
  inp.placeholder = '0'; inp.value = cur > 0 ? cur : '';
  td.innerHTML = ''; td.appendChild(inp);
  inp.focus(); inp.select();

  let committed = false;
  const commit = async () => {
    if (committed) return;
    committed = true;
    const val = parseInt(inp.value.replace(/\D/g,'')) || 0;
    try {
      await apiFetch('PUT', `/api/storefluxo/${PD.year}/${PD.month}/${PD.board}/${dateStr}`, { value: val });
      if (val === 0) delete PD.fluxo[dateStr]; else PD.fluxo[dateStr] = val;
      _renderKeepScroll();
      _syncPDToS();
    } catch(e) {
      toast('Erro ao salvar — tente novamente', true);
      committed = false;
    }
  };
  inp.addEventListener('blur', commit);
  inp.addEventListener('keydown', e => { if (e.key==='Enter') { e.preventDefault(); inp.blur(); } if (e.key==='Escape') _renderKeepScroll(); });
}

function startGlobalWeightEdit(td) {
  const dateStr = td.dataset.date;
  const days    = new Date(PD.year, PD.month, 0).getDate();
  const defW    = +(100 / days).toFixed(6);
  const cur     = PD.weights[dateStr] ?? defW;
  const inp = document.createElement('input');
  inp.type = 'number'; inp.className = 'ds-cell-input';
  inp.value = cur.toFixed(2); inp.step = '0.01'; inp.min = '0'; inp.max = '100';
  inp.style.width = '65px';
  td.innerHTML = ''; td.appendChild(inp);
  inp.focus(); inp.select();

  const commit = async () => {
    const val = parseFloat(inp.value) || defW;
    PD.weights[dateStr] = val;
    try {
      await apiFetch('POST', `/api/weights/${PD.year}/${PD.month}${PD.board === 'site' ? '?board=site' : ''}`, { weights: PD.weights });
    } catch(e) { toast('Erro ao salvar peso: ' + e.message, true); }
    renderVendedorSheet();
    _syncPDToS();
  };
  inp.addEventListener('blur', commit);
  inp.addEventListener('keydown', e => { if (e.key==='Enter') inp.blur(); if (e.key==='Escape') renderVendedorSheet(); });
}

// ── Weights modal ──────────────────────────────────────────────────────────
function openWeightsModal() {
  const { year, month } = PD;
  const days   = new Date(year, month, 0).getDate();
  const defW   = +(100 / days).toFixed(6);
  const DAY_S  = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
  document.getElementById('weightsMonthLbl').textContent = `${MONTHS_PT[month-1]} ${year}${PD.board === 'site' ? ' · SITE' : ''}`;

  let html = '<div class="weights-grid">';
  for (let d = 1; d <= days; d++) {
    const dateStr = `${year}-${String(month).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const dow     = new Date(year, month - 1, d).getDay();
    const isWE    = dow === 0 || dow === 6;
    const val     = (PD.weights[dateStr] ?? defW).toFixed(2);
    html += `<div class="wg-row${isWE ? ' wg-we' : ''}">
      <span class="wg-day">${String(d).padStart(2,'0')}</span>
      <span class="wg-dow">${DAY_S[dow]}</span>
      <input type="number" class="wg-input" data-date="${dateStr}" value="${val}" min="0" max="100" step="0.01">
      <span class="wg-pct">%</span>
    </div>`;
  }
  html += '</div>';
  document.getElementById('weightsBody').innerHTML = html;
  document.getElementById('weightsModal').classList.remove('hidden');
  updateWeightsTotal();

  document.querySelectorAll('.wg-input').forEach(inp =>
    inp.addEventListener('input', updateWeightsTotal));
}

function updateWeightsTotal() {
  const inputs = document.querySelectorAll('.wg-input');
  let total = 0;
  inputs.forEach(inp => { total += parseFloat(inp.value) || 0; });
  const el  = document.getElementById('weightsTotalVal');
  el.textContent = total.toFixed(2) + '%';
  const diff = Math.abs(total - 100);
  el.style.color = diff < 0.01 ? 'var(--up)' : diff < 1 ? 'var(--warn)' : 'var(--down)';
}

function closeWeightsModal() {
  document.getElementById('weightsModal').classList.add('hidden');
}

async function saveWeights() {
  const inputs  = document.querySelectorAll('.wg-input');
  const weights = {};
  let total = 0;
  inputs.forEach(inp => { const v = parseFloat(inp.value) || 0; weights[inp.dataset.date] = v; total += v; });
  if (Math.abs(total - 100) >= 0.05) {
    toast(`A soma dos pesos é ${total.toFixed(2)}% — precisa ser exatamente 100% para salvar.`, true);
    return;
  }
  try {
    await apiFetch('POST', `/api/weights/${PD.year}/${PD.month}${PD.board === 'site' ? '?board=site' : ''}`, { weights });
    PD.weights = weights;
    toast('Pesos salvos ✓');
    closeWeightsModal();
    renderVendedorSheet();
    _syncPDToS();
  } catch(e) { toast('Erro ao salvar pesos: ' + e.message, true); }
}

function distribuirIgualmente() {
  const inputs = document.querySelectorAll('.wg-input');
  const w = (100 / inputs.length).toFixed(2);
  inputs.forEach(inp => { inp.value = w; });
  updateWeightsTotal();
}

function initWeightsModal() {
  document.getElementById('weightsClose').addEventListener('click', closeWeightsModal);
  document.getElementById('weightsEqBtn').addEventListener('click', distribuirIgualmente);
  document.getElementById('weightsSaveBtn').addEventListener('click', saveWeights);
  document.getElementById('weightsModal').addEventListener('click', e => {
    if (e.target.id === 'weightsModal') closeWeightsModal();
  });
}

// ── Folgas calendar ────────────────────────────────────────────────────────
const FC = { year: null, month: null, employees: [], folgas: [], ausencias: [], filterBoard: null, tab: 'calendario' };
const DAY_PT = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];

async function openFolgas() {
  if (!FC.year) { const n = new Date(); FC.year = n.getFullYear(); FC.month = n.getMonth() + 1; }
  document.getElementById('folgasOverlay').classList.remove('hidden');
  await loadFolgasData();
}

function closeFolgas() {
  document.getElementById('folgasOverlay').classList.add('hidden');
}

async function loadFolgasData() {
  try {
    const [emps, folgas, ausencias] = await Promise.all([
      apiFetch('GET', '/api/employees'),
      apiFetch('GET', `/api/folgas/${FC.year}/${FC.month}`),
      apiFetch('GET', '/api/ausencias'),
    ]);
    const _fcMk = `${FC.year}-${String(FC.month).padStart(2, '0')}`;
    FC.employees = emps.map(e => _comLojaDoMes(e, _fcMk));
    FC.folgas    = folgas;
    FC.ausencias = ausencias;
    updateFolgasLabel();
    updateFolgasFilterAndForm();
    _renderFolgasActiveTab();
  } catch (e) { toast('Erro ao carregar folgas: ' + e.message, true); }
}

function _renderFolgasActiveTab() {
  const tableWrap = document.getElementById('folgasTableWrap');
  const atBody    = document.getElementById('folgasAtestadosBody');
  const ferBody   = document.getElementById('folgasFeriasBody');
  const toolbar   = document.getElementById('folgasToolbar');

  [tableWrap, atBody, ferBody].forEach(el => el?.classList.add('hidden'));

  if (FC.tab === 'calendario') {
    tableWrap?.classList.remove('hidden');
    renderFolgasTable();
  } else if (FC.tab === 'atestados') {
    atBody?.classList.remove('hidden');
    _renderAusenciasView(atBody, 'atestado');
  } else if (FC.tab === 'ferias') {
    ferBody?.classList.remove('hidden');
    _renderAusenciasView(ferBody, 'ferias');
  }
}

function updateFolgasLabel() {
  document.getElementById('folgasMonthLbl').textContent = `${MONTHS_PT[FC.month - 1]} ${FC.year}`;
}

function updateFolgasFilterAndForm() {
  const filterSel = document.getElementById('folgasBoardFilter');
  const isAdmin   = !S.user?.board;

  if (isAdmin) {
    filterSel.style.display = '';
    filterSel.innerHTML = '<option value="">Todas as lojas</option>' +
      Object.entries(BOARDS).map(([k,v]) =>
        `<option value="${k}" ${FC.filterBoard===k?'selected':''}>${v.label}</option>`).join('');
  } else {
    filterSel.style.display = 'none';
  }
}

function renderFolgasTable() {
  const table = document.getElementById('folgasTable');
  const today = new Date();
  const todayStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
  const daysInMonth = new Date(FC.year, FC.month, 0).getDate();
  const emps = (FC.filterBoard
    ? FC.employees.filter(e => e.board === FC.filterBoard)
    : FC.employees
  ).filter(e => !e.inativo);

  // Folga lookup: "empId-date" → folgaId
  const fMap = {};
  for (const f of FC.folgas) fMap[`${f.employeeId}-${f.date}`] = f.id;

  if (emps.length === 0) {
    table.innerHTML = `<tbody><tr class="folgas-empty-row"><td colspan="${daysInMonth+1}">
      Nenhum funcionário cadastrado.<br>Cadastre em <strong>Cadastro de Funcionários</strong>.
    </td></tr></tbody>`;
    return;
  }

  // Header
  let html = '<thead><tr><th class="emp-h">Funcionário</th>';
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${FC.year}-${String(FC.month).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    const dow  = new Date(FC.year, FC.month - 1, d).getDay();
    const isWE = dow === 0 || dow === 6;
    const isToday = date === todayStr;
    html += `<th class="day-h${isWE?' weekend':''}${isToday?' today-col':''}">${d}<br><small>${DAY_PT[dow]}</small></th>`;
  }
  html += '</tr></thead><tbody>';

  // Rows
  for (const emp of emps) {
    const color = BOARDS[emp.board]?.color || 'var(--muted)';
    const storeLabel = BOARDS[emp.board]?.label || '';
    html += `<tr>
      <td class="emp-col-td">
        <div class="emp-col">
          <span class="emp-dot" style="background:${color}"></span>
          <span class="emp-name">${emp.name}</span>
          ${!S.user?.board ? `<span class="emp-store">${storeLabel}</span>` : ''}
        </div>
      </td>`;
    for (let d = 1; d <= daysInMonth; d++) {
      const date = `${FC.year}-${String(FC.month).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
      const dow  = new Date(FC.year, FC.month - 1, d).getDay();
      const isWE = dow === 0 || dow === 6;
      const isToday = date === todayStr;
      const fid  = fMap[`${emp.id}-${date}`];
      const bg   = fid ? `background:${color}30` : '';
      html += `<td class="day-cell${isWE?' weekend':''}${isToday?' today-col':''}${fid?' folga':''}"
        data-emp="${emp.id}" data-date="${date}" data-fid="${fid||''}"
        style="${bg}">
        ${fid ? `<span style="color:${color}">●</span>` : ''}
      </td>`;
    }
    html += '</tr>';
  }
  html += '</tbody>';
  table.innerHTML = html;

  // Cell click → toggle
  table.querySelectorAll('.day-cell').forEach(td => {
    td.addEventListener('click', () =>
      toggleFolga(parseInt(td.dataset.emp), td.dataset.date,
        td.dataset.fid ? parseInt(td.dataset.fid) : null, td));
  });

}

async function toggleFolga(empId, date, existingFid, cell) {
  const emp = FC.employees.find(e => e.id === empId);
  if (!emp) return;
  const color = BOARDS[emp.board]?.color || 'var(--muted)';
  try {
    if (existingFid) {
      await apiFetch('DELETE', `/api/folgas/${existingFid}`);
      FC.folgas = FC.folgas.filter(f => f.id !== existingFid);
      cell.classList.remove('folga');
      cell.style.background = '';
      cell.innerHTML = '';
      cell.dataset.fid = '';
    } else {
      const f = await apiFetch('POST', '/api/folgas', { employeeId: empId, date });
      FC.folgas.push(f);
      cell.classList.add('folga');
      cell.style.background = color + '30';
      cell.innerHTML = `<span style="color:${color}">●</span>`;
      cell.dataset.fid = f.id;
    }
  } catch (e) { toast('Erro: ' + e.message, true); }
}

// ── Dados para Folha ───────────────────────────────────────────────────────
function _openDadosFolhaView(body) {
  const board = S.user?.board || FC.filterBoard;
  if (!board) {
    body.innerHTML = '<div style="padding:1.5rem;color:var(--muted);font-size:.875rem;text-align:center">Selecione uma loja no filtro acima para ver os dados para folha.</div>';
    return;
  }
  _renderDadosFolha(body, board, FC.year, FC.month);
}

async function _renderDadosFolha(body, board, year, month, empsList) {
  body.innerHTML = '<div style="color:var(--muted);font-size:.85rem;padding:1.5rem">Carregando…</div>';
  let data;
  try {
    data = await apiFetch('GET', `/api/dados-folha/${year}/${month}/${board}`);
  } catch(e) {
    body.innerHTML = `<div style="color:var(--down);padding:1rem">Erro: ${e.message}</div>`;
    return;
  }

  let feriados  = (data.feriados  || []).map(f => ({ ...f }));
  let extensoes = (data.extensoes || []).map(f => ({ ...f }));
  let faltas    = (data.faltas    || []).map(f => ({ ...f }));
  let vr        = data.vr        || '';
  let abertura  = data.abertura  || '';
  let instagram = data.instagram || '';
  let obs       = data.obs       || '';

  const sourceEmps = empsList || FC.employees;
  // "Inativo" é a foto de hoje: quem saiu no mês exibido ainda precisa de falta,
  // feriado e extensão lançados para a folha. Mesma regra do folhaEmployeesDoMes
  // no servidor — admitido até o fim do mês e desligado a partir do começo dele.
  const _mesIni = `${year}-${String(month).padStart(2,'0')}-01`;
  const _mesFim = `${year}-${String(month).padStart(2,'0')}-${String(new Date(year, month, 0).getDate()).padStart(2,'0')}`;
  const boardEmps = sourceEmps.filter(e => {
    if (e.inativo && !e.desligamento) return false;
    return _naLojaNoPeriodo(e, board, _mesIni, _mesFim);
  });
  const boardLabel = BOARDS[board]?.label || board;
  const monthLabel = `${MONTHS_PT[month-1]} ${year}`;

  // A folha liga pelo id: { id, nome } em cada lançamento. Apelido repetido no mês
  // mostra o nome completo. Lançamento antigo só tem o nome; o que não casa com
  // ninguém do mês continua gravado como veio.
  const _rotulo = e => {
    const n = e.apelido || e.name;
    return boardEmps.filter(x => (x.apelido || x.name) === n).length > 1 ? e.name : n;
  };
  const _normNome = s => String(s || '').trim().toUpperCase();
  const _pessoa = (id, nome) => {
    const e = boardEmps.find(x => x.id === id)
      || (nome ? boardEmps.find(x => [x.apelido, x.name].some(n => _normNome(n) === _normNome(nome))) : null);
    return e ? { id: e.id, nome: _rotulo(e) } : { id: id || null, nome: nome || '' };
  };
  const _pessoaDoId = v => {
    const e = boardEmps.find(x => String(x.id) === String(v));
    return e ? { id: e.id, nome: _rotulo(e) } : { id: null, nome: '' };
  };
  const _comPessoas = f => ({ ...f, pessoas: (f.colaboradores || []).map((n, i) => _pessoa(f.empIds?.[i], n)) });
  feriados  = feriados.map(_comPessoas);
  extensoes = extensoes.map(_comPessoas);
  faltas    = faltas.map(f => ({ ...f, pessoa: _pessoa(f.empId, f.colaborador) }));
  vr        = _pessoa(data.vrId, vr);
  abertura  = _pessoa(data.aberturaId, abertura);
  instagram = _pessoa(data.instagramId, instagram);
  const _marcar = (f, chk) => {
    const p = _pessoaDoId(chk.dataset.id);
    f.pessoas = (f.pessoas || []).filter(x => x.id !== p.id);
    if (chk.checked) f.pessoas.push(p);
  };

  function _empOpts(selected) {
    return `<option value="">— nenhum —</option>` +
      boardEmps.map(e => `<option value="${e.id}"${selected?.id === e.id ? ' selected' : ''}>${_escHtml(_rotulo(e))}</option>`).join('');
  }

  function _feriadoHtml(f, i) {
    const checked = new Set((f.pessoas || []).map(p => p.id));
    return `<div class="df-entry" data-feriado="${i}">
      <div class="df-entry-top">
        <label class="df-resp-label" style="white-space:nowrap">Data:</label>
        <input type="date" class="df-date df-feriado-date" value="${f.date||''}" data-idx="${i}">
        <button class="df-remove-btn" data-feriado-rm="${i}" title="Remover">✕</button>
      </div>
      <div class="df-entry-label">Quem trabalhou:</div>
      <div class="df-emp-checks">
        ${boardEmps.length ? boardEmps.map(e => `<label class="df-chk-label">
            <input type="checkbox" class="df-feriado-chk" data-feriado-idx="${i}" data-id="${e.id}"${checked.has(e.id) ? ' checked' : ''}>
            <span>${_escHtml(_rotulo(e))}</span>
          </label>`).join('') : '<span style="color:var(--muted);font-size:.8rem">Nenhum funcionário cadastrado</span>'}
      </div>
    </div>`;
  }

  function _faltaHtml(f, i) {
    return `<div class="df-entry df-falta-row" data-falta="${i}">
      <input type="date" class="df-date df-falta-date" value="${f.date||''}" data-idx="${i}">
      <select class="df-emp-sel df-falta-emp" data-idx="${i}">${_empOpts(f.pessoa)}</select>
      <button class="df-remove-btn" data-falta-rm="${i}" title="Remover">✕</button>
    </div>`;
  }

  function _extensaoHtml(f, i) {
    const checked = new Set((f.pessoas || []).map(p => p.id));
    return `<div class="df-entry" data-extensao="${i}">
      <div class="df-entry-top">
        <label class="df-resp-label" style="white-space:nowrap">Data:</label>
        <input type="date" class="df-date df-ext-date" value="${f.date||''}" data-idx="${i}">
        <button class="df-remove-btn" data-ext-rm="${i}" title="Remover">✕</button>
      </div>
      <div class="df-entry-label">Quem ficou:</div>
      <div class="df-emp-checks">
        ${boardEmps.length ? boardEmps.map(e => `<label class="df-chk-label">
            <input type="checkbox" class="df-ext-chk" data-ext-idx="${i}" data-id="${e.id}"${checked.has(e.id) ? ' checked' : ''}>
            <span>${_escHtml(_rotulo(e))}</span>
          </label>`).join('') : '<span style="color:var(--muted);font-size:.8rem">Nenhum funcionário cadastrado</span>'}
      </div>
    </div>`;
  }

  function render() {
    body.innerHTML = `<div class="df-wrap">
      <div class="df-title">${boardLabel} — ${monthLabel}</div>
      <div style="font-size:.78rem;color:var(--muted);margin:-.25rem 0 .75rem">Feriados, extensões, faltas e os responsáveis da loja entram direto na folha de pagamento do mês.</div>

      <div class="df-section">
        <div class="df-sec-hdr">
          <span>Feriados</span>
          <button class="df-add-btn" id="dfAddFeriado">+ Feriado</button>
        </div>
        <div id="dfFeriadoList">
          ${feriados.length ? feriados.map(_feriadoHtml).join('') : '<div class="df-empty">Nenhum feriado informado</div>'}
        </div>
      </div>

      <div class="df-section">
        <div class="df-sec-hdr">
          <span>Extensão de Horário</span>
          <button class="df-add-btn" id="dfAddExtensao">+ Extensão</button>
        </div>
        <div id="dfExtensaoList">
          ${extensoes.length ? extensoes.map(_extensaoHtml).join('') : '<div class="df-empty">Nenhuma extensão informada</div>'}
        </div>
      </div>

      <div class="df-section">
        <div class="df-sec-hdr">
          <span>Faltas</span>
          <button class="df-add-btn" id="dfAddFalta">+ Falta</button>
        </div>
        <div id="dfFaltaList">
          ${faltas.length ? faltas.map(_faltaHtml).join('') : '<div class="df-empty">Nenhuma falta informada</div>'}
        </div>
      </div>

      <div class="df-section">
        <div class="df-sec-hdr"><span>Responsáveis da Loja</span></div>
        <div class="df-resp-grid">
          <div class="df-resp-row"><label class="df-resp-label">VR da loja</label><select class="df-emp-sel" id="dfVr">${_empOpts(vr)}</select></div>
          <div class="df-resp-row"><label class="df-resp-label">Abertura da loja</label><select class="df-emp-sel" id="dfAbertura">${_empOpts(abertura)}</select></div>
          <div class="df-resp-row"><label class="df-resp-label">Instagram da loja</label><select class="df-emp-sel" id="dfInstagram">${_empOpts(instagram)}</select></div>
        </div>
      </div>

      <div class="df-section">
        <div class="df-sec-hdr"><span>Observações</span></div>
        <textarea class="df-obs" id="dfObs" placeholder="O que a folha precisa saber e não cabe nos campos acima — atraso, troca de turno, acerto combinado, atestado entregue…">${_escHtml(obs)}</textarea>
      </div>

      <button class="df-save-btn" id="dfSaveBtn">Salvar</button>
    </div>`;

    body.querySelector('#dfAddFeriado').addEventListener('click', () => {
      feriados.push({ date: '', colaboradores: [] });
      render();
    });
    body.querySelector('#dfAddExtensao').addEventListener('click', () => {
      extensoes.push({ date: '', colaboradores: [] });
      render();
    });
    body.querySelector('#dfAddFalta').addEventListener('click', () => {
      faltas.push({ date: '', colaborador: '' });
      render();
    });
    body.querySelectorAll('[data-feriado-rm]').forEach(btn => {
      btn.addEventListener('click', () => { feriados.splice(parseInt(btn.dataset.feriadoRm), 1); render(); });
    });
    body.querySelectorAll('[data-ext-rm]').forEach(btn => {
      btn.addEventListener('click', () => { extensoes.splice(parseInt(btn.dataset.extRm), 1); render(); });
    });
    body.querySelectorAll('[data-falta-rm]').forEach(btn => {
      btn.addEventListener('click', () => { faltas.splice(parseInt(btn.dataset.faltaRm), 1); render(); });
    });
    body.querySelectorAll('.df-feriado-date').forEach(inp => {
      inp.addEventListener('change', () => { feriados[parseInt(inp.dataset.idx)].date = inp.value; });
    });
    body.querySelectorAll('.df-feriado-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        const f = feriados[parseInt(chk.dataset.feriadoIdx)];
        if (f) _marcar(f, chk);
      });
    });
    body.querySelectorAll('.df-ext-date').forEach(inp => {
      inp.addEventListener('change', () => { extensoes[parseInt(inp.dataset.idx)].date = inp.value; });
    });
    body.querySelectorAll('.df-ext-chk').forEach(chk => {
      chk.addEventListener('change', () => {
        const f = extensoes[parseInt(chk.dataset.extIdx)];
        if (f) _marcar(f, chk);
      });
    });
    body.querySelectorAll('.df-falta-date').forEach(inp => {
      inp.addEventListener('change', () => { faltas[parseInt(inp.dataset.idx)].date = inp.value; });
    });
    body.querySelectorAll('.df-falta-emp').forEach(sel => {
      sel.addEventListener('change', () => { faltas[parseInt(sel.dataset.idx)].pessoa = _pessoaDoId(sel.value); });
    });
    body.querySelector('#dfVr').addEventListener('change', e => { vr = _pessoaDoId(e.target.value); });
    body.querySelector('#dfAbertura').addEventListener('change', e => { abertura = _pessoaDoId(e.target.value); });
    body.querySelector('#dfInstagram').addEventListener('change', e => { instagram = _pessoaDoId(e.target.value); });
    // 'input': o render() é refeito a cada linha adicionada/removida, e o texto
    // digitado só sobrevive se a variável já estiver atualizada na hora.
    body.querySelector('#dfObs').addEventListener('input', e => { obs = e.target.value; });

    body.querySelector('#dfSaveBtn').addEventListener('click', async () => {
      const btn = body.querySelector('#dfSaveBtn');
      btn.disabled = true;
      try {
        const _grupo = f => ({ date: f.date, colaboradores: (f.pessoas || []).map(p => p.nome), empIds: (f.pessoas || []).map(p => p.id) });
        const payload = {
          feriados:  feriados.filter(f => f.date).map(_grupo),
          extensoes: extensoes.filter(f => f.date).map(_grupo),
          faltas:    faltas.filter(f => f.date && f.pessoa?.nome).map(f => ({ date: f.date, colaborador: f.pessoa.nome, empId: f.pessoa.id })),
          vr: vr.nome, vrId: vr.id, abertura: abertura.nome, aberturaId: abertura.id, instagram: instagram.nome, instagramId: instagram.id,
          obs: obs.trim(),
        };
        await apiFetch('POST', `/api/dados-folha/${year}/${month}/${board}`, payload);
        toast('Dados salvos ✓');
      } catch(e) { toast('Erro: ' + e.message, true); }
      finally { btn.disabled = false; }
    });
  }

  render();
}

// ── Atestados / Férias ────────────────────────────────────────────────────

function _renderAusenciasView(body, tipo) {
  const isAdmin   = !S.user?.board;
  const userBoard = S.user?.board;
  const STORE_BOARDS = Object.keys(BOARDS).filter(b => b && b !== 'escritorio');
  const label = tipo === 'atestado' ? 'Atestado Médico' : 'Férias';
  const emoji = tipo === 'atestado' ? '🏥' : '🏖';

  function boardEmpsFor(board) {
    return FC.employees.filter(e => e.board === board && !e.inativo);
  }

  function getFilterBoard() {
    return userBoard || FC.filterBoard || '';
  }

  function fmtDate(d) {
    if (!d) return '—';
    const [y, m, day] = d.split('-');
    return `${day}/${m}/${y}`;
  }

  function filteredItems() {
    let items = (FC.ausencias || []).filter(x => x.tipo === tipo);
    const fb = getFilterBoard();
    if (fb) items = items.filter(x => x.board === fb);
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  function render() {
    const fb   = getFilterBoard();
    const emps = fb ? boardEmpsFor(fb) : [];
    const items = filteredItems();
    const boardColor = fb ? (BOARDS[fb]?.color || 'var(--muted)') : 'var(--muted)';
    const boardLbl   = fb ? (BOARDS[fb]?.label || fb) : '';

    body.innerHTML = `<div class="aus-wrap">
      <div class="aus-form-card">
        <div class="aus-form-title">${emoji} Novo ${label}${boardLbl ? ` — ${boardLbl}` : ''}</div>
        ${!fb && isAdmin ? `<div class="aus-no-board">Selecione uma loja no filtro acima para adicionar.</div>` : `
        <div class="aus-form-grid">
          <div class="ret-field">
            <label>Funcionário</label>
            <select id="ausColab">
              <option value="">— selecione —</option>
              ${emps.map(e => {
                const n = e.apelido || e.name;
                const repetido = emps.filter(x => (x.apelido || x.name) === n).length > 1;
                return `<option value="${e.id}">${_escHtml(repetido ? e.name : n)}</option>`;
              }).join('')}
              <option value="__outro">Outro (digitar)</option>
            </select>
          </div>
          <div class="ret-field" id="ausColabOutroWrap" style="display:none">
            <label>Nome</label>
            <input type="text" id="ausColabOutro" placeholder="Nome do funcionário">
          </div>
          <div class="ret-field">
            <label>Data início</label>
            <input type="date" id="ausInicio">
          </div>
          <div class="ret-field">
            <label>Data fim</label>
            <input type="date" id="ausFim">
          </div>
          <div class="ret-field" style="grid-column:1/-1">
            <label>Observação (opcional)</label>
            <textarea id="ausObs" rows="2" maxlength="400" placeholder="Detalhes adicionais…"></textarea>
          </div>
        </div>
        <button class="ret-submit-btn" id="ausSubmitBtn" style="margin-top:.5rem">Registrar ${label}</button>`}
      </div>

      <div class="aus-list">
        <div class="aus-list-title">${items.length ? `${items.length} registro${items.length>1?'s':''}` : 'Nenhum registro'}</div>
        ${items.map(r => {
          const sc = BOARDS[r.board]?.color || 'var(--muted)';
          const sl = BOARDS[r.board]?.label || r.board;
          return `<div class="aus-card">
            <div class="aus-card-top">
              ${isAdmin ? `<span class="aus-board" style="color:${sc}">${sl}</span>` : ''}
              <span class="aus-colab">${_escHtml(r.colaborador)}</span>
              <span class="aus-period">${fmtDate(r.dataInicio)} → ${fmtDate(r.dataFim)}</span>
              <button class="nf-del-btn aus-del-btn" data-id="${r.id}" title="Remover">✕</button>
            </div>
            ${r.observacao ? `<div class="aus-obs">"${_escHtml(r.observacao)}"</div>` : ''}
            <div class="aus-meta">registrado por ${_escHtml(r.createdBy)} · ${new Date(r.createdAt).toLocaleDateString('pt-BR')}</div>
          </div>`;
        }).join('')}
      </div>
    </div>`;

    const colabSel = body.querySelector('#ausColab');
    if (colabSel) {
      colabSel.addEventListener('change', function() {
        body.querySelector('#ausColabOutroWrap').style.display = this.value === '__outro' ? '' : 'none';
      });
    }

    body.querySelector('#ausSubmitBtn')?.addEventListener('click', async () => {
      const selEl = body.querySelector('#ausColab');
      const sel   = selEl.value;
      const outro = sel === '__outro';
      const colaborador = outro ? body.querySelector('#ausColabOutro').value.trim() : (sel ? selEl.selectedOptions[0].textContent : '');
      const dataInicio  = body.querySelector('#ausInicio').value;
      const dataFim     = body.querySelector('#ausFim').value;
      const observacao  = body.querySelector('#ausObs').value.trim();

      if (!colaborador) { toast('Selecione o funcionário', true); return; }
      if (!dataInicio)  { toast('Informe a data de início', true); return; }
      if (!dataFim)     { toast('Informe a data de fim', true); return; }
      if (dataFim < dataInicio) { toast('Data fim anterior à data início', true); return; }

      const btn = body.querySelector('#ausSubmitBtn');
      btn.disabled = true;
      try {
        const item = await apiFetch('POST', '/api/ausencias', {
          tipo, colaborador, empId: sel && !outro ? parseInt(sel) : null, dataInicio, dataFim, observacao,
          board: fb,
        });
        FC.ausencias = [...(FC.ausencias || []), item];
        toast(`${label} registrado ✓`);
        render();
      } catch(e) { toast('Erro: ' + e.message, true); btn.disabled = false; }
    });

    body.querySelectorAll('.aus-del-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Remover este registro?')) return;
        const id = parseInt(btn.dataset.id);
        await apiFetch('DELETE', `/api/ausencias/${id}`).catch(() => {});
        FC.ausencias = FC.ausencias.filter(x => x.id !== id);
        render();
      });
    });
  }
  render();
}

// ── CONFERÊNCIA DE CAIXA ────────────────────────────────────────────────────
function initCaixaConf() {
  const overlay  = document.getElementById('caixaConfOverlay');
  const closeBtn = document.getElementById('caixaConfClose');
  const buscarBtn = document.getElementById('caixaConfBuscarBtn');
  document.getElementById('caixaConfBtn').addEventListener('click', openCaixaConf);
  closeBtn.addEventListener('click', () => overlay.classList.add('hidden'));
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.classList.add('hidden'); });
  buscarBtn.addEventListener('click', () => loadCaixaConf());
}

function openCaixaConf() {
  const overlay  = document.getElementById('caixaConfOverlay');
  const boardSel = document.getElementById('caixaConfBoard');
  const dateInp  = document.getElementById('caixaConfDate');
  const isAdmin  = !S.user?.board;
  const brt = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const todayBRT = `${brt.getUTCFullYear()}-${String(brt.getUTCMonth()+1).padStart(2,'0')}-${String(brt.getUTCDate()).padStart(2,'0')}`;
  if (!dateInp.value) dateInp.value = todayBRT;
  if (isAdmin) {
    boardSel.style.display = '';
    if (!boardSel.options.length) {
      for (const [k, v] of Object.entries(BOARDS)) {
        if (k === 'site') continue;
        const opt = document.createElement('option');
        opt.value = k; opt.textContent = v.label;
        boardSel.appendChild(opt);
      }
    }
  } else { boardSel.style.display = 'none'; }
  overlay.classList.remove('hidden');
  loadCaixaConf();
}

async function loadCaixaConf() {
  const body     = document.getElementById('caixaConfBody');
  const boardSel = document.getElementById('caixaConfBoard');
  const dateInp  = document.getElementById('caixaConfDate');
  const buscarBtn = document.getElementById('caixaConfBuscarBtn');
  const isAdmin  = !S.user?.board;
  const board = isAdmin ? (boardSel.value || Object.keys(BOARDS).find(k => k !== 'site')) : S.user.board;
  const date  = dateInp.value;
  if (!board || !date) return;
  body.innerHTML = '<div class="trans-loading">Buscando dados do Microvix…</div>';
  buscarBtn.disabled = true;
  try {
    const data = await apiFetch('GET', `/api/conferencia-caixa?board=${board}&date=${date}`);
    const totalDiario = S.employees
      .filter(e => e.board === board && isVend(e))
      .reduce((s, e) => s + ((S.vsales[e.id]?.entries?.[date]?.value) || 0), 0);
    renderCaixaConf(body, data, totalDiario);
  } catch (e) {
    body.innerHTML = `<div class="trans-error">Erro: ${e.message}</div>`;
  } finally { buscarBtn.disabled = false; }
}

function renderCaixaConf(body, data, totalDiario = 0) {
  const { vendedores, formasPagamento, totalSangria } = data;
  const fR = v => 'R$ ' + (v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const totalGeral     = formasPagamento.reduce((s, f) => s + f.total, 0);
  const totalVendedores = vendedores.reduce((s, v) => s + v.total, 0);

  const empByMxCod = {};
  for (const e of (S.employees || [])) {
    if (e.microvixCod) empByMxCod[String(e.microvixCod)] = e.apelido || e.name;
  }

  let _drillIdx = 0;
  function nextDrillId() { return `cxd-${_drillIdx++}`; }

  function vendasTableHtml(vendas, descLabel) {
    if (!vendas?.length) return '';
    return `<div class="cxconf-drill">
      <div class="cxconf-drill-hdr"><span>Doc</span><span>${descLabel}</span><span>Valor</span></div>
      ${vendas.map(v => `<div class="cxconf-drill-row">
        <span class="cxconf-drill-doc">${v.doc}</span>
        <span class="cxconf-drill-desc">${_escHtml(v.vendedor || v.forma || '')}</span>
        <span class="cxconf-drill-val">${fR(v.valor)}</span>
      </div>`).join('')}
    </div>`;
  }

  // ── Formas de pagamento ──
  const totalDinheiro = formasPagamento.find(f => /dinheiro/i.test(f.forma))?.total || 0;
  const saldoCaixa    = totalDinheiro - totalSangria;

  function formaRowHtml(f) {
    const pct     = totalGeral > 0 ? (f.total / totalGeral * 100).toFixed(0) : 0;
    const drillId = nextDrillId();
    const hasBands = f.bandeiras?.some(b => b.bandeira);
    let innerHtml;
    if (hasBands) {
      innerHtml = f.bandeiras.map(b => {
        const bId  = nextDrillId();
        const bPct = f.total > 0 ? (b.total / f.total * 100).toFixed(0) : 0;
        return `<div class="cxconf-row cxconf-row--sub cxconf-row--clickable" data-cxtgt="${bId}">
          <span class="cxconf-label cxconf-label--sub">${_escHtml(b.bandeira || 'Sem bandeira')}</span>
          <div style="display:flex;align-items:center;gap:.5rem;flex-shrink:0">
            <span class="cxconf-pct">${bPct}%</span>
            <span class="cxconf-val">${fR(b.total)}</span>
            <svg class="cxconf-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
          </div>
        </div>
        <div class="cxconf-drill-wrap hidden" id="${bId}">${vendasTableHtml(b.vendas, 'Vendedor')}</div>`;
      }).join('');
    } else {
      innerHtml = vendasTableHtml(f.bandeiras?.[0]?.vendas || [], 'Vendedor');
    }
    return `<div class="cxconf-row cxconf-row--clickable" data-cxtgt="${drillId}">
      <span class="cxconf-label">${_escHtml(f.forma)}</span>
      <div style="display:flex;align-items:center;gap:.6rem;flex-shrink:0">
        <span class="cxconf-pct">${pct}%</span>
        <span class="cxconf-val">${fR(f.total)}</span>
        <svg class="cxconf-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
      </div>
    </div>
    <div class="cxconf-drill-wrap hidden" id="${drillId}">${innerHtml}</div>`;
  }

  const formasConteudo = formasPagamento.length
    ? formasPagamento.map(f => formaRowHtml(f)).join('') + (totalSangria > 0 ? `
        <div class="cxconf-divider"></div>
        <div class="cxconf-row"><span class="cxconf-label">Sangria</span><span class="cxconf-val cxconf-neg">- ${fR(totalSangria)}</span></div>
        <div class="cxconf-row cxconf-row--total"><span class="cxconf-label">Saldo em caixa</span>
          <span class="cxconf-val ${saldoCaixa >= 0 ? 'cxconf-pos' : 'cxconf-neg'}">${fR(saldoCaixa)}</span></div>` : '')
    : '<div class="cxconf-empty">Formas de pagamento não disponíveis no Microvix</div>';

  // ── Total por vendedor ──
  const vendHtml = vendedores.length
    ? vendedores.map(v => {
        const nome = empByMxCod[v.cod] || v.nome || `Vendedor ${v.cod}`;
        const pct  = totalGeral > 0 ? (v.total / totalGeral * 100).toFixed(0) : 0;
        const vId  = nextDrillId();
        const vRows = (v.vendas || []).map(s => ({ ...s, vendedor: s.forma }));
        return `<div class="cxconf-row cxconf-row--clickable" data-cxtgt="${vId}">
          <span class="cxconf-label">${_escHtml(nome)}</span>
          <div style="display:flex;align-items:center;gap:.6rem;flex-shrink:0">
            <span class="cxconf-pct">${pct}%</span>
            <span class="cxconf-val">${fR(v.total)}</span>
            <svg class="cxconf-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6"/></svg>
          </div>
        </div>
        <div class="cxconf-drill-wrap hidden" id="${vId}">${vendasTableHtml(vRows, 'Forma de Pag.')}</div>`;
      }).join('')
    : '<div class="cxconf-empty">Nenhuma venda registrada</div>';

  const TOL = 0.05;
  function validRowHtml(label, val, base) {
    const noData = val === 0 && label === 'Faturamento Diário';
    const diff   = Math.abs(val - base);
    const ok     = !noData && diff <= TOL;
    const warn   = !noData && diff > TOL;
    const cls    = noData ? 'cxconf-valid--info' : ok ? 'cxconf-valid--ok' : 'cxconf-valid--warn';
    const icon   = noData
      ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>`
      : ok
      ? `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>`
      : `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>`;
    const diffTag = warn ? `<span class="cxconf-valid-diff">dif. ${fR(diff)}</span>` : '';
    const valStr  = noData ? '<span style="color:var(--muted);font-size:.72rem">Não disponível</span>' : `<span class="cxconf-valid-val">${fR(val)}</span>`;
    return `<div class="cxconf-valid-row ${cls}">
      <span class="cxconf-valid-icon">${icon}</span>
      <span class="cxconf-valid-label">${label}</span>
      ${valStr}${diffTag}
    </div>`;
  }

  body.innerHTML = `
    <div class="cxconf-grid">
      <div class="cxconf-col">
        <div class="cxconf-card">
          <div class="cxconf-card-title">Formas de Pagamento</div>
          ${formasConteudo}
        </div>
      </div>
      <div class="cxconf-col">
        <div class="cxconf-card">
          <div class="cxconf-card-title">Por Vendedor</div>
          ${vendHtml}
        </div>
      </div>
    </div>
    <div class="cxconf-total-bar">
      <span class="cxconf-total-bar-label">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="flex-shrink:0">
          <polyline points="23 6 13.5 15.5 8.5 10.5 1 18"/><polyline points="17 6 23 6 23 12"/>
        </svg>
        Total Faturamento
      </span>
      <span class="cxconf-total-bar-val">${fR(totalGeral)}</span>
    </div>
    <div class="cxconf-validation">
      ${validRowHtml('Formas de Pagamento', totalGeral, totalGeral)}
      ${validRowHtml('Por Vendedor', totalVendedores, totalGeral)}
      ${validRowHtml('Faturamento Diário', totalDiario, totalGeral)}
    </div>`;

  body.querySelectorAll('.cxconf-row--clickable').forEach(row => {
    row.addEventListener('click', () => {
      const drill = document.getElementById(row.dataset.cxtgt);
      if (!drill) return;
      drill.classList.toggle('hidden');
      row.querySelector('.cxconf-chevron')?.classList.toggle('cxconf-chevron--open', !drill.classList.contains('hidden'));
    });
  });
}

function initFolgasModal() {
  document.getElementById('folgasBtn').addEventListener('click', openFolgas);
  document.getElementById('folgasClose').addEventListener('click', closeFolgas);
  document.getElementById('folgasOverlay').addEventListener('click', e => {
    if (e.target.id === 'folgasOverlay') closeFolgas();
  });
  document.getElementById('folgasPrev').addEventListener('click', async () => {
    FC.month--; if (FC.month < 1) { FC.month = 12; FC.year--; }
    await loadFolgasData();
  });
  document.getElementById('folgasNext').addEventListener('click', async () => {
    FC.month++; if (FC.month > 12) { FC.month = 1; FC.year++; }
    await loadFolgasData();
  });
  document.getElementById('folgasBoardFilter').addEventListener('change', e => {
    FC.filterBoard = e.target.value || null;
    _renderFolgasActiveTab();
  });

  // Tab switching
  document.querySelectorAll('.folgas-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.folgas-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      FC.tab = btn.dataset.ftab;
      _renderFolgasActiveTab();
    });
  });

}

// ── Metas Semanais ─────────────────────────────────────────────────────────
const PREMIO_VENDAS         = 80;
const PREMIO_GERENTE_VENDAS = 250;
const PREMIO_PA             = 50;
const PA_THRESHOLD          = 1.80;

let WK = { refDate: null, cache: {} };
let DASH_WEEK = { refDate: null };
let DASH_DAY  = { refDate: null, mode: 'day' };
let _dayCardTimer = null;
const _dayCardExpanded  = new Set(); // lojas expandidas no card diário
const _perfExpanded     = new Set(); // lojas expandidas em Performance Mensal (admin)
const _weekExpanded     = new Set(); // lojas expandidas em Meta Semanal (admin)
let DASH_BOARD_FILTER = new Set(); // empty = todas as lojas

function _startDayCardAutoRefresh() {
  if (_dayCardTimer) clearInterval(_dayCardTimer);
  const now = new Date();
  const isCurrentMonth = S.year === now.getFullYear() && S.month === now.getMonth() + 1;
  if (!isCurrentMonth) return; // sem refresh em meses passados
  const INTERVAL = 1 * 60 * 1000; // 1 min — alinhado ao sync do servidor
  _dayCardTimer = setInterval(async () => {
    try {
      const pad = n => String(n).padStart(2, '0');
      const todayStr = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}`;
      // Re-busca vsales de todos os funcionários do mês atual
      const vsalesArr = await Promise.all(
        S.employees.map(emp =>
          apiFetch('GET', `/api/vsales/${S.year}/${S.month}/${emp.board}/${emp.id}`)
            .then(d => [emp.id, d])
            .catch(() => [emp.id, S.vsales[emp.id] || { meta: { mensal: 0 }, entries: {} }])
        )
      );
      S.vsales = Object.fromEntries(vsalesArr);
      // Atualiza o cutoff (último dia com dados)
      const prefix = `${S.year}-${pad(S.month)}-`;
      let lastFilled = null;
      for (const emp of S.employees) {
        for (const date of Object.keys((S.vsales[emp.id] || {}).entries || {})) {
          if (date.startsWith(prefix) && (lastFilled === null || date > lastFilled)) lastFilled = date;
        }
      }
      const isCurrentMo = S.year === now.getFullYear() && S.month === now.getMonth() + 1;
      const cutoff = isCurrentMo ? todayStr : (lastFilled || todayStr);
      // Não puxa de volta se o usuário navegou para um dia futuro do mês
      const monthEnd = `${S.year}-${pad(S.month)}-${pad(new Date(S.year, S.month, 0).getDate())}`;
      if (DASH_DAY.refDate > monthEnd) DASH_DAY.refDate = monthEnd;
      // Re-renderiza só o body do card diário
      const body = document.getElementById('dayCardBody');
      const lbl  = document.getElementById('dayCardLabel');
      const btnN = document.getElementById('dayCardNext');
      if (!body) return;
      _renderDayCardBody(body, DASH_DAY.refDate);
      if (lbl) {
        const d = DASH_DAY.refDate;
        lbl.textContent = d === todayStr ? `Hoje · ${d.slice(8)}/${d.slice(5,7)}` : `${d.slice(8)}/${d.slice(5,7)}`;
        lbl.classList.toggle('dash-wk-label--future', d > cutoff);
      }
      if (btnN) btnN.disabled = DASH_DAY.refDate >= monthEnd;
    } catch (e) {
      console.warn('[DayCard] Refresh error:', e.message);
    }
  }, INTERVAL);
}
let DASH_SORT = { col: null, dir: 1 };
// Ordenação do card Comparativo por Loja (col null = ordem padrão das lojas)
let COMP_SORT = { col: null, dir: 1 };
const META_ACHIEVED = new Set();

// Returns { startStr, endStr, label } for the Sun–Sat week containing dateStr
function getWeekForDate(dateStr) {
  const pad = n => String(n).padStart(2, '0');
  const d = new Date(dateStr + 'T00:00:00');
  d.setDate(d.getDate() - d.getDay()); // back to Sunday
  const sun = new Date(d);
  const sat = new Date(d); sat.setDate(sat.getDate() + 6);
  const startStr = `${sun.getFullYear()}-${pad(sun.getMonth()+1)}-${pad(sun.getDate())}`;
  const endStr   = `${sat.getFullYear()}-${pad(sat.getMonth()+1)}-${pad(sat.getDate())}`;
  const label    = `${pad(sun.getDate())}/${pad(sun.getMonth()+1)} – ${pad(sat.getDate())}/${pad(sat.getMonth()+1)}`;
  return { startStr, endStr, label };
}

// Always returns 7-day (Sun–Sat) weeks that cover the given month
function getWeeksInMonth(year, month) {
  const pad = n => String(n).padStart(2, '0');
  const weeks = [];
  const lastDay = new Date(year, month, 0);
  const firstDay = new Date(year, month - 1, 1);
  // Sunday on or before the 1st
  const cur = new Date(firstDay);
  cur.setDate(cur.getDate() - cur.getDay());
  let num = 1;
  while (cur <= lastDay) {
    const wEnd = new Date(cur); wEnd.setDate(wEnd.getDate() + 6);
    const startStr = `${cur.getFullYear()}-${pad(cur.getMonth()+1)}-${pad(cur.getDate())}`;
    const endStr   = `${wEnd.getFullYear()}-${pad(wEnd.getMonth()+1)}-${pad(wEnd.getDate())}`;
    const label    = `${pad(cur.getDate())}/${pad(cur.getMonth()+1)} – ${pad(wEnd.getDate())}/${pad(wEnd.getMonth()+1)}`;
    weeks.push({ num, startStr, endStr, label });
    cur.setDate(cur.getDate() + 7);
    num++;
  }
  return weeks;
}

// Load vsales+weights for a month key "YYYY-MM", using WK.cache
async function loadMonthData(year, month) {
  const key = `${year}-${String(month).padStart(2,'0')}`;
  if (WK.cache[key]) return WK.cache[key];
  // Usa a lista completa (não filtrada pelo mês atual da tela) para não deixar de buscar
  // as vendas de um vendedor que está inativo hoje mas trabalhou no mês sendo consultado.
  const [emps, weights, weeklyMetas, dailySalesMeta, siteWeights] = await Promise.all([
    Promise.resolve(S.allEmployees || S.employees),
    apiFetch('GET', `/api/weights/${year}/${month}`).catch(() => ({})),
    apiFetch('GET', `/api/weekly-metas/${year}/${month}`).catch(() => ({})),
    apiFetch('GET', `/api/dailysales-meta/${year}/${month}`).catch(() => ({})),
    apiFetch('GET', `/api/weights/${year}/${month}?board=site`).catch(() => ({})),
  ]);
  const vsalesArr = await Promise.all(emps.map(emp =>
    apiFetch('GET', `/api/vsales/${year}/${month}/${emp.board}/${emp.id}`)
      .then(d => [emp.id, d])
      .catch(() => [emp.id, { meta: { mensal: 0 }, entries: {} }])
  ));
  const data = {
    vsales: Object.fromEntries(vsalesArr),
    weights: weights || {},
    siteWeights: siteWeights || {},
    weeklyMetas: weeklyMetas || {},
    dailySalesMeta: dailySalesMeta || {},
  };
  WK.cache[key] = data;
  return data;
}

// Funcionários elegíveis para uma semana específica (admissão/desligamento), independente
// do mês que está aberto na tela — evita que vendedores hoje inativos somem em semanas
// passadas em que trabalhavam, ou que ex-funcionários antigos voltem a aparecer em semanas futuras.
function weekEligibleEmployees(week) {
  return (S.allEmployees || S.employees).filter(e => _vinculoNoPeriodo(e, week.startStr, week.endStr));
}

function calcWeekKpis(emp, week, extraData) {
  const curKey = `${S.year}-${String(S.month).padStart(2,'0')}`;
  const vsale  = S.vsales[emp.id] || { meta: { mensal: 0 }, entries: {} };
  const mensal = vsale.meta?.mensal || 0;

  const today = new Date();
  const pad = n => String(n).padStart(2,'0');
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth()+1)}-${pad(today.getDate())}`;

  // Último dia com lançamento no mês atual (mesma base dos outros cards)
  const curPrefix = `${S.year}-${pad(S.month)}-`;
  let lastFilled = null;
  for (const emp2 of S.employees) {
    for (const date of Object.keys((S.vsales[emp2.id] || {}).entries || {})) {
      if (date.startsWith(curPrefix) && (lastFilled === null || date > lastFilled)) lastFilled = date;
    }
  }
  const cutoff = lastFilled || todayStr;

  // Build 7 dates for the week
  const startDate = new Date(week.startStr + 'T00:00:00');
  const dates = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(startDate); d.setDate(d.getDate() + i);
    dates.push(`${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`);
  }

  // Férias do vendedor — combina mês atual e meses extras (semanas que cruzam meses)
  const empVacDays = new Set([
    ...(vsale.meta?.vacationDays || []),
    ...Object.values(extraData || {}).flatMap(d =>
      d.vsales?.[emp.id]?.meta?.vacationDays || []
    ),
  ]);

  // Weight sum + autoMeta: soma das metas diárias reais do vendedor,
  // usando a fonte única sellerDayGoal (dia de férias → 0).
  // Usa a lista completa (não filtrada por "inativo no mês atual") para que vendedores
  // desligados/inativos hoje continuem contando como ativos nas semanas passadas em que trabalharam.
  const boardVendors = (S.allEmployees || S.employees).filter(e => e.board === emp.board && isVend(e));
  // Dia fora da janela de admissão/desligamento do PRÓPRIO vendedor → sem meta naquele dia
  // (sellerDayGoal só zera por férias; sem isso, um vendedor desligado no meio da semana
  // continuava recebendo fatia da meta nos dias após sair, só porque o divisor nActive
  // dos outros dias ainda usa a mesma fórmula).
  const empActiveOnDate = ds => _naLojaNoDia(emp, emp.board, ds);
  let weekWeightSum = 0;
  let autoMeta = 0;
  for (const ds of dates) {
    const mk = ds.slice(0, 7);
    let dayWeight = 0;
    let metaLoja  = 0;
    let vsalesForMonth = S.vsales;
    if (mk === curKey) {
      const daysInMonth = new Date(S.year, S.month, 0).getDate();
      dayWeight  = pesosDaLoja(emp.board)[ds] ?? +(100 / daysInMonth).toFixed(6);
      metaLoja   = S.dailySalesMeta?.[emp.board] || 0;
    } else if (extraData?.[mk]) {
      const [y, m] = mk.split('-').map(Number);
      const dim  = new Date(y, m, 0).getDate();
      dayWeight      = (emp.board === 'site' ? extraData[mk].siteWeights : extraData[mk].weights)?.[ds] ?? +(100 / dim).toFixed(6);
      metaLoja       = extraData[mk].dailySalesMeta?.[emp.board] || 0;
      vsalesForMonth = extraData[mk].vsales || {};
    }
    weekWeightSum += dayWeight;
    autoMeta += sellerDayGoal({
      dateStr: ds,
      dayWeight,
      metaLoja,
      onVacation:       empVacDays.has(ds) || !empActiveOnDate(ds),
      boardVendors,
      vsalesForMonth,
      individualMensal: mk === curKey ? mensal : (extraData?.[mk]?.vsales?.[emp.id]?.meta?.mensal || 0),
      isOmni:           !!emp.omniChannel,
    }).goal;
  }
  // check manual meta override from current AND extra months
  const wkMetasForWeek = S.weeklyMetas[week.startStr] ||
    (extraData && Object.values(extraData).find(d => d.weeklyMetas?.[week.startStr])?.weeklyMetas?.[week.startStr]) || {};
  const manualMeta = wkMetasForWeek[emp.id]?.meta;
  let wMeta        = (manualMeta > 0) ? manualMeta : autoMeta;

  // D-1 BRT cutoff for projection (same logic as Performance Mensal)
  const yestBRT = new Date(Date.now() - 3 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000);
  const yesterdayBRTStr = `${yestBRT.getUTCFullYear()}-${pad(yestBRT.getUTCMonth()+1)}-${pad(yestBRT.getUTCDate())}`;
  const projCutoff = week.endStr < yesterdayBRTStr ? week.endStr : yesterdayBRTStr;

  let valor = 0, pecas = 0, atend = 0, daysElapsed = 0;
  let valorForProj = 0, weekWeightAccum = 0;

  for (const ds of dates) {
    const monthKey = ds.slice(0, 7);
    const dayCutoff = (monthKey === curKey) ? cutoff : todayStr;
    if (ds > dayCutoff) break;
    daysElapsed++;
    let entry;
    if (monthKey === curKey) {
      entry = vsale.entries?.[ds];
    } else if (extraData?.[monthKey]?.vsales?.[emp.id]) {
      entry = extraData[monthKey].vsales[emp.id].entries?.[ds];
    }
    if (entry) { valor += entry.value||0; pecas += entry.pecas||0; atend += entry.atendimentos||0; }
  }

  // Accumulate weight and sales up to D-1 BRT for projection
  for (const ds of dates) {
    if (ds > projCutoff) break;
    const monthKey = ds.slice(0, 7);
    if (monthKey === curKey) {
      const daysInMonth = new Date(S.year, S.month, 0).getDate();
      weekWeightAccum += (pesosDaLoja(emp.board)[ds] ?? +(100 / daysInMonth).toFixed(6));
    } else if (extraData?.[monthKey]?.weights) {
      const [y2, m2] = monthKey.split('-').map(Number);
      weekWeightAccum += ((emp.board === 'site' ? extraData[monthKey].siteWeights || {} : extraData[monthKey].weights)[ds] ?? +(100 / new Date(y2, m2, 0).getDate()).toFixed(6));
    }
    let projEntry;
    if (monthKey === curKey) {
      projEntry = vsale.entries?.[ds];
    } else if (extraData?.[monthKey]?.vsales?.[emp.id]) {
      projEntry = extraData[monthKey].vsales[emp.id].entries?.[ds];
    }
    if (projEntry) valorForProj += projEntry.value || 0;
  }

  let pa = (pecas > 0 && atend > 0) ? pecas / atend : null;
  let pctMeta = (wMeta > 0 && valor > 0) ? valor / wMeta * 100 : null;

  // Semana completa só quando o endStr já passou (hoje ainda em andamento = não completo)
  const isComplete = week.endStr < todayStr;
  const isFuture   = week.startStr > todayStr;

  let projecao = null;
  if (!isFuture && wMeta > 0 && weekWeightAccum > 0 && valorForProj > 0) {
    projecao = valorForProj * weekWeightSum / weekWeightAccum;
  }
  if (isComplete) projecao = valor;

  const isGerente = emp.isVendedor === false;

  // Verifica se o funcionário trabalhou todos os dias da semana
  // Regra: dia marcado como férias (Part%) ou antes da admissão → sem direito ao prêmio
  // empVacDays já combina o mês atual + meses extras da semana cross-month
  // Admissão efetiva: usa emp.admissao ou a primeira entrada de vsales (qualquer mês da semana)
  let _effAdmissao = emp.admissao || null;
  if (!_effAdmissao) {
    const _allEntries = [
      ...Object.keys(vsale.entries || {}),
      ...Object.values(extraData || {}).flatMap(d => Object.keys(d.vsales?.[emp.id]?.entries || {})),
    ].sort();
    if (_allEntries.length > 0) _effAdmissao = _allEntries[0];
  }
  // Férias e falta tiram o prêmio da semana, igual à folha; atestado não
  const diasSemPremio = new Set(S.diasSemPremio?.[emp.id] || []);
  const trabalhouSemanaInteira = dates.every(ds => {
    if (empVacDays.has(ds) || diasSemPremio.has(ds)) return false;
    return _vinculoNoDia(emp, ds, _effAdmissao);
  });

  const hitMeta = wMeta > 0 && valor >= wMeta;
  const hitPA   = pa != null && pa > PA_THRESHOLD;
  const pVendas = isComplete ? (hitMeta && trabalhouSemanaInteira ? PREMIO_VENDAS : 0) : null;
  const pPA     = isComplete ? (hitMeta && hitPA && trabalhouSemanaInteira ? PREMIO_PA : 0) : null;
  const pTotal  = pVendas != null ? pVendas + (pPA||0) : null;

  const pctProj = (wMeta > 0 && projecao != null) ? projecao / wMeta * 100 : null;

  return { wMeta, valor, pa, pecas, atend, pctMeta, pctProj, projecao,
           hitMeta, hitPA, pVendas, pPA, pTotal, isGerente, trabalhouSemanaInteira,
           isComplete, isFuture, daysElapsed, totalDays: 7 };
}

function openWeeklyModal() {
  const today = new Date();
  const pad = n => String(n).padStart(2,'0');
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth()+1)}-${pad(today.getDate())}`;
  const w = getWeekForDate(todayStr);
  WK.refDate = w.startStr;
  document.getElementById('weeklyOverlay').classList.remove('hidden');
  renderWeeklyModal();
}

function closeWeeklyModal() {
  document.getElementById('weeklyOverlay').classList.add('hidden');
}

async function renderWeeklyModal() {
  const week    = getWeekForDate(WK.refDate);
  const isAdmin = !S.user?.board;

  // Determine which months this week touches
  const startMonth = WK.refDate.slice(0, 7);
  const endMonth   = week.endStr.slice(0, 7);
  const curKey     = `${S.year}-${String(S.month).padStart(2,'0')}`;

  // Load any extra month data needed
  const extraData = {};
  for (const mk of [startMonth, endMonth]) {
    if (mk !== curKey) {
      const [y, m] = mk.split('-').map(Number);
      extraData[mk] = await loadMonthData(y, m);
    }
  }

  // Update navigation bar
  const nav = document.getElementById('weeklyTabs');
  const today = new Date();
  const pad = n => String(n).padStart(2,'0');
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth()+1)}-${pad(today.getDate())}`;
  const isCurrent = week.startStr <= todayStr && week.endStr >= todayStr;
  nav.innerHTML = `
    <button class="wk-nav-btn" id="wkPrev" title="Semana anterior">&#8592;</button>
    <span class="wk-nav-label">
      ${week.label}
      ${isCurrent ? '<span class="wk-nav-badge">Semana atual</span>' : ''}
    </span>
    <button class="wk-nav-btn" id="wkNext" title="Próxima semana">&#8594;</button>
  `;
  document.getElementById('wkPrev').addEventListener('click', () => {
    const d = new Date(WK.refDate + 'T00:00:00');
    d.setDate(d.getDate() - 7);
    WK.refDate = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
    renderWeeklyModal();
  });
  document.getElementById('wkNext').addEventListener('click', () => {
    const d = new Date(WK.refDate + 'T00:00:00');
    d.setDate(d.getDate() + 7);
    WK.refDate = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
    renderWeeklyModal();
  });

  // Build body
  const body = document.getElementById('weeklyBody');
  body.innerHTML = '';

  const weekEmps = weekEligibleEmployees(week);
  const byBoard = {};
  for (const emp of weekEmps) {
    if (!byBoard[emp.board]) byBoard[emp.board] = [];
    byBoard[emp.board].push(emp);
  }

  const fBRL = v => v == null ? '—' : new Intl.NumberFormat('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v);
  const fPct = v => v == null ? '—' : v.toFixed(1)+'%';
  const fDec = v => v == null ? '—' : v.toFixed(2);

  const pendingCelebrations = [];

  for (const [bk, bc] of visibleBoards()) {
    const emps = weekEmps.filter(e => e.board === bk && (isVend(e) || e.cargo?.toLowerCase().includes('gerente')));
    if (emps.length === 0) continue;

    const section = document.createElement('div');
    section.className = 'wk-section';

    // Passo 1: calcular KPIs e acumular totais da loja
    let totValor=0, totPecas=0, totAtend=0, totMeta=0, totPremio=0, totProjecao2=0, hasProj2=false, hasProj3=false;
    const kpiCache = new Map();
    const xData = Object.keys(extraData).length ? extraData : null;
    for (const emp of emps) {
      const k = calcWeekKpis(emp, week, xData);
      kpiCache.set(emp.id, k);
      totValor += k.valor; totPecas += k.pecas; totAtend += k.atend; totMeta += k.wMeta;
      if (k.projecao != null) { totProjecao2 += k.projecao; hasProj2 = true; hasProj3 = true; }
    }
    // Totais da loja para calcular prêmio do gerente
    const storeHitMeta = totMeta > 0 && totValor >= totMeta;
    const storePaVal   = (totPecas > 0 && totAtend > 0) ? totPecas / totAtend : null;
    const storeHitPA   = storePaVal != null && storePaVal > PA_THRESHOLD;

    // Passo 2: montar linhas com prêmio corrigido para gerentes
    const rows = emps.map(emp => {
      const k = kpiCache.get(emp.id);

      // Gerente: prêmio baseado no total da loja, não nos dados individuais
      const hitMeta   = k.isGerente ? storeHitMeta : k.hitMeta;
      const hitPA     = k.isGerente ? storeHitPA   : k.hitPA;
      const premioAmt = k.isGerente ? PREMIO_GERENTE_VENDAS : PREMIO_VENDAS;
      // Prêmio só para quem trabalhou a semana inteira (sem férias/admissão no meio da semana)
      const elegivel  = k.trabalhouSemanaInteira;
      const pVendas   = !k.isFuture ? (hitMeta && elegivel ? premioAmt : 0) : null;
      const pPA       = !k.isFuture ? (hitMeta && hitPA && elegivel ? PREMIO_PA : 0) : null;
      const pTotal    = pVendas != null ? pVendas + (pPA || 0) : null;
      if (pTotal != null) totPremio += pTotal;

      if (isCurrent && hitMeta && elegivel && (k.wMeta > 0 || k.isGerente)) {
        const empKey = `wk-emp-${emp.id}-${week.startStr}`;
        if (!META_ACHIEVED.has(empKey)) {
          META_ACHIEVED.add(empKey);
          pendingCelebrations.push({ label: emp.apelido || emp.name, color: bc.color });
        }
      }

      const pctCls     = k.pctMeta  == null ? '' : k.pctMeta  >= 100 ? 'kpi-pos' : k.pctMeta  >= 80 ? 'kpi-warn' : 'kpi-neg';
      const projCls    = k.projecao == null ? '' : k.projecao >= k.wMeta ? 'kpi-pos' : 'kpi-neg';
      const pctProjCls = k.pctProj  == null ? '' : k.pctProj  >= 100 ? 'kpi-pos' : k.pctProj  >= 80 ? 'kpi-warn' : 'kpi-neg';

      const paEarned2 = hitMeta && hitPA && elegivel;
      const premioHtml = !elegivel
        ? `<span class="wk-p wk-p-no" title="Não trabalhou a semana inteira (férias ou admissão no meio da semana)" style="font-style:italic;opacity:.7">sem direito</span>`
        : k.isComplete
        ? `<span class="wk-p ${pVendas>0?'wk-p-ok':'wk-p-no'}" title="Meta de vendas">${fBRL(premioAmt)} ${hitMeta?'✓':'✗'}</span>
           <span class="wk-p ${paEarned2?'wk-p-ok':'wk-p-no'}" title="${hitPA&&!hitMeta?'PA atingido mas meta venda não':'PA > '+PA_THRESHOLD}">+${fBRL(PREMIO_PA)} ${paEarned2?'✓':'✗'}</span>`
        : k.isFuture ? '<span class="wk-p-pending">—</span>'
        : `<span class="wk-p ${hitMeta?'wk-p-ok':'wk-p-pend'}" title="Meta">${fBRL(premioAmt)}${hitMeta?' ✓':''}</span>
           <span class="wk-p ${paEarned2?'wk-p-ok':hitPA&&!hitMeta?'wk-p-no':'wk-p-pend'}" title="${hitPA&&!hitMeta?'PA atingido mas meta venda não':'PA > '+PA_THRESHOLD}">+${fBRL(PREMIO_PA)}${paEarned2?' ✓':hitPA&&!hitMeta?' ✗':''}</span>`;

      const metaCell = isAdmin
        ? `<td class="wk-td wk-td-edit" data-empid="${emp.id}" data-week="${week.startStr}">${fBRL(k.wMeta||null)}</td>`
        : `<td class="wk-td wk-td-num">${fBRL(k.wMeta||null)}</td>`;

      return `<tr class="wk-row">
        <td class="wk-td wk-td-name">${emp.apelido || emp.name}</td>
        ${metaCell}
        <td class="wk-td wk-td-num">${fBRL(k.valor||null)}</td>
        <td class="wk-td wk-td-num ${pctCls}">${fPct(k.pctMeta)}</td>
        <td class="wk-td wk-td-num ${projCls}">${fBRL(k.projecao)}</td>
        <td class="wk-td wk-td-num ${pctProjCls}">${fPct(k.pctProj)}</td>
        <td class="wk-td wk-td-num${k.pa != null ? (k.pa >= 1.8 ? ' pa-ok' : ' pa-low') : ''}">${fDec(k.pa)}</td>
        <td class="wk-td wk-premio">${premioHtml}</td>
      </tr>`;
    }).join('');

    const totPa      = (totPecas>0&&totAtend>0) ? totPecas/totAtend : null;
    const totPct     = (totMeta>0&&totValor>0) ? totValor/totMeta*100 : null;
    const tpCls      = totPct == null ? '' : totPct>=100?'kpi-pos':totPct>=80?'kpi-warn':'kpi-neg';
    const tprojCls2  = !hasProj2 ? '' : totProjecao2 >= totMeta ? 'kpi-pos' : 'kpi-neg';
    const totPctProj = (hasProj3 && totMeta > 0) ? totProjecao2 / totMeta * 100 : null;
    const tpProjCls  = totPctProj == null ? '' : totPctProj>=100?'kpi-pos':totPctProj>=80?'kpi-warn':'kpi-neg';

    if (isCurrent && totMeta > 0 && totValor >= totMeta) {
      const storeKey = `wk-store-${bk}-${week.startStr}`;
      if (!META_ACHIEVED.has(storeKey)) {
        META_ACHIEVED.add(storeKey);
        pendingCelebrations.push({ label: bc.label, color: bc.color });
      }
    }

    section.innerHTML = `
      <div class="wk-store-hdr">
        <span class="wk-store-dot" style="background:${bc.color}"></span>${bc.label}
      </div>
      <table class="wk-table">
        <thead><tr class="wk-thead-tr">
          <th class="wk-th">Vendedor</th>
          <th class="wk-th wk-th-r">Meta Semana ${isAdmin?'<span class="wk-edit-hint">(clique p/ editar)</span>':''}</th>
          <th class="wk-th wk-th-r">Realizado</th>
          <th class="wk-th wk-th-r">% Meta</th>
          <th class="wk-th wk-th-r">Projeção</th>
          <th class="wk-th wk-th-r">% Projeção</th>
          <th class="wk-th wk-th-r">PA</th>
          <th class="wk-th wk-th-r">Prêmio</th>
        </tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr class="wk-total-row">
          <td class="wk-td">Total</td>
          <td class="wk-td wk-td-num">${fBRL(totMeta||null)}</td>
          <td class="wk-td wk-td-num">${fBRL(totValor||null)}</td>
          <td class="wk-td wk-td-num ${tpCls}">${fPct(totPct)}</td>
          <td class="wk-td wk-td-num ${tprojCls2}">${hasProj2 ? fBRL(totProjecao2) : '—'}</td>
          <td class="wk-td wk-td-num ${tpProjCls}">${fPct(totPctProj)}</td>
          <td class="wk-td wk-td-num${totPa!=null?(totPa>=1.8?' pa-ok':' pa-low'):''}">${totPa!=null?totPa.toFixed(2):'—'}</td>
          <td class="wk-td wk-td-num">R$ ${totPremio.toLocaleString('pt-BR',{minimumFractionDigits:2})}</td>
        </tr></tfoot>
      </table>`;
    body.appendChild(section);

    if (isAdmin) {
      section.querySelectorAll('.wk-td-edit').forEach(td => {
        td.addEventListener('click', () => startWeekMetaEdit(td));
      });
    }
  }

  pendingCelebrations.forEach((cel, i) => {
    setTimeout(() => triggerMetaCelebration(cel.label, cel.color), 350 + i * 1800);
  });
}

function startWeekMetaEdit(td) {
  if (td.querySelector('input')) return;
  const empId    = td.dataset.empid;
  const weekStart= td.dataset.week;
  const cur = S.weeklyMetas[weekStart]?.[empId]?.meta || 0;

  const inp = document.createElement('input');
  inp.type  = 'number'; inp.className = 'wk-meta-input';
  inp.value = cur || ''; inp.placeholder = '0,00';
  td.innerHTML = ''; td.appendChild(inp);
  inp.focus(); inp.select();

  const save = async () => {
    const val = parseFloat(inp.value) || 0;
    try {
      await apiFetch('PUT', `/api/weekly-metas/${S.year}/${S.month}/${weekStart}/${empId}`, { meta: val });
      if (!S.weeklyMetas[weekStart]) S.weeklyMetas[weekStart] = {};
      if (!S.weeklyMetas[weekStart][empId]) S.weeklyMetas[weekStart][empId] = {};
      S.weeklyMetas[weekStart][empId].meta = val;
      renderWeeklyModal();
    } catch(e) { toast('Erro: '+e.message, true); renderWeeklyModal(); }
  };
  inp.addEventListener('blur',  save);
  inp.addEventListener('keydown', e => {
    if (e.key==='Enter') { e.preventDefault(); inp.blur(); }
    if (e.key==='Escape') renderWeeklyModal();
  });
}

function initWeeklyModal() {
  document.getElementById('weeklyBtn').addEventListener('click', openWeeklyModal);
  document.getElementById('weeklyClose').addEventListener('click', closeWeeklyModal);
  document.getElementById('weeklyOverlay').addEventListener('click', e => {
    if (e.target === document.getElementById('weeklyOverlay')) closeWeeklyModal();
  });
}

// ── Funcionários Modal ─────────────────────────────────────────────────────
let FE = { employees: [], editingId: null, newPhotoFile: null, currentPhotoUrl: null };

function openFuncionariosModal() {
  document.getElementById('funcOverlay').classList.remove('hidden');
  loadFuncionarios();
}
function closeFuncionariosModal() {
  document.getElementById('funcOverlay').classList.add('hidden');
  hideFuncForm();
}

async function loadFuncionarios() {
  try {
    FE.employees = await apiFetch('GET', '/api/employees');
    renderFuncionariosTable();
  } catch(e) { toast('Erro: ' + e.message, true); }
}

function empAvatarHtml(emp, size) {
  size = size || 36;
  if (emp.foto) {
    return `<img src="${emp.foto}" class="func-avatar-img" style="width:${size}px;height:${size}px;" alt="">`;
  }
  const initials = emp.name.split(' ').filter(Boolean).map(w => w[0]).slice(0,2).join('').toUpperCase();
  const color = BOARDS[emp.board]?.color || 'var(--muted)';
  return `<span class="func-avatar-ini" style="width:${size}px;height:${size}px;background:${color}22;color:${color};font-size:${Math.round(size*0.36)}px;">${initials}</span>`;
}

// Registro segue a data do contrato de admissão (mesma regra da folha):
// preenchida = registrado; em branco = sem registro.
function funcRegistroHtml(e) {
  if (!e.admissaoContrato) return '<div class="func-reg func-reg-nao" title="Sem data do contrato de admissão no cadastro">sem registro</div>';
  const data = e.admissaoContrato.split('-').reverse().join('/');
  return `<div class="func-reg func-reg-ok" title="Contrato de admissão em ${data}">registrado${e.admissaoContrato !== e.admissao ? ` ${data}` : ''}</div>`;
}

function _updateFuncRegistroHint() {
  const reg = !!document.getElementById('funcAdmissaoContrato').value;
  const el = document.getElementById('funcRegistroHint');
  el.textContent = reg ? 'Registrado' : 'Sem registro — preencha a data do contrato quando registrar';
  el.className = `func-reg ${reg ? 'func-reg-ok' : 'func-reg-nao'}`;
}

// Readmissão: só aparece para quem está inativo e já tem desligamento salvo.
// As passagens anteriores ficam listadas para consulta.
function _renderFuncPassagens(emp) {
  const fmt = d => d ? d.split('-').reverse().join('/') : '—';
  const podeReadmitir = !!(emp && emp.inativo && emp.desligamento);
  document.getElementById('funcReadmitirWrap').style.display = podeReadmitir ? '' : 'none';
  document.getElementById('funcReadmissao').value = '';
  if (podeReadmitir) document.getElementById('funcReadmissao').min = (() => {
    const d = new Date(emp.desligamento + 'T12:00:00'); d.setDate(d.getDate() + 1); return d.toISOString().slice(0, 10);
  })();
  const lojaSel = document.getElementById('funcReadmLoja');
  lojaSel.innerHTML = Object.entries(BOARDS)
    .filter(([k]) => k !== 'admin' && k !== 'escritorio')
    .map(([k, v]) => `<option value="${k}" ${emp?.board === k ? 'selected' : ''}>${v.label}</option>`).join('');
  lojaSel.disabled = !!S.user?.board;
  // transferência: some ao abrir, aparece quando a loja do select muda
  document.getElementById('funcTransfWrap').style.display = 'none';
  document.getElementById('funcTransfData').value = new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10);
  document.getElementById('funcTransfCorrecao').checked = false;
  // histórico: passagens (admissão a desligamento) e trocas de loja, por data
  const lbl = b => _escHtml(BOARDS[b]?.label || b);
  const itens = [
    ...(emp?.passagens || []).map(p => ({ d: p.desligamento || '', t: `Trabalhou de ${fmt(p.admissao)} a ${fmt(p.desligamento)}${p.board ? ` · ${lbl(p.board)}` : ''}${p.cargo ? ` · ${_escHtml(p.cargo)}` : ''}` })),
    // troca de loja que coincide com o fim de uma passagem já aparece na linha da passagem
    ...(emp?.historicoLojas || [])
      .filter(h => !(emp.passagens || []).some(p => p.desligamento === h.ate && p.board === h.board))
      .map(h => ({ d: h.ate, t: `Na ${lbl(h.board)} até ${fmt(h.ate)}` })),
  ].sort((a, b) => a.d.localeCompare(b.d));
  document.getElementById('funcPassagensWrap').style.display = itens.length ? '' : 'none';
  document.getElementById('funcPassagens').innerHTML = itens.map(i => `<li>${i.t}</li>`).join('');
}

async function readmitirFuncionario() {
  const id  = FE.editingId;
  const emp = FE.employees.find(e => e.id === id);
  const admissao = document.getElementById('funcReadmissao').value;
  if (!emp) return;
  if (!admissao) { toast('Informe a data da nova admissão', true); return; }
  const fmt = d => d.split('-').reverse().join('/');
  if (!confirm(`Readmitir "${emp.apelido || emp.name}" em ${fmt(admissao)}?\n\nA passagem de ${emp.admissao ? fmt(emp.admissao) : '—'} a ${fmt(emp.desligamento)} fica guardada no histórico.`)) return;
  const btn = document.getElementById('funcReadmitirBtn');
  btn.disabled = true;
  try {
    const novo = await apiFetch('POST', `/api/employees/${id}/readmitir`, { admissao, board: document.getElementById('funcReadmLoja').value });
    const idx = FE.employees.findIndex(e => e.id === id);
    if (idx !== -1) FE.employees[idx] = { ...novo, foto: FE.employees[idx].foto };
    renderFuncionariosTable();
    openFuncForm(id);   // reabre já como ativo, para conferir contrato e cargo
    toast('Readmitido ✓ Confira o contrato de experiência e salve se precisar mudar.');
    loadData();
  } catch (e) { toast('Erro: ' + e.message, true); }
  finally { btn.disabled = false; }
}

function renderFuncionariosTable() {
  const filter      = document.getElementById('funcBoardFilter').value;
  const showInativo = document.getElementById('funcShowInativo')?.checked;
  const search      = (document.getElementById('funcSearch')?.value || '').toLowerCase().trim();
  const list = FE.employees
    .filter(e => !filter || e.board === filter)
    .filter(e => showInativo || !e.inativo)
    .filter(e => !search || e.name.toLowerCase().includes(search) || (e.apelido||'').toLowerCase().includes(search));

  const tbody = document.getElementById('funcTableBody');
  if (list.length === 0) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:1.5rem;color:var(--muted)">Nenhum funcionário encontrado.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map(e => {
    const board   = BOARDS[e.board];
    const lojaColor = board?.color || 'var(--muted)';
    const lojaLabel = board?.label || e.board;
    const inativo   = !!e.inativo;
    const comissao  = e.comissao ? `${e.comissao}%` : e.comissaoSemMeta ? `${e.comissaoSemMeta}%` : '—';
    const statusBadge = inativo
      ? `<span class="func-badge func-badge-inativo">Inativo</span>${e.desligamento ? `<div class="func-desl-date">${e.desligamento.split('-').reverse().join('/')}</div>` : ''}`
      : `<span class="func-badge func-badge-ativo">Ativo</span>`;
    const nameHtml = e.apelido
      ? `<div class="func-name-main">${e.apelido}</div><div class="func-name-sub">${e.name}</div>`
      : `<div class="func-name-main">${e.name}</div>`;
    return `<tr class="${inativo ? 'func-row-inativo' : ''}">
      <td class="func-td-avatar">${empAvatarHtml(e, 36)}</td>
      <td class="func-td-name">${nameHtml}</td>
      <td><span class="func-loja-badge" style="border-color:${lojaColor};color:${lojaColor}">${lojaLabel}</span></td>
      <td class="func-td-muted">${e.cargo || '—'}</td>
      <td class="func-td-muted">${e.admissao ? e.admissao.split('-').reverse().join('/') : '—'}${funcRegistroHtml(e)}</td>
      <td class="func-td-muted">${comissao}</td>
      <td>${statusBadge}</td>
      <td class="func-actions">
        <button class="func-edit-btn" data-id="${e.id}" title="Editar">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
          Editar
        </button>
        <button class="func-del-btn" data-id="${e.id}" title="Excluir">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4h6v2"/></svg>
        </button>
      </td>
    </tr>`;
  }).join('');

  tbody.querySelectorAll('.func-edit-btn').forEach(btn =>
    btn.addEventListener('click', () => openFuncForm(parseInt(btn.dataset.id))));
  tbody.querySelectorAll('.func-del-btn').forEach(btn =>
    btn.addEventListener('click', () => deleteFuncionario(parseInt(btn.dataset.id))));
}

// ── Cadastro a partir da Ficha de Admissão (/?ficha=ID) ────────────────────
// A ficha traz o que a loja digitou; o formulário abre com isso preenchido e
// o resto — comissões, INSS, banco — é o que o escritório completa. Ao salvar,
// a ficha fica sabendo qual cadastro nasceu dela.
async function abrirCadastroDaFicha(fichaId) {
  try {
    const r = await apiFetch('GET', '/api/fichas-admissao');
    const f = (r.fichas || []).find(x => x.id === fichaId);
    if (!f) { toast('Ficha de admissão não encontrada', true); return; }
    if (f.empId) { toast(`Essa ficha já virou o colaborador nº ${f.empId}`, true); return; }
    const d = f.dados || {};
    document.getElementById('funcOverlay').classList.remove('hidden');
    await loadFuncionarios();
    openFuncForm(null);
    FE.fichaOrigem = fichaId;
    document.getElementById('funcFormTitle').textContent = `Novo colaborador — ficha nº ${fichaId}`;
    document.getElementById('funcFormSubtitle').textContent = `${f.loja} · ${f.empresa?.apelido || ''} — confira e complete o que a ficha não tem`;

    const set = (id, v) => { const el = document.getElementById(id); if (el && v) el.value = v; };
    set('funcNome', d.nome);
    set('funcBoard', f.board);
    set('funcCPF', d.cpf);
    set('funcNascimento', d.nascimento);
    set('funcAdmissao', d.dataAdmissao);
    // A ficha marca o total (30/45/90); o cadastro guarda os dois contratos.
    const exp = parseInt(d.contratoExp) || 0;
    if (exp === 90) { set('funcContrato1', 45); set('funcContrato2', 45); }
    else if (exp)   { set('funcContrato1', exp); }
    // A função vem em texto livre; o cargo é uma lista fechada.
    const fn = (d.funcao || '').toLowerCase();
    const cargo = fn.includes('sub') ? 'Sub-Gerente'
                : fn.includes('gerente') && fn.includes('vend') ? 'Gerente Vendedor'
                : fn.includes('gerente') ? 'Gerente'
                : fn.includes('caixa') ? 'Caixa'
                : fn.includes('vend') ? 'Vendedor' : '';
    if (cargo) set('funcCargo', cargo);
    // Tira o ?ficha da URL: um F5 não deve abrir o formulário de novo.
    history.replaceState(null, '', location.pathname);
  } catch (e) { toast('Erro: ' + e.message, true); }
}

function openFuncForm(id) {
  FE.editingId = id || null;
  FE.newPhotoFile = null;
  FE.fichaOrigem = null;
  const emp = id ? FE.employees.find(e => e.id === id) : null;
  document.getElementById('funcBody').classList.add('func-body--open');
  document.getElementById('funcFormTitle').textContent = emp ? (emp.apelido || emp.name) : 'Novo Funcionário';
  const sub = document.getElementById('funcFormSubtitle');
  if (emp) {
    const b = BOARDS[emp.board];
    sub.innerHTML = `<span class="func-loja-badge" style="color:${b?.color || '#888'};border-color:${b?.color || '#888'}40">${b?.label || emp.board}</span>${emp.cargo ? ' · ' + emp.cargo : ''}`;
  } else {
    sub.textContent = '';
  }

  const boardSel = document.getElementById('funcBoard');
  boardSel.innerHTML = Object.entries(BOARDS)
    .map(([k,v]) => `<option value="${k}" ${emp?.board === k ? 'selected' : ''}>${v.label}</option>`).join('');
  if (S.user?.board) { boardSel.value = S.user.board; boardSel.disabled = true; }

  document.getElementById('funcNome').value      = emp?.name      || '';
  document.getElementById('funcApelido').value   = emp?.apelido   || '';
  document.getElementById('funcCPF').value          = emp?.cpf          || '';
  document.getElementById('funcNascimento').value   = emp?.nascimento   || '';
  document.getElementById('funcMicrovixCod').value  = emp?.microvixCod  || '';
  document.getElementById('funcAdmissao').value  = emp?.admissao  || '';
  document.getElementById('funcAdmissaoContrato').value = emp?.admissaoContrato || '';
  _updateFuncRegistroHint();
  document.getElementById('funcContrato1').value = emp?.contrato1 || '';
  document.getElementById('funcContrato2').value = emp?.contrato2 || '';
  document.getElementById('funcCargo').value     = emp?.cargo     || '';
  _toggleSupervisorSection(emp?.cargo || '', emp?.supervisedBoards || []);
  document.getElementById('funcBanco').value         = emp?.banco         || '';
  document.getElementById('funcConta').value         = emp?.conta         || '';
  document.getElementById('funcIsVendedor').checked = emp ? emp.isVendedor !== false : true;
  document.getElementById('funcOmniChannel').checked = !!emp?.omniChannel;
  document.getElementById('funcInativo').checked = !!emp?.inativo;
  document.getElementById('funcDesligamento').value = emp?.desligamento || '';
  document.getElementById('funcDesligamentoWrap').style.display = emp?.inativo ? '' : 'none';
  _renderFuncPassagens(emp);

  // Photo preview
  FE.currentPhotoUrl = emp?.foto || null;
  _updateFotoPreview(emp);

  document.getElementById('funcNome').focus();
}

function _updateFotoPreview(emp) {
  const img      = document.getElementById('funcFotoImg');
  const initials = document.getElementById('funcFotoInitials');
  const removeBtn= document.getElementById('funcFotoRemove');
  const preview  = document.getElementById('funcFotoPreview');

  if (FE.newPhotoFile) {
    const url = URL.createObjectURL(FE.newPhotoFile);
    img.src = url; img.style.display = ''; initials.style.display = 'none';
    removeBtn.style.display = '';
  } else if (FE.currentPhotoUrl) {
    img.src = FE.currentPhotoUrl; img.style.display = ''; initials.style.display = 'none';
    removeBtn.style.display = '';
  } else {
    img.src = ''; img.style.display = 'none';
    const name = document.getElementById('funcNome').value || (emp?.name) || '?';
    const ini  = name.split(' ').filter(Boolean).map(w => w[0]).slice(0,2).join('').toUpperCase() || '?';
    const boardVal = document.getElementById('funcBoard')?.value;
    const color = BOARDS[boardVal]?.color || 'var(--muted)';
    initials.textContent = ini;
    initials.style.color = color;
    initials.style.display = '';
    removeBtn.style.display = 'none';
  }
}

function _toggleSupervisorSection(cargo, selectedBoards = []) {
  const isSupervisor = /supervisor|sócio|socio/i.test(cargo);
  const wrap = document.getElementById('funcSupervisedBoardsWrap');
  const grid = document.getElementById('funcSupervisedBoardsGrid');
  if (!wrap || !grid) return;
  wrap.style.display = isSupervisor ? '' : 'none';
  if (!isSupervisor) return;
  grid.innerHTML = Object.entries(BOARDS)
    .filter(([k]) => k !== 'escritorio' && k !== 'admin' && k !== 'surfers')
    .map(([k, v]) => {
      const checked = selectedBoards.includes(k) ? 'checked' : '';
      return `<label class="func-check-label" style="display:flex;align-items:center;gap:.4rem;cursor:pointer">
        <input type="checkbox" class="func-supervised-board" value="${k}" ${checked}>
        <span style="color:${v.color}">${v.label}</span>
      </label>`;
    }).join('');
}

function hideFuncForm() {
  document.getElementById('funcBody').classList.remove('func-body--open');
  document.getElementById('funcFotoInput').value = '';
  FE.editingId = null;
  FE.newPhotoFile = null;
  FE.currentPhotoUrl = null;
}

async function saveFuncionario() {
  const name      = document.getElementById('funcNome').value.trim();
  const board     = document.getElementById('funcBoard').value;
  const apelido   = document.getElementById('funcApelido').value.trim();
  const cpf          = document.getElementById('funcCPF').value.trim();
  const nascimento   = document.getElementById('funcNascimento').value;
  const microvixCod  = document.getElementById('funcMicrovixCod').value.trim();
  const admissao  = document.getElementById('funcAdmissao').value;
  const admissaoContrato = document.getElementById('funcAdmissaoContrato').value;
  const contrato1 = parseInt(document.getElementById('funcContrato1').value) || 0;
  const contrato2 = parseInt(document.getElementById('funcContrato2').value) || 0;
  const cargo     = document.getElementById('funcCargo').value;
  const banco        = document.getElementById('funcBanco').value.trim();
  const conta        = document.getElementById('funcConta').value.trim();
  const isVendedor = document.getElementById('funcIsVendedor').checked;
  const omniChannel = document.getElementById('funcOmniChannel').checked;
  const inativo   = document.getElementById('funcInativo').checked;
  const desligamento = document.getElementById('funcDesligamento').value;
  const fotoRemoved  = !FE.newPhotoFile && !FE.currentPhotoUrl && !!FE.editingId;
  const supervisedBoards = [...document.querySelectorAll('.func-supervised-board:checked')].map(cb => cb.value);

  if (!name || !board) { toast('Nome e loja são obrigatórios', true); return; }
  if (!cargo) { toast('Cargo é obrigatório', true); return; }
  if (!nascimento) { toast('Data de nascimento é obrigatória', true); return; }
  if (!admissao) { toast('Data de entrada na loja é obrigatória', true); return; }
  if (!contrato1) { toast('1º Contrato Experiência é obrigatório', true); return; }

  const btn = document.getElementById('funcSaveBtn');
  btn.disabled = true;
  try {
    const body = { name, apelido, board, cpf, nascimento, microvixCod, admissao, admissaoContrato, contrato1, contrato2, cargo, banco, conta, isVendedor, omniChannel, inativo, desligamento, supervisedBoards };
    const _orig = FE.editingId ? FE.employees.find(e => e.id === FE.editingId) : null;
    if (_orig && _orig.board !== board) {
      body.correcaoLoja = document.getElementById('funcTransfCorrecao').checked;
      body.transferenciaData = document.getElementById('funcTransfData').value;
      if (!body.correcaoLoja && !body.transferenciaData) { toast('Informe a partir de quando está na loja nova', true); btn.disabled = false; return; }
    }
    if (fotoRemoved) body.foto = '';
    let emp;
    if (FE.editingId) {
      emp = await apiFetch('PUT', `/api/employees/${FE.editingId}`, body);
      const idx = FE.employees.findIndex(e => e.id === FE.editingId);
      if (idx !== -1) FE.employees[idx] = emp;
    } else {
      emp = await apiFetch('POST', '/api/employees', body);
      FE.employees.push(emp);
      if (FE.fichaOrigem) {
        // O cadastro já existe; se o vínculo falhar, a ficha só fica sem ele.
        apiFetch('POST', `/api/fichas-admissao/${FE.fichaOrigem}/colaborador`, { empId: emp.id }).catch(() => {});
        FE.fichaOrigem = null;
      }
    }
    // Upload new photo if selected
    if (FE.newPhotoFile) {
      const fd = new FormData();
      fd.append('photo', FE.newPhotoFile);
      const r = await fetch(`/api/employees/${emp.id}/photo`, { method: 'POST', body: fd });
      const pd = await r.json();
      emp.foto = pd.url;
      const idx = FE.employees.findIndex(e => e.id === emp.id);
      if (idx !== -1) FE.employees[idx].foto = pd.url;
    }
    renderFuncionariosTable();
    hideFuncForm();
    toast(`"${name}" salvo ✓`);
    loadData();
  } catch(e) { toast('Erro: ' + e.message, true); }
  finally { btn.disabled = false; }
}

async function deleteFuncionario(id) {
  const emp = FE.employees.find(e => e.id === id);
  if (!emp) return;
  if (!confirm(`Excluir "${emp.name}"? Isso remove também todos os dados de venda.`)) return;
  try {
    await apiFetch('DELETE', `/api/employees/${id}`);
    FE.employees = FE.employees.filter(e => e.id !== id);
    renderFuncionariosTable();
    toast('Funcionário excluído');
    loadData();
  } catch(e) { toast('Erro: ' + e.message, true); }
}

function initFuncionariosModal() {
  const isAdmin = () => !S.user?.board;

  document.getElementById('funcBtn').addEventListener('click', () => {
    if (!isAdmin()) return;
    openFuncionariosModal();
  });
  document.getElementById('funcClose').addEventListener('click', closeFuncionariosModal);
  document.getElementById('funcOverlay').addEventListener('click', e => {
    if (e.target === document.getElementById('funcOverlay')) closeFuncionariosModal();
  });
  document.getElementById('funcBoardFilter').innerHTML =
    '<option value="">Todas as lojas</option>' +
    Object.entries(BOARDS)
      .map(([k,v]) => `<option value="${k}">${v.label}</option>`).join('');
  document.getElementById('funcBoardFilter').addEventListener('change', renderFuncionariosTable);
  document.getElementById('funcShowInativo').addEventListener('change', renderFuncionariosTable);
  document.getElementById('funcSearch').addEventListener('input', renderFuncionariosTable);
  document.getElementById('funcNewBtn').addEventListener('click', () => openFuncForm(null));
  document.getElementById('funcCancelBtn').addEventListener('click', hideFuncForm);
  document.getElementById('funcAdmissaoContrato').addEventListener('input', _updateFuncRegistroHint);
  document.getElementById('funcCancelBtn2').addEventListener('click', hideFuncForm);
  document.getElementById('funcSaveBtn').addEventListener('click', saveFuncionario);
  document.getElementById('funcNome').addEventListener('input', () => {
    if (!FE.editingId) {
      const val = document.getElementById('funcNome').value.trim();
      document.getElementById('funcFormTitle').textContent = val || 'Novo Funcionário';
    }
    _updateFotoPreview(null);
  });
  document.getElementById('funcFotoBtn').addEventListener('click', () => document.getElementById('funcFotoInput').click());
  document.getElementById('funcFotoInput').addEventListener('change', e => {
    const file = e.target.files[0];
    if (!file) return;
    FE.newPhotoFile = file;
    _updateFotoPreview(null);
  });
  document.getElementById('funcFotoRemove').addEventListener('click', () => {
    FE.newPhotoFile = null;
    FE.currentPhotoUrl = null;
    document.getElementById('funcFotoInput').value = '';
    _updateFotoPreview(null);
  });
  document.getElementById('funcReadmitirBtn').addEventListener('click', readmitirFuncionario);
  document.getElementById('funcBoard').addEventListener('change', e => {
    const orig = FE.editingId ? FE.employees.find(x => x.id === FE.editingId) : null;
    document.getElementById('funcTransfWrap').style.display = (orig && orig.board !== e.target.value) ? '' : 'none';
  });
  document.getElementById('funcInativo').addEventListener('change', e => {
    document.getElementById('funcDesligamentoWrap').style.display = e.target.checked ? '' : 'none';
    _updateFotoPreview(null);
  });
  document.getElementById('funcCargo').addEventListener('change', e => {
    _toggleSupervisorSection(e.target.value, []);
  });

  // Show "Fotos Microvix" button only for admins
  if (isAdmin()) {
    const mxBtn = document.getElementById('funcMxPhotosBtn');
    mxBtn.classList.remove('hidden');
    mxBtn.addEventListener('click', async () => {
      mxBtn.disabled = true;
      const orig = mxBtn.innerHTML;
      mxBtn.innerHTML = '<span style="opacity:.6">Buscando…</span>';
      try {
        const r = await apiFetch('POST', '/api/microvix/sync-photos', {});
        if (r.fields) console.log('[Microvix/fotos] campos disponíveis:', r.fields.join(', '));
        const msg = r.updated
          ? `${r.updated} foto${r.updated > 1 ? 's' : ''} atualizada${r.updated > 1 ? 's' : ''} ✓`
          : `Nenhuma foto nova${r.skipped ? ` (${r.skipped} sem URL)` : ''}`;
        toast(msg, r.updated === 0);
        if (r.errors?.length) console.warn('[Microvix/fotos] Erros:', r.errors);
        if (r.updated) { await loadFuncionarios(); }
      } catch (e) {
        toast('Erro ao buscar fotos: ' + e.message, true);
      } finally {
        mxBtn.innerHTML = orig;
        mxBtn.disabled = false;
      }
    });

    const impBtn = document.getElementById('funcMxImportBtn');
    impBtn.classList.remove('hidden');
    impBtn.addEventListener('click', async () => {
      const boardSel = document.getElementById('funcBoardFilter');
      const board = boardSel?.value || '';
      const label = board || 'todas as lojas';
      if (!confirm(`Importar vendedores ativos do Microvix para ${label}?`)) return;
      impBtn.disabled = true;
      const orig = impBtn.innerHTML;
      impBtn.innerHTML = '<span style="opacity:.6">Importando…</span>';
      try {
        const r = await apiFetch('POST', '/api/microvix/import-vendedores', { board: board || undefined });
        const parts = [];
        if (r.created) parts.push(`${r.created} criado${r.created > 1 ? 's' : ''}`);
        if (r.updated) parts.push(`${r.updated} atualizado${r.updated > 1 ? 's' : ''}`);
        if (r.skipped) parts.push(`${r.skipped} já existente${r.skipped > 1 ? 's' : ''}`);
        const msg = parts.length ? parts.join(', ') + ' ✓' : 'Nenhum vendedor novo encontrado';
        toast(msg, !r.created && !r.updated);
        if (r.errors?.length) console.warn('[Microvix/import] Erros:', r.errors);
        if (r.created || r.updated) await loadFuncionarios();
      } catch (e) {
        toast('Erro ao importar: ' + e.message, true);
      } finally {
        impBtn.innerHTML = orig;
        impBtn.disabled = false;
      }
    });
  }
}

// ── Campanhas ─────────────────────────────────────────────────────────────
// Quem participa da campanha: as lojas marcadas. Campanha de rede antiga sem
// lojas marcadas vale para todas. ("Rede" diz quem vê a campanha.)
// Rótulo das lojas participantes: "Toda a Rede" só quando estão todas as lojas de venda
const LOJAS_VENDA = ['delrey', 'minas', 'contagem', 'estacao', 'tommy', 'lez', 'site'];
const lojasDaCamp = c => {
  const st = (c.stores || []).filter(s => !['escritorio', 'surfers', 'total', 'admin'].includes(s));
  if (!st.length || LOJAS_VENDA.every(b => st.includes(b))) return c.scope === 'rede' ? 'Toda a Rede' : st.map(s => BOARDS[s]?.label || s).join(', ');
  return st.map(s => BOARDS[s]?.label || s).join(', ');
};
const participaCamp = (c, board) => (c.stores || []).length ? c.stores.includes(board) : c.scope === 'rede';

const KPI_LABELS = {
  vendas:       'Vendas (R$)',
  pct_meta:     '% sobre Meta',
  pa:           'PA (peças/ticket)',
  atendimentos: 'Atendimentos',
  pecas:        'Peças',
  desconto_pct: '% de Desconto (loja)',
  cmv_taxa_pct: 'CMV + Taxa (loja)',
  crm_envio_pct: '% de envio do CRM',
};

// KPIs apurados por loja (vêm da Conferência, não de S.vsales) e onde
// MENOR é melhor — o ranking desses é invertido.
const KPIS_POR_LOJA = new Set(['desconto_pct', 'cmv_taxa_pct']);
const isKpiLoja = kpi => KPIS_POR_LOJA.has(kpi);
// KPI por vendedor que vem do CRM (agenda chamada ÷ agenda do período), não de S.vsales.
const isKpiCrm  = kpi => kpi === 'crm_envio_pct';
// Os dois só existem no backend: não dá para montar o ranking rápido no navegador.
const isKpiBackend = kpi => isKpiLoja(kpi) || isKpiCrm(kpi);

function formatKpiValue(kpi, val) {
  if (val === null || val === undefined) return '—';
  if (kpi === 'vendas')    return 'R$ ' + val.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (kpi === 'pa')        return val.toFixed(2);
  if (kpi === 'pct_meta' || isKpiCrm(kpi)) return val.toFixed(1) + '%';
  if (isKpiLoja(kpi))      return val.toFixed(2) + '%';
  return Math.round(val).toLocaleString('pt-BR');
}

function _campMonthsInRange(startDate, endDate) {
  const months = [];
  const s = new Date(startDate + 'T00:00:00');
  const e = new Date(endDate   + 'T00:00:00');
  let cur = new Date(s.getFullYear(), s.getMonth(), 1);
  while (cur <= e) {
    months.push({ year: cur.getFullYear(), month: cur.getMonth() + 1 });
    cur.setMonth(cur.getMonth() + 1);
  }
  return months;
}

// Ranking de campanha com KPI de loja — apurado no backend a partir do Microvix.
// Devolve { board, kpiValue, semCartao } já ordenado (menor é melhor).
async function calcCampaignRankingLojas(campaign) {
  const data = await apiFetch('GET', `/api/campaigns/${campaign.id}/ranking-lojas`);
  return data.ranking || [];
}

// Ranking "% de envio do CRM" — apurado no backend a partir do CRM.
// Devolve { emp, kpiValue, contatados, publico } já ordenado (maior é melhor).
async function calcCampaignRankingCrm(campaign) {
  const data = await apiFetch('GET', `/api/campaigns/${campaign.id}/ranking-crm`);
  return (data.ranking || []).map(r => ({
    emp: (S.employees || []).find(e => e.id === r.empId) || { id: r.empId, name: r.nome || '—', board: r.board },
    kpiValue: r.kpiValue, contatados: r.contatados, publico: r.publico,
  }));
}

// "% sobre Meta" num mês só: % projetado para o fim do mês (o mesmo da Pauta e
// dos prêmios) enquanto o mês corre; com o mês fechado, o realizado.
async function calcCampaignRankingPctMeta(campaign) {
  const d = await apiFetch('GET', `/api/campaigns/${campaign.id}/pct-meta`);
  if (!d || d.naoSeAplica) return null;
  return (d.vendedores || []).map(v => ({
    emp: (S.employees || []).find(e => e.id === v.id) || { id: v.id, name: v.nome || '—', board: v.board },
    kpiValue: (d.fechado ? v.pct : v.pctProj) ?? v.pct ?? 0,
    pctReal: v.pct ?? 0, projetado: !d.fechado,
  })).sort((a, b) => b.kpiValue - a.kpiValue);
}

async function calcCampaignRanking(campaign) {
  if (isKpiLoja(campaign.kpi)) return calcCampaignRankingLojas(campaign);
  if (isKpiCrm(campaign.kpi))  return calcCampaignRankingCrm(campaign);
  if (campaign.kpi === 'pct_meta') {
    const r = await calcCampaignRankingPctMeta(campaign).catch(() => null);
    if (r) return r;
  }

  const emps = S.employees.filter(e =>
    isVend(e) &&
    participaCamp(campaign, e.board)
  );
  const months = _campMonthsInRange(campaign.startDate, campaign.endDate);

  const empVsales = {};
  const empMetas  = {}; // { empId: { 'YYYY-MM': mensal } }
  await Promise.all(emps.map(async emp => {
    empVsales[emp.id] = {};
    empMetas[emp.id]  = {};
    await Promise.all(months.map(async ({ year, month }) => {
      const data = await apiFetch('GET', `/api/vsales/${year}/${month}/${emp.board}/${emp.id}`)
        .catch(() => ({ entries: {}, meta: {} }));
      Object.assign(empVsales[emp.id], data.entries || {});
      const key = `${year}-${String(month).padStart(2,'0')}`;
      empMetas[emp.id][key] = data.meta?.mensal || 0;
    }));
  }));

  return emps.map(emp => {
    const entries = empVsales[emp.id] || {};
    let totalVendas = 0, totalPecas = 0, totalAtend = 0;
    for (const [date, entry] of Object.entries(entries)) {
      if (date >= campaign.startDate && date <= campaign.endDate) {
        totalVendas += entry.value || 0;
        totalPecas  += entry.pecas || 0;
        totalAtend  += entry.atendimentos || 0;
      }
    }

    let kpiValue = 0;
    switch (campaign.kpi) {
      case 'vendas':       kpiValue = totalVendas; break;
      case 'pecas':        kpiValue = totalPecas; break;
      case 'atendimentos': kpiValue = totalAtend; break;
      case 'pa': kpiValue = totalAtend > 0 ? totalPecas / totalAtend : 0; break;
      case 'pct_meta': {
        // Meta proporcional: para cada mês no período, prorate pelo nº de dias da campanha naquele mês
        let metaTotal = 0;
        for (const { year, month } of months) {
          const key      = `${year}-${String(month).padStart(2,'0')}`;
          const mensal   = empMetas[emp.id][key] || 0;
          if (!mensal) continue;
          const daysInMon = new Date(year, month, 0).getDate();
          const campStart = campaign.startDate > `${key}-01` ? campaign.startDate : `${key}-01`;
          const lastDay   = String(daysInMon).padStart(2,'0');
          const campEnd   = campaign.endDate < `${key}-${lastDay}` ? campaign.endDate : `${key}-${lastDay}`;
          const dStart    = new Date(campStart + 'T00:00:00');
          const dEnd      = new Date(campEnd   + 'T00:00:00');
          const campDays  = Math.max(0, Math.round((dEnd - dStart) / 86400000) + 1);
          metaTotal += mensal * (campDays / daysInMon);
        }
        kpiValue = metaTotal > 0 ? (totalVendas / metaTotal) * 100 : 0;
        break;
      }
    }
    return { emp, kpiValue };
  }).sort((a, b) => b.kpiValue - a.kpiValue);
}

function renderCampanhasPanel() {
  const isAdmin = !S.user?.board;
  const body = document.getElementById('campanhasBody');
  const today = new Date().toISOString().slice(0, 10);
  const fmt = d => d.split('-').reverse().join('/');

  // Mais novas em cima: pela data de criação (o id é sequencial)
  const visible = (isAdmin
    ? (S.campaigns || [])
    : (S.campaigns || []).filter(c => c.scope === 'rede' || c.stores.includes(S.user.board)))
    .slice().sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '') || (b.id || 0) - (a.id || 0));

  const listHtml = visible.map(c => {
    const isActive = c.startDate <= today && c.endDate >= today;
    const isPast   = c.endDate < today;
    const statusCls   = isPast ? 'camp-status-past' : isActive ? 'camp-status-active' : 'camp-status-future';
    const statusLabel = isPast ? 'Encerrada' : isActive ? 'Em andamento' : 'Futura';
    const scopeLabel  = lojasDaCamp(c);
    const scopeBadge  = c.scope === 'rede'
      ? '<span class="camp-scope-badge camp-scope-rede">Rede</span>'
      : '<span class="camp-scope-badge camp-scope-loja">Loja</span>';
    return `
      <div class="camp-card">
        <div class="camp-card-main">
          <div class="camp-card-title">${c.name} ${scopeBadge}</div>
          <div class="camp-card-meta">
            <span class="${statusCls}">${statusLabel}</span>
            <span class="camp-meta-pill">${KPI_LABELS[c.kpi] || c.kpi}</span>
            <span class="camp-meta-pill">${fmt(c.startDate)} → ${fmt(c.endDate)}</span>
            <span class="camp-meta-pill">${scopeLabel}</span>
            ${c.kpi === 'pct_meta' && c.premios?.ativo ? '<span class="camp-meta-pill">🏆 Com prêmios</span>' : ''}
          </div>
        </div>
        <div class="camp-card-actions">
          <button class="camp-view-btn" data-id="${c.id}">Ver Ranking</button>
          ${isAdmin ? `<button class="camp-edit-btn" data-id="${c.id}">Editar</button><button class="camp-del-btn" data-id="${c.id}">Excluir</button>` : ''}
        </div>
      </div>`;
  }).join('');

  body.innerHTML = `
    <div class="camp-toolbar">
      ${isAdmin ? '<button class="add-item-btn camp-new-btn" id="campNewBtn">+ Nova Campanha</button>' : ''}
    </div>
    <div class="camp-list">${listHtml || '<div class="camp-empty">Nenhuma campanha cadastrada.</div>'}</div>
  `;

  if (isAdmin) {
    document.getElementById('campNewBtn').addEventListener('click', () => renderCampaignForm(null));
    body.querySelectorAll('.camp-edit-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const c = (S.campaigns || []).find(x => x.id === parseInt(btn.dataset.id));
        if (c) renderCampaignForm(c);
      });
    });
    body.querySelectorAll('.camp-del-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const c = (S.campaigns || []).find(x => x.id === parseInt(btn.dataset.id));
        if (!c || !confirm(`Excluir campanha "${c.name}"?`)) return;
        try {
          await apiFetch('DELETE', `/api/campaigns/${c.id}`);
          S.campaigns = S.campaigns.filter(x => x.id !== c.id);
          renderCampanhasPanel();
          toast('Campanha excluída');
        } catch (e) { toast('Erro: ' + e.message, true); }
      });
    });
  }

  body.querySelectorAll('.camp-view-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const c = (S.campaigns || []).find(x => x.id === parseInt(btn.dataset.id));
      if (c) renderCampaignRanking(c);
    });
  });
}

async function renderCampaignRanking(campaign) {
  const body = document.getElementById('campanhasBody');
  const today = new Date().toISOString().slice(0, 10);
  const fmt = d => d.split('-').reverse().join('/');
  const isActive = campaign.startDate <= today && campaign.endDate >= today;
  const isPast   = campaign.endDate < today;
  const statusCls   = isPast ? 'camp-status-past' : isActive ? 'camp-status-active' : 'camp-status-future';
  const statusLabel = isPast ? 'Encerrada' : isActive ? 'Em andamento' : 'Futura';
  const storeLabels = lojasDaCamp(campaign);
  const scopeBadge = campaign.scope === 'rede'
    ? '<span class="camp-scope-badge camp-scope-rede">Rede</span>'
    : '<span class="camp-scope-badge camp-scope-loja">Loja</span>';

  body.innerHTML = `
    <div class="camp-rank-hdr">
      <button class="camp-back-btn" id="campBackBtn">← Voltar</button>
      <div class="camp-rank-title">${campaign.name} ${scopeBadge}</div>
      <div class="camp-rank-meta">
        <span class="camp-meta-pill">${KPI_LABELS[campaign.kpi] || campaign.kpi}</span>
        <span class="camp-meta-pill">${fmt(campaign.startDate)} → ${fmt(campaign.endDate)}</span>
        <span class="camp-meta-pill">${storeLabels}</span>
        <span class="${statusCls}">${statusLabel}</span>
      </div>
    </div>
    <div class="camp-rank-list"><div class="camp-empty">Calculando ranking…</div></div>
    <div class="camp-premios"></div>
  `;
  document.getElementById('campBackBtn').addEventListener('click', renderCampanhasPanel);
  if (campaign.kpi === 'pct_meta' && campaign.premios?.ativo) renderCampaignPremios(campaign, body.querySelector('.camp-premios'));

  let ranking;
  try {
    ranking = await calcCampaignRanking(campaign);
  } catch (e) {
    const listEl = body.querySelector('.camp-rank-list');
    if (listEl) listEl.innerHTML = `<div class="camp-empty">Erro ao calcular: ${e.message}</div>`;
    return;
  }
  const porLoja = isKpiLoja(campaign.kpi);
  const maxVal = ranking.length ? Math.max(...ranking.map(r => r.kpiValue), 0.001) : 0.001;
  const medals = ['🥇','🥈','🥉'];

  const rowsHtml = ranking.map((r, i) => {
    // Nos KPIs de loja menor é melhor: a barra cheia é o melhor colocado
    const pct   = porLoja
      ? (r.kpiValue > 0 ? (ranking[0].kpiValue / r.kpiValue) * 100 : 100)
      : (maxVal > 0 ? (r.kpiValue / maxVal * 100) : 0);
    const medal = i < 3 ? medals[i] : `#${i + 1}`;
    const board = porLoja ? r.board : r.emp.board;
    const color = BOARDS[board]?.color || 'var(--muted)';
    const store = BOARDS[board]?.label || board;
    const name  = porLoja ? store : (r.emp.apelido || r.emp.name.split(' ')[0]);
    const sub   = porLoja
      ? (r.semCartao
          ? '<span style="color:var(--warn,var(--warn))">⚠ sem dados de cartão</span>'
          : `${fmtBRL(r.vlrLiquido || 0)} de venda líquida`)
      : isKpiCrm(campaign.kpi)
        ? `${store} · ${r.contatados} de ${r.publico} clientes chamados`
        : r.projetado
          ? `${store} · projeção do mês · hoje ${formatKpiValue('pct_meta', r.pctReal)}`
          : store;
    return `
      <div class="camp-rank-row">
        <div class="camp-rank-pos">${medal}</div>
        <div class="camp-rank-info">
          <div class="camp-rank-name">${name}</div>
          <div class="camp-rank-store" style="color:${color}">${sub}</div>
        </div>
        <div class="camp-rank-bar-wrap">
          <div class="camp-rank-bar" style="width:${Math.min(100, pct).toFixed(1)}%;background:${color}"></div>
        </div>
        <div class="camp-rank-val">${formatKpiValue(campaign.kpi, r.kpiValue)}</div>
      </div>`;
  }).join('');

  body.querySelector('.camp-rank-list').innerHTML =
    rowsHtml || '<div class="camp-empty">Sem dados no período.</div>';
}

// Situação da loja para o prêmio de gerente e caixa: % projetado (ou realizado,
// com o mês fechado) contra o limiar, com os nomes de quem leva se a loja bater.
function linhaLojaPremio(d) {
  const c = d.config || {};
  const fmtP = v => v == null ? '—' : v.toLocaleString('pt-BR', { maximumFractionDigits: 1 }) + '%';
  return (d.lojas || []).map(l => {
    const equipe = (d.equipeLoja || []).filter(p => p.board === l.board && p.elegivel);
    const quem = equipe.map(p => `${p.nome} (${p.tipo === 'gerente' ? 'gerente ' + fmtBRL(c.gerente) : 'caixa ' + fmtBRL(c.caixa)})`).join(' · ')
      || `gerente ${fmtBRL(c.gerente)} · caixa ${fmtBRL(c.caixa)}`;
    const ref = d.fechado ? `${fmtP(l.pct)} da meta` : `${fmtP(l.pctProj)} projetado (hoje ${fmtP(l.pct)})`;
    const situ = l.ref == null ? 'sem venda ainda'
      : l.bateu ? (d.fechado ? '✓ bateu a meta' : '✓ no ritmo') : `precisa passar de ${fmtP(c.limiar)}`;
    return `<div class="camp-dash-prem" style="margin:0 0 .5rem">
      <div class="camp-dash-prem-tit">Loja ${BOARDS[l.board]?.label || l.label}: ${ref} · ${situ}</div>
      <div>${quem}</div></div>`;
  }).join('');
}

// Prêmios da campanha (% sobre a meta): quem está no ritmo (mês em curso) ou
// quem ganhou (mês fechado). Só informa — nada vai para a folha.
async function renderCampaignPremios(campaign, el) {
  if (!el) return;
  el.innerHTML = '<div class="camp-empty">Calculando prêmios…</div>';
  let d;
  try { d = await apiFetch('GET', `/api/campaigns/${campaign.id}/premios`); }
  catch (e) { el.innerHTML = `<div class="camp-empty">Erro ao calcular os prêmios: ${e.message}</div>`; return; }
  if (d.erro) { el.innerHTML = `<div class="camp-empty">${d.erro}</div>`; return; }
  if (d.semPremios) { el.innerHTML = ''; return; }
  const nomeTipo = { primeiro: '1º lugar em vendas da loja', acima: 'Bateu a meta', gerente: 'Gerente · loja bateu', caixa: 'Caixa · loja bateu' };
  const ordem = { primeiro: 0, gerente: 1, caixa: 2, acima: 3 };
  const lista = [...(d.premios || [])].sort((a, b) => (ordem[a.tipo] ?? 9) - (ordem[b.tipo] ?? 9) || b.valor - a.valor);
  const situ = d.fechado ? 'Ganhadores' : 'No ritmo para ganhar (pela projeção do mês)';
  const linha = (nome, board, tipo, detalhe, valor) => {
    const cor = BOARDS[board]?.color || 'var(--muted)';
    return `<div class="camp-rank-row">
      <div class="camp-rank-pos" style="font-size:1rem">${tipo === 'primeiro' ? '🏆' : tipo === 'confra' ? '🎉' : '✓'}</div>
      <div class="camp-rank-info"><div class="camp-rank-name">${nome}</div>
        <div class="camp-rank-store" style="color:${cor}">${BOARDS[board]?.label || board} · ${nomeTipo[tipo] || 'Loja campeã · confraternização'} · ${detalhe}</div></div>
      <div class="camp-rank-val">${fmtBRL(valor)}</div></div>`;
  };
  const rows = lista.map(p => linha(p.nome, p.board, p.tipo, p.detalhe, p.valor)).join('')
    + (d.campeas || []).map(l => linha(l.label, l.board, 'confra', `${String(Math.round(l.ref * 10) / 10).replace('.', ',')}% da meta, maior da rede`, l.valor)).join('');
  el.innerHTML = `
    ${linhaLojaPremio(d)}
    <div class="camp-premios-hdr"><strong>Prêmios</strong> · ${situ}${lista.length && (!S.user?.board || S.user.board === 'escritorio') ? ` · total ${fmtBRL(d.total)} em prêmios${d.campeas?.length ? ' + confraternização' : ''}` : ''}</div>
    <div class="camp-rank-list">${rows || `<div class="camp-empty">${d.fechado ? 'Ninguém atingiu' : 'Ninguém está no ritmo de atingir'} ${d.config?.limiar || 100}% da meta.</div>`}</div>
    <div style="font-size:.72rem;color:var(--muted);margin-top:6px">Só informa os ganhadores: nada é lançado na folha.</div>`;
}

function renderCampaignForm(campaign) {
  const isEdit    = !!campaign;
  const body      = document.getElementById('campanhasBody');
  const today     = new Date().toISOString().slice(0, 10);
  const curScope  = campaign?.scope || 'loja';
  const ALL_STORE_KEYS = Object.keys(BOARDS).filter(k => k !== 'admin');
  // Prêmios (só em % sobre a meta). Padrão = regras de dezembro
  const pr = { ativo: false, limiar: 100, gerente: 2000, caixa: 300, primeiro: 1000, acima: 500, acumula: false, confraternizacao: 0, ...(campaign?.premios || {}) };

  const storeOpts = ALL_STORE_KEYS.map(k => {
    const v       = BOARDS[k];
    const checked = campaign?.stores?.includes(k) ? 'checked' : '';
    return `<label class="camp-store-check"><input type="checkbox" value="${k}" ${checked}><span style="color:${v.color}">${v.label}</span></label>`;
  }).join('');

  body.innerHTML = `
    <div class="camp-form">
      <button class="camp-back-btn" id="campFormBackBtn">← Voltar</button>
      <div class="camp-form-title">${isEdit ? 'Editar Campanha' : 'Nova Campanha'}</div>
      <div class="camp-form-grid">
        <div class="camp-form-field camp-field-wide">
          <label>Nome da Campanha</label>
          <input type="text" id="campName" class="camp-input" placeholder="Ex: Maior PA - Junho" value="${campaign?.name || ''}">
        </div>
        <div class="camp-form-field">
          <label>KPI</label>
          <select id="campKpi" class="camp-select">
            ${Object.entries(KPI_LABELS).map(([k, v]) =>
              `<option value="${k}" ${campaign?.kpi === k ? 'selected' : ''}>${v}</option>`
            ).join('')}
          </select>
        </div>
        <div class="camp-form-field camp-field-wide" id="campKpiHint"
             style="${isKpiLoja(campaign?.kpi) ? '' : 'display:none'};font-size:.75rem;color:var(--muted);line-height:1.5">
          Este KPI é apurado <strong>por loja</strong> (dados da Conferência), não por vendedor —
          o ranking compara as lojas participantes e <strong>vence a de menor valor</strong>.
        </div>
        <div class="camp-form-field camp-field-wide" id="campKpiHintCrm"
             style="${isKpiCrm(campaign?.kpi) ? '' : 'display:none'};font-size:.75rem;color:var(--muted);line-height:1.5">
          % dos clientes da agenda do CRM (campanhas, aniversário e pós-venda) que o vendedor
          <strong>chamou</strong> no período — a mesma "agenda realizada" da Pauta. Quem não teve agenda fica de fora.
        </div>
        <div class="camp-form-field camp-field-wide">
          <label>Abrangência</label>
          <div class="camp-scope-toggle">
            <label class="camp-scope-opt ${curScope === 'loja' ? 'active' : ''}">
              <input type="radio" name="campScope" value="loja" ${curScope === 'loja' ? 'checked' : ''}> Por Loja
            </label>
            <label class="camp-scope-opt ${curScope === 'rede' ? 'active' : ''}">
              <input type="radio" name="campScope" value="rede" ${curScope === 'rede' ? 'checked' : ''}> Por Rede
            </label>
          </div>
        </div>
        <div class="camp-form-field" style="grid-column:1/2">
          <label>Data Início</label>
          <input type="date" id="campStart" class="camp-input" value="${campaign?.startDate || today}">
        </div>
        <div class="camp-form-field">
          <label>Data Fim</label>
          <input type="date" id="campEnd" class="camp-input" value="${campaign?.endDate || today}">
        </div>
        <div class="camp-form-field camp-field-wide" id="campStoresField">
          <label>Lojas participantes</label>
          <div style="font-size:.75rem;color:var(--muted)">Só as lojas marcadas entram no ranking e nos prêmios. "Por Rede" faz todas as lojas verem a campanha.</div>
          <div class="camp-store-checks">${storeOpts}</div>
        </div>
        <div class="camp-form-field camp-field-wide" id="campPremiosField" style="${(campaign?.kpi || 'vendas') === 'pct_meta' ? '' : 'display:none'}">
          <label class="camp-store-check" style="font-weight:600"><input type="checkbox" id="campPremAtivo" ${pr.ativo ? 'checked' : ''}> Esta campanha tem prêmios</label>
          <div id="campPremGrid" class="camp-prem-grid" style="${pr.ativo ? '' : 'display:none'}">
            <div class="camp-form-field"><label>Bate a meta com (%)</label><input type="number" id="campPremLimiar" class="camp-input" min="1" step="1" value="${pr.limiar}"></div>
            <div class="camp-form-field"><label>Gerente · loja bateu (R$)</label><input type="number" id="campPremGerente" class="camp-input" min="0" step="50" value="${pr.gerente}"></div>
            <div class="camp-form-field"><label>Caixa · loja bateu (R$)</label><input type="number" id="campPremCaixa" class="camp-input" min="0" step="50" value="${pr.caixa}"></div>
            <div class="camp-form-field"><label>1º lugar em vendas da loja (R$)</label><input type="number" id="campPremPrimeiro" class="camp-input" min="0" step="50" value="${pr.primeiro}"></div>
            <div class="camp-form-field"><label>Vendedor que bateu (R$)</label><input type="number" id="campPremAcima" class="camp-input" min="0" step="50" value="${pr.acima}"></div>
            <div class="camp-form-field"><label>Confraternização · loja campeã (R$)</label><input type="number" id="campPremConfra" class="camp-input" min="0" step="50" value="${pr.confraternizacao}"></div>
            <label class="camp-store-check camp-field-wide"><input type="checkbox" id="campPremAcumula" ${pr.acumula ? 'checked' : ''}> O 1º lugar também leva o prêmio de quem bateu a meta</label>
            <div class="camp-field-wide" style="font-size:.75rem;color:var(--muted);line-height:1.5">
              Calculado por mês, com a mesma meta e o mesmo % da Pauta: a campanha precisa começar e terminar no mesmo mês.
              Durante o mês mostra quem está no ritmo (pela projeção); depois que o mês fecha, mostra quem ganhou.
              Só informa os ganhadores: <strong>nada é lançado na folha</strong>.
            </div>
          </div>
        </div>
      </div>
      <div class="camp-form-actions">
        <button class="folgas-cancel-btn" id="campFormCancelBtn">Cancelar</button>
        <button class="ds-meta-save-btn" id="campFormSaveBtn">${isEdit ? 'Salvar' : 'Criar Campanha'}</button>
      </div>
    </div>
  `;

  // Mostra o aviso quando o KPI escolhido é apurado por loja
  document.getElementById('campKpi').addEventListener('change', e => {
    document.getElementById('campKpiHint').style.display = isKpiLoja(e.target.value) ? '' : 'none';
    document.getElementById('campKpiHintCrm').style.display = isKpiCrm(e.target.value) ? '' : 'none';
    document.getElementById('campPremiosField').style.display = e.target.value === 'pct_meta' ? '' : 'none';
  });
  document.getElementById('campPremAtivo').addEventListener('change', e => {
    document.getElementById('campPremGrid').style.display = e.target.checked ? '' : 'none';
  });

  // Toggle store selector based on scope
  body.querySelectorAll('input[name="campScope"]').forEach(radio => {
    radio.addEventListener('change', () => {
      // Rede sem nenhuma loja marcada: já marca as lojas de venda (dá para desmarcar)
      const checks = [...body.querySelectorAll('.camp-store-checks input')];
      if (radio.value === 'rede' && !checks.some(x => x.checked))
        checks.forEach(x => { x.checked = !['escritorio', 'surfers', 'total'].includes(x.value); });
      body.querySelectorAll('.camp-scope-opt').forEach(lbl => lbl.classList.remove('active'));
      radio.closest('.camp-scope-opt').classList.add('active');
    });
  });

  document.getElementById('campFormBackBtn').addEventListener('click', renderCampanhasPanel);
  document.getElementById('campFormCancelBtn').addEventListener('click', renderCampanhasPanel);
  document.getElementById('campFormSaveBtn').addEventListener('click', async () => {
    const name  = document.getElementById('campName').value.trim();
    const kpi   = document.getElementById('campKpi').value;
    const start = document.getElementById('campStart').value;
    const end   = document.getElementById('campEnd').value;
    const scope = body.querySelector('input[name="campScope"]:checked')?.value || 'loja';
    // Nas duas abrangências participam só as lojas marcadas ("Rede" = todas as lojas veem a campanha)
    const stores = [...document.querySelectorAll('.camp-store-checks input:checked')].map(x => x.value);

    if (!name)                       return toast('Informe o nome da campanha', 'warn');
    if (!start || !end)              return toast('Informe as datas', 'warn');
    if (end < start)                 return toast('Data fim deve ser após a data início', 'warn');
    if (!stores.length) return toast('Selecione ao menos uma loja participante', 'warn');

    const comPremios = kpi === 'pct_meta' && document.getElementById('campPremAtivo').checked;
    if (comPremios && start.slice(0, 7) !== end.slice(0, 7))
      return toast('Com prêmios, a campanha precisa começar e terminar no mesmo mês', 'warn');
    const n = id => parseFloat(document.getElementById(id).value) || 0;
    const premios = comPremios ? {
      ativo: true, limiar: n('campPremLimiar') || 100, gerente: n('campPremGerente'), caixa: n('campPremCaixa'),
      primeiro: n('campPremPrimeiro'), acima: n('campPremAcima'), confraternizacao: n('campPremConfra'),
      acumula: document.getElementById('campPremAcumula').checked,
    } : null;

    try {
      const payload = { name, kpi, startDate: start, endDate: end, stores, scope, premios };
      if (isEdit) {
        const updated = await apiFetch('PUT', `/api/campaigns/${campaign.id}`, payload);
        const idx = (S.campaigns || []).findIndex(c => c.id === campaign.id);
        if (idx !== -1) S.campaigns[idx] = updated;
      } else {
        const created = await apiFetch('POST', '/api/campaigns', payload);
        if (!S.campaigns) S.campaigns = [];
        S.campaigns.push(created);
      }
      toast(isEdit ? 'Campanha atualizada!' : 'Campanha criada!');
      renderCampanhasPanel();
    } catch (e) { toast('Erro: ' + e.message, true); }
  });
}

function _updateCampanhasBtn() {
  const isAdmin  = !S.user?.board;
  const board    = S.user?.board;
  const hasCamps = isAdmin || (S.campaigns || []).some(c =>
    c.scope === 'rede' || c.stores.includes(board)
  );
  document.getElementById('campanhasBtn').style.display = hasCamps ? '' : 'none';
}

function openCampanhasModal() {
  document.getElementById('campanhasOverlay').classList.remove('hidden');
  renderCampanhasPanel();
}

function closeCampanhasModal() {
  document.getElementById('campanhasOverlay').classList.add('hidden');
}

function initCampanhasModal() {
  document.getElementById('campanhasBtn').addEventListener('click', openCampanhasModal);
  document.getElementById('campanhasClose').addEventListener('click', closeCampanhasModal);
  document.getElementById('campanhasOverlay').addEventListener('click', e => {
    if (e.target === document.getElementById('campanhasOverlay')) closeCampanhasModal();
  });
}

// ── Dados das Lojas (CNPJ / IE / IM / endereços) ──────────────────────────
const DL = { text: '', meta: null, editing: false, draft: '', loaded: false };

// Cada empresa é um bloco separado por linha em branco.
function _dlParseBlocks(text) {
  return String(text || '')
    .split(/\n\s*\n/)
    .map(b => b.replace(/\s+$/, ''))
    .filter(b => b.trim())
    .map(raw => {
      const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
      const take = re => {
        const l = lines.find(x => re.test(x));
        return l ? l.replace(re, '').trim() : '';
      };
      const razao    = take(/^raz[ãa]o\s+social\s*:/i);
      const fantasia = take(/^nome\s+fantasia\s*:/i);
      return {
        raw,
        title: fantasia || razao || lines[0] || '—',
        sub:   fantasia ? razao : '',
        rows:  lines.filter(l => !/^(raz[ãa]o\s+social|nome\s+fantasia)\s*:/i.test(l)),
        hay:   (raw + ' ' + raw.replace(/\D+/g, ' ')).toLowerCase(),
      };
    });
}

async function _dlCopy(txt, msg) {
  try {
    await navigator.clipboard.writeText(txt);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = txt; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } finally { ta.remove(); }
  }
  toast(msg || 'Copiado!');
}

function _dlRenderCard(b) {
  const rows = b.rows.map(line => {
    const m = line.match(/^([A-Za-zÀ-ÿ.\s]{2,20}?)\s*:\s*(.+)$/);
    if (!m) return `<div class="dl-free">${_escHtml(line)}</div>`;
    const label = m[1].replace(/\.$/, '');
    const val   = m[2];
    const isDoc = /^(cnpj|ie|im)$/i.test(label);
    return `<div class="dl-row">
      <span class="dl-label">${_escHtml(label)}</span>
      <span class="dl-val${isDoc ? ' dl-doc dl-copyable' : ''}"${isDoc ? ` data-copy="${_escHtml(val)}"` : ''}>${_escHtml(val)}</span>
    </div>`;
  }).join('');
  return `<div class="dl-card">
    <div class="dl-card-hdr">
      <div style="flex:1;min-width:0">
        <div class="dl-card-title">${_escHtml(b.title)}</div>
        ${b.sub ? `<div class="dl-card-sub">${_escHtml(b.sub)}</div>` : ''}
      </div>
      <button class="dl-copy-btn" data-copy-all="1" title="Copiar bloco inteiro">
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="9" y="9" width="13" height="13" rx="2"/>
          <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
        </svg>
      </button>
    </div>
    <div class="dl-card-body">${rows}</div>
  </div>`;
}

function renderDadosLojas() {
  const body     = document.getElementById('dadosLojasBody');
  const searchEl = document.getElementById('dlSearch');
  const isAdmin  = userIsAdmin(S.user);

  document.getElementById('dlEditBtn').style.display   = (!DL.editing && !VT.editing && isAdmin) ? '' : 'none';
  document.getElementById('dlSaveBtn').style.display   = DL.editing ? '' : 'none';
  document.getElementById('dlCancelBtn').style.display = DL.editing ? '' : 'none';
  searchEl.style.display = (DL.editing || VT.editing) ? 'none' : '';

  const meta = document.getElementById('dlMeta');
  if (DL.editing)            meta.textContent = '';
  else if (DL.meta?.updatedAt) meta.textContent = 'Atualizado em ' + new Date(DL.meta.updatedAt).toLocaleDateString('pt-BR')
                                                 + (DL.meta.updatedBy ? ' · ' + DL.meta.updatedBy : '');
  else                       meta.textContent = '';

  if (DL.editing) {
    body.innerHTML = `
      <textarea id="dlTextarea" class="dl-textarea" spellcheck="false"></textarea>
      <div class="dl-hint">Separe cada empresa/filial por uma <strong>linha em branco</strong>.
        Linhas no formato <code>Rótulo: valor</code> viram campos do cartão —
        use <code>Razão Social:</code>, <code>Nome Fantasia:</code>, <code>CNPJ:</code>, <code>IE:</code>, <code>IM:</code>.
        Qualquer outra linha aparece como texto livre.</div>`;
    const ta = document.getElementById('dlTextarea');
    ta.value = DL.draft;
    ta.focus();
    return;
  }

  const q = searchEl.value.trim().toLowerCase();
  let blocks = _dlParseBlocks(DL.text);
  if (q) {
    const qNum = q.replace(/\D+/g, '');
    blocks = blocks.filter(b => b.hay.includes(q) || (qNum.length >= 3 && b.hay.includes(qNum)));
  }

  const vitHtml = _vtRender(q);
  if (!blocks.length) {
    body.innerHTML = vitHtml + `<div class="dl-empty">${DL.text.trim() ? 'Nenhuma loja encontrada.' : 'Nenhum dado cadastrado ainda.'}</div>`;
    _vtBind(body);
    return;
  }
  body.innerHTML = vitHtml + `<div class="dl-grid">${blocks.map(_dlRenderCard).join('')}</div>`;
  _vtBind(body);
  body.querySelectorAll('.dl-grid .dl-card').forEach((card, i) => {
    card.querySelector('[data-copy-all]').addEventListener('click', () => _dlCopy(blocks[i].raw, 'Dados copiados!'));
    card.querySelectorAll('.dl-copyable').forEach(el => {
      el.addEventListener('click', () => _dlCopy(el.dataset.copy, el.previousElementSibling.textContent + ' copiado!'));
    });
  });
}

// ── Vitrines das lojas (medidas em cm, para adesivos/comunicação visual) ──
const VT_LOJAS = ['delrey','minas','contagem','estacao','tommy','lez'];
const VT = { lojas: {}, meta: null, editing: false, draft: null };

function _vtFmt(n) { return n == null ? '—' : String(n).replace('.', ','); }

function _vtRender(q) {
  const isAdmin = userIsAdmin(S.user);
  const vitQ = q && (q.startsWith('vitr') || 'vitrines'.startsWith(q));
  const lojas = VT_LOJAS.filter(k => !q || vitQ || BOARD_LABELS[k].toLowerCase().includes(q));
  if (!lojas.length) return '';
  const src = VT.editing ? VT.draft : VT.lojas;
  const meta = (!VT.editing && VT.meta?.updatedAt)
    ? 'Atualizado em ' + new Date(VT.meta.updatedAt).toLocaleDateString('pt-BR') + (VT.meta.updatedBy ? ' · ' + VT.meta.updatedBy : '')
    : '';

  const cards = lojas.map(k => {
    const list = src[k] || [];
    let rows;
    if (VT.editing) {
      rows = list.map((v, i) => `
        <div class="vt-edit-row" data-loja="${k}" data-i="${i}">
          <input class="vt-in vt-nome" data-f="nome" placeholder="Nome (ex: Porta, Lateral)" value="${_escHtml(v.nome || '')}">
          <input class="vt-in vt-num" data-f="largura" inputmode="decimal" placeholder="Larg." value="${_escHtml(v.largura ?? '')}">
          <span class="vt-x">×</span>
          <input class="vt-in vt-num" data-f="altura" inputmode="decimal" placeholder="Alt." value="${_escHtml(v.altura ?? '')}">
          <span class="vt-un">cm</span>
          <input class="vt-in vt-obs" data-f="obs" placeholder="Obs. (opcional)" value="${_escHtml(v.obs || '')}">
          <button class="vt-del" data-del="1" title="Remover">✕</button>
        </div>`).join('')
        + `<button class="vt-add" data-add="${k}">+ Vitrine</button>`;
    } else if (!list.length) {
      rows = `<div class="vt-vazio">Sem medida cadastrada</div>`;
    } else {
      rows = list.map(v => `
        <div class="dl-row">
          <span class="dl-label">${_escHtml(v.nome || 'Vitrine')}</span>
          <span class="dl-val"><span class="dl-doc">${_vtFmt(v.largura)} × ${_vtFmt(v.altura)} cm</span>
            <span class="vt-sub">larg. × alt.</span>${v.obs ? ` · ${_escHtml(v.obs)}` : ''}</span>
        </div>`).join('');
    }
    return `<div class="dl-card vt-card">
      <div class="dl-card-title"><span class="dash-store-dot" style="display:inline-block;background:var(--col-${k})"></span>${BOARD_LABELS[k]}</div>
      <div class="dl-card-body">${rows}</div>
    </div>`;
  }).join('');

  const btns = VT.editing
    ? `<button class="add-item-btn" data-vt="save">Salvar vitrines</button><button class="dl-ghost-btn" data-vt="cancel">Cancelar</button>`
    : (isAdmin && !DL.editing ? `<button class="dl-ghost-btn" data-vt="edit">Editar vitrines</button>` : '');

  return `<section class="vt-sec">
    <div class="vt-sec-hdr">
      <span class="vt-sec-title">Vitrines</span>
      <span class="vt-sec-hint">medidas em cm · largura × altura</span>
      <span class="dl-meta" style="margin-left:auto">${meta}</span>
      ${btns}
    </div>
    <div class="vt-grid">${cards}</div>
  </section>`;
}

function _vtReadDraft(body) {
  body.querySelectorAll('.vt-edit-row').forEach(r => {
    const v = VT.draft[r.dataset.loja][+r.dataset.i];
    r.querySelectorAll('[data-f]').forEach(inp => { v[inp.dataset.f] = inp.value; });
  });
}

function _vtBind(body) {
  body.querySelectorAll('[data-vt]').forEach(b => b.addEventListener('click', async () => {
    const act = b.dataset.vt;
    if (act === 'edit') {
      VT.draft = {};
      VT_LOJAS.forEach(k => { VT.draft[k] = (VT.lojas[k] || []).map(v => ({ ...v })); });
      VT.editing = true;
      renderDadosLojas();
    } else if (act === 'cancel') {
      VT.editing = false; renderDadosLojas();
    } else if (act === 'save') {
      _vtReadDraft(body);
      b.disabled = true;
      try {
        const r = await apiFetch('PUT', '/api/vitrines-lojas', { lojas: VT.draft });
        VT.lojas = r.lojas || {};
        VT.meta = { updatedAt: r.updatedAt, updatedBy: r.updatedBy };
        VT.editing = false;
        renderDadosLojas();
        toast('Vitrines salvas!');
      } catch (e) { toast('Erro ao salvar: ' + e.message, true); b.disabled = false; }
    }
  }));
  body.querySelectorAll('[data-add]').forEach(b => b.addEventListener('click', () => {
    _vtReadDraft(body);
    VT.draft[b.dataset.add].push({ nome: '', largura: '', altura: '', obs: '' });
    renderDadosLojas();
    const rows = body.querySelectorAll(`.vt-edit-row[data-loja="${b.dataset.add}"]`);
    rows[rows.length - 1]?.querySelector('.vt-nome')?.focus();
  }));
  body.querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', () => {
    _vtReadDraft(body);
    const r = b.closest('.vt-edit-row');
    VT.draft[r.dataset.loja].splice(+r.dataset.i, 1);
    renderDadosLojas();
  }));
}

async function openDadosLojasModal() {
  document.getElementById('dadosLojasOverlay').classList.remove('hidden');
  DL.editing = false;
  VT.editing = false;
  document.getElementById('dlSearch').value = '';
  if (!DL.loaded) {
    document.getElementById('dadosLojasBody').innerHTML = '<div class="dl-empty">Carregando…</div>';
    try {
      const [d, v] = await Promise.all([
        apiFetch('GET', '/api/dados-lojas'),
        apiFetch('GET', '/api/vitrines-lojas').catch(() => ({ lojas: {} })),
      ]);
      DL.text = d.text || '';
      DL.meta = { updatedAt: d.updatedAt, updatedBy: d.updatedBy };
      VT.lojas = v.lojas || {};
      VT.meta = { updatedAt: v.updatedAt, updatedBy: v.updatedBy };
      DL.loaded = true;
    } catch (e) {
      document.getElementById('dadosLojasBody').innerHTML = `<div class="dl-empty">Erro ao carregar: ${_escHtml(e.message)}</div>`;
      return;
    }
  }
  renderDadosLojas();
}

function closeDadosLojasModal() {
  document.getElementById('dadosLojasOverlay').classList.add('hidden');
}

function initDadosLojasModal() {
  document.getElementById('dadosLojasBtn').addEventListener('click', openDadosLojasModal);
  document.getElementById('dadosLojasClose').addEventListener('click', closeDadosLojasModal);
  document.getElementById('dadosLojasOverlay').addEventListener('click', e => {
    if (e.target === document.getElementById('dadosLojasOverlay') && !DL.editing && !VT.editing) closeDadosLojasModal();
  });
  document.getElementById('dlSearch').addEventListener('input', renderDadosLojas);

  document.getElementById('dlEditBtn').addEventListener('click', () => {
    DL.draft = DL.text; DL.editing = true; renderDadosLojas();
  });
  document.getElementById('dlCancelBtn').addEventListener('click', () => {
    DL.editing = false; renderDadosLojas();
  });
  document.getElementById('dlSaveBtn').addEventListener('click', async () => {
    const btn = document.getElementById('dlSaveBtn');
    const txt = document.getElementById('dlTextarea').value;
    btn.disabled = true;
    try {
      const r = await apiFetch('PUT', '/api/dados-lojas', { text: txt });
      DL.text = txt;
      DL.meta = { updatedAt: r.updatedAt, updatedBy: r.updatedBy };
      DL.editing = false;
      renderDadosLojas();
      toast('Dados das lojas salvos!');
    } catch (e) { toast('Erro ao salvar: ' + e.message, true); }
    finally { btn.disabled = false; }
  });
}

// Vendedor = campo isVendedor marcado no cadastro do colaborador
function isVend(e) {
  return e.isVendedor !== false;
}

// ── Recebimento de NF ─────────────────────────────────────────────────────
function _escHtml(str) {
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}

const NF_STORES = ['delrey','minas','contagem','estacao','tommy','lez','site'];

function _fmtNFDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const p = n => String(n).padStart(2,'0');
  return `${p(d.getDate())}/${p(d.getMonth()+1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ── Pendências ────────────────────────────────────────────────────────────

const PENDENCIA_USERS = [
  { key: 'leonardo',   label: 'Leonardo',   color: 'var(--accent)' },
  { key: 'ingrid',     label: 'Ingrid',     color: 'var(--warn-strong)' },
  { key: 'gustavo',    label: 'Gustavo',    color: 'var(--warn)' },
  { key: 'laura',      label: 'Laura',      color: 'var(--col-lez)' },
  { key: 'escritorio', label: 'Escritório', color: 'var(--up)' },
];

function _pendenciaChips(assignedTo) {
  // handle legacy string and new array format
  const arr = Array.isArray(assignedTo) ? assignedTo : (assignedTo === 'todos' ? ['leonardo','ingrid','escritorio'] : [assignedTo]);
  if (arr.length >= PENDENCIA_USERS.length) {
    return `<span class="pend-chip" style="background:rgba(var(--muted-rgb),.13);color:var(--muted);border:1px solid rgba(var(--muted-rgb),.27)">Todos</span>`;
  }
  return arr.map(key => {
    const u = PENDENCIA_USERS.find(x => x.key === key);
    if (!u) return '';
    return `<span class="pend-chip" style="background:${u.color}22;color:${u.color};border:1px solid ${u.color}44">${u.label}</span>`;
  }).join('');
}

function _pendMatchesMine(item, myUsername) {
  const arr = Array.isArray(item.assignedTo) ? item.assignedTo : (item.assignedTo === 'todos' ? ['leonardo','ingrid','escritorio'] : [item.assignedTo]);
  return arr.includes(myUsername) || arr.length >= PENDENCIA_USERS.length;
}

const _pendRecLabel = r => ({ daily:'Diário', weekly:'Semanal', quinzenal:'Quinzenal', monthly:'Mensal' }[r] || r);

function _renderPendenciasActive(body, filter, myUsername, refresh, isAdmin = false) {
  let items = (S.pendencias || []).filter(x => !x.resolved);
  if (filter === 'mine') items = items.filter(x => _pendMatchesMine(x, myUsername));
  items.sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));

  if (!items.length) {
    body.innerHTML = '<div style="padding:.75rem 0;color:var(--muted);font-size:.8rem;text-align:center">Nenhuma pendência</div>';
    return;
  }
  body.innerHTML = items.map(item => {
    const assignedArr = Array.isArray(item.assignedTo) ? item.assignedTo : [item.assignedTo];
    return `
    <div class="nf-item" data-id="${item.id}" style="flex-wrap:wrap;align-items:flex-start">
      <label class="nf-chk-label" style="flex:1;min-width:0">
        <input type="checkbox" class="nf-chk pend-chk" data-id="${item.id}">
        <span class="nf-item-text" style="white-space:normal;overflow:visible;text-overflow:unset;word-break:break-word">${_escHtml(item.text)}</span>
        ${item.recorrencia ? `<span class="pend-recorr-badge">↺ ${_pendRecLabel(item.recorrencia)}</span>` : ''}
      </label>
      <span class="nf-item-meta" style="display:flex;align-items:center;gap:.35rem;flex-shrink:0">
        ${_pendenciaChips(item.assignedTo)}
        <span class="nf-date-tag">${_escHtml(item.createdByLabel || item.createdBy)} ${_fmtNFDate(item.createdAt)}</span>
      </span>
      ${isAdmin ? `<button class="pend-edit-btn" data-id="${item.id}" title="Editar destinatário">✎</button>` : ''}
      <button class="nf-del-btn pend-del" data-id="${item.id}" title="Excluir">&times;</button>
      ${isAdmin ? `<div class="pend-inline-edit" data-id="${item.id}" style="display:none">
        <span class="pend-rec-lbl">Para:</span>
        ${PENDENCIA_USERS.map(u => `<button class="pend-rec-btn${assignedArr.includes(u.key) ? ' active' : ''}" data-key="${u.key}" style="--prc:${u.color}">${u.label}</button>`).join('')}
        <button class="pend-edit-save" data-id="${item.id}">✓ Salvar</button>
      </div>` : ''}
    </div>`;
  }).join('');

  body.querySelectorAll('.pend-edit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.dataset.id;
      const row = body.querySelector(`.pend-inline-edit[data-id="${id}"]`);
      const open = row.style.display !== 'none';
      body.querySelectorAll('.pend-inline-edit').forEach(r => r.style.display = 'none');
      if (!open) {
        row.style.display = 'flex';
        setTimeout(() => row.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 30);
      }
    });
  });

  body.querySelectorAll('.pend-inline-edit').forEach(row => {
    row.querySelectorAll('.pend-rec-btn').forEach(btn => {
      btn.addEventListener('click', () => btn.classList.toggle('active'));
    });
  });

  body.querySelectorAll('.pend-edit-save').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id);
      const row = body.querySelector(`.pend-inline-edit[data-id="${id}"]`);
      const selected = [...row.querySelectorAll('.pend-rec-btn.active')].map(b => b.dataset.key);
      if (!selected.length) return;
      btn.disabled = true;
      const updated = await apiFetch('PATCH', `/api/pendencias/${id}`, { assignedTo: selected }).catch(() => null);
      const item = S.pendencias.find(x => x.id === id);
      if (item && updated) Object.assign(item, updated);
      _renderPendenciasActive(body, filter, myUsername, refresh, isAdmin);
      refresh();
    });
  });

  body.querySelectorAll('.pend-chk').forEach(chk => {
    chk.addEventListener('change', async () => {
      if (!chk.checked) return;
      const id = parseInt(chk.dataset.id);
      chk.disabled = true;
      const updated = await apiFetch('PATCH', `/api/pendencias/${id}`, { resolved: true }).catch(() => null);
      const item = S.pendencias.find(x => x.id === id);
      if (item && updated) Object.assign(item, { ...updated, _next: undefined });
      if (updated?._next) S.pendencias.push(updated._next);
      _renderPendenciasActive(body, filter, myUsername, refresh, isAdmin);
      refresh();
    });
  });

  body.querySelectorAll('.pend-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id);
      if (!confirm('Excluir esta pendência?')) return;
      await apiFetch('DELETE', `/api/pendencias/${id}`).catch(() => {});
      S.pendencias = S.pendencias.filter(x => x.id !== id);
      _renderPendenciasActive(body, filter, myUsername, refresh, isAdmin);
      refresh();
    });
  });
}

function _renderPendenciasHistory(body, refresh) {
  const items = (S.pendencias || [])
    .filter(x => x.resolved)
    .sort((a, b) => (b.resolvedAt || '').localeCompare(a.resolvedAt || ''));

  if (!items.length) {
    body.innerHTML = '<div style="padding:.75rem 0;color:var(--muted);font-size:.8rem;text-align:center">Histórico vazio</div>';
    return;
  }
  body.innerHTML = `
    <div class="nf-hist-header"><button class="nf-clear-btn" id="pendClearAll">Limpar tudo</button></div>
    ${items.map(item => `
      <div class="nf-item nf-checked nf-hist-item" data-id="${item.id}">
        <div class="nf-hist-item-main">
          <span class="nf-item-text" style="white-space:normal;overflow:visible;text-overflow:unset;word-break:break-word">${_escHtml(item.text)}</span>
          <div class="nf-hist-dates">
            ${_pendenciaChips(item.assignedTo)}
            <span class="nf-date-tag">por ${_escHtml(item.createdByLabel || item.createdBy)}</span>
            <span class="nf-date-sep">·</span>
            <span class="nf-date-tag nf-date-archived">✓ ${_fmtNFDate(item.resolvedAt)} por ${_escHtml(item.resolvedBy || '—')}</span>
          </div>
        </div>
        <button class="pend-unresolve-btn" data-id="${item.id}" title="Voltar para pendente">↩</button>
        <button class="nf-del-btn pend-hist-del" data-id="${item.id}" title="Excluir">&times;</button>
      </div>`).join('')}`;

  body.querySelectorAll('.pend-unresolve-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id);
      const updated = await apiFetch('PATCH', `/api/pendencias/${id}`, { resolved: false }).catch(() => null);
      const item = S.pendencias.find(x => x.id === id);
      if (item && updated) Object.assign(item, updated);
      _renderPendenciasHistory(body, refresh);
      refresh();
    });
  });

  body.querySelectorAll('.pend-hist-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id);
      await apiFetch('DELETE', `/api/pendencias/${id}`).catch(() => {});
      S.pendencias = S.pendencias.filter(x => x.id !== id);
      _renderPendenciasHistory(body, refresh);
      refresh();
    });
  });

  body.querySelector('#pendClearAll')?.addEventListener('click', async () => {
    const toDelete = (S.pendencias || []).filter(x => x.resolved);
    await Promise.all(toDelete.map(x => apiFetch('DELETE', `/api/pendencias/${x.id}`).catch(() => {})));
    S.pendencias = S.pendencias.filter(x => !x.resolved);
    _renderPendenciasHistory(body, refresh);
    refresh();
  });
}

// ── Estoque do SITE ─────────────────────────────────────────────────────────
// A loja transfere para a empresa 6 e o SITE fatura; depois da NF de baixa o
// saldo do SITE tem que voltar a zero. O servidor confere às 09:30 e 17:30
// (db.estoqueSite) e liga cada negativo a uma venda do site, sem repetir
// venda; o que não tem venda é para verificar a boleta. Só Leonardo e Ingrid
// recebem o dado. Abre numa janela pela pílula da faixa de Pendências; cada
// linha tem "feito", que fica gravado até a linha sair da lista.

// Data da venda para ordenar: ISO quando o servidor manda; senão "dd/mm" do ano corrente
function _esData(x) {
  const v = (x.vendas || [])[x.vendas?.length - 1];   // vendas vêm da mais recente p/ mais antiga
  if (!v) return '';
  // O servidor manda "iso" às vezes como "dd/mm/aaaa" (v._o) — a tela cortava como
  // AAAA-MM-DD e mostrava "26//2". Aceita os dois formatos e devolve AAAA-MM-DD.
  for (const t of [v.iso, v.data]) {
    const s = String(t || '');
    const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
    const br = s.match(/^(\d{2})\/(\d{2})(?:\/(\d{2,4}))?/);
    if (br) {
      const ano = br[3] ? (br[3].length === 2 ? '20' + br[3] : br[3]) : String(new Date().getFullYear());
      return `${ano}-${br[2]}-${br[1]}`;
    }
  }
  return '';
}

function abrirEstoqueSite() {
  document.getElementById('estoqueSiteOverlay')?.remove();
  const ov = document.createElement('div');
  ov.id = 'estoqueSiteOverlay';
  ov.className = 'perf-overlay';
  ov.innerHTML = `<div class="perf-panel es-panel">
      <div class="perf-hdr">
        <span class="perf-hdr-title">📦 Estoque do SITE fora do zero</span>
        <span class="es-checado"></span>
        <button class="es-checar" title="Conferir agora no Microvix">↻ Conferir agora</button>
        <button class="folgas-close-btn" title="Fechar">✕</button>
      </div>
      <div class="perf-body" id="estoqueSiteBody"></div>
    </div>`;
  const fechar = () => { ov.remove(); document.removeEventListener('keydown', esc); };
  const esc = e => { if (e.key === 'Escape') fechar(); };
  document.addEventListener('keydown', esc);
  ov.addEventListener('click', e => { if (e.target === ov) fechar(); });
  ov.querySelector('.folgas-close-btn').onclick = fechar;
  ov.querySelector('.es-checar').onclick = async ev => {
    const bt = ev.currentTarget;
    bt.disabled = true; bt.textContent = 'Conferindo…';
    try {
      const r = await apiFetch('POST', '/api/pendencias/checar-estoque-site');
      S.estoqueSite = r.estoqueSite || null;
      toast(r.itens ? `${r.itens} produto(s) fora do zero no SITE` : 'Estoque do SITE zerado ✓');
      _desenharEstoqueSite(ov);
      _atualizarAvisosAdm();
    } catch (e) { toast('Não conferiu: ' + e.message, true); }
    bt.disabled = false; bt.textContent = '↻ Conferir agora';
  };
  document.body.appendChild(ov);
  _desenharEstoqueSite(ov);
}

function _desenharEstoqueSite(ov) {
  const d = S.estoqueSite || { itens: [] };
  const esc = _escHtml;
  const fmt = iso => iso ? new Date(iso).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
  ov.querySelector('.es-checado').textContent = d.checadoEm ? `checado ${fmt(d.checadoEm)}` : '';
  const body = ov.querySelector('#estoqueSiteBody');
  if (!d.itens?.length) { body.innerHTML = '<div class="es-vazio">Estoque do SITE zerado ✓</div>'; return; }

  const linha = x => {
    const dt = _esData(x);
    return `<tr class="${x.feito ? 'es-feito' : ''}">
      <td class="es-chk"><input type="checkbox" data-chave="${esc(x.chave || '')}" ${x.feito ? 'checked' : ''} title="Marcar como feito"></td>
      <td class="es-data">${dt ? esc(dt.slice(8, 10) + '/' + dt.slice(5, 7)) : '—'}</td>
      <td class="es-cod">${esc(x.cod)}</td>
      <td class="es-nome">${esc(x.nome || '')}</td>
      <td class="es-qtd ${x.qtd < 0 ? 'neg' : 'pos'}">${x.qtd > 0 ? '+' : ''}${esc(x.qtd)}</td>
      <td class="es-acao">${x.tipo === 'venda' ? x.vendas.map(v => `NF ${esc(v.doc)}`).join(', ')
        : x.tipo === 'boleta' ? '<b>Verificar boleta</b>' : 'Conferir NF de baixa'}
        ${x.feito ? `<div class="es-feito-por">feito por ${esc(x.feito.por)} · ${esc(fmt(x.feito.em))}</div>` : ''}</td>
    </tr>`;
  };
  // Por data da venda, mais antiga primeiro; feitos descem para o fim do grupo
  const ordena = its => its.slice().sort((a, b) =>
    (!!a.feito - !!b.feito) || (_esData(a) || '9').localeCompare(_esData(b) || '9') || String(a.cod).localeCompare(String(b.cod)));
  const grupo = (tipo, titulo, dica) => {
    const its = d.itens.filter(x => x.tipo === tipo);
    if (!its.length) return '';
    const falta = its.filter(x => !x.feito).length;
    return `<div class="es-grupo"><div class="es-grupo-tit">${titulo} <b>${falta}</b>${falta < its.length ? `<em>${its.length - falta} feito(s)</em>` : ''}<span>${dica}</span></div>
      <table class="es-tab"><thead><tr><th></th><th>Data</th><th>Código</th><th>Produto</th><th>Qtd</th><th>NF / ação</th></tr></thead>
      <tbody>${ordena(its).map(linha).join('')}</tbody></table></div>`;
  };
  body.innerHTML = `
    ${d.vendasLidas === false ? '<div class="es-aviso">Não consegui ler as vendas do SITE no Microvix — os negativos estão como "verificar boleta" até a próxima checagem.</div>' : ''}
    ${grupo('venda', 'Venda do site sem transferência', 'transferir da loja para o SITE')}
    ${grupo('boleta', 'Sem venda no site', 'verificar boleta')}
    ${grupo('sobra', 'Sobrando no SITE', 'peça transferida sem venda faturada')}`;
  body.querySelectorAll('.es-chk input').forEach(cb => cb.onchange = async () => {
    cb.disabled = true;
    try {
      const r = await apiFetch('POST', '/api/estoque-site/feito', { chave: cb.dataset.chave, feito: cb.checked });
      const it = (S.estoqueSite?.itens || []).find(x => x.chave === cb.dataset.chave);
      if (it) { if (r.item?.feito) it.feito = r.item.feito; else delete it.feito; }
      _desenharEstoqueSite(ov);
      _atualizarAvisosAdm();
    } catch (e) {
      let msg = e.message; try { msg = JSON.parse(msg).error || msg; } catch {}
      toast('Não marcou: ' + msg, true); cb.checked = !cb.checked; cb.disabled = false;
    }
  });
}

function renderPendenciasCard(container) {
  const isAdmin = !S.user?.board;
  const isEscritorio = S.user?.board === 'escritorio';
  if (!isAdmin && !isEscritorio) return;

  const myUsername = S.user?.username;
  let filter = 'mine';
  let showHistory = false;
  let selectedRecipients = [myUsername]; // default: só o usuário logado

  const card = document.createElement('div');
  card.className = 'main-card';

  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M9 11l3 3L22 4"/>
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>
        </svg>
        Pendências
      </span>
      <div style="display:flex;align-items:center;gap:.4rem">
        <button class="pend-tab active" data-filter="mine">Para mim</button>
        ${isAdmin ? `<button class="pend-tab" data-filter="all">Todas</button>` : ''}
        <button class="nf-hist-btn" id="pendHistBtn" style="display:none">Histórico</button>
      </div>
    </div>
    <div class="main-card-body nf-card-body" id="pendCardBody"></div>
    <div class="nf-add-row pend-add-row" id="pendAddRow">
      <input type="text" class="nf-input" id="pendInput" placeholder="Nova pendência…" maxlength="200">
      <button class="nf-add-btn" id="pendAddBtn">+</button>
      <div class="pend-recipients">
        <span class="pend-rec-lbl">Para:</span>
        ${PENDENCIA_USERS.map(u => `<button class="pend-rec-btn${u.key === myUsername ? ' active' : ''}" data-key="${u.key}" style="--prc:${u.color}">${u.label}</button>`).join('')}
      </div>
      <div class="pend-rec-row">
        <span class="pend-rec-lbl">Repetir:</span>
        <select id="pendRecorrencia" class="pend-recorr-sel">
          <option value="">Única vez</option>
          <option value="daily">Todo dia</option>
          <option value="weekly">Semanal</option>
          <option value="quinzenal">Quinzenal</option>
          <option value="monthly">Mensal</option>
        </select>
      </div>
    </div>`;

  container.appendChild(card);

  const body    = card.querySelector('#pendCardBody');
  const histBtn = card.querySelector('#pendHistBtn');
  const addRow  = card.querySelector('#pendAddRow');
  const input   = card.querySelector('#pendInput');
  const addBtn  = card.querySelector('#pendAddBtn');

  // Toggle recipient buttons
  card.querySelectorAll('.pend-rec-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.key;
      if (selectedRecipients.includes(key)) {
        if (selectedRecipients.length > 1) {
          selectedRecipients = selectedRecipients.filter(k => k !== key);
          btn.classList.remove('active');
        }
      } else {
        selectedRecipients.push(key);
        btn.classList.add('active');
      }
    });
  });

  function refresh() {
    const resolved = (S.pendencias || []).filter(x => x.resolved);
    if (resolved.length > 0) {
      histBtn.style.display = '';
      histBtn.textContent = showHistory ? '← Voltar' : `Histórico (${resolved.length})`;
    } else {
      histBtn.style.display = 'none';
      if (showHistory) showHistory = false;
    }
    if (showHistory) {
      _renderPendenciasHistory(body, refresh);
      addRow.style.display = 'none';
    } else {
      _renderPendenciasActive(body, filter, myUsername, refresh, isAdmin);
      addRow.style.display = '';
    }
  }

  refresh();

  histBtn.addEventListener('click', () => { showHistory = !showHistory; refresh(); });

  card.querySelectorAll('.pend-tab').forEach(btn => {
    btn.addEventListener('click', () => {
      card.querySelectorAll('.pend-tab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      filter = btn.dataset.filter;
      refresh();
    });
  });

  async function addPendencia() {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    const recSel = card.querySelector('#pendRecorrencia');
    const recorrencia = recSel?.value || null;
    if (recSel) recSel.value = '';
    try {
      const item = await apiFetch('POST', '/api/pendencias', { text, assignedTo: selectedRecipients, recorrencia });
      S.pendencias = [...S.pendencias, item];
      refresh();
    } catch (e) { toast('Erro ao adicionar pendência', true); }
  }

  addBtn.addEventListener('click', addPendencia);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') addPendencia(); });
}

// ── Reunião Mensal ────────────────────────────────────────────────────────

// Item continua ativo (não resolvido) em todo mês a partir de quando foi criado,
// até ser marcado/arquivado — não desaparece só porque o mês virou.
const _mtgCarriedOver = (x, year, month) =>
  !x.archived && (x.year < year || (x.year === year && x.month <= month));

// Item aparece no histórico do mês em que foi de fato resolvido (archivedAt),
// não do mês em que foi criado — assim pautas antigas resolvidas agora ficam no mês atual.
const _mtgArchivedInMonth = (x, year, month) => {
  if (!x.archived) return false;
  const d = x.archivedAt ? new Date(x.archivedAt) : null;
  if (d && !isNaN(d)) return d.getFullYear() === year && (d.getMonth() + 1) === month;
  return x.year === year && x.month === month; // fallback p/ itens antigos sem archivedAt
};

function _renderMeetingActive(body, board, isAdmin, refresh) {
  const items = (S.meetingItems || []).filter(x =>
    x.board === board && _mtgCarriedOver(x, S.year, S.month)
  );
  if (!items.length) {
    body.innerHTML = '<div style="padding:.75rem 0;color:var(--muted);font-size:.8rem;text-align:center">Nenhum item</div>';
    return;
  }
  body.innerHTML = items.map(item => {
    const isLoja = item.visibility === 'loja';
    const fromLoja = item.origin === 'loja';
    const originBadge = fromLoja
      ? `<span class="mtg-origin-loja">📌 Da loja</span>`
      : '';
    const visBtn = isAdmin && !fromLoja
      ? `<button class="mtg-vis-btn${isLoja ? ' mtg-vis-loja' : ' mtg-vis-adm'}" data-id="${item.id}" title="${isLoja ? 'Enviado para loja — clique para tornar privado' : 'Privado (só adm) — clique para enviar à loja'}">
           ${isLoja ? '👁 Loja' : '🔒 Adm'}
         </button>` : '';
    const canDelete = isAdmin || (item.origin === 'loja' && item.addedBy === (S.user?.label || S.user?.username));
    return `<div class="nf-item" data-id="${item.id}">
      <label class="nf-chk-label">
        <input type="checkbox" class="mtg-chk" data-id="${item.id}">
        <span class="nf-item-text">${_escHtml(item.text)}</span>
      </label>
      <span class="nf-item-meta" style="display:flex;align-items:center;gap:.35rem">
        ${originBadge}${visBtn}
        <span class="nf-date-tag">Criado ${_fmtNFDate(item.addedAt)}</span>
      </span>
      ${canDelete ? `<button class="nf-del-btn" data-id="${item.id}" title="Arquivar">&times;</button>` : ''}
    </div>`;
  }).join('');

  body.querySelectorAll('.mtg-chk').forEach(chk => {
    chk.addEventListener('change', async () => {
      if (!chk.checked) return;
      const id = parseInt(chk.dataset.id);
      chk.disabled = true;
      const updated = await apiFetch('PATCH', `/api/meeting-items/${id}`, { checked: true }).catch(() => null);
      const item = S.meetingItems.find(x => x.id === id);
      if (item && updated) Object.assign(item, updated);
      _renderMeetingActive(body, board, isAdmin, refresh);
      refresh();
    });
  });

  body.querySelectorAll('.mtg-vis-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id);
      const item = S.meetingItems.find(x => x.id === id);
      if (!item) return;
      const newVis = item.visibility === 'loja' ? 'admin' : 'loja';
      const updated = await apiFetch('PATCH', `/api/meeting-items/${id}`, { visibility: newVis }).catch(() => null);
      if (item && updated) Object.assign(item, updated);
      _renderMeetingActive(body, board, isAdmin, refresh);
    });
  });

  if (isAdmin) {
    body.querySelectorAll('.nf-del-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = parseInt(btn.dataset.id);
        const updated = await apiFetch('PATCH', `/api/meeting-items/${id}`, { archived: true }).catch(() => null);
        const item = S.meetingItems.find(x => x.id === id);
        if (item && updated) Object.assign(item, updated);
        _renderMeetingActive(body, board, isAdmin, refresh);
        refresh();
      });
    });
  }
}

function _renderMeetingHistory(body, board, isAdmin, refresh) {
  const items = (S.meetingItems || []).filter(x =>
    x.board === board && _mtgArchivedInMonth(x, S.year, S.month)
  ).sort((a, b) => (b.archivedAt || '').localeCompare(a.archivedAt || ''));

  if (!items.length) {
    body.innerHTML = '<div style="padding:.75rem 0;color:var(--muted);font-size:.8rem;text-align:center">Histórico vazio</div>';
    return;
  }

  body.innerHTML = `
    ${isAdmin ? `<div class="nf-hist-header"><button class="nf-clear-btn" id="mtgClearAll">Limpar tudo</button></div>` : ''}
    ${items.map(item => `
      <div class="nf-item nf-checked nf-hist-item" data-id="${item.id}">
        <div class="nf-hist-item-main">
          <span class="nf-item-text">${_escHtml(item.text)}</span>
          <div class="nf-hist-dates">
            <span class="nf-date-tag">Criado ${_fmtNFDate(item.addedAt)} por ${_escHtml(item.addedBy)}</span>
            <span class="nf-date-sep">·</span>
            <span class="nf-date-tag nf-date-archived">✓ Arquivado ${_fmtNFDate(item.archivedAt)} por ${_escHtml(item.archivedBy || item.addedBy)}</span>
          </div>
        </div>
        ${isAdmin ? `<button class="nf-del-btn" data-id="${item.id}" title="Excluir">&times;</button>` : ''}
      </div>
    `).join('')}
  `;

  if (isAdmin) {
    body.querySelectorAll('.nf-del-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = parseInt(btn.dataset.id);
        await apiFetch('DELETE', `/api/meeting-items/${id}`).catch(() => {});
        S.meetingItems = S.meetingItems.filter(x => x.id !== id);
        _renderMeetingHistory(body, board, isAdmin, refresh);
        refresh();
      });
    });

    const clearAll = body.querySelector('#mtgClearAll');
    if (clearAll) {
      clearAll.addEventListener('click', async () => {
        const toDelete = (S.meetingItems || []).filter(x =>
          x.board === board && _mtgArchivedInMonth(x, S.year, S.month)
        );
        await Promise.all(toDelete.map(x => apiFetch('DELETE', `/api/meeting-items/${x.id}`).catch(() => {})));
        const toDeleteIds = new Set(toDelete.map(x => x.id));
        S.meetingItems = S.meetingItems.filter(x => !toDeleteIds.has(x.id));
        _renderMeetingHistory(body, board, isAdmin, refresh);
        refresh();
      });
    }
  }
}

function renderMeetingCard(container) {
  const isAdmin = userIsAdmin(S.user);
  const isSupervisor = !S.user?.board && !isAdmin;
  const isEscritorio = S.user?.board === 'escritorio';
  const userBoard = S.user?.board;
  const visibleStores = isAdmin || isEscritorio ? NF_STORES
    : isSupervisor ? NF_STORES.filter(b => (S.user?.lojas||[]).includes(b))
    : null;
  let activeBoard = visibleStores ? visibleStores[0] : userBoard;
  let showHistory = false;

  const card = document.createElement('div');
  card.className = 'main-card';

  function _mtgTabsHtml() {
    if (!visibleStores) return '';
    return `<div class="nf-tabs">
      ${visibleStores.map(b => {
        const pending = (S.meetingItems || []).filter(x =>
          x.board === b && _mtgCarriedOver(x, S.year, S.month)
        ).length;
        return `<button class="nf-tab${b === activeBoard ? ' active' : ''}" data-board="${b}"
          style="--nf-tab-color:${BOARDS[b]?.color || 'var(--muted)'}">
          ${BOARDS[b]?.label || b}${pending ? ` <span class="nf-tab-badge">${pending}</span>` : ''}
        </button>`;
      }).join('')}
    </div>`;
  }

  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
          <circle cx="9" cy="7" r="4"/>
          <path d="M23 21v-2a4 4 0 0 0-3-3.87"/>
          <path d="M16 3.13a4 4 0 0 1 0 7.75"/>
        </svg>
        Reunião Mensal
      </span>
      ${!visibleStores ? `<span class="main-card-sub" style="color:${BOARDS[userBoard]?.color}">${BOARDS[userBoard]?.label || ''}</span>` : ''}
      <button class="nf-hist-btn" id="mtgHistBtn" style="display:none">Histórico</button>
    </div>
    <div id="mtgTabsWrap">${_mtgTabsHtml()}</div>
    <div class="main-card-body nf-card-body" id="mtgCardBody"></div>
    <div class="nf-add-row" id="mtgAddRow">
      <input type="text" class="nf-input" id="mtgInput" placeholder="${(isAdmin || isEscritorio) ? 'Adicionar pauta…' : 'Enviar pendência para adm…'}" maxlength="200">
      <button class="nf-add-btn" id="mtgAddBtn">+</button>
    </div>
  `;
  container.appendChild(card);

  const body   = card.querySelector('#mtgCardBody');
  const histBtn = card.querySelector('#mtgHistBtn');
  const addRow  = card.querySelector('#mtgAddRow');
  const input   = card.querySelector('#mtgInput');
  const addBtn  = card.querySelector('#mtgAddBtn');

  function _refreshTabs() {
    if (!visibleStores) return;
    const wrap = card.querySelector('#mtgTabsWrap');
    if (!wrap) return;
    wrap.innerHTML = _mtgTabsHtml();
    wrap.querySelectorAll('.nf-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        activeBoard = tab.dataset.board;
        showHistory = false;
        refresh();
      });
    });
  }

  function refresh() {
    const archived = (S.meetingItems || []).filter(x =>
      x.board === activeBoard && _mtgArchivedInMonth(x, S.year, S.month)
    );
    if (archived.length > 0) {
      histBtn.style.display = '';
      histBtn.textContent = showHistory ? '← Voltar' : `Histórico (${archived.length})`;
    } else {
      histBtn.style.display = 'none';
      if (showHistory) showHistory = false;
    }
    _refreshTabs();
    if (showHistory) {
      _renderMeetingHistory(body, activeBoard, isAdmin, refresh);
      if (addRow) addRow.style.display = 'none';
    } else {
      _renderMeetingActive(body, activeBoard, isAdmin, refresh);
      if (addRow) addRow.style.display = '';
    }
  }

  refresh();

  histBtn.addEventListener('click', () => { showHistory = !showHistory; refresh(); });

  async function addMeetingItem() {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    try {
      const item = await apiFetch('POST', '/api/meeting-items', {
        text, board: activeBoard, year: S.year, month: S.month,
        visibility: (isAdmin || isEscritorio) ? 'admin' : 'loja'
      });
      S.meetingItems = [...S.meetingItems, item];
      refresh();
    } catch (e) { toast('Erro ao adicionar item', true); }
  }

  addBtn.addEventListener('click', addMeetingItem);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') addMeetingItem(); });
}

function _nfStatusChip(status) {
  if (status === 'autorizado')   return '<span class="nf-status-chip nf-status-ok">✓ Autorizado</span>';
  if (status === 'não receber')  return '<span class="nf-status-chip nf-status-no">✗ Não Receber</span>';
  return '<span class="nf-status-chip nf-status-pend">⏳ Pendente</span>';
}

function _renderNFActive(body, board, refresh) {
  const isAdmin      = userIsAdmin(S.user);
  const isEscritorio = S.user?.board === 'escritorio';
  const items = (S.nfItems || []).filter(x => x.board === board && !x.archived);
  if (!items.length) {
    body.innerHTML = '<div style="padding:.75rem 0;color:var(--muted);font-size:.8rem;text-align:center">Nenhum item ativo</div>';
    return;
  }
  body.innerHTML = items.map(item => {
    const showChk = isAdmin || item.status === 'autorizado';
    const adminActions = isAdmin ? `
      <button class="nf-auth-btn${item.status==='autorizado'?' nf-btn-cur':''}" data-id="${item.id}" data-action="autorizado" title="Autorizar">✓</button>
      <button class="nf-recus-btn${item.status==='não receber'?' nf-btn-cur':''}" data-id="${item.id}" data-action="não receber" title="Não receber">✗</button>
      <button class="nf-pend-btn${item.status==='pendente'?' nf-btn-cur':''}" data-id="${item.id}" data-action="pendente" title="Manter pendente">⏳</button>
    ` : '';
    const currentUser = S.user?.label || S.user?.username;
    const canDelete = isAdmin || (!isAdmin && item.addedBy === currentUser);
    const addedDate = item.addedAt
      ? (() => { const d = new Date(item.addedAt); return `${String(d.getDate()).padStart(2,'0')}/${String(d.getMonth()+1).padStart(2,'0')}/${d.getFullYear()}`; })()
      : '';
    return `
    <div class="nf-item" data-id="${item.id}">
      <label class="nf-chk-label" style="${!showChk ? 'pointer-events:none;opacity:.35' : ''}">
        ${showChk ? `<input type="checkbox" class="nf-chk" data-id="${item.id}">` : '<span style="width:14px;flex-shrink:0;display:inline-block"></span>'}
        <span class="nf-item-text" title="${_escHtml(item.text)}">${_escHtml(item.text)}</span>
        ${addedDate ? `<span style="font-size:.7rem;color:var(--muted);white-space:nowrap;margin-left:4px">${addedDate}</span>` : ''}
      </label>
      ${_nfStatusChip(item.status)}
      ${adminActions}
      ${canDelete ? `<button class="nf-del-btn" data-id="${item.id}" title="Arquivar">&times;</button>` : ''}
    </div>
  `}).join('');

  body.querySelectorAll('.nf-chk').forEach(chk => {
    chk.addEventListener('change', async () => {
      if (!chk.checked) return;
      const id = parseInt(chk.dataset.id);
      chk.disabled = true;
      const updated = await apiFetch('PATCH', `/api/nf-items/${id}`, { checked: true }).catch(() => null);
      const item = S.nfItems.find(x => x.id === id);
      if (item && updated) Object.assign(item, updated);
      _renderNFActive(body, board, refresh);
      refresh();
    });
  });

  body.querySelectorAll('[data-action]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id);
      const action = btn.dataset.action;
      btn.disabled = true;
      const updated = await apiFetch('PATCH', `/api/nf-items/${id}`, { status: action }).catch(() => null);
      const item = S.nfItems.find(x => x.id === id);
      if (item && updated) Object.assign(item, updated);
      _renderNFActive(body, board, refresh);
    });
  });

  body.querySelectorAll('.nf-del-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id);
      const updated = await apiFetch('PATCH', `/api/nf-items/${id}`, { archived: true }).catch(() => null);
      const item = S.nfItems.find(x => x.id === id);
      if (item && updated) Object.assign(item, updated);
      _renderNFActive(body, board, refresh);
      refresh();
    });
  });
}

function _renderNFHistory(body, board, refresh) {
  const isAdmin = userIsAdmin(S.user);
  const currentUser = S.user?.label || S.user?.username;
  const items = (S.nfItems || []).filter(x => x.board === board && x.archived)
    .sort((a, b) => (b.archivedAt || '').localeCompare(a.archivedAt || ''));

  if (!items.length) {
    body.innerHTML = '<div style="padding:.75rem 0;color:var(--muted);font-size:.8rem;text-align:center">Histórico vazio</div>';
    return;
  }

  body.innerHTML = `
    ${isAdmin ? `<div class="nf-hist-header"><button class="nf-clear-btn" id="nfClearAll">Limpar tudo</button></div>` : ''}
    ${items.map(item => {
      const canRestore = isAdmin || item.addedBy === currentUser;
      // Nota recusada arquivada é diferente de nota recebida: sem o chip as duas
      // ficam idênticas no histórico. O ✓ verde do arquivamento também sai, que
      // nesse caso lê como "recebida".
      const naoReceber = item.status === 'não receber';
      return `
      <div class="nf-item nf-checked nf-hist-item${naoReceber ? ' nf-hist-recusada' : ''}" data-id="${item.id}">
        <div class="nf-hist-item-main">
          <div class="nf-hist-item-title">
            <span class="nf-item-text">${_escHtml(item.text)}</span>
            ${naoReceber ? _nfStatusChip(item.status) : ''}
          </div>
          <div class="nf-hist-dates">
            <span class="nf-date-tag">Criado ${_fmtNFDate(item.addedAt)} por ${_escHtml(item.addedBy)}</span>
            <span class="nf-date-sep">·</span>
            <span class="nf-date-tag${naoReceber ? '' : ' nf-date-archived'}">${naoReceber ? '' : '✓ '}Arquivado ${_fmtNFDate(item.archivedAt)} por ${_escHtml(item.archivedBy || item.addedBy)}</span>
          </div>
        </div>
        <div style="display:flex;gap:.3rem;align-items:center;flex-shrink:0">
          ${canRestore ? `<button class="nf-restore-btn" data-id="${item.id}" title="Voltar para pendente">↩</button>` : ''}
          ${isAdmin ? `<button class="nf-del-btn" data-id="${item.id}" title="Excluir">&times;</button>` : ''}
        </div>
      </div>
    `}).join('')}
  `;

  body.querySelectorAll('.nf-restore-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id);
      btn.disabled = true;
      const updated = await apiFetch('PATCH', `/api/nf-items/${id}`, { archived: false }).catch(e => { toast('Erro: ' + e.message, true); return null; });
      if (!updated) { btn.disabled = false; return; }
      const item = S.nfItems.find(x => x.id === id);
      if (item) Object.assign(item, updated);
      _renderNFHistory(body, board, refresh);
      refresh();
    });
  });

  body.querySelectorAll('.nf-del-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = parseInt(btn.dataset.id);
      await apiFetch('DELETE', `/api/nf-items/${id}`).catch(() => {});
      S.nfItems = S.nfItems.filter(x => x.id !== id);
      _renderNFHistory(body, board, refresh);
      refresh();
    });
  });

  const clearAll = body.querySelector('#nfClearAll');
  if (clearAll) {
    clearAll.addEventListener('click', async () => {
      const toDelete = (S.nfItems || []).filter(x => x.board === board && x.archived);
      await Promise.all(toDelete.map(x => apiFetch('DELETE', `/api/nf-items/${x.id}`).catch(() => {})));
      S.nfItems = S.nfItems.filter(x => !(x.board === board && x.archived));
      _renderNFHistory(body, board, refresh);
      refresh();
    });
  }
}

// ── Fechamento de Caixa ───────────────────────────────────────────────────
function renderContratoCard(container) {
  const isAdmin   = !S.user?.board;
  const userBoard = S.user?.board;
  const pad = n => String(n).padStart(2, '0');

  function calcVenc(admissao, dias) {
    if (!admissao || !dias) return null;
    const d = new Date(admissao + 'T00:00:00');
    d.setDate(d.getDate() + dias - 1); // dia da admissão conta como 1º dia do prazo
    return d;
  }

  function diasRestantes(venc) {
    if (!venc) return null;
    const hoje = new Date(); hoje.setHours(0,0,0,0);
    return Math.round((venc - hoje) / 86400000);
  }

  function statusChip(dias) {
    if (dias === null || dias < 0) return '';
    if (dias === 0) return `<span class="contrato-chip contrato-hoje">Vence hoje!</span>`;
    if (dias <= 7)  return `<span class="contrato-chip contrato-urgente">${dias} dia${dias!==1?'s':''}</span>`;
    if (dias <= 15) return `<span class="contrato-chip contrato-alerta">${dias} dias</span>`;
    if (dias <= 30) return `<span class="contrato-chip contrato-atencao">${dias} dias</span>`;
    return `<span class="contrato-chip contrato-ok">${dias} dias</span>`;
  }

  function cell2(venc2, d2, d1) {
    if (!venc2) return '<span style="color:var(--muted)">—</span>';
    const isDecisao = d1 !== null && d1 < 0 && d2 !== null && d2 >= 0;
    const chip = statusChip(d2);
    const dateTxt = `<span style="${d2 < 0 ? 'color:var(--muted)' : ''}">${fmtDate(venc2)}</span>`;
    const decisaoTag = isDecisao
      ? `<span class="contrato-chip contrato-decisao">Efetivar?</span>`
      : '';
    return `${dateTxt} ${chip}${decisaoTag}`;
  }

  function fmtDate(d) {
    return d ? `${pad(d.getDate())}/${pad(d.getMonth()+1)}/${d.getFullYear()}` : '—';
  }

  function fmtShort(d) {
    return d ? `${pad(d.getDate())}/${pad(d.getMonth()+1)}` : null;
  }

  function deadlinePill(label, venc, dias, isDecisao) {
    if (!venc) return '';
    const dateStr = fmtShort(venc);
    if (dias === null) return '';
    let cls = 'contrato-ok';
    if (dias < 0)   cls = 'contrato-vencido';
    else if (dias === 0) cls = 'contrato-hoje';
    else if (dias <= 7)  cls = 'contrato-urgente';
    else if (dias <= 15) cls = 'contrato-alerta';
    else if (dias <= 30) cls = 'contrato-atencao';
    const decisaoMark = isDecisao ? ' ★' : '';
    const daysLabel   = dias < 0 ? 'vencido' : dias === 0 ? 'hoje' : `${dias}d`;
    return `<span class="contrato-pill ${cls}" title="${label}: ${fmtDate(venc)} (${daysLabel})">${label} ${dateStr}<span class="contrato-pill-days">${daysLabel}${decisaoMark}</span></span>`;
  }

  function buildRowsAll() {
    const rows = [];
    for (const b of NF_STORES) {
      for (const e of S.employees) {
        if (e.board !== b || e.inativo || !e.admissao || !(e.contrato1 || e.contrato2)) continue;
        const venc1 = calcVenc(e.admissaoContrato || e.admissao, e.contrato1);
        const venc2 = e.contrato1 && e.contrato2 ? calcVenc(e.admissaoContrato || e.admissao, (e.contrato1||0)+(e.contrato2||0)) : null;
        const d1 = diasRestantes(venc1), d2 = diasRestantes(venc2);
        const upcomings = [d1, d2].filter(d => d != null && d >= 0);
        if (upcomings.length === 0) continue;
        rows.push({ e, b, venc1, venc2, d1, d2, sortKey: Math.min(...upcomings) });
      }
    }
    if (!rows.length) return '<div class="contrato-empty">Nenhum contrato cadastrado.</div>';
    rows.sort((a, b) => a.sortKey - b.sortKey);
    return rows.map(({ e, b, venc1, venc2, d1, d2 }) => {
      const color = BOARDS[b]?.color || 'var(--muted)';
      const isDecisao = d1 !== null && d1 < 0 && d2 !== null && d2 >= 0;
      return `<div class="contrato-row">
        <div class="contrato-row-name">
          <span class="func-loja-badge" style="border-color:${color};color:${color};font-size:.65rem;padding:.1rem .4rem">${BOARDS[b]?.label||b}</span>
          <span class="contrato-nome-txt">${e.apelido||e.name}</span>
        </div>
        <div class="contrato-row-pills">
          ${deadlinePill('1º', venc1, d1, false)}
          ${deadlinePill('2º', venc2, d2, isDecisao)}
        </div>
      </div>`;
    }).join('');
  }

  function buildRows(board) {
    const rows = [];
    for (const e of S.employees) {
      if (e.board !== board || e.inativo || !e.admissao || !(e.contrato1 || e.contrato2)) continue;
      const venc1 = calcVenc(e.admissaoContrato || e.admissao, e.contrato1);
      const venc2 = e.contrato1 && e.contrato2 ? calcVenc(e.admissaoContrato || e.admissao, (e.contrato1||0)+(e.contrato2||0)) : null;
      const d1 = diasRestantes(venc1), d2 = diasRestantes(venc2);
      const upcomings = [d1, d2].filter(d => d != null && d >= 0);
      if (upcomings.length === 0) continue;
      rows.push({ e, venc1, venc2, d1, d2, sortKey: Math.min(...upcomings) });
    }
    if (!rows.length) return '<div class="contrato-empty">Nenhum contrato cadastrado.</div>';
    rows.sort((a, b) => a.sortKey - b.sortKey);
    return rows.map(({ e, venc1, venc2, d1, d2 }) => {
      const isDecisao = d1 !== null && d1 < 0 && d2 !== null && d2 >= 0;
      return `<div class="contrato-row">
        <div class="contrato-row-name">
          <span class="contrato-nome-txt">${e.apelido||e.name}</span>
        </div>
        <div class="contrato-row-pills">
          ${deadlinePill('1º', venc1, d1, false)}
          ${deadlinePill('2º', venc2, d2, isDecisao)}
        </div>
      </div>`;
    }).join('');
  }

  const card = document.createElement('div');
  card.className = 'main-card';
  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
          <polyline points="14 2 14 8 20 8"/>
          <line x1="9" y1="13" x2="15" y2="13"/>
          <line x1="9" y1="17" x2="13" y2="17"/>
        </svg>
        Contratos de Experiência
      </span>
      ${!isAdmin ? `<span class="main-card-sub" style="color:${BOARDS[userBoard]?.color}">${BOARDS[userBoard]?.label||''}</span>` : ''}
    </div>
    <div class="contrato-card-body" id="contratoCardBody"></div>`;
  container.appendChild(card);

  card.querySelector('#contratoCardBody').innerHTML =
    isAdmin ? buildRowsAll() : buildRows(userBoard);
}

function renderConferenciaStatusCard(container) {
  const isAdmin      = userIsAdmin(S.user);
  const isSupervisor = !S.user?.board && !isAdmin;
  const isEscritorio = S.user?.board === 'escritorio';
  if (!isAdmin && !isEscritorio && !isSupervisor) return;

  const allConf = NF_STORES.filter(b => b !== 'site');
  const CONF_STORES = isSupervisor
    ? allConf.filter(b => (S.user?.lojas || []).includes(b))
    : allConf;

  const card = document.createElement('div');
  card.className  = 'main-card';
  card.dataset.cardId = 'card-conf-status';
  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <polyline points="9 11 12 14 22 4"/>
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>
        </svg>
        Conferência de Caixa
      </span>
      <span class="main-card-sub">${MONTHS_PT[S.month-1]} ${S.year}</span>
    </div>
    <div class="main-card-body" id="confStatusBody"></div>`;
  container.appendChild(card);

  const body = card.querySelector('#confStatusBody');
  body.innerHTML = '<div style="padding:.75rem .85rem;color:var(--muted);font-size:.78rem">Carregando…</div>';

  const monthStr = `${S.year}-${String(S.month).padStart(2,'0')}`;
  apiFetch('GET', `/api/caixa-resumo?month=${monthStr}`)
    .catch(() => ({ stores: {} }))
  .then(({ stores = {} }) => {
    const chips = CONF_STORES.map(b => {
      const { fechados = 0, abertos = 0 } = stores[b] || {};
      const daysElapsed = fechados + abertos;
      const emAberto = abertos;
      const pct      = daysElapsed > 0 ? Math.round(fechados / daysElapsed * 100) : 0;
      const color    = BOARDS[b]?.color || 'var(--muted)';
      const label    = BOARDS[b]?.label || b;
      return `
        <div style="
          background:var(--surface2);
          border:1px solid var(--border);
          border-radius:.5rem;
          padding:.6rem .7rem .55rem;
          display:flex;flex-direction:column;gap:.35rem;
          min-width:0;flex:1 1 calc(33% - .5rem);
        ">
          <div style="font-size:.7rem;font-weight:700;color:${color};
            white-space:nowrap;overflow:hidden;text-overflow:ellipsis;
            letter-spacing:.02em">${label}</div>
          <div style="display:flex;gap:.3rem;align-items:flex-end">
            <div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:.1rem;min-width:0">
              <span style="font-size:1.35rem;font-weight:700;color:var(--up);line-height:1">${fechados}</span>
              <span style="font-size:.56rem;font-weight:600;color:var(--muted);letter-spacing:.04em;white-space:nowrap">FECH.</span>
            </div>
            <div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:.1rem;min-width:0">
              <span style="font-size:1.35rem;font-weight:700;color:var(--down);line-height:1">${emAberto}</span>
              <span style="font-size:.56rem;font-weight:600;color:var(--muted);letter-spacing:.04em;white-space:nowrap">ABERTO</span>
            </div>
          </div>
          <div style="font-size:.68rem;color:var(--muted)">${fechados} de ${daysElapsed} dias · ${pct}%</div>
          <div style="height:3px;background:var(--border);border-radius:2px;overflow:hidden">
            <div style="height:100%;width:${pct}%;background:${color};border-radius:2px;transition:width .4s"></div>
          </div>
        </div>`;
    }).join('');

    body.innerHTML = `<div style="display:flex;flex-wrap:wrap;gap:.5rem;padding:.65rem .7rem">${chips}</div>`;
  });
}

function renderCaixaCard(container) {
  const isAdmin      = userIsAdmin(S.user);
  const isSupervisor = !S.user?.board && !isAdmin;
  const isEscritorio = S.user?.board === 'escritorio';
  const userBoard    = S.user?.board;
  const visibleStores = isAdmin || isEscritorio ? NF_STORES
    : isSupervisor ? NF_STORES.filter(b => (S.user?.lojas||[]).includes(b))
    : null;
  let activeBoard    = visibleStores ? visibleStores[0] : userBoard;
  // Adm e supervisor olham várias lojas: no card fica só o saldo de cada uma,
  // e o dia a dia de uma loja abre no overlay ao clicar nela. O escritório
  // lança depósito pelo card, então continua vendo a tabela.
  const resumo       = !userBoard;

  const syncSvg   = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>`;
  const expandSvg  = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`;
  const sangriaSvg = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="12" y1="5" x2="12" y2="19"/><polyline points="19 12 12 19 5 12"/></svg>`;

  function tabsMarkup(activeB) {
    if (!visibleStores) return '';
    return `<div class="nf-tabs">${visibleStores.map(b => `
      <button class="nf-tab${b === activeB ? ' active' : ''}" data-board="${b}"
        style="--nf-tab-color:${BOARDS[b]?.color || 'var(--muted)'}">${BOARDS[b]?.label || b}
      </button>`).join('')}</div>`;
  }

  // ── Mini card ──────────────────────────────────────────────────────────────
  const card = document.createElement('div');
  card.className = 'main-card';
  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <rect x="2" y="7" width="20" height="14" rx="2"/>
          <path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/>
          <line x1="12" y1="12" x2="12" y2="16"/>
          <line x1="10" y1="14" x2="14" y2="14"/>
        </svg>
        Fechamento de Caixa
      </span>
      ${!visibleStores ? `<span class="main-card-sub" style="color:${BOARDS[userBoard]?.color}">${BOARDS[userBoard]?.label || ''}</span>` : ''}
      <div style="display:flex;gap:.3rem;margin-left:auto">
        ${!resumo ? `<button class="caixa-sync-btn" id="caixaSyncBtn" title="Sincronizar com Microvix">${syncSvg} Microvix</button>` : ''}
        ${(isAdmin || isEscritorio) ? `<button class="caixa-sync-btn" id="caixaSangriaBtn" title="Ver todas as sangrias">${sangriaSvg} Sangrias</button>` : ''}
        <button class="caixa-expand-btn" id="caixaExpandBtn" title="Expandir">${expandSvg}</button>
      </div>
    </div>
    ${!resumo ? tabsMarkup(activeBoard) : ''}
    <div class="main-card-body caixa-card-body" id="caixaCardBody"></div>`;
  container.appendChild(card);

  // ── Fullscreen overlay ─────────────────────────────────────────────────────
  const ovl = document.createElement('div');
  ovl.className = 'caixa-overlay';
  ovl.innerHTML = `
    <div class="caixa-overlay-panel">
      <div class="caixa-overlay-hdr">
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" style="flex-shrink:0">
          <rect x="2" y="7" width="20" height="14" rx="2"/>
          <path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/>
        </svg>
        <span class="caixa-overlay-title">Fechamento de Caixa${(!isAdmin && !isEscritorio) ? ` — ${BOARDS[userBoard]?.label || ''}` : ''}</span>
        <button class="caixa-sync-btn" id="caixaSyncBtnOvl" title="Sincronizar com Microvix">${syncSvg} Microvix</button>
        <button class="caixa-ovl-close" id="caixaOvlClose" title="Fechar">✕</button>
      </div>
      <div id="caixaOvlTabs"></div>
      <div class="caixa-ovl-body" id="caixaOvlBody"></div>
    </div>`;
  document.body.appendChild(ovl);

  // ── Sangrias overlay ──────────────────────────────────────────────────────
  const sgOvl = document.createElement('div');
  sgOvl.className = 'caixa-overlay';
  sgOvl.innerHTML = `
    <div class="caixa-overlay-panel">
      <div class="caixa-overlay-hdr">
        ${sangriaSvg.replace('width="12" height="12"','width="15" height="15"').replace('flex-shrink:0','')}
        <span class="caixa-overlay-title">Sangrias — <span id="sgOvlPeriodo"></span></span>
        <button class="caixa-ovl-close" id="sgOvlClose">✕</button>
      </div>
      <div id="sgOvlFilters" style="display:none;padding:.5rem .85rem;border-bottom:1px solid var(--border);gap:.35rem;flex-wrap:wrap;flex-direction:row"></div>
      <div class="caixa-ovl-body" id="sgOvlBody"></div>
    </div>`;
  document.body.appendChild(sgOvl);

  const body    = card.querySelector('#caixaCardBody');
  const ovlBody = ovl.querySelector('#caixaOvlBody');
  const ovlTabs = ovl.querySelector('#caixaOvlTabs');

  // Lojas com dinheiro/sangria automáticos. Falhou a consulta: trata como
  // Microvix (não libera); o servidor confere de novo no PUT.
  let _mvxBoards = null;
  const microvixBoards = () => (_mvxBoards ||= apiFetch('GET', '/api/caixa-microvix-boards').catch(() => null));

  // ── Shared render ──────────────────────────────────────────────────────────
  async function fetchAndRender(targetBody, board, onRefresh) {
    targetBody.innerHTML = '<div style="padding:.75rem .85rem;color:var(--muted);font-size:.8rem">Carregando…</div>';
    let data = {};
    try {
      data = await apiFetch('GET', `/api/caixa/${S.year}/${S.month}/${board}`);
    } catch(e) { targetBody.innerHTML = '<div style="padding:.75rem;color:var(--down);font-size:.8rem">Erro ao carregar</div>'; return; }

    // Busca saldo acumulado de TODOS os meses anteriores para carry-over
    // (não só o mês passado — senão o saldo herdado de meses mais antigos se perde na virada)
    let saldoAcum = 0;
    {
      let cy = S.month === 1 ? S.year - 1 : S.year;
      let cm = S.month === 1 ? 12 : S.month - 1;
      for (let i = 0; i < 36; i++) { // limite de segurança: 3 anos pra trás
        let prevData;
        try { prevData = await apiFetch('GET', `/api/caixa/${cy}/${cm}/${board}`); }
        catch(_) { break; }
        if (!prevData || Object.keys(prevData).length === 0) break; // sem dados = início do histórico
        const prevDays = new Date(cy, cm, 0).getDate();
        for (let d = 1; d <= prevDays; d++) {
          const e = prevData[d] || {};
          saldoAcum += (e.caixa ?? 0) - (e.sangria ?? 0) - (e.deposito ?? 0);
        }
        cm -= 1;
        if (cm < 1) { cm = 12; cy -= 1; }
      }
    }

    // Dinheiro e sangria vêm do Microvix e só o adm corrige. Loja fora do
    // Microvix (Lez a Lez) não tem de onde puxar: ela mesma lança.
    const editaMov = isAdmin || (await microvixBoards())?.includes(board) === false;

    const daysInMonth = new Date(S.year, S.month, 0).getDate();
    const today = new Date();
    const todayTrunc = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const isCurrentMonth = today.getFullYear() === S.year && (today.getMonth()+1) === S.month;
    const todayDay = isCurrentMonth ? today.getDate() : -1;
    const DAY_NAMES = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
    const pad = n => String(n).padStart(2,'0');
    const fmtCur = v => (v === 0 || v === undefined || v === null) ? '—' : `R$ ${Number(v).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
    // A partir de jul/2026 o saldo (carry-over) aparece em todo dia já ocorrido, mesmo sem movimento; antes disso mantém a regra antiga (só mostra se houve movimento no dia)
    const carryDisplayFrom = S.year > 2026 || (S.year === 2026 && S.month >= 7);

    let totalCaixa = 0, totalSangria = 0, totalDeposito = 0;
    const rows = [];
    for (let d = 1; d <= daysInMonth; d++) {
      const dt    = new Date(S.year, S.month - 1, d);
      const entry = data[d] || {};
      const caixa    = entry.caixa    ?? 0;
      const sangria  = entry.sangria  ?? 0;
      const deposito = entry.deposito ?? 0;
      saldoAcum += caixa - sangria - deposito;
      totalCaixa += caixa; totalSangria += sangria; totalDeposito += deposito;
      rows.push({ d, dow: DAY_NAMES[dt.getDay()], caixa, sangria, deposito, saldo: saldoAcum, dt });
    }
    const totalSaldo = saldoAcum; // saldo acumulado incluindo carry-over do mês anterior
    const sc = s => s > 0 ? 'pos' : s < 0 ? 'neg' : 'zero';
    const hasData = r => r.caixa > 0 || r.sangria > 0 || r.deposito > 0;
    const showSaldo = r => carryDisplayFrom ? r.dt <= todayTrunc : hasData(r);
    const dash = `<span style="color:var(--muted)">—</span>`;
    // O mês inteiro é listado de propósito: .caixa-table-wrap rola e o JS abaixo
    // centraliza o dia de hoje, então dá para consultar qualquer dia sem sair
    // do card. Cortar os dias futuros tira essa navegação.

    targetBody.innerHTML = `
      <div class="caixa-table-wrap">
        <table class="caixa-table">
          <thead><tr><th>Data</th><th>Dinheiro</th><th>Sangria</th><th>Depósito</th><th>Saldo</th></tr></thead>
          <tbody>${rows.map(r => `
            <tr class="${r.d === todayDay ? 'caixa-today' : ''}" data-day="${r.d}">
              <td class="caixa-td-date">${pad(r.d)}/${pad(S.month)} <span style="color:var(--muted);font-size:.72rem">${r.dow}</span></td>
              <td class="caixa-td-val${editaMov?' caixa-deposito-cell':''}" ${editaMov?`data-field="caixa" data-day="${r.d}" style="cursor:pointer" title="Clique para editar"`:''}>${r.caixa > 0 ? fmtCur(r.caixa) : dash}</td>
              <td class="caixa-td-val${editaMov?' caixa-deposito-cell':''}" ${editaMov?`data-field="sangria" data-day="${r.d}" style="cursor:pointer" title="Clique para editar"`:''}>${r.sangria > 0 ? fmtCur(r.sangria) : dash}</td>
              <td class="caixa-td-val caixa-deposito-cell" data-field="deposito" data-day="${r.d}" style="cursor:pointer">${r.deposito > 0 ? fmtCur(r.deposito) : dash}</td>
              <td class="caixa-td-saldo ${!showSaldo(r) ? 'zero' : sc(r.saldo)}">${!showSaldo(r) ? dash : fmtCur(r.saldo)}</td>
            </tr>`).join('')}</tbody>
          <tfoot><tr class="caixa-total-row">
            <td>Total</td>
            <td>${fmtCur(totalCaixa)}</td>
            <td>${fmtCur(totalSangria)}</td>
            <td>${fmtCur(totalDeposito)}</td>
            <td class="caixa-total-saldo ${sc(totalSaldo)}">${fmtCur(totalSaldo)}</td>
          </tr></tfoot>
        </table>
      </div>`;

    if (todayDay > 0) {
      const todayRow = targetBody.querySelector(`tr[data-day="${todayDay}"]`);
      if (todayRow) setTimeout(() => {
        const wrap = todayRow.closest('.caixa-table-wrap');
        if (wrap) wrap.scrollTop = todayRow.offsetTop - wrap.clientHeight / 2 + todayRow.clientHeight / 2;
      }, 50);
    }

    targetBody.querySelectorAll('.caixa-deposito-cell').forEach(cell => {
      cell.addEventListener('click', () => _caixaStartEdit(cell, data, board, onRefresh));
    });
  }

  async function renderResumo() {
    body.innerHTML = '<div style="padding:.75rem .85rem;color:var(--muted);font-size:.8rem">Carregando…</div>';
    let saldos;
    try { saldos = await apiFetch('GET', `/api/caixa-saldos/${S.year}/${S.month}?boards=${visibleStores.join(',')}`); }
    catch(e) { body.innerHTML = '<div style="padding:.75rem;color:var(--down);font-size:.8rem">Erro ao carregar</div>'; return; }
    const fmtCur = v => `R$ ${Number(v).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
    const hoje = new Date(); hoje.setHours(0,0,0,0);
    const quando = iso => {
      if (!iso) return '—';
      const dias = Math.round((hoje - new Date(iso + 'T00:00:00')) / 86400000);
      return `${iso.slice(8)}/${iso.slice(5,7)}${dias > 0 ? ` <span style="color:var(--muted)">· há ${dias}d</span>` : ''}`;
    };
    const sc = s => s > 0 ? 'pos' : s < 0 ? 'neg' : 'zero';
    body.innerHTML = `
      <table class="caixa-table caixa-resumo">
        <thead><tr><th>Loja</th><th>Saldo em caixa</th><th>Último depósito</th></tr></thead>
        <tbody>${visibleStores.map(b => {
          const s = saldos[b] || { saldo: 0 };
          return `<tr data-board="${b}" style="cursor:pointer" title="Ver o dia a dia">
            <td class="caixa-td-date"><i class="loja-tarja" style="background:${BOARDS[b]?.color || 'var(--muted)'}"></i>${BOARDS[b]?.label || b}</td>
            <td class="caixa-td-saldo ${sc(s.saldo)}">${s.saldo ? fmtCur(s.saldo) : '—'}</td>
            <td class="caixa-td-val">${quando(s.ultimoDeposito)}</td>
          </tr>`;
        }).join('')}</tbody>
      </table>`;
    body.querySelectorAll('tr[data-board]').forEach(tr => tr.addEventListener('click', () => {
      activeBoard = tr.dataset.board;
      card.querySelector('#caixaExpandBtn').click();
    }));
  }

  async function _caixaStartEdit(cell, data, board, refreshFn) {
    if (cell.querySelector('input')) return;
    const field = cell.dataset.field;
    const day   = parseInt(cell.dataset.day);
    const cur   = (data[day] || {})[field] ?? 0;
    const inp = document.createElement('input');
    inp.type = 'text'; inp.className = 'caixa-cell-input';
    inp.value = cur > 0 ? cur : ''; inp.placeholder = '0,00';
    cell.innerHTML = ''; cell.appendChild(inp);
    inp.focus(); inp.select();
    const commit = async () => {
      const val = parseFloat(inp.value.replace(',','.')) || 0;
      try { await apiFetch('PUT', `/api/caixa/${S.year}/${S.month}/${board}/${day}`, { [field]: val }); }
      catch(e) { toast('Erro: ' + e.message, true); }
      await refreshFn();
    };
    inp.addEventListener('blur', commit);
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') inp.blur(); if (e.key === 'Escape') refreshFn(); });
  }

  // ── Refresh functions ──────────────────────────────────────────────────────
  function refresh()    { return resumo ? renderResumo() : fetchAndRender(body, activeBoard, refresh); }
  function refreshOvl() { return fetchAndRender(ovlBody, activeBoard, () => { refreshOvl(); refresh(); }); }

  // ── Sync helper ────────────────────────────────────────────────────────────
  async function doSync(btn, afterFn) {
    btn.disabled = true; btn.innerHTML = 'Sincronizando…';
    try {
      const result = await apiFetch('POST', `/api/caixa-microvix/${activeBoard}/${S.year}/${S.month}`);
      if (result.errors) {
        const errs = Object.entries(result.errors).map(([k,v]) => `${k}: ${v}`).join('; ');
        toast(`Sincronizado com erros — ${errs}`, true);
      } else if (result.skipped) { toast('Não sincronizado — ' + result.skipped); }
      else { toast('Microvix sincronizado'); }
      await afterFn();
    } catch(e) { toast('Erro ao sincronizar: ' + e.message, true); }
    finally { btn.disabled = false; btn.innerHTML = `${syncSvg} Microvix`; }
  }

  // ── Card event handlers ────────────────────────────────────────────────────
  refresh();

  const syncBtn = card.querySelector('#caixaSyncBtn');
  if (syncBtn) syncBtn.addEventListener('click', () => doSync(syncBtn, refresh));

  if (visibleStores) {
    card.querySelectorAll('.nf-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        activeBoard = tab.dataset.board;
        card.querySelectorAll('.nf-tab').forEach(t => t.classList.toggle('active', t === tab));
        refresh();
      });
    });
  }

  // ── Expand / overlay handlers ──────────────────────────────────────────────
  card.querySelector('#caixaExpandBtn').addEventListener('click', () => {
    ovlTabs.innerHTML = tabsMarkup(activeBoard);
    ovl.classList.add('active');
    document.body.style.overflow = 'hidden';
    refreshOvl();

    const syncOvl = ovl.querySelector('#caixaSyncBtnOvl');
    if (syncOvl) syncOvl.addEventListener('click', () => doSync(syncOvl, () => { refreshOvl(); refresh(); }));

    if (visibleStores) {
      ovlTabs.querySelectorAll('.nf-tab').forEach(tab => {
        tab.addEventListener('click', () => {
          activeBoard = tab.dataset.board;
          ovlTabs.querySelectorAll('.nf-tab').forEach(t => t.classList.toggle('active', t === tab));
          card.querySelectorAll('.nf-tab').forEach(t => t.classList.toggle('active', t.dataset.board === activeBoard));
          refreshOvl();
        });
      });
    }
  });

  function closeOvl() { ovl.classList.remove('active'); document.body.style.overflow = ''; }
  ovl.querySelector('#caixaOvlClose').addEventListener('click', closeOvl);
  ovl.addEventListener('click', e => { if (e.target === ovl) closeOvl(); });

  // ── Sangrias button ────────────────────────────────────────────────────────
  if (isAdmin || isEscritorio) {
    const sgBtn = card.querySelector('#caixaSangriaBtn');
    if (sgBtn) {
      sgBtn.addEventListener('click', async () => {
        const sgBody    = sgOvl.querySelector('#sgOvlBody');
        const sgPeriodo = sgOvl.querySelector('#sgOvlPeriodo');
        const sgFilters = sgOvl.querySelector('#sgOvlFilters');
        const meses = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
        sgPeriodo.textContent = `${meses[S.month-1]}/${S.year}`;
        sgBody.innerHTML = '<div style="padding:1rem;color:var(--muted);font-size:.85rem">Carregando…</div>';
        sgFilters.style.display = 'none';
        sgFilters.innerHTML = '';
        sgOvl.classList.add('active');
        document.body.style.overflow = 'hidden';

        try {
          const rows = await apiFetch('GET', `/api/caixa-sangrias/${S.year}/${S.month}`);
          if (!rows.length) {
            sgBody.innerHTML = '<div style="padding:1rem;color:var(--muted);font-size:.85rem">Nenhuma sangria no período.</div>';
            return;
          }
          const fmtCur = v => `R$ ${Number(v).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2})}`;

          // Lojas presentes nos dados
          const lojas = [...new Set(rows.map(r => r.board))].filter(Boolean);
          let filtroAtivo = null; // null = todas

          function renderSgTable() {
            const filtered = filtroAtivo ? rows.filter(r => r.board === filtroAtivo) : rows;
            const total = filtered.reduce((s, r) => s + r.valor, 0);

            // Totais por loja (para o resumo)
            const porLoja = {};
            rows.forEach(r => { porLoja[r.board] = (porLoja[r.board] || 0) + r.valor; });

            const resumoHtml = filtroAtivo ? '' : `
              <div style="display:flex;flex-wrap:wrap;gap:.5rem;padding:.6rem .85rem;border-bottom:1px solid var(--border)">
                ${lojas.map(b => `
                  <div style="display:flex;align-items:center;gap:.35rem;font-size:.78rem">
                    <span style="color:${BOARDS[b]?.color||'var(--muted)'};font-weight:700">${BOARDS[b]?.label||b}</span>
                    <span style="color:var(--down);font-weight:600">${fmtCur(porLoja[b]||0)}</span>
                  </div>`).join('<span style="color:var(--border)">|</span>')}
              </div>`;

            sgBody.innerHTML = resumoHtml + `
              <div class="caixa-table-wrap" style="max-height:calc(92vh - ${filtroAtivo ? 160 : 210}px)">
                <table class="caixa-table">
                  <thead><tr>
                    <th style="text-align:left">Loja</th>
                    <th style="text-align:left">Data</th>
                    <th style="text-align:left">Descrição</th>
                    <th>Valor</th>
                  </tr></thead>
                  <tbody>${filtered.map(r => `
                    <tr>
                      <td style="padding:.38rem .6rem;font-size:.8rem;white-space:nowrap">
                        <span style="color:${BOARDS[r.board]?.color||'var(--muted)'};font-weight:600">${r.loja}</span>
                      </td>
                      <td style="padding:.38rem .6rem;font-size:.8rem;white-space:nowrap;color:var(--muted)">${r.data}</td>
                      <td style="padding:.38rem .6rem;font-size:.8rem">${r.desc || '—'}</td>
                      <td class="caixa-td-val" style="color:var(--down);font-weight:600">${fmtCur(r.valor)}</td>
                    </tr>`).join('')}
                  </tbody>
                  <tfoot><tr class="caixa-total-row">
                    <td colspan="3">Total${filtroAtivo ? ` — ${BOARDS[filtroAtivo]?.label||filtroAtivo}` : ' Geral'}</td>
                    <td style="text-align:right;color:var(--down)">${fmtCur(total)}</td>
                  </tr></tfoot>
                </table>
              </div>`;
          }

          // Botões de filtro
          if (lojas.length > 1) {
            sgFilters.style.display = 'flex';
            const allBtn = document.createElement('button');
            allBtn.className = 'nf-tab active';
            allBtn.textContent = 'Todas';
            allBtn.style.cssText = '--nf-tab-color:var(--muted)';
            allBtn.addEventListener('click', () => {
              filtroAtivo = null;
              sgFilters.querySelectorAll('button').forEach(b => b.classList.remove('active'));
              allBtn.classList.add('active');
              renderSgTable();
            });
            sgFilters.appendChild(allBtn);

            lojas.forEach(board => {
              const btn = document.createElement('button');
              btn.className = 'nf-tab';
              btn.textContent = BOARDS[board]?.label || board;
              btn.style.cssText = `--nf-tab-color:${BOARDS[board]?.color||'var(--muted)'}`;
              btn.addEventListener('click', () => {
                filtroAtivo = board;
                sgFilters.querySelectorAll('button').forEach(b => b.classList.remove('active'));
                btn.classList.add('active');
                renderSgTable();
              });
              sgFilters.appendChild(btn);
            });
          }

          renderSgTable();
        } catch(e) {
          sgBody.innerHTML = `<div style="padding:1rem;color:var(--down);font-size:.85rem">Erro: ${e.message}</div>`;
        }
      });
    }

    function closeSgOvl() { sgOvl.classList.remove('active'); document.body.style.overflow = ''; }
    sgOvl.querySelector('#sgOvlClose').addEventListener('click', closeSgOvl);
    sgOvl.addEventListener('click', e => { if (e.target === sgOvl) closeSgOvl(); });
  }

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (ovl.classList.contains('active'))   closeOvl();
      if (sgOvl.classList.contains('active')) { sgOvl.classList.remove('active'); document.body.style.overflow = ''; }
    }
  });
}

function renderNFCard(container) {
  const isAdmin = userIsAdmin(S.user);
  const isSupervisor = !S.user?.board && !isAdmin;
  const isEscritorio = S.user?.board === 'escritorio';
  const userBoard = S.user?.board;
  const visibleStores = isAdmin || isEscritorio ? NF_STORES
    : isSupervisor ? NF_STORES.filter(b => (S.user?.lojas||[]).includes(b))
    : null;
  let activeBoard = visibleStores ? visibleStores[0] : userBoard;
  let showHistory = false;

  const card = document.createElement('div');
  card.className = 'main-card';

  const tabsHtml = visibleStores ? `
    <div class="nf-tabs">
      ${visibleStores.map(b => {
        const pending = (S.nfItems || []).filter(x => x.board === b && !x.archived && x.status === 'pendente').length;
        return `<button class="nf-tab${b === activeBoard ? ' active' : ''}" data-board="${b}"
          style="--nf-tab-color:${BOARDS[b]?.color || 'var(--muted)'}">
          ${BOARDS[b]?.label || b}${pending ? ` <span class="nf-tab-badge">${pending}</span>` : ''}
        </button>`;
      }).join('')}
    </div>` : '';

  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
          <polyline points="14 2 14 8 20 8"/>
          <polyline points="9 15 11 17 15 13"/>
        </svg>
        Recebimento de NF
      </span>
      ${!visibleStores ? `<span class="main-card-sub" style="color:${BOARDS[userBoard]?.color}">${BOARDS[userBoard]?.label || ''}</span>` : ''}
      <button class="nf-hist-btn" id="nfHistBtn" style="display:none">Histórico</button>
    </div>
    ${tabsHtml}
    <div class="main-card-body nf-card-body" id="nfCardBody"></div>
    <div class="nf-add-row" id="nfAddRow">
      <input type="text" class="nf-input" id="nfInput" placeholder="Adicionar item…" maxlength="120">
      <button class="nf-add-btn" id="nfAddBtn">+</button>
    </div>
  `;
  container.appendChild(card);

  const body    = card.querySelector('#nfCardBody');
  const addRow  = card.querySelector('#nfAddRow');
  const histBtn = card.querySelector('#nfHistBtn');
  const input   = card.querySelector('#nfInput');
  const addBtn  = card.querySelector('#nfAddBtn');

  function refresh() {
    const archived = (S.nfItems || []).filter(x => x.board === activeBoard && x.archived);
    if (archived.length > 0) {
      histBtn.style.display = '';
      histBtn.textContent = showHistory ? '← Voltar' : `Histórico (${archived.length})`;
    } else {
      histBtn.style.display = 'none';
      if (showHistory) { showHistory = false; }
    }
    if (showHistory) {
      _renderNFHistory(body, activeBoard, refresh);
      addRow.style.display = 'none';
    } else {
      _renderNFActive(body, activeBoard, refresh);
      addRow.style.display = '';
    }
  }

  refresh();

  histBtn.addEventListener('click', () => {
    showHistory = !showHistory;
    refresh();
  });

  if (visibleStores) {
    card.querySelectorAll('.nf-tab').forEach(tab => {
      tab.addEventListener('click', () => {
        activeBoard = tab.dataset.board;
        showHistory = false;
        card.querySelectorAll('.nf-tab').forEach(t => t.classList.toggle('active', t === tab));
        refresh();
      });
    });
  }

  async function addNFItem() {
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    try {
      const item = await apiFetch('POST', '/api/nf-items', { text, board: activeBoard });
      S.nfItems = [...S.nfItems, item];
      refresh();
    } catch (e) {
      toast('Erro ao adicionar item', true);
    }
  }

  addBtn.addEventListener('click', addNFItem);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') addNFItem(); });
}

// ── Meta celebration ──────────────────────────────────────────────────────
function triggerMetaCelebration(label, color) {
  const COLORS = ['var(--warn)','var(--up)','var(--accent)','var(--down)','var(--warn-strong)','var(--col-lez)', color, 'var(--text)'];

  const overlay = document.createElement('div');
  overlay.className = 'meta-cel-overlay';
  document.body.appendChild(overlay);

  for (let i = 0; i < 110; i++) {
    const p  = document.createElement('div');
    const sz = 6 + Math.random() * 11;
    const isCircle = Math.random() > 0.55;
    const dur  = 3.5 + Math.random() * 3.5;
    const del  = Math.random() * 2.5;
    const col  = COLORS[Math.floor(Math.random() * COLORS.length)];
    p.style.cssText = [
      `position:absolute`,
      `left:${Math.random() * 100}%`,
      `top:-${10 + Math.random() * 30}px`,
      `width:${sz}px`,
      `height:${isCircle ? sz : sz * (0.4 + Math.random() * 1.2)}px`,
      `background:${col}`,
      `border-radius:${isCircle ? '50%' : '2px'}`,
      `opacity:1`,
      `animation:confettiFall ${dur}s ${del}s linear forwards`,
    ].join(';');
    overlay.appendChild(p);
  }

  const banner = document.createElement('div');
  banner.className = 'meta-cel-banner';
  banner.innerHTML = `
    <div class="meta-cel-emoji">🎉🏆🎉</div>
    <div class="meta-cel-title" style="color:${color}">META ATINGIDA!</div>
    <div class="meta-cel-store">${label}</div>
    <div class="meta-cel-sub">Parabéns à toda equipe! 🥳</div>
  `;
  document.body.appendChild(banner);

  setTimeout(() => banner.classList.add('meta-cel-hide'), 6000);
  setTimeout(() => { overlay.remove(); banner.remove(); }, 7500);
}

// ── Boletas de Defeito ─────────────────────────────────────────────────────
const NF_STORES_BOL = ['delrey','minas','contagem','estacao','tommy','lez','site'];

function _boletaDaysLeft(b) {
  if (!b.dataEntregue) return null;
  const dead = new Date(b.dataEntregue);
  dead.setDate(dead.getDate() + 30);
  const today = new Date(); today.setHours(0,0,0,0); dead.setHours(0,0,0,0);
  return Math.ceil((dead - today) / 86400000);
}

function _boletaBadge(days) {
  if (days === null) return '';
  if (days < 0)  return `<span class="bol-badge bol-expired">VENCIDO ${Math.abs(days)}d</span>`;
  if (days === 0) return `<span class="bol-badge bol-expired">VENCE HOJE</span>`;
  if (days <= 7) return `<span class="bol-badge bol-urgent">${days}d restantes</span>`;
  if (days <= 15) return `<span class="bol-badge bol-warn">${days}d restantes</span>`;
  return `<span class="bol-badge bol-ok">${days}d restantes</span>`;
}

function renderBoletasCard(container) {
  const isAdmin      = !S.user?.board;
  const isEscritorio = S.user?.board === 'escritorio';
  const userBoard    = S.user?.board;
  const pending   = (S.boletas || [])
    .filter(b => b.status === 'pendente' && (isAdmin || isEscritorio || b.board === userBoard))
    .sort((a, b) => (_boletaDaysLeft(a) ?? 9999) - (_boletaDaysLeft(b) ?? 9999));

  const card = document.createElement('div');
  card.className = 'main-card'; card.id = 'boletasCard';

  const itemsHtml = pending.length === 0
    ? '<div class="nf-empty">Nenhuma boleta pendente</div>'
    : isAdmin ? _boletasResumoHtml(pending)
    : pending.map(b => {
        const days = _boletaDaysLeft(b);
        const storeTag = (isAdmin || isEscritorio) ? ` <span style="color:${BOARDS[b.board]?.color || 'var(--muted)'}">${BOARDS[b.board]?.label || b.board}</span>` : '';
        const info = [b.produto, b.tamanho, b.cor].filter(Boolean).join(' · ');
        return `<div class="bol-item" data-id="${b.id}" style="cursor:pointer">
          <div class="bol-item-top">
            <span class="bol-num">#${String(b.numero).padStart(3,'0')}${storeTag}</span>
            ${_boletaBadge(days)}
          </div>
          <div class="bol-item-nome">${b.nome || '—'}</div>
          ${info ? `<div class="bol-item-info">${info}</div>` : ''}
          ${b.defeito ? `<div class="bol-item-defeito">${b.defeito}</div>` : ''}
        </div>`;
      }).join('');

  card.innerHTML = `
    <div class="main-card-hdr">
      <span class="main-card-title">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
          <polyline points="14 2 14 8 20 8"/>
          <line x1="16" y1="13" x2="8" y2="13"/>
          <line x1="16" y1="17" x2="8" y2="17"/>
        </svg>
        Defeitos
        ${pending.length > 0 ? `<span class="bol-count-badge">${pending.length}</span>` : ''}
      </span>
    </div>
    <div class="main-card-body bol-card-body">${itemsHtml}</div>
    <div class="nf-add-row">
      <input type="text" class="nf-input" id="boletasCardInput" placeholder="Adicionar defeito…" maxlength="120" readonly style="cursor:pointer">
      <button class="nf-add-btn" id="boletasNewCardBtn">+</button>
    </div>`;

  container.appendChild(card);
  card.querySelector('#boletasNewCardBtn').addEventListener('click', () => openBoletasModal('new'));
  card.querySelector('#boletasCardInput').addEventListener('click', () => openBoletasModal('new'));
  card.querySelectorAll('.bol-item').forEach(el =>
    el.addEventListener('click', () => openBoletasModal('view', parseInt(el.dataset.id))));
  card.querySelectorAll('[data-bol-loja]').forEach(el =>
    el.addEventListener('click', () => {
      openBoletasModal('list');
      const sel = document.getElementById('bolStoreFilter');
      if (sel && el.dataset.bolLoja) { sel.value = el.dataset.bolLoja; sel.dispatchEvent(new Event('change')); }
    }));
}

// Para o adm a lista inteira virava uma parede de 40 boletas no dashboard. O
// que ele decide daqui é onde cobrar: quantas por loja, quantas já passaram
// dos 30 dias e há quanto tempo está a mais antiga. A lista completa segue no
// modal, filtrada na loja clicada.
function _boletasResumoHtml(pending) {
  const dias = b => _boletaDaysLeft(b);
  const vencidas = pending.filter(b => dias(b) != null && dias(b) <= 0).length;
  const lojas = NF_STORES_BOL.map(board => {
    const doBoard = pending.filter(b => b.board === board);
    if (!doBoard.length) return null;
    const venc = doBoard.filter(b => dias(b) != null && dias(b) <= 0).length;
    const pior = Math.min(...doBoard.map(b => dias(b) ?? 9999));
    return { board, n: doBoard.length, venc, pior };
  }).filter(Boolean).sort((a, b) => a.pior - b.pior);

  return `<div class="bol-resumo-topo">
      <span><b class="${vencidas ? 'bol-resumo-venc' : ''}">${vencidas}</b> vencidas</span>
      <span><b>${pending.length - vencidas}</b> no prazo</span>
    </div>
    <table class="bol-resumo-tbl">
      <thead><tr><th>Loja</th><th>Abertas</th><th>Vencidas</th><th>Mais antiga</th></tr></thead>
      <tbody>${lojas.map(l => `
        <tr data-bol-loja="${l.board}">
          <td><i class="loja-tarja" style="background:${BOARDS[l.board]?.color || 'var(--muted)'}"></i>${_escHtml(BOARDS[l.board]?.label || l.board)}</td>
          <td>${l.n}</td>
          <td class="${l.venc ? 'bol-resumo-venc' : ''}">${l.venc || '—'}</td>
          <td>${l.pior === 9999 ? '—' : l.pior < 0 ? `vencida há ${-l.pior}d` : l.pior === 0 ? 'vence hoje' : `${l.pior}d restantes`}</td>
        </tr>`).join('')}</tbody>
    </table>
    <button class="bol-resumo-todas" data-bol-loja="">Ver todas as ${pending.length} boletas</button>`;
}

function openBoletasModal(view = 'list', boletaId = null) {
  document.getElementById('boletasOverlay').classList.remove('hidden');
  _renderBoletasModal(view, boletaId);
}

function closeBoletasModal() {
  document.getElementById('boletasOverlay').classList.add('hidden');
}

function _renderBoletasModal(view, boletaId) {
  const body      = document.getElementById('boletasBody');
  const isAdmin   = !S.user?.board;
  const userBoard = S.user?.board;

  if (view === 'new' || view === 'edit') {
    const boleta = boletaId ? (S.boletas||[]).find(b=>b.id===boletaId) : null;
    body.innerHTML = _boletaFormHtml(boleta, isAdmin, userBoard);
    _initBoletaForm(body, boleta, isAdmin, userBoard);
    return;
  }
  if (view === 'view') {
    const boleta = (S.boletas||[]).find(b=>b.id===boletaId);
    if (!boleta) { _renderBoletasModal('list', null); return; }
    body.innerHTML = _boletaDetailHtml(boleta, isAdmin);
    _initBoletaDetail(body, boleta, isAdmin);
    return;
  }

  // List view
  body.innerHTML = _boletasListHtml(isAdmin, userBoard);
  _initBoletasList(body, isAdmin, userBoard);
}

// ── Controle de Devolução ──────────────────────────────────────────────────
function _cdStatus(item) {
  if (item.creditoFornecedor) return 'credito';
  if (item.envioFabrica)      return 'enviado';
  if (item.ressarcimento)     return 'ressarcido';
  return 'recebido';
}

function _cdPipelineHtml(item) {
  const steps = [
    { label: 'Recebido',     done: true },
    { label: 'Ressarcido',   done: !!item.ressarcimento },
    { label: 'Env. Fábrica', done: !!item.envioFabrica },
    { label: 'Crédito',      done: !!item.creditoFornecedor },
  ];
  return steps.map((s, i) =>
    (i > 0 ? '<span class="cd-pipe-arrow">→</span>' : '') +
    `<span class="cd-pipe-step ${s.done ? 'done' : 'pending'}">${s.done ? '✓' : '○'} ${s.label}</span>`
  ).join('');
}


// Marca da boleta: o Fabricante digitado ou, sem ele, a marca que aparece no nome do produto
const _BOL_MARCAS = [['NEW BALANCE','New Balance'],['NEW ERA','New Era'],['RIP CURL','Rip Curl'],['CHUCK TAYLOR','Converse'],
  ['CONVERSE','Converse'],['VANS','Vans'],['OAKLEY','Oakley'],['MIZUNO','Mizuno'],['KENNER','Kenner'],['HURLEY','Hurley'],
  ['TOMMY','Tommy'],['REDLEY','Redley'],['TESLA','Tesla'],['MCD','MCD'],['QUIKSILVER','Quiksilver'],['BILLABONG','Billabong']];
function _boletaMarca(b) {
  const fab = String(b.fabricante || '').trim();
  const txt = (fab + ' ' + (b.produto || '')).toUpperCase();
  const m = _BOL_MARCAS.find(([k]) => new RegExp('\\b' + k + '\\b').test(txt));
  if (m) return m[1];
  return fab ? fab.toUpperCase() : '';
}

function _boletasListHtml(isAdmin, userBoard) {
  return `<div class="bol-list-wrap">
    <div class="bol-list-header">
      <div class="bol-filter-tabs">
        <button class="bol-filter-tab active" data-filter="pendente">Pendentes</button>
        <button class="bol-filter-tab" data-filter="resolvido">Resolvidas</button>
        <button class="bol-filter-tab" data-filter="perdido">Perdidas</button>
        <button class="bol-filter-tab" data-filter="all">Todas</button>
      </div>
      <div style="display:flex;gap:.5rem;align-items:center">
        ${isAdmin ? `<select id="bolStoreFilter" class="bol-input" style="width:auto;padding:4px 8px">
          <option value="">Todas as lojas</option>
          ${NF_STORES_BOL.map(b=>`<option value="${b}">${BOARDS[b]?.label||b}</option>`).join('')}
        </select>` : ''}
        <button class="bol-btn-primary" id="bolNewBtn">+ Nova Boleta</button>
      </div>
    </div>
    <div class="bol-filter-tabs" style="padding:.4rem .75rem .25rem;gap:.35rem;flex-wrap:wrap">
      <span style="font-size:.73rem;color:var(--muted);align-self:center">Devolução:</span>
      <button class="bol-filter-tab active" data-pipe="all">Todas</button>
      <button class="bol-filter-tab" data-pipe="recebido">Na Loja</button>
      <button class="bol-filter-tab" data-pipe="ressarcido">Ressarcido</button>
      <button class="bol-filter-tab" data-pipe="enviado">Env. Fábrica</button>
      <button class="bol-filter-tab" data-pipe="credito">Crédito</button>
    </div>
    <div style="display:flex;gap:.5rem;padding:.25rem .75rem .5rem;flex-wrap:wrap">
      <select id="bolMarcaFilter" class="bol-input" style="width:auto;padding:4px 8px"><option value="">Todas as marcas</option></select>
      <input id="bolProdFilter" class="bol-input" type="search" placeholder="Produto, referência ou código" style="flex:1;min-width:180px;padding:4px 8px">
    </div>
    <div id="bolListBody" class="bol-list-body"></div>
  </div>`;
}

function _initBoletasList(body, isAdmin, userBoard) {
  let filter = 'pendente';
  let pipeFilter = 'all';
  let storeFilter = isAdmin ? '' : userBoard;
  let marcaFilter = '';
  let prodFilter = '';
  const semAcento = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase();

  const listBody = body.querySelector('#bolListBody');
  const marcaSelect = body.querySelector('#bolMarcaFilter');
  const marcas = [...new Set((S.boletas||[]).filter(b => isAdmin || b.board === userBoard).map(_boletaMarca).filter(Boolean))].sort();
  marcaSelect.innerHTML += marcas.map(m => `<option value="${m}">${m}</option>`).join('');

  function renderList() {
    const items = (S.boletas||[]).filter(b => {
      if (storeFilter && b.board !== storeFilter) return false;
      if (!isAdmin && b.board !== userBoard) return false;
      if (filter === 'pendente') return b.status === 'pendente';
      if (filter === 'resolvido') return b.status === 'resolvido';
      if (filter === 'perdido') return b.status === 'perdido';
      return true;
    }).filter(b => {
      if (pipeFilter === 'all') return true;
      return _cdStatus(b) === pipeFilter;
    }).filter(b => {
      if (marcaFilter && _boletaMarca(b) !== marcaFilter) return false;
      if (prodFilter) {
        const txt = semAcento([b.produto, b.ref, b.codigo, b.cor, b.fabricante].join(' '));
        if (!prodFilter.split(/\s+/).every(p => txt.includes(p))) return false;
      }
      return true;
    }).sort((a, b) => {
      if (filter === 'pendente') return (_boletaDaysLeft(a)??9999) - (_boletaDaysLeft(b)??9999);
      return new Date(b.createdAt) - new Date(a.createdAt);
    });

    if (!items.length) {
      listBody.innerHTML = '<div class="nf-empty" style="padding:2rem">Nenhuma boleta encontrada</div>';
      return;
    }

    listBody.innerHTML = items.map(b => {
      const days = _boletaDaysLeft(b);
      const storeTag = isAdmin ? `<span class="bol-list-store" style="color:${BOARDS[b.board]?.color||'var(--muted)'}">${BOARDS[b.board]?.label||b.board}</span>` : '';
      const info = [b.produto, b.tamanho, b.cor].filter(Boolean).join(' · ');
      const resolvedInfo = b.status === 'resolvido' ? `<span class="bol-resolved-tag">✓ Resolvida${b.resolvedAt ? ' em '+new Date(b.resolvedAt).toLocaleDateString('pt-BR') : ''}</span>`
        : b.status === 'perdido' ? `<span class="bol-perdido-tag">✕ Perdida${b.perdidoAt ? ' em '+new Date(b.perdidoAt).toLocaleDateString('pt-BR') : ''}</span>`
        : _boletaBadge(days);
      return `<div class="bol-list-item" data-id="${b.id}">
        <div class="bol-list-item-left">
          <div class="bol-list-item-top"><span class="bol-num">#${String(b.numero).padStart(3,'0')}</span>${storeTag}</div>
          <div class="bol-list-item-nome">${b.nome||'—'}</div>
          ${info ? `<div class="bol-item-info">${info}</div>` : ''}
          ${b.defeito ? `<div class="bol-item-defeito">${b.defeito}</div>` : ''}
          <div class="cd-pipeline" style="margin-top:.3rem">${_cdPipelineHtml(b)}</div>
        </div>
        <div class="bol-list-item-right">${resolvedInfo}</div>
      </div>`;
    }).join('');

    listBody.querySelectorAll('.bol-list-item').forEach(el =>
      el.addEventListener('click', () => _renderBoletasModal('view', parseInt(el.dataset.id))));
  }

  renderList();

  body.querySelectorAll('[data-filter]').forEach(btn => {
    btn.addEventListener('click', () => {
      body.querySelectorAll('[data-filter]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      filter = btn.dataset.filter;
      renderList();
    });
  });

  body.querySelectorAll('[data-pipe]').forEach(btn => {
    btn.addEventListener('click', () => {
      body.querySelectorAll('[data-pipe]').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      pipeFilter = btn.dataset.pipe;
      renderList();
    });
  });

  const storeSelect = body.querySelector('#bolStoreFilter');
  if (storeSelect) storeSelect.addEventListener('change', () => { storeFilter = storeSelect.value; renderList(); });
  marcaSelect.addEventListener('change', () => { marcaFilter = marcaSelect.value; renderList(); });
  body.querySelector('#bolProdFilter').addEventListener('input', e => { prodFilter = semAcento(e.target.value).trim(); renderList(); });

  body.querySelector('#bolNewBtn').addEventListener('click', () => _renderBoletasModal('new', null));
}

function _boletaDetailHtml(b, isAdmin) {
  const days = _boletaDaysLeft(b);
  const storeColor = BOARDS[b.board]?.color || 'var(--muted)';
  const fDate = d => d ? new Date(d+'T12:00:00').toLocaleDateString('pt-BR') : '—';
  const row = (label, val) => val ? `<div class="bol-detail-row"><span class="bol-detail-lbl">${label}</span><span class="bol-detail-val">${val}</span></div>` : '';

  return `<div class="bol-detail">
    <div class="bol-detail-hdr">
      <div>
        <div style="display:flex;align-items:center;gap:.75rem">
          <span class="bol-num" style="font-size:1.1rem">#${String(b.numero).padStart(3,'0')}</span>
          <span style="color:${storeColor};font-weight:600">${BOARDS[b.board]?.label||b.board}</span>
          ${b.status==='resolvido' ? '<span class="bol-resolved-tag">✓ Resolvida</span>' : b.status==='perdido' ? '<span class="bol-perdido-tag">✕ Perdida</span>' : (days!==null?_boletaBadge(days):'')}
        </div>
        <div style="color:var(--muted);font-size:.8rem;margin-top:.25rem">Criada em ${fDate(b.createdAt?.slice(0,10))} por ${b.createdBy||'—'}</div>
      </div>
      <div style="display:flex;gap:.5rem">
        ${b.status==='pendente' ? `<button class="bol-btn-primary" id="bolResolveBtn">✓ Resolver</button>
        <button class="bol-btn-perdido" id="bolPerdidoBtn" title="Não deu pra mandar pro fornecedor — sai da lista de pendentes">✕ Perdido</button>` : `<button class="bol-btn-reopen" id="bolReopenBtn">↩ Reabrir</button>`}
        ${isAdmin ? `<button class="bol-btn-edit" id="bolEditBtn">Editar</button>
        <button class="bol-btn-del" id="bolDelBtn">Excluir</button>` : ''}
        <button class="bol-btn-secondary" id="bolBackBtn">← Voltar</button>
      </div>
    </div>
    <div class="bol-detail-body">
      ${b.origem === 'loja'
        ? `<div class="bol-detail-section"><div class="bol-detail-section-title">Origem</div><div class="bol-detail-row"><span class="bol-origem-tag-loja">Identificado em Loja</span></div></div>`
        : `<div class="bol-detail-section">
        <div class="bol-detail-section-title">Cliente</div>
        ${row('Nome', b.nome)} ${row('CPF', b.cpf)} ${row('Tel', b.tel)} ${row('Email', b.email)}
        ${row('Endereço', [b.endereco, b.numeroEnd, b.compl].filter(Boolean).join(', '))}
        ${row('Bairro', b.bairro)} ${row('CEP', b.cep)} ${row('Cidade', b.cidade)}
      </div>`}
      <div class="bol-detail-section">
        <div class="bol-detail-section-title">Produto</div>
        ${row('Produto', b.produto)} ${row('Tamanho', b.tamanho)} ${row('Cor', b.cor)}
        ${row('Ref', b.ref)} ${row('Código', b.codigo)} ${row('Fabricante', b.fabricante)}
        ${row('Doc', b.doc)} ${b.origem !== 'loja' ? row('Data da Compra', fDate(b.dataCompra)) : ''}
      </div>
      <div class="bol-detail-section">
        <div class="bol-detail-section-title">Defeito & Prazo</div>
        ${row('Defeito', b.defeito)}
        ${row(b.origem === 'loja' ? 'Data de Identificação' : 'Data Entregue', fDate(b.dataEntregue))}
        ${row('Prazo', b.dataEntregue ? `30 dias → vence em ${fDate(new Date(new Date(b.dataEntregue).setDate(new Date(b.dataEntregue).getDate()+30)).toISOString().slice(0,10))}` : null)}
        ${b.status==='resolvido' ? row('Resolvida em', fDate(b.resolvedAt?.slice(0,10))+' por '+(b.resolvedBy||'—')) : ''}
        ${b.status==='perdido' ? row('Perdida em', fDate(b.perdidoAt?.slice(0,10))+' por '+(b.perdidoBy||'—')) : ''}
        ${b.status==='perdido' ? row('Motivo', b.perdidoMotivo) : ''}
      </div>
    </div>

    <div class="bol-detail-section" style="margin-top:.75rem">
      <div class="bol-detail-section-title">Controle de Devolução</div>
      <div class="cd-pipeline" style="margin-bottom:.75rem">${_cdPipelineHtml(b)}</div>

      ${(()=>{
        const fD = d => d ? new Date(d+'T12:00:00').toLocaleDateString('pt-BR') : '—';
        const brl = v => v ? 'R$ '+Number(v).toFixed(2).replace('.',',') : '';
        function stageDone(title, lines) {
          return `<div class="cd-stage"><div class="cd-stage-hdr"><span class="cd-stage-title cd-stage-done">✓ ${title}</span><span class="cd-stage-done-badge">Concluído</span></div><div class="cd-stage-info">${lines.filter(Boolean).join(' · ')}</div></div>`;
        }
        function stagePending(title, btnId, formId) {
          return `<div class="cd-stage"><div class="cd-stage-hdr"><span class="cd-stage-title cd-stage-pending">${title}</span><button class="cd-action-btn" id="${btnId}">Registrar</button></div><div id="${formId}" class="cd-stage-form hidden"></div></div>`;
        }
        function stageLocked(title) {
          return `<div class="cd-stage" style="opacity:.4"><div class="cd-stage-hdr"><span class="cd-stage-title cd-stage-pending">${title}</span><span style="font-size:.75rem;color:var(--muted)">Aguardando envio à fábrica</span></div></div>`;
        }
        const today = new Date().toISOString().slice(0,10);
        return stageDone(b.origem==='loja' ? 'Identificado em Loja' : 'Cliente → Loja (Recebido)', ['Entrada: '+fD(b.dataEntregue||b.createdAt?.slice(0,10))]) +
          (b.ressarcimento
            ? stageDone('Loja → Cliente (Ressarcimento)', [fD(b.ressarcimento.data), b.ressarcimento.tipo?'Tipo: '+b.ressarcimento.tipo:null, b.ressarcimento.obs||null])
            : stagePending('Loja → Cliente (Ressarcimento)', 'cdRessBtn', 'cdRessForm')) +
          (b.envioFabrica
            ? stageDone('Loja → Fornecedor (Envio Fábrica)', [fD(b.envioFabrica.data), b.envioFabrica.obs||null])
            : stagePending('Loja → Fornecedor (Envio Fábrica)', 'cdEnvioBtn', 'cdEnvioForm')) +
          (b.creditoFornecedor
            ? stageDone('Fornecedor → Loja (Crédito)', [fD(b.creditoFornecedor.data), b.creditoFornecedor.valor?brl(b.creditoFornecedor.valor):null, b.creditoFornecedor.obs||null])
            : b.envioFabrica
              ? stagePending('Fornecedor → Loja (Crédito)', 'cdCreditoBtn', 'cdCreditoForm')
              : stageLocked('Fornecedor → Loja (Crédito)'));
      })()}
    </div>
  </div>`;
}

function _initBoletaDetail(body, boleta, isAdmin) {
  const today = new Date().toISOString().slice(0,10);

  body.querySelector('#bolBackBtn').addEventListener('click', () => _renderBoletasModal('list', null));
  body.querySelector('#bolResolveBtn')?.addEventListener('click', async () => {
    try {
      const updated = await apiFetch('PATCH', `/api/boletas/${boleta.id}`, { status: 'resolvido' });
      const idx = S.boletas.findIndex(b => b.id === boleta.id);
      if (idx >= 0) S.boletas[idx] = updated;
      renderDashboard();
      _renderBoletasModal('view', boleta.id);
      toast('Boleta resolvida ✓');
    } catch(e) { toast('Erro: ' + e.message, true); }
  });
  // Perdido: não deu pra mandar pro fornecedor. Sai dos pendentes (e do card do
  // dashboard) sem contar como resolvida — fica na aba "Perdidas".
  body.querySelector('#bolPerdidoBtn')?.addEventListener('click', async () => {
    const motivo = prompt(`Marcar boleta #${String(boleta.numero).padStart(3,'0')} como perdida?\nMotivo (opcional):`, '');
    if (motivo === null) return;
    try {
      const updated = await apiFetch('PATCH', `/api/boletas/${boleta.id}`, { status: 'perdido', perdidoMotivo: motivo.trim() });
      const idx = S.boletas.findIndex(b => b.id === boleta.id);
      if (idx >= 0) S.boletas[idx] = updated;
      renderDashboard();
      _renderBoletasModal('list', null);
      toast('Boleta marcada como perdida');
    } catch(e) { toast('Erro: ' + e.message, true); }
  });
  body.querySelector('#bolReopenBtn')?.addEventListener('click', async () => {
    try {
      const updated = await apiFetch('PATCH', `/api/boletas/${boleta.id}`, { status: 'pendente', resolvedAt: null, resolvedBy: null });
      const idx = S.boletas.findIndex(b => b.id === boleta.id);
      if (idx >= 0) S.boletas[idx] = updated;
      renderDashboard();
      _renderBoletasModal('view', boleta.id);
      toast('Boleta reaberta');
    } catch(e) { toast('Erro: ' + e.message, true); }
  });
  body.querySelector('#bolEditBtn')?.addEventListener('click', () => _renderBoletasModal('edit', boleta.id));
  body.querySelector('#bolDelBtn')?.addEventListener('click', async () => {
    if (!confirm(`Excluir boleta #${String(boleta.numero).padStart(3,'0')}?`)) return;
    try {
      await apiFetch('DELETE', `/api/boletas/${boleta.id}`);
      S.boletas = S.boletas.filter(b => b.id !== boleta.id);
      renderDashboard();
      _renderBoletasModal('list', null);
      toast('Boleta excluída');
    } catch(e) { toast('Erro: ' + e.message, true); }
  });

  // Pipeline stage buttons
  function wireStageBtn(btnId, formId, formHtml, etapa, getPayload) {
    const btn  = body.querySelector('#' + btnId);
    const form = body.querySelector('#' + formId);
    if (!btn) return;
    btn.addEventListener('click', () => {
      form.classList.toggle('hidden');
      if (!form.classList.contains('hidden') && !form.children.length) {
        form.innerHTML = formHtml + `<div style="display:flex;gap:.5rem;margin-top:.4rem">
          <button class="cd-action-btn" id="${btnId}Submit">Salvar</button>
          <button class="bol-btn-secondary" id="${btnId}Cancel">Cancelar</button>
        </div>`;
        form.querySelector('#'+btnId+'Cancel').addEventListener('click', () => form.classList.add('hidden'));
        form.querySelector('#'+btnId+'Submit').addEventListener('click', async () => {
          const payload = getPayload(form);
          if (!payload) return;
          try {
            const updated = await apiFetch('PATCH', `/api/boletas/${boleta.id}`, { etapa, ...payload });
            const idx = S.boletas.findIndex(b => b.id === boleta.id);
            if (idx >= 0) S.boletas[idx] = updated;
            _renderBoletasModal('view', boleta.id);
            toast('Registrado ✓');
          } catch(e) { toast('Erro: '+e.message, true); }
        });
      }
    });
  }

  wireStageBtn('cdRessBtn', 'cdRessForm',
    `<div class="cd-stage-form-grid">
      <div><label style="font-size:.75rem;color:var(--muted)">Data *</label><input type="date" class="cd-inp" id="ressData" value="${today}"></div>
      <div><label style="font-size:.75rem;color:var(--muted)">Tipo</label><select class="cd-inp" id="ressTipo">
        <option value="">—</option><option value="troca">Troca</option>
        <option value="reembolso">Reembolso</option><option value="voucher">Voucher</option>
      </select></div>
      <div style="grid-column:1/-1"><label style="font-size:.75rem;color:var(--muted)">Observação</label>
        <input type="text" class="cd-inp" id="ressObs" placeholder="Opcional…"></div>
    </div>`,
    'ressarcimento',
    form => {
      const data = form.querySelector('#ressData').value;
      if (!data) { toast('Informe a data', true); return null; }
      return { data, tipo: form.querySelector('#ressTipo').value, obs: form.querySelector('#ressObs').value.trim() };
    }
  );

  wireStageBtn('cdEnvioBtn', 'cdEnvioForm',
    `<div class="cd-stage-form-grid">
      <div><label style="font-size:.75rem;color:var(--muted)">Data de Envio *</label><input type="date" class="cd-inp" id="envioData" value="${today}"></div>
      <div style="grid-column:1/-1"><label style="font-size:.75rem;color:var(--muted)">Observação</label>
        <input type="text" class="cd-inp" id="envioObs" placeholder="Nº NF, transportadora…"></div>
    </div>`,
    'envioFabrica',
    form => {
      const data = form.querySelector('#envioData').value;
      if (!data) { toast('Informe a data', true); return null; }
      return { data, obs: form.querySelector('#envioObs').value.trim() };
    }
  );

  wireStageBtn('cdCreditoBtn', 'cdCreditoForm',
    `<div class="cd-stage-form-grid">
      <div><label style="font-size:.75rem;color:var(--muted)">Data do Crédito *</label><input type="date" class="cd-inp" id="creditoData" value="${today}"></div>
      <div><label style="font-size:.75rem;color:var(--muted)">Valor (R$)</label><input type="number" class="cd-inp" id="creditoValor" step="0.01" min="0" placeholder="0,00"></div>
      <div style="grid-column:1/-1"><label style="font-size:.75rem;color:var(--muted)">Observação</label>
        <input type="text" class="cd-inp" id="creditoObs" placeholder="Nº NF de crédito…"></div>
    </div>`,
    'creditoFornecedor',
    form => {
      const data = form.querySelector('#creditoData').value;
      if (!data) { toast('Informe a data', true); return null; }
      return { data, valor: form.querySelector('#creditoValor').value, obs: form.querySelector('#creditoObs').value.trim() };
    }
  );
}

function _boletaCompraConstraints(dataEntregue) {
  if (!dataEntregue) return { min: '', max: '' };
  const ent = new Date(dataEntregue + 'T12:00:00');
  const min = new Date(ent); min.setDate(min.getDate() - 90);
  return { min: min.toISOString().slice(0, 10), max: dataEntregue };
}

function _boletaFormHtml(boleta, isAdmin, userBoard) {
  const v = (field) => boleta?.[field] || '';
  const board = boleta?.board || (isAdmin ? NF_STORES_BOL[0] : userBoard);
  const origem = boleta?.origem || 'cliente';
  const isLoja = origem === 'loja';
  const cc = _boletaCompraConstraints(v('dataEntregue'));
  return `<div class="bol-form">
    <div class="bol-form-section">
      <div class="bol-form-section-title">Origem do Defeito</div>
      <div style="display:flex;gap:.5rem;margin-bottom:.25rem">
        <button type="button" class="bol-origem-btn${!isLoja?' bol-origem-active':''}" data-origem="cliente">Veio de Cliente</button>
        <button type="button" class="bol-origem-btn${isLoja?' bol-origem-active':''}" data-origem="loja">Identificado em Loja</button>
      </div>
      <input type="hidden" name="origem" value="${origem}">
    </div>
    <div class="bol-form-section bol-cliente-section"${isLoja?' style="display:none"':''}>
      <div class="bol-form-section-title">Cliente</div>
      <div class="bol-form-grid">
        <div class="bol-fg bol-span3"><label>Nome${!isLoja?' *':''}</label><input type="text" name="nome" class="bol-input" value="${v('nome')}"></div>
        <div class="bol-fg"><label>CPF</label><input type="text" name="cpf" class="bol-input" value="${v('cpf')}"></div>
        <div class="bol-fg bol-span2"><label>Endereço</label><input type="text" name="endereco" class="bol-input" value="${v('endereco')}"></div>
        <div class="bol-fg"><label>Nº</label><input type="text" name="numeroEnd" class="bol-input" value="${v('numeroEnd')}"></div>
        <div class="bol-fg"><label>Compl</label><input type="text" name="compl" class="bol-input" value="${v('compl')}"></div>
        <div class="bol-fg"><label>Bairro</label><input type="text" name="bairro" class="bol-input" value="${v('bairro')}"></div>
        <div class="bol-fg"><label>CEP</label><input type="text" name="cep" class="bol-input" value="${v('cep')}"></div>
        <div class="bol-fg bol-span2"><label>Cidade</label><input type="text" name="cidade" class="bol-input" value="${v('cidade')}"></div>
        <div class="bol-fg"><label>Tel</label><input type="text" name="tel" class="bol-input" value="${v('tel')}"></div>
        <div class="bol-fg bol-span2"><label>Email</label><input type="email" name="email" class="bol-input" value="${v('email')}"></div>
      </div>
    </div>
    <div class="bol-form-section">
      <div class="bol-form-section-title">Produto</div>
      <div class="bol-form-grid">
        <div class="bol-fg bol-span2"><label>Produto *</label><input type="text" name="produto" class="bol-input" value="${v('produto')}" required></div>
        <div class="bol-fg"><label>Tamanho</label><input type="text" name="tamanho" class="bol-input" value="${v('tamanho')}"></div>
        <div class="bol-fg"><label>Cor</label><input type="text" name="cor" class="bol-input" value="${v('cor')}"></div>
        <div class="bol-fg"><label>Ref</label><input type="text" name="ref" class="bol-input" value="${v('ref')}"></div>
        <div class="bol-fg"><label>Código</label><input type="text" name="codigo" class="bol-input" value="${v('codigo')}"></div>
        <div class="bol-fg"><label>Fabricante</label><input type="text" name="fabricante" class="bol-input" value="${v('fabricante')}"></div>
        <div class="bol-fg"><label>Doc</label><input type="text" name="doc" class="bol-input" value="${v('doc')}"></div>
        <div class="bol-fg bol-data-compra-wrap"${isLoja?' style="display:none"':''}>
          <label>Data da Compra *</label>
          <input type="date" name="dataCompra" class="bol-input" value="${v('dataCompra')}" min="${cc.min}" max="${cc.max}">
        </div>
      </div>
    </div>
    <div class="bol-form-section">
      <div class="bol-form-section-title">Defeito & Prazo</div>
      <div class="bol-form-grid">
        <div class="bol-fg bol-span4"><label>Defeito *</label><textarea name="defeito" class="bol-input" rows="3" required>${v('defeito')}</textarea></div>
        <div class="bol-fg bol-span2">
          <label class="bol-data-entregue-lbl">${isLoja ? 'Data de Identificação *' : 'Data Entregue ao cliente * <small>(início do prazo de 30 dias)</small>'}</label>
          <input type="date" name="dataEntregue" class="bol-input" value="${v('dataEntregue')}" required>
        </div>
        ${isAdmin ? `<div class="bol-fg bol-span2"><label>Loja *</label><select name="board" class="bol-input">
          ${NF_STORES_BOL.map(b=>`<option value="${b}"${b===board?' selected':''}>${BOARDS[b]?.label||b}</option>`).join('')}
        </select></div>` : `<input type="hidden" name="board" value="${userBoard}">`}
      </div>
    </div>
    <div class="bol-form-actions">
      <button class="bol-btn-secondary" id="bolFormCancelBtn">Cancelar</button>
      <button class="bol-btn-primary" id="bolFormSaveBtn">${boleta ? 'Salvar Alterações' : 'Criar Boleta'}</button>
    </div>
  </div>`;
}

function _initBoletaForm(body, boleta, isAdmin, userBoard) {
  body.querySelector('#bolFormCancelBtn').addEventListener('click', () =>
    boleta ? _renderBoletasModal('view', boleta.id) : _renderBoletasModal('list', null));

  const origemInput      = body.querySelector('[name="origem"]');
  const clienteSection   = body.querySelector('.bol-cliente-section');
  const dataCompraWrap   = body.querySelector('.bol-data-compra-wrap');
  const dataEntregueLbl  = body.querySelector('.bol-data-entregue-lbl');
  const dataEntregueInput = body.querySelector('[name="dataEntregue"]');
  const dataCompraInput   = body.querySelector('[name="dataCompra"]');

  function applyOrigem(origem) {
    const isLoja = origem === 'loja';
    origemInput.value = origem;
    if (clienteSection)  clienteSection.style.display  = isLoja ? 'none' : '';
    if (dataCompraWrap)  dataCompraWrap.style.display  = isLoja ? 'none' : '';
    if (dataEntregueLbl) dataEntregueLbl.innerHTML     = isLoja
      ? 'Data de Identificação *'
      : 'Data Entregue ao cliente * <small>(início do prazo de 30 dias)</small>';
    body.querySelectorAll('.bol-origem-btn').forEach(btn => {
      btn.classList.toggle('bol-origem-active', btn.dataset.origem === origem);
    });
  }

  body.querySelectorAll('.bol-origem-btn').forEach(btn => {
    btn.addEventListener('click', () => applyOrigem(btn.dataset.origem));
  });

  if (dataEntregueInput && dataCompraInput) {
    dataEntregueInput.addEventListener('change', () => {
      if (origemInput.value === 'loja') return;
      const cc = _boletaCompraConstraints(dataEntregueInput.value);
      dataCompraInput.min = cc.min;
      dataCompraInput.max = cc.max;
      if (dataCompraInput.value && cc.min && dataCompraInput.value < cc.min) dataCompraInput.value = '';
      if (dataCompraInput.value && cc.max && dataCompraInput.value > cc.max) dataCompraInput.value = '';
    });
  }

  body.querySelector('#bolFormSaveBtn').addEventListener('click', async () => {
    const data = {};
    body.querySelectorAll('[name]').forEach(el => { data[el.name] = el.value.trim(); });
    const isLoja = data.origem === 'loja';
    if (!isLoja && !data.nome) { toast('Nome é obrigatório', true); return; }
    if (!data.produto) { toast('Produto é obrigatório', true); return; }
    if (!isLoja && !data.dataCompra) { toast('Data da Compra é obrigatória', true); return; }
    if (!data.dataEntregue) { toast(isLoja ? 'Data de Identificação é obrigatória' : 'Data entregue é obrigatória', true); return; }
    if (!isLoja && data.dataCompra && data.dataEntregue) {
      const diffDays = Math.round((new Date(data.dataEntregue + 'T12:00:00') - new Date(data.dataCompra + 'T12:00:00')) / 86400000);
      if (diffDays < 0) { toast('Data da compra não pode ser posterior à data de entrega', true); return; }
      if (diffDays > 90) { toast('Data da compra deve ser no máximo 90 dias antes da entrega ao cliente', true); return; }
    }
    if (!data.board) data.board = userBoard;
    try {
      if (boleta) {
        const updated = await apiFetch('PATCH', `/api/boletas/${boleta.id}`, data);
        const idx = S.boletas.findIndex(b => b.id === boleta.id);
        if (idx >= 0) S.boletas[idx] = updated;
        renderDashboard();
        _renderBoletasModal('view', boleta.id);
      } else {
        const created = await apiFetch('POST', '/api/boletas', data);
        S.boletas.push(created);
        renderDashboard();
        _renderBoletasModal('view', created.id);
      }
      toast(boleta ? 'Boleta atualizada ✓' : 'Boleta criada ✓');
    } catch(e) { toast('Erro: ' + e.message, true); }
  });
}

// ── Loja em Ação ──────────────────────────────────────────────────────────

// Embalagens vêm do servidor (fonte única): a lista muda por loja — a Tommy tem
// caixas e envelope que as outras não têm — e cada item carrega o mínimo e as
// peças por módulo cadastrados pelo admin.
function _embalItens(board) { return (S.embalagens?.itens || {})[board] || []; }
function _embalStatus(board) { return (S.embalagens?.status || {})[board] || null; }
function _embalStoreBoards() { return Object.keys(S.embalagens?.itens || {}); }
function _embalPiso(board) { return (S.embalagens?.piso || {})[board] || null; }

// Falta em peças → módulos a pedir, arredondando pra cima (caixa fechada).
// Espelha sugestaoEmbalagem() do server.
// Espelha alvoPedido()/sugestaoEmbalagem() do server: a falta é medida contra o
// ALVO (consumo previsto até a próxima entrega, já com sazonalidade), não contra
// o piso. O piso serve só para o alerta da loja.
function _embalAlvo(item) {
  return item.cobertura != null ? Math.max(item.cobertura, item.min || 0) : (item.min || 0);
}
function _embalSugestao(item, contado) {
  const tem   = Math.max(0, Number(contado) || 0);
  const alvo  = _embalAlvo(item);
  const falta = Math.max(0, alvo - tem);
  const modulos = falta > 0 ? Math.ceil(falta / (item.modulo || 1)) : 0;
  return { alvo, falta, modulos, pecas: modulos * (item.modulo || 1),
           abaixoDoPiso: (item.min || 0) > 0 && tem < item.min };
}

function _fmtData(ds) {
  return ds ? ds.split('-').reverse().join('/') : '—';
}
const MATERIAIS_ITEMS = [
  'Grampo', 'Grampeador', 'Cola', 'Fita larga (Durex)', 'Lápis', 'Caneta',
  'Bloco de vale', 'Bloco de recibo', 'Cartão de Visita', 'Borracha', 'Tesoura',
  'Extrator de grampo', 'Régua', 'Almofada de carimbo', 'Clips',
  'Bobinas imp. fiscal', 'Lista da vez', 'Fechamento diário', 'Envelope caixa',
  'Alarme', 'Carimbo CNPJ', 'Adesivo presente', 'Bloco de vendedor',
  'Bloco de trocas', 'Bloco de conserto', 'RIBOW (tinta de tag)',
  'Papel de cadastro', 'Bloco de reserva', 'Calculadora', 'Apontador',
  'Bobinas PagSeguro', 'Marca texto', 'Etiqueta para tag', 'Munição',
];
const REQ_STATUS = {
  'pendente':     { label: 'Pendente',     color: 'var(--muted)' },
  'em-separacao': { label: 'Em Separação', color: 'var(--warn)' },
  'enviado':      { label: 'Enviado',      color: 'var(--accent)' },
  'recebido':     { label: 'Recebido',     color: 'var(--up)' },
};

// Data de hoje no fuso da loja. toISOString() é UTC e depois das 21h já virou o
// dia seguinte — o servidor recusa recebimento com data futura.
function _hojeBRT() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
}

// Quanto já foi lançado como recebido nesta requisição, item a item.
function _reqRecebidoTotal(req) {
  const t = {};
  for (const rc of (req.recebimentos || []))
    for (const [nome, q] of Object.entries(rc.qtd || {}))
      t[nome] = (t[nome] || 0) + (Number(q) || 0);
  return t;
}

function _reqStatusBadge(status) {
  const s = REQ_STATUS[status] || REQ_STATUS['pendente'];
  return `<span class="req-status-badge" style="background:${s.color}22;color:${s.color};border:1px solid ${s.color}44">${s.label}</span>`;
}

function _updateLojaAcaoBadge() {
  const btn = document.getElementById('lojaAcaoBtn');
  if (!btn) return;
  let count;
  if (S.user?.board) {
    // Loja: o badge é só o lembrete da contagem quinzenal vencida
    count = _embalStatus(S.user.board)?.atrasada ? 1 : 0;
  } else {
    const reqCount = (S.requisicoes    || []).filter(x => x.status === 'pendente' || x.status === 'em-separacao').length;
    const retCount = (S.retiradas      || []).filter(x => x.status === 'pendente').length;
    const adiCount = (S.adiantamentos  || []).filter(x => x.status === 'pendente').length;
    const cntCount = _embalStoreBoards().filter(b => _embalStatus(b)?.atrasada).length;
    count = reqCount + retCount + adiCount + cntCount;
  }
  let badge = btn.querySelector('.req-badge');
  if (count > 0) {
    if (!badge) { badge = document.createElement('span'); badge.className = 'req-badge'; btn.appendChild(badge); }
    badge.textContent = count;
  } else if (badge) { badge.remove(); }
}

function openLojaAcaoModal() {
  document.getElementById('lojaAcaoOverlay').classList.remove('hidden');
  _renderLojaAcaoModal();
}
function closeLojaAcaoModal() {
  document.getElementById('lojaAcaoOverlay').classList.add('hidden');
}
let _lojaAcaoTab = 'req';

function _renderLojaAcaoModal() {
  const body = document.getElementById('lojaAcaoBody');
  body.innerHTML = `
    <div class="la-tabs">
      <button class="la-tab${_lojaAcaoTab==='req'?' active':''}" data-tab="req">📦 Requisição</button>
      <button class="la-tab${_lojaAcaoTab==='contagem'?' active':''}" data-tab="contagem">🧮 Contagem Embalagens${_embalTabDot()}</button>
      <button class="la-tab${_lojaAcaoTab==='retirada'?' active':''}" data-tab="retirada">💰 Retirada Colaborador</button>
      <button class="la-tab${_lojaAcaoTab==='adiantamento'?' active':''}" data-tab="adiantamento">💵 Adiantamento</button>
      <button class="la-tab${_lojaAcaoTab==='dados'?' active':''}" data-tab="dados">📋 Dados p/ Folha</button>
      <button class="la-tab${_lojaAcaoTab==='fechvend'?' active':''}" data-tab="fechvend">🖨️ Fechamento Vendedor</button>
    </div>
    <div id="la-tab-body"></div>`;
  body.querySelectorAll('.la-tab').forEach(btn => btn.addEventListener('click', () => {
    _lojaAcaoTab = btn.dataset.tab;
    body.querySelectorAll('.la-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === _lojaAcaoTab));
    _renderLojaAcaoTab();
  }));
  _renderLojaAcaoTab();
}

function _renderLojaAcaoTab() {
  const body = document.getElementById('la-tab-body');
  if (!body) return;
  if (_lojaAcaoTab === 'req') {
    if (!S.user?.board) _renderReqAdminView(body);
    else _renderReqLojaView(body);
  } else if (_lojaAcaoTab === 'contagem') {
    if (!S.user?.board) _renderContagemAdminView(body);
    else _renderContagemLojaView(body);
  } else if (_lojaAcaoTab === 'retirada') {
    if (!S.user?.board) _renderRetiradaAdminView(body);
    else _renderRetiradaLojaView(body);
  } else if (_lojaAcaoTab === 'adiantamento') {
    if (!S.user?.board) _renderAdiantamentoAdminView(body);
    else _renderAdiantamentoLojaView(body);
  } else if (_lojaAcaoTab === 'fechvend') {
    _renderFechVendedorLojaAcaoView(body);
  } else {
    _renderDadosLojaAcaoView(body);
  }
}

function _renderFechVendedorLojaAcaoView(body) {
  const STORE_BOARDS = Object.keys(BOARDS).filter(b => b && b !== 'escritorio');
  const userBoard = S.user?.board;

  function monthLink(board, year, month) {
    const label = `${MONTHS_PT[month-1]} ${year}`;
    return `<div class="fv-card">
      <div class="fv-card-hdr">
        <span class="fv-card-title">${_escHtml(BOARDS[board]?.label || board)} — ${label}</span>
      </div>
      <p class="fv-card-desc">Uma aba por vendedor, com a meta diária e o total semanal já calculados. As demais colunas (Venda, Itens, Tickets, etc.) ficam em branco para preenchimento manual e impressão na loja.</p>
      <a class="ds-excel-btn ds-excel-down" href="/api/excel-vendedor/${year}/${month}/${board}" download>⬇ Baixar Fechamento Vendedor</a>
    </div>`;
  }

  if (userBoard) {
    body.innerHTML = monthLink(userBoard, S.year, S.month);
    return;
  }

  // Admin: seletor de loja
  let filterBoard = STORE_BOARDS[0] || '';
  function render() {
    body.innerHTML = `<div style="padding:.75rem 1.25rem .25rem">
      <div class="req-board-chips">
        ${STORE_BOARDS.map(b =>
          `<button class="req-board-chip${filterBoard===b?' active':''}" data-b="${b}" style="--rbc:${BOARDS[b]?.color||'var(--muted)'}">${BOARDS[b]?.label||b}</button>`).join('')}
      </div>
    </div>
    <div id="fvContent">${monthLink(filterBoard, S.year, S.month)}</div>`;
    body.querySelectorAll('.req-board-chip').forEach(btn => btn.addEventListener('click', () => {
      filterBoard = btn.dataset.b; render();
    }));
  }
  render();
}

// Bolinha na aba quando há contagem vencida (a própria, se for loja; qualquer uma, se for admin)
function _embalTabDot() {
  const atrasadas = S.user?.board
    ? (_embalStatus(S.user.board)?.atrasada ? 1 : 0)
    : _embalStoreBoards().filter(b => _embalStatus(b)?.atrasada).length;
  return atrasadas ? `<span class="ct-dot">${atrasadas}</span>` : '';
}

function _ctStatusLine(st, dias) {
  if (!st) return '';
  if (st.geral) {
    return `<div class="ct-alert ct-alert-late">📣 <b>O escritório pediu uma contagem geral em ${_fmtData(st.geral.data)}.</b> Conte <b>tudo</b> o que a loja tem de cada item — o estoque inteiro, não só o que chegou — e preencha <b>todos</b> os campos (0 só se não tiver nenhuma mesmo).</div>`;
  }
  if (st.atrasada) {
    const txt = !st.ultimaData
      ? `Nenhuma contagem registrada ainda — faça a primeira.`
      : `Vencida há ${st.diasAtraso} dia${st.diasAtraso === 1 ? '' : 's'} (última em ${_fmtData(st.ultimaData)}).`;
    return `<div class="ct-alert ct-alert-late">⏰ <b>Contagem atrasada.</b> ${txt}</div>`;
  }
  return `<div class="ct-alert ct-alert-ok">✓ Última contagem em <b>${_fmtData(st.ultimaData)}</b>${st.ultimaPor ? ` por ${_escHtml(st.ultimaPor)}` : ''}. Próxima em <b>${_fmtData(st.proxima)}</b> (a cada ${dias} dias).</div>`;
}

// ── Vínculo: passagens pela empresa ───────────────────────────────────────
// Mesma regra do servidor: quem saiu e voltou tem o período atual no cadastro
// e os anteriores em e.passagens; estar na empresa é estar em qualquer um.
function _periodosDoVinculo(e, admOverride) {
  const atual = { admissao: (admOverride !== undefined ? admOverride : e.admissao) || '', desligamento: e.desligamento || '' };
  return [...(Array.isArray(e.passagens) ? e.passagens : []), atual];
}
function _vinculoNoDia(e, ds, admOverride) {
  return _periodosDoVinculo(e, admOverride).some(p =>
    (!p.admissao || p.admissao <= ds) && (!p.desligamento || p.desligamento >= ds));
}
function _vinculoNoPeriodo(e, ini, fim) {
  return _periodosDoVinculo(e).some(p =>
    (!p.admissao || p.admissao <= fim) && (!p.desligamento || p.desligamento >= ini));
}
function _saiuAntesDe(e, ds) {
  return _periodosDoVinculo(e).every(p => p.desligamento && p.desligamento < ds);
}
// Histórico de lojas (mesma regra do servidor): e.historicoLojas = [{board, ate}].
// e.boardAtual existe quando o cadastro veio com a loja do mês no lugar de board.
function _addDiaStr(ds, n) {
  const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
function _trechosDeLoja(e) {
  const hist = (Array.isArray(e.historicoLojas) ? e.historicoLojas : [])
    .filter(h => h && h.board && h.ate).slice().sort((a, b) => a.ate.localeCompare(b.ate));
  const out = []; let ini = '';
  for (const h of hist) { out.push({ board: h.board, ini, fim: h.ate }); ini = _addDiaStr(h.ate, 1); }
  out.push({ board: e.boardAtual || e.board, ini, fim: '' });
  return out;
}
function _lojaNoDia(e, ds) {
  return (_trechosDeLoja(e).find(t => (!t.ini || t.ini <= ds) && (!t.fim || t.fim >= ds)) || {}).board || e.board;
}
function _naLojaNoDia(e, board, ds, admOverride) {
  return _lojaNoDia(e, ds) === board && _vinculoNoDia(e, ds, admOverride);
}
function _naLojaNoPeriodo(e, board, ini, fim) {
  return _trechosDeLoja(e).some(t => {
    if (t.board !== board) return false;
    const a = !t.ini || (ini && t.ini < ini) ? ini : t.ini;
    const b = !t.fim || (fim && t.fim > fim) ? fim : t.fim;
    if (a && b && a > b) return false;
    return _vinculoNoPeriodo(e, a || '0000-01-01', b || '9999-12-31');
  });
}
// Cadastro com a loja do mês (onde passou mais dias), igual ao servidor.
function _comLojaDoMes(e, mk) {
  if (!Array.isArray(e.historicoLojas) || !e.historicoLojas.length || e.boardAtual) return e;
  const [y, m] = mk.split('-').map(Number);
  const dias = {};
  for (let d = 1; d <= new Date(y, m, 0).getDate(); d++) {
    const ds = `${mk}-${String(d).padStart(2, '0')}`;
    if (!_vinculoNoDia(e, ds)) continue;
    const b = _lojaNoDia(e, ds); dias[b] = (dias[b] || 0) + 1;
  }
  let best = e.board, max = 0;
  for (const [b, q] of Object.entries(dias)) if (q >= max) { best = b; max = q; }
  return best === e.board ? e : { ...e, board: best, boardAtual: e.board };
}

function _renderContagemLojaView(body) {
  const board = S.user.board;
  const itens = _embalItens(board);
  const dias  = S.embalagens?.diasContagem || 15;

  if (!itens.length) {
    body.innerHTML = '<div class="req-empty">Nenhuma embalagem configurada para esta loja.</div>';
    return;
  }

  function linhas() {
    return itens.map(it => `
      <tr data-key="${it.key}">
        <td class="ct-nome">${_escHtml(it.nome)}${it.cod ? `<span class="ct-cod">${_escHtml(it.cod)}</span>` : ''}</td>
        <td class="ct-num">${it.min || '—'}</td>
        <td class="ct-num ct-alvo-col">${_embalAlvo(it) || '—'}</td>
        <td class="ct-num ct-mod">${it.modulo > 1 ? it.modulo : '—'}</td>
        <td><input type="number" class="ct-input ct-cont" data-key="${it.key}" min="0" max="99999" placeholder="0"></td>
        <td class="ct-num ct-falta" data-key="${it.key}">—</td>
        <td class="ct-num ct-pedir" data-key="${it.key}">—</td>
      </tr>`).join('');
  }

  body.innerHTML = `<div class="req-form-wrap">
    <div class="req-form-top">
      <h3 class="req-form-title">Contagem de Embalagens — ${BOARDS[board]?.label || board}</h3>
    </div>
    ${_ctStatusLine(_embalStatus(board), dias)}
    <p class="ct-help">Conte o que tem <b>em peças</b> e lance abaixo. O <b>piso</b> é o número fixo da loja — abaixo dele você é avisado. O <b>alvo</b> é o consumo previsto dos próximos ${S.embalagens?.horizonteMeses ?? 3} meses mais o piso, já contando a época do ano: por isso ele sobe em novembro, para dezembro não pegar ninguém sem sacola. O pedido é sugerido em <b>módulos</b> (caixa fechada), arredondando pra cima.</p>
    <div class="ct-table-wrap">
      <table class="ct-table">
        <thead><tr>
          <th>Item</th><th>Piso</th><th>Alvo</th><th>Pç/Módulo</th><th>Tenho (pç)</th><th>Falta</th><th>Pedir</th>
        </tr></thead>
        <tbody>${linhas()}</tbody>
      </table>
    </div>
    <div class="ct-total" id="ctResumo">Preencha a contagem para ver a sugestão.</div>
    <div class="req-form-actions">
      <button class="req-submit-btn" id="ctSalvarBtn">Salvar contagem e gerar sugestão</button>
    </div>
  </div>`;

  const byKey = Object.fromEntries(itens.map(i => [i.key, i]));

  function recalc() {
    let totalItens = 0;
    body.querySelectorAll('.ct-cont').forEach(inp => {
      const it = byKey[inp.dataset.key];
      const preenchido = inp.value !== '';
      const s = _embalSugestao(it, inp.value);
      const tdF = body.querySelector(`.ct-falta[data-key="${it.key}"]`);
      const tdP = body.querySelector(`.ct-pedir[data-key="${it.key}"]`);
      const tr  = inp.closest('tr');
      if (!preenchido || !s.alvo) {
        tdF.textContent = '—'; tdP.textContent = '—';
        tdF.classList.remove('ct-neg'); tdP.classList.remove('ct-pos');
        tr?.classList.remove('ct-row-piso');
        return;
      }
      // linha vermelha = abaixo do piso; falta laranja = só precisa repor p/ o alvo
      tr?.classList.toggle('ct-row-piso', s.abaixoDoPiso);
      tdF.textContent = s.falta > 0 ? `${s.falta} pç` : 'ok';
      tdF.classList.toggle('ct-neg', s.falta > 0);
      tdP.textContent = s.modulos > 0
        ? (it.modulo > 1 ? `${s.modulos} mód (${s.pecas} pç)` : `${s.pecas} pç`)
        : '—';
      tdP.classList.toggle('ct-pos', s.modulos > 0);
      if (s.modulos > 0) totalItens++;
    });
    const resumo = body.querySelector('#ctResumo');
    resumo.textContent = totalItens
      ? `${totalItens} ${totalItens === 1 ? 'item precisa repor' : 'itens precisam repor'} — entram sozinhos no pedido da rede.`
      : 'Nada a repor até aqui.';
  }

  body.querySelectorAll('.ct-cont').forEach(inp => inp.addEventListener('input', recalc));

  body.querySelector('#ctSalvarBtn').addEventListener('click', salvar);

  async function salvar() {
    const contagem = {};
    let algum = false;
    body.querySelectorAll('.ct-cont').forEach(inp => {
      if (inp.value !== '') algum = true;
      contagem[inp.dataset.key] = Math.max(0, parseInt(inp.value) || 0);
    });
    if (!algum) { toast('Lance ao menos um item da contagem', true); return; }
    const btn = body.querySelector('#ctSalvarBtn');
    btn.disabled = true;
    try {
      const r = await apiFetch('POST', '/api/embalagens/contagem', { contagem });
      if (!S.embalagens.status) S.embalagens.status = {};
      S.embalagens.status[board] = r.status;
      // o banner do painel sai (ou entra) na hora, sem esperar o próximo login
      if (!S.embalagens.piso) S.embalagens.piso = {};
      S.embalagens.piso[board] = {
        data: r.contagem?.data,
        itens: (r.sugestao || []).filter(x => x.abaixoDoPiso)
          .map(x => ({ key: x.key, nome: x.nome, contado: x.contado, min: x.min, falta: x.falta })),
      };
      _updateLojaAcaoBadge();
      renderDashboard();
      // A contagem basta: o pedido da rede sai dela (aba O que pedir do admin).
      // Até 01/12/2026 havia um passo 2 que criava uma requisição de embalagem
      // com a sugestão — duplicava a contagem e o admin apagava uma a uma.
      toast('Contagem salva ✓');
      _renderContagemLojaView(body);
    } catch (e) { toast('Erro: ' + e.message, true); btn.disabled = false; }
  }
}

// Quanto cada loja tem HOJE de cada embalagem: o que ela contou mais o que foi
// entregue depois. A tabela do pedido responde "o que comprar"; esta responde
// "quanto tem", que é outra pergunta — e some item nenhum, mesmo em dia.
//
// Semáforo: abaixo do piso é alarme (a loja pode ficar sem antes da próxima
// entrega); entre o piso e o alvo é normal e vira pedido; acima do alvo é
// sobra que pode abastecer outra loja.
function _estoqueCelula(p) {
  if (!p || p.estoque == null) return '<td class="ct-num ct-est-vazio">—</td>';
  const cls = p.min > 0 && p.estoque < p.min ? ' ct-est-baixo'
            : p.falta > 0                    ? ' ct-est-medio'
            : ' ct-est-ok';
  const det = [`piso ${p.min}`, p.alvo ? `alvo ${p.alvo}` : null,
               p.entregue ? `${p.contado} contados + ${p.entregue} entregues` : null]
              .filter(Boolean).join(' · ');
  return `<td class="ct-num ct-est-cel${cls}" title="${_escHtml(det)}">${p.estoque}`
       + `${p.entregue ? `<span class="ct-sobra">+${p.entregue}</span>` : ''}</td>`;
}

function _estoqueGrupoHtml(g) {
  const linhas = g.todos || [];
  if (!linhas.length) return '';
  const lojas = g.boards;
  const multi = lojas.length > 1;
  return `<div class="ct-ped-grupo">
    <div class="ct-ped-hdr">${_escHtml(g.label)}</div>
    <div class="ct-table-wrap">
      <table class="ct-table ct-est-table">
        <thead>
          <tr><th>Item</th>
            ${lojas.map(b => `<th class="ct-th-loja">
              <span class="dash-store-dot" style="background:${BOARDS[b]?.color || 'var(--muted)'}"></span>${_escHtml(BOARDS[b]?.label || b)}</th>`).join('')}
            ${multi ? '<th>Total</th>' : ''}<th title="Alvo: quanto precisa ter para cobrir a cobertura + piso">Precisa ter</th></tr>
          <tr><th class="ct-th-sub">contado em</th>
            ${lojas.map(b => `<th class="ct-th-sub">${_contagemStatusHtml(b, g.contagens?.[b])}</th>`).join('')}
            ${multi ? '<th class="ct-th-sub"></th>' : ''}<th class="ct-th-sub"></th></tr>
        </thead>
        <tbody>
          ${linhas.map(l => {
            const rede = lojas.reduce((s, b) => s + (l.porLoja[b]?.estoque || 0), 0);
            const alvo = g.centro?.[l.key]?.alvo;
            return `<tr>
              <td class="ct-nome">${_escHtml(l.nome)}</td>
              ${lojas.map(b => _estoqueCelula(l.porLoja[b])).join('')}
              ${multi ? `<td class="ct-num ct-est-rede">${rede || '—'}</td>` : ''}
              <td class="ct-num ct-est-alvo">${alvo > 0 ? alvo : '—'}</td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
    </div>
  </div>`;
}

// "contado em" de cada loja, já com o atraso da quinzenal: a tabela de estoque
// responde as duas perguntas (quanto tem e quando contou) num lugar só.
function _contagemStatusHtml(board, data) {
  const st = _embalStatus(board);
  if (!data) return '<span class="ct-cont-late">nunca contou</span>';
  if (st?.geral) return `<span class="ct-cont-late" title="Contagem geral pedida em ${_fmtData(st.geral.data)}">${_fmtData(data)} · falta a geral</span>`;
  if (st?.atrasada) return `<span class="ct-cont-late" title="Contagem quinzenal vencida em ${_fmtData(st.proxima)}">${_fmtData(data)} · atrasada ${st.diasAtraso}d</span>`;
  return `<span title="Próxima contagem em ${_fmtData(st?.proxima)}">${_fmtData(data)}</span>`;
}

function _renderEstoqueRede() {
  const el = document.getElementById('ctEstoqueBody');
  if (!el) return;
  const html = (_pedidoData?.grupos || []).map(_estoqueGrupoHtml).join('');
  el.classList.remove('ct-total');
  el.innerHTML = html
    ? html + `<div class="ct-est-legenda">
        <span class="ct-est-tag ct-est-baixo">abaixo do piso</span> pode faltar antes da próxima entrega
        <span class="ct-est-tag ct-est-medio">abaixo do alvo</span> entra no pedido
        <span class="ct-est-tag ct-est-ok">em dia</span> cobre o horizonte
      </div>`
    : '<div class="ct-ped-vazio">Nenhuma contagem registrada ainda.</div>';
}

// Formulário de entrega. O rateio que o próprio pedido calculou já vem
// preenchido — é o que se espera que chegue em cada loja —, mas quem manda é
// o que desceu do caminhão: o número digitado aqui é o que vira consumo
// medido na contagem seguinte.
function _entregaFormHtml(g) {
  if (_entregaGrupo !== g.key) return '';
  const hoje = _hojeBRT();
  const sug = {};
  for (const it of (g.itens || [])) sug[it.key] = it.entrega || {};
  const cat = g.todos?.length ? g.todos : (g.itens || []);
  return `<div class="ct-entrega-form">
    <div class="ct-ent-hdr">📥 O que chegou de verdade — em peças, por loja</div>
    <div class="ct-ent-linha1">
      <label class="ct-ent-lbl">Data da entrega
        <input type="date" class="ct-ent-data" value="${hoje}" max="${hoje}">
      </label>
      <label class="ct-ent-lbl ct-ent-obs-wrap">Observação
        <input type="text" class="ct-ent-obs" maxlength="300" placeholder="Ex: 2ª parcela do pedido de setembro, NF 1234">
      </label>
    </div>
    <div class="ct-table-wrap">
      <table class="ct-table">
        <thead><tr><th>Item</th>${g.boards.map(b => `<th class="ct-th-loja">
          <span class="dash-store-dot" style="background:${BOARDS[b]?.color || 'var(--muted)'}"></span>${_escHtml(BOARDS[b]?.label || b)}</th>`).join('')}</tr></thead>
        <tbody>
          ${cat.map(it => `<tr>
            <td class="ct-nome">${_escHtml(it.nome)}${it.cod ? `<span class="ct-cod">${_escHtml(it.cod)}</span>` : ''}</td>
            ${g.boards.map(b => `<td class="ct-num"><input type="number" class="ct-input ct-ent-qtd" data-board="${b}" data-key="${it.key}" min="0" max="999999" value="${sug[it.key]?.[b] || 0}"></td>`).join('')}
          </tr>`).join('')}
        </tbody>
        <tfoot><tr><td class="ct-nome">Total por loja</td>
          ${g.boards.map(b => `<td class="ct-num ct-ent-total" data-board="${b}">—</td>`).join('')}
        </tr></tfoot>
      </table>
    </div>
    <div class="ct-ent-acoes">
      <button class="req-action-btn ct-entrega-salvar">Confirmar entrega</button>
      <button class="req-link-btn ct-entrega-cancel">Cancelar</button>
    </div>
  </div>`;
}

// Chegadas já lançadas. Cada linha é um lote — uma entrega só, rateada entre
// as lojas do grupo — e o ✕ desfaz a chegada inteira. Fica recolhido: é
// histórico, e a tela do pedido já tem muita coisa.
function _entregaListaHtml(g) {
  if (!g.entregas?.length) return '';
  const nomes = Object.fromEntries((g.todos || []).map(i => [i.key, i.nome]));
  return `<details class="ct-ent-lista" open>
    <summary class="ct-ent-lista-hdr">Entregas lançadas (${g.entregas.length})</summary>
    ${g.entregas.map(e => `<div class="ct-ent-lote">
      <span class="ct-ent-data-tag">${(e.data || '').split('-').reverse().join('/')}</span>
      <div class="ct-ent-lote-corpo">
        ${Object.entries(e.porLoja || {}).map(([b, itens]) => `<span class="ct-banner-chip" title="${_escHtml(Object.entries(itens).map(([k, q]) => `${nomes[k] || k}: ${q}`).join(' · '))}">
          <span class="dash-store-dot" style="background:${BOARDS[b]?.color || 'var(--muted)'}"></span>${_escHtml(BOARDS[b]?.label || b)}
          <b>${Object.values(itens).reduce((s, q) => s + (Number(q) || 0), 0)}</b><span class="ct-chip-min">pç</span></span>`).join('')}
        ${e.obs ? `<span class="ct-ent-obs-txt">"${_escHtml(e.obs)}"</span>` : ''}
      </div>
      <span class="ct-ent-por">${_escHtml(e.por || '—')}${e.origem === 'loja' ? ' <span class="ct-ent-loja-tag" title="Lançada pela loja na hora da contagem">loja</span>' : ''}</span>
      <button class="ct-ent-del" data-lote="${_escHtml(e.lote)}" title="Desfazer esta entrega">✕</button>
    </div>`).join('')}
  </details>`;
}

// Quando cada item acaba: o estoque de hoje das lojas (contagem menos o gasto
// previsto desde ela), gastando no ritmo previsto de cada dia (dezembro pesa
// ~3× janeiro). Com o que está a caminho do fornecedor e sem ele, e loja a
// loja só com o estoque dela. O "a caminho" é digitado aqui e baixa sozinho
// quando a entrega é lançada.
function _quandoAcabaHtml(g) {
  const itens = Object.entries(g.acaba || {});
  if (!itens.length) return '';
  const hoje = g.hoje || _hojeBRT();
  const dias = ds => Math.round((new Date(`${ds}T12:00:00`) - new Date(`${hoje}T12:00:00`)) / 86400000);
  const fmtN = n => Number(n || 0).toLocaleString('pt-BR');
  const quando = (ds, curto) => {
    if (ds === undefined) return '—';
    if (ds === null) return `<span class="ct-acaba ok">mais de 1 ano</span>`;
    const d = dias(ds);
    if (d <= 0) return `<span class="ct-acaba zero">${curto ? 'acabou' : 'já acabou'}</span>`;
    const cls = d <= 15 ? 'zero' : d <= 45 ? 'perto' : 'ok';
    return `<span class="ct-acaba ${cls}">${_fmtData(ds).slice(0, 5)}${curto ? '' : `<span class="ct-acaba-dias">${d} dias</span>`}</span>`;
  };
  const cam = g.aCaminho || {};
  const lojas = g.boards;
  return `<details class="ct-acaba-box" open>
    <summary class="ct-acaba-hdr">⏳ Quando acaba</summary>
    <div class="ct-table-wrap">
      <table class="ct-table ct-acaba-table">
        <thead><tr>
          <th>Item</th>
          <th class="ct-num" title="Contagem + entregas depois dela − o gasto previsto desde a contagem">Hoje</th>
          <th class="ct-num" title="O que ainda falta o fornecedor entregar de pedido já feito">A caminho</th>
          <th class="ct-num" title="Gasto previsto hoje, somando as lojas">Gasta/dia</th>
          <th class="ct-num" title="Só com o que está nas lojas, juntando o estoque delas">Acaba sem a entrega</th>
          <th class="ct-num" title="Estoque das lojas + o que está a caminho">Acaba com a entrega</th>
          ${lojas.length > 1 ? '<th title="Só com o estoque de cada loja">Por loja</th>' : ''}
        </tr></thead>
        <tbody>
          ${itens.map(([k, a]) => `<tr>
            <td class="ct-nome ct-acaba-item">${_escHtml(a.nome.replace(/^Sacola de Papel /, 'Sacola '))}</td>
            <td class="ct-num">${fmtN(a.estoqueHoje)}</td>
            <td class="ct-num"><input type="number" class="ct-input ct-caminho-qtd" data-key="${k}" min="0" max="999999" value="${a.aCaminho || 0}"></td>
            <td class="ct-num">${fmtN(Math.round(a.porDia))}</td>
            <td class="ct-num">${quando(a.acaba)}</td>
            <td class="ct-num">${a.aCaminho > 0 ? quando(a.acabaComCaminho) : '<span class="ct-acaba-sem">—</span>'}</td>
            ${lojas.length > 1 ? `<td class="ct-acaba-lojas">${lojas.map(b => {
              const l = a.porLoja?.[b];
              return `<span class="ct-acaba-loja" title="${l ? `${fmtN(l.estoqueHoje)} hoje · ${fmtN(Math.round(l.porDia))}/dia` : 'Sem contagem'}"><span class="dash-store-dot" style="background:${BOARDS[b]?.color || 'var(--muted)'}"></span>${_escHtml(BOARDS[b]?.label || b)} ${l ? quando(l.acaba, true) : '—'}</span>`;
            }).join('')}</td>` : ''}
          </tr>`).join('')}
        </tbody>
      </table>
    </div>
    <div class="ct-caminho-acoes">
      <button class="req-action-btn ct-caminho-salvar" data-grupo="${g.key}">Salvar a caminho</button>
      <span class="ct-acaba-nota">${cam.em ? `A caminho atualizado em ${_fmtData(String(cam.em).slice(0, 10))}${cam.por ? ` por ${_escHtml(cam.por)}` : ''}. ` : ''}O que está a caminho sai do pedido sugerido e baixa sozinho quando a entrega é lançada. A data junta o estoque das lojas, como se desse para remanejar; a coluna de cada loja usa só o estoque dela. Previsão pelo ritmo dos últimos 120 dias com o peso de cada mês.</span>
    </div>
  </details>`;
}

// Estado da tela do pedido. O cache existe só para abrir e fechar o
// formulário de entrega sem refazer a chamada; quem entra na tela recarrega.
let _pedidoData    = null;
let _entregaGrupo  = null;   // key do grupo com o formulário de entrega aberto

// Soma a falta da última contagem de cada loja do grupo e fecha o módulo no
// total do grupo — não loja a loja, senão o arredondamento pra cima repete.
async function _renderPedidoConsolidado(el, usarCache) {
  if (!el) return;
  if (!usarCache || !_pedidoData) {
    try { _pedidoData = await apiFetch('GET', '/api/embalagens/pedido'); }
    catch (e) { el.textContent = 'Erro ao montar o pedido: ' + e.message; return; }
    _entregaGrupo = null;
  }
  const data = _pedidoData;
  const recarregar = () => _renderPedidoConsolidado(el, true);

  const loja = b => `<span class="dash-store-dot" style="background:${BOARDS[b]?.color || 'var(--muted)'}"></span>${_escHtml(BOARDS[b]?.label || b)}`;
  const fmtN = n => Number(n || 0).toLocaleString('pt-BR');

  // Aba "O que pedir": só a compra. Quanto cada loja tem fica na aba Estoque;
  // aqui cada loja mostra só quanto falta para ela chegar no alvo.
  const html = (data.grupos || []).map(g => {
    const aviso = g.semContagem.length
      ? `<span class="ct-ped-warn">⚠ sem contagem: ${g.semContagem.map(b => _escHtml(BOARDS[b]?.label || b)).join(', ')} — o pedido fica incompleto</span>` : '';
    const cabeca = `<div class="ct-ped-hdr">${_escHtml(g.label)} ${aviso}</div>${_quandoAcabaHtml(g)}`;
    const aPedir = (g.itens || []).filter(i => i.pecas > 0);
    if (!aPedir.length) {
      const coberto = (g.todos || []).some(i => i.aCaminho > 0 && i.pecasBruta > 0);
      return `<div class="ct-ped-grupo">${cabeca}
        <div class="ct-ped-vazio">✓ Nada a pedir agora${coberto ? ' — o que está a caminho cobre o alvo' : g.semContagem.length ? '' : ' — todas as lojas estão acima do alvo'}.</div></div>`;
    }
    const lojas = g.boards;
    const temCod = aPedir.some(i => i.cod);
    return `<div class="ct-ped-grupo">
      ${cabeca}
      <div class="ct-table-wrap">
        <table class="ct-table ct-ped-table">
          <thead>
            <tr>
              <th>Item</th>${temCod ? '<th>Cód.</th>' : ''}
              <th class="ct-th-pedir">Pedir ao fornecedor</th>
              ${lojas.map(b => `<th class="ct-th-loja ct-th-falta" title="Quanto falta para a loja chegar no alvo">${loja(b)}</th>`).join('')}
            </tr>
            <tr><th class="ct-th-sub"></th>${temCod ? '<th class="ct-th-sub"></th>' : ''}<th class="ct-th-sub"></th>
              <th class="ct-th-sub" colspan="${lojas.length}">quanto falta em cada loja</th></tr>
          </thead>
          <tbody>
            ${aPedir.map(it => `<tr>
              <td class="ct-nome">${_escHtml(it.nome)}</td>
              ${temCod ? `<td class="ct-num ct-cod-cell">${it.cod ? _escHtml(it.cod) : '—'}</td>` : ''}
              <td class="ct-num ct-pedir-cel">${it.modulo > 1
                ? `<b>${fmtN(it.modulos)} módulos</b><span class="ct-pedir-det">${fmtN(it.pedido)} peças</span>`
                : `<b>${fmtN(it.pecas)} peças</b>`}${it.aCaminho > 0 ? `<span class="ct-pedir-det">já descontou ${fmtN(Math.min(it.aCaminho, it.pecasBruta))} a caminho</span>` : ''}</td>
              ${lojas.map(b => {
                const l = it.porLoja[b];
                if (!l || l.estoque == null) return '<td class="ct-num ct-est-vazio" title="Sem contagem">—</td>';
                return l.falta > 0
                  ? `<td class="ct-num" title="Tem ${l.estoque}${l.alvo ? ` · alvo ${l.alvo}` : ''}">${fmtN(l.falta)}</td>`
                  : `<td class="ct-num"><span class="ct-em-dia">ok</span></td>`;
              }).join('')}
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
      ${g.transferencias.length ? `
        <div class="ct-transf">
          <div class="ct-transf-hdr">↔ Antes de comprar — dá para remanejar entre lojas</div>
          ${g.transferencias.map(t => `<div class="ct-transf-linha">
            <span class="ct-transf-qtd">${t.qtd} pç</span>
            <span class="ct-transf-item">${_escHtml(t.nome)}</span>
            <span class="ct-transf-rota">${loja(t.de)}<span class="ct-transf-seta">→</span>${loja(t.para)}</span>
          </div>`).join('')}
        </div>` : ''}
    </div>`;
  }).join('');

  el.classList.remove('ct-total');
  el.innerHTML = html || '<div class="ct-ped-vazio">Nenhuma contagem registrada ainda.</div>';
  if (html) el.insertAdjacentHTML('beforeend', `<div class="ct-est-legenda ct-ped-legenda">
    O pedido já fecha em módulos inteiros (arredondado para cima no total do grupo, não loja a loja). Passe o mouse num número para ver quanto a loja tem e o alvo dela.</div>`);

  el.querySelectorAll('.ct-caminho-salvar').forEach(btn => btn.addEventListener('click', async () => {
    const box = btn.closest('.ct-acaba-box');
    const itens = {};
    box.querySelectorAll('.ct-caminho-qtd').forEach(i => { itens[i.dataset.key] = parseInt(i.value) || 0; });
    btn.disabled = true;
    try {
      _pedidoData = { ...(_pedidoData || {}), ...(await apiFetch('PUT', '/api/embalagens/a-caminho', { grupo: btn.dataset.grupo, itens })) };
      recarregar();
    } catch (e) { alert('Não salvou: ' + e.message); btn.disabled = false; }
  }));

  // Aba Entregas: o botão e o histórico por grupo. A entrega não depende de
  // haver pedido em aberto — o pedido é anual e chega parcelado meses depois.
  const ent = document.getElementById('ctEntregasBody') || el;
  ent.classList.remove('ct-total');
  ent.innerHTML = (data.grupos || []).map(g => `<div class="ct-ped-grupo">
      <div class="ct-ped-hdr">${_escHtml(g.label)}
        <button class="ct-entrega-btn" data-grupo="${g.key}">📥 Registrar entrega</button>
      </div>
      ${_entregaFormHtml(g)}
      ${_entregaListaHtml(g) || (_entregaGrupo === g.key ? '' : '<div class="ct-ped-vazio">Nenhuma entrega lançada.</div>')}
    </div>`).join('') || '<div class="ct-ped-vazio">Nenhuma contagem registrada ainda.</div>';

  // Mesma resposta serve às duas tabelas — não vale uma segunda chamada.
  _renderEstoqueRede();

  ent.querySelectorAll('.ct-entrega-btn').forEach(btn => btn.addEventListener('click', () => {
    _entregaGrupo = _entregaGrupo === btn.dataset.grupo ? null : btn.dataset.grupo;
    recarregar();
  }));
  ent.querySelectorAll('.ct-entrega-cancel').forEach(btn => btn.addEventListener('click', () => {
    _entregaGrupo = null; recarregar();
  }));

  // Total por loja acompanha a digitação: é assim que se confere a nota do
  // fornecedor sem somar na mão.
  const somaColunas = (form) => {
    form.querySelectorAll('.ct-ent-total').forEach(td => {
      let t = 0;
      form.querySelectorAll(`.ct-ent-qtd[data-board="${td.dataset.board}"]`).forEach(i => { t += parseInt(i.value) || 0; });
      td.textContent = t || '—';
    });
  };
  ent.querySelectorAll('.ct-entrega-form').forEach(form => {
    somaColunas(form);
    form.querySelectorAll('.ct-ent-qtd').forEach(i => i.addEventListener('input', () => somaColunas(form)));
  });

  ent.querySelectorAll('.ct-entrega-salvar').forEach(btn => btn.addEventListener('click', async () => {
    const form = btn.closest('.ct-entrega-form');
    const dataEnt = form.querySelector('.ct-ent-data')?.value;
    if (!dataEnt) { toast('Informe a data da entrega', true); return; }
    const porLoja = {};
    form.querySelectorAll('.ct-ent-qtd').forEach(i => {
      const q = parseInt(i.value) || 0;
      if (q <= 0) return;
      (porLoja[i.dataset.board] = porLoja[i.dataset.board] || {})[i.dataset.key] = q;
    });
    if (!Object.keys(porLoja).length) { toast('Informe o que chegou em ao menos uma loja', true); return; }
    btn.disabled = true;
    try {
      const r = await apiFetch('POST', '/api/embalagens/entrega', {
        data: dataEnt, porLoja, obs: form.querySelector('.ct-ent-obs')?.value || '',
      });
      _pedidoData = { grupos: r.grupos };
      _entregaGrupo = null;
      toast('Entrega lançada ✓');
      if (r.aviso) alert(r.aviso);
      recarregar();
    } catch (e) { toast('Erro: ' + e.message, true); btn.disabled = false; }
  }));

  ent.querySelectorAll('.ct-ent-del').forEach(btn => btn.addEventListener('click', async () => {
    if (!confirm('Desfazer esta entrega? O consumo medido volta a não contar com ela.')) return;
    btn.disabled = true;
    try {
      const r = await apiFetch('DELETE', `/api/embalagens/entrega/${encodeURIComponent(btn.dataset.lote)}`);
      _pedidoData = { grupos: r.grupos };
      recarregar();
    } catch (e) { toast('Erro: ' + e.message, true); btn.disabled = false; }
  }));

  // Sem item a pedir o export sai vazio — melhor desabilitar do que baixar em branco
  const temPedido = (data.grupos || []).some(g => g.itens.some(i => i.pecas > 0));
  const btn = document.getElementById('ctExportBtn');
  if (btn) {
    btn.classList.toggle('ct-export-off', !temPedido);
    btn.title = temPedido
      ? 'Uma aba por grupo de compra, com a distribuição por loja'
      : 'Nada a pedir ainda — faça as contagens primeiro';
    if (!temPedido) btn.removeAttribute('href');
    else btn.setAttribute('href', '/api/embalagens/pedido/export');
  }
}

// Célula "Consumo p/ venda" da tela de mínimos. Mesma lógica do piso: input em
// branco = automático (medido ou padrão), digitado = travado. Ao lado, de onde
// veio o número em uso — e o ✕ que descarta a medição quando ela existe.
function _fatorCelulaHtml(it) {
  const pct = v => `${Math.round((Number(v) || 0) * 100)}%`;
  const dec = v => (+Number(v || 0).toFixed(3)).toString();
  const emUso = it.mix ? pct(it.share) : dec(it.porTicket);
  const travado = it.origem === 'admin';
  const valor = !travado ? '' : (it.mix ? Math.round((it.share || 0) * 100) : dec(it.cadastrado ?? it.porTicket));
  const input = it.mix
    ? `<input type="number" class="ct-input ct-cfg-share ct-cfg-pct" data-key="${it.key}" min="0" max="100" step="1" value="${valor}" placeholder="${emUso}">`
    : `<input type="number" class="ct-input ct-cfg-share" data-key="${it.key}" min="0" max="99" step="0.005" value="${valor}" placeholder="${emUso}">`;
  let tag;
  if (travado) {
    tag = `<span class="ct-auto ct-orig-admin" title="Número digitado. Apague para voltar ao automático.">travado</span>`;
  } else if (it.origem === 'medido') {
    tag = `<span class="ct-auto ct-orig-medido" title="Medido nas contagens da loja${it.medidoEm ? ` (última em ${_fmtData(it.medidoEm)})` : ''}, suavizado com o valor anterior.">medido${it.medidoEm ? ` ${_fmtData(it.medidoEm).slice(0, 5)}` : ''}</span>`;
  } else {
    tag = `<span class="ct-auto ct-orig-padrao" title="Padrão do catálogo. Some assim que duas contagens seguidas medirem o consumo real.">padrão</span>`;
  }
  // Medição existe mas está por baixo de um número travado: mostra e deixa descartar
  const medHint = travado && it.medido
    ? `<span class="ct-med-hint" title="Medido nas contagens${it.medido.data ? ` em ${_fmtData(it.medido.data)}` : ''}">medido ${it.mix ? pct(it.medido.valor) : dec(it.medido.valor)}</span>` : '';
  const del = it.medido
    ? `<button type="button" class="ct-med-del" data-key="${it.key}" title="Descartar a medição das contagens">✕</button>` : '';
  return `<div class="ct-fator-wrap">${input}<span class="ct-fator-un">${it.mix ? '%' : '/venda'}</span>${tag}${medHint}${del}</div>`;
}

// Linha-resumo da sacola de papel: a divisão em uso e de onde ela veio. É a
// regra que segura o pedido — os três somam 100% por construção.
function _mixResumoHtml(itens) {
  const sac = itens.filter(i => i.mix);
  if (!sac.length) return '';
  const nomeOrig = o => o === 'admin' ? 'digitada' : o === 'medido' ? 'medida nas contagens' : 'padrão do catálogo';
  const medEm = sac.find(i => i.medidoEm)?.medidoEm;
  const origens = [...new Set(sac.map(i => i.origem))];
  // Uma origem só: "divisão medida (14/09)". Mista: "P digitado · resto medido"
  const origem = origens.length === 1
    ? `divisão ${nomeOrig(origens[0])}${origens[0] === 'medido' && medEm ? ` (${_fmtData(medEm)})` : ''}`
    : `${sac.filter(i => i.origem === 'admin').map(i => i.nome.replace('Sacola de Papel ', '')).join('/')} digitado · resto ${sac.find(i => i.origem !== 'admin').origem === 'medido' ? `medido${medEm ? ` (${_fmtData(medEm)})` : ''}` : 'padrão'}`;
  const spv = sac[0].spv || { valor: sac[0].sacolasPorVenda || 1, origem: 'padrao' };
  const fmtN = v => Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const spvTag = spv.origem === 'admin'
    ? '<span class="ct-auto ct-orig-admin" title="Número digitado. Apague para voltar ao automático.">travado</span>'
    : spv.origem === 'medido'
      ? `<span class="ct-auto ct-orig-medido" title="Medido nas contagens${spv.medido?.data ? ` (última em ${_fmtData(spv.medido.data)})` : ''}, suavizado.">medido${spv.medido?.data ? ` ${_fmtData(spv.medido.data).slice(0, 5)}` : ''}</span>`
      : '<span class="ct-auto ct-orig-padrao" title="Padrão: 1 sacola por venda na média. Some quando duas contagens seguidas medirem o total real.">padrão</span>';
  const medHint = spv.origem === 'admin' && spv.medido
    ? `<span class="ct-med-hint" title="Medido nas contagens${spv.medido.data ? ` em ${_fmtData(spv.medido.data)}` : ''}">medido ${fmtN(spv.medido.valor)}</span>` : '';
  const suspeito = spv.suspeito
    ? `<span class="ct-spv-susp" title="A contagem de ${_fmtData(spv.suspeito.data)} deu ${fmtN(spv.suspeito.valor)} sacola por venda — fora da faixa de 0,8 a 2,0, então foi ignorada. Provável contagem ou entrega não lançada.">⚠ contagem de ${_fmtData(spv.suspeito.data).slice(0, 5)} deu ${fmtN(spv.suspeito.valor)}/venda — ignorada</span>` : '';
  return `<div class="ct-mix-resumo">
    <span class="ct-mix-lbl">🛍 Sacola de papel — cada venda leva, na média,</span>
    <span class="ct-spv-wrap">
      <input type="number" class="ct-input ct-cfg-spv" min="0.1" max="5" step="0.05" value="${spv.origem === 'admin' ? spv.valor : ''}" placeholder="${fmtN(spv.valor)}">
      <span class="ct-fator-un">sacola${spv.valor === 1 ? '' : 's'}</span>${spvTag}${medHint}
    </span>
    <span class="ct-mix-lbl">dividida em</span>
    ${sac.map(i => `<span class="ct-mix-item"><b>${Math.round((i.share || 0) * 100)}%</b> ${_escHtml(i.nome.replace('Sacola de Papel ', ''))}</span>`).join('<span class="ct-mix-sep">·</span>')}
    <span class="ct-mix-orig">${origem}</span>
    ${suspeito}
  </div>`;
}

// Curva do ano da loja: é ela que faz o pedido do fim do ano ser grande sozinho.
// Base 100 em janeiro, do jeito que o usuário raciocina sobre sazonalidade.
function _projecaoHtml(board) {
  const p = (S.embalagens?.projecao || {})[board];
  if (!p) return '<div class="ct-ped-vazio">Sem histórico de vendas suficiente para projetar esta loja.</div>';
  const M = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
  const max = Math.max(...p.meses);
  return `<div class="ct-proj">
    <div class="ct-proj-bars">
      ${p.meses.map((v, i) => `<div class="ct-proj-col${i === p.pico ? ' ct-proj-pico' : ''}" title="${M[i]}: ${v} sacolas · índice ${p.base100[i]}">
        <span class="ct-proj-v">${v}</span>
        <span class="ct-proj-bar" style="height:${Math.max(3, v / max * 100)}%"></span>
        <span class="ct-proj-m">${M[i]}</span>
      </div>`).join('')}
    </div>
    <div class="ct-proj-nota">${p.total.toLocaleString('pt-BR')} sacolas no ano · pico em <b>${M[p.pico]}</b>, ${p.base100[p.pico]} contra 100 de janeiro</div>
  </div>`;
}

// Data + N meses, no fuso da loja. É até onde a cobertura vai.
function _addMeses(ds, n) {
  const d = new Date(`${ds}T12:00:00`);
  d.setMonth(d.getMonth() + Math.floor(n));
  const resto = n - Math.floor(n);
  if (resto > 0) d.setDate(d.getDate() + Math.round(resto * 30));
  return d.toISOString().slice(0, 10);
}

// Sacolas que a rede vai gastar de hoje até o fim de N meses, somando a curva
// mensal projetada de cada loja (S.embalagens.projecao). Anda pelo calendário:
// o mês atual entra pela fração que falta dele, o último pela fração usada.
// É uma conta de tela, para a simulação; o servidor faz a dele por loja.
function _consumoRede(boards, meses) {
  // a curva é em vendas; vira sacolas pelo total de cada loja
  const curvas = boards.map(b => {
    const c = S.embalagens?.projecao?.[b]?.meses;
    const spv = _embalItens(b).find(i => i.mix)?.sacolasPorVenda || 1;
    return c ? c.map(v => v * spv) : null;
  }).filter(Boolean);
  if (!curvas.length || !(meses > 0)) return null;
  const rede = Array(12).fill(0);
  curvas.forEach(c => c.forEach((v, i) => { rede[i] += v; }));
  const DIAS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const ini = new Date(`${_hojeBRT()}T12:00:00`);
  const fim = new Date(`${_addMeses(_hojeBRT(), meses)}T12:00:00`);
  let total = 0;
  const cur = new Date(ini);
  while (cur < fim) {
    const m = cur.getMonth();
    const fimMes = new Date(cur.getFullYear(), m + 1, 1, 12);
    const ate = fimMes < fim ? fimMes : fim;
    const dias = Math.round((ate - cur) / 86400000);
    total += rede[m] * dias / DIAS[m];
    cur.setTime(fimMes.getTime());
  }
  return Math.round(total);
}

// Barra de cobertura/piso. Fica ao lado do pedido porque é o que se mexe para
// simular: cada campo mostra até que data vai e quanto a rede gasta até lá.
function _paramsBarHtml() {
  const h = S.embalagens?.horizonteMeses ?? 3;
  const p = S.embalagens?.pisoMeses ?? 2;
  const surfers = ['delrey', 'minas', 'contagem', 'estacao'];
  const ch = _consumoRede(surfers, h), cp = _consumoRede(surfers, p);
  const fmt = n => n == null ? '' : ` · ${n.toLocaleString('pt-BR')} sacolas na Surfers`;
  return `<div class="ct-params ct-params-top">
    <label class="ct-param">
      <span>Cobertura</span>
      <input type="number" class="ct-input" id="ctLead" min="1" max="24" step="1" value="${h}">
      <span class="ct-param-un">meses</span>
      <span class="ct-param-ate" id="ctLeadAte">até ${_fmtData(_addMeses(_hojeBRT(), h))}${fmt(ch)}</span>
    </label>
    <label class="ct-param">
      <span>Piso</span>
      <input type="number" class="ct-input" id="ctPiso" min="1" max="24" step="1" value="${p}">
      <span class="ct-param-un">meses</span>
      <span class="ct-param-ate" id="ctPisoAte">até ${_fmtData(_addMeses(_hojeBRT(), p))}${fmt(cp)}</span>
    </label>
    <button class="req-action-btn ct-params-aplicar" id="ctParamsAplicar">Aplicar</button>
    <span class="ct-param-nota">Pedido = consumo até o fim da cobertura + piso − estoque atual. Vale para a rede toda; a sazonalidade entra sozinha (dezembro pesa ~3× janeiro).</span>
  </div>`;
}

function _renderContagemAdminView(body) {
  const boards = _embalStoreBoards();
  let sel = boards[0] || '';

  function render() {
    const itens = _embalItens(sel);
    // Quatro perguntas, quatro abas: o que comprar, quanto tem, o que chegou e
    // como a conta é configurada. Antes ficava tudo empilhado numa tela só.
    const abas = [
      ['estoque',  '📦 Estoque e contagens'],
      ['pedido',   '🧾 O que pedir'],
      ['entregas', '📥 Entregas'],
      ['ajustes',  '⚙️ Ajustes'],
    ];
    const vis = a => _embAba === a ? '' : ' hidden';
    body.innerHTML = `<div class="req-admin-wrap">
      <div class="ct-abas">
        ${abas.map(([k, l]) => `<button class="ct-aba${_embAba === k ? ' active' : ''}" data-aba="${k}">${l}</button>`).join('')}
      </div>

      <div class="ct-admin-sec ct-painel" data-painel="estoque"${vis('estoque')}>
        <div class="ct-sec-top">
          <div class="ct-painel-desc">Quanto cada loja tem hoje: o que ela contou mais o que chegou depois. Na linha de cima, quando cada loja contou pela última vez.</div>
          ${_contagemGeralBtnHtml()}
        </div>
        <div class="ct-total" id="ctEstoqueBody">Carregando…</div>
      </div>

      <div class="ct-admin-sec ct-painel" data-painel="pedido"${vis('pedido')}>
        <div class="ct-sec-top">
          <div class="ct-painel-desc">Quanto comprar do fornecedor. As Surfers compram num pedido só; Tommy à parte.</div>
          <a class="ct-export-btn" id="ctExportBtn" href="/api/embalagens/pedido/export">↓ Exportar Excel p/ o fornecedor</a>
        </div>
        <div class="ct-total" id="ctPedidoBody">Carregando…</div>
        <details class="ct-params-det">
          <summary>Mudar cobertura e piso do pedido (hoje: ${S.embalagens?.horizonteMeses ?? 3} + ${S.embalagens?.pisoMeses ?? 2} meses)</summary>
          ${_paramsBarHtml()}
        </details>
      </div>

      <div class="ct-admin-sec ct-painel" data-painel="entregas"${vis('entregas')}>
        <div class="ct-painel-desc">Lance aqui o que chegou do fornecedor em cada loja. É isso que permite medir o consumo real na contagem seguinte.</div>
        <div class="ct-total" id="ctEntregasBody">Carregando…</div>
      </div>

      <div class="ct-ajustes ct-painel" data-painel="ajustes"${vis('ajustes')}>
        <div class="ct-painel-desc">Piso, divisão P/M/G, módulo e projeção do ano — loja a loja.</div>
        <div class="req-board-chips">
          ${boards.map(b => `<button class="req-board-chip${sel === b ? ' active' : ''}" data-b="${b}" style="--rbc:${BOARDS[b]?.color || 'var(--muted)'}">${_escHtml(BOARDS[b]?.label || b)}</button>`).join('')}
        </div>
        <p class="ct-help">O <b>piso</b> é o alarme da loja. Em branco ele fica no <b>automático</b>, acompanhando a venda; digite um número para travar, e apague para voltar ao automático. O <b>alvo</b> o sistema calcula sozinho: consumo previsto da cobertura mais o piso. É ele que dimensiona o pedido. <b>Consumo por venda</b> funciona igual ao piso: em branco vale o <b>medido</b> nas contagens (ou o padrão, enquanto não há medição); digite para travar. A <b>sacola de papel</b> é medida em duas partes: quantas saem por venda na média (venda grande leva duas, peça pequena leva uma — o pedido de 2025 deu 1,04) e a divisão P/M/G, que sempre soma 100%. Medição de total fora de 0,8–2,0 por venda é contagem errada e fica de fora. Os demais itens são unidades por venda: a Seda já vem no PA da loja, porque sai por peça.</p>
        ${_mixResumoHtml(itens)}
        <div class="ct-table-wrap">
          <table class="ct-table">
            <thead><tr>
              <th>Item</th><th>Cód.</th><th>Piso (pç)</th><th>Sugerido</th>
              <th>Consumo p/ venda</th><th>Pç/Módulo</th><th>Alvo hoje</th>
            </tr></thead>
            <tbody>
              ${itens.map(it => `
                <tr>
                  <td class="ct-nome">${_escHtml(it.nome)}</td>
                  <td class="ct-num ct-cod-cell">${it.cod ? _escHtml(it.cod) : '—'}</td>
                  <td class="ct-piso-cell">
                    <input type="number" class="ct-input ct-cfg-min" data-key="${it.key}" min="0" max="99999"
                           value="${it.minAuto ? '' : it.min}" placeholder="${it.minAuto ? (it.min || 0) : ''}">
                    ${it.minAuto ? '<span class="ct-auto" title="Sem número fixo: acompanha a venda sozinho. Digite para travar.">auto</span>' : ''}
                  </td>
                  <td class="ct-num ct-sug">${it.minSugerido != null
                      ? `<button type="button" class="ct-usar" data-key="${it.key}" data-v="${it.minSugerido}" title="Travar o piso neste valor">${it.minSugerido}</button>`
                      : '—'}</td>
                  <td class="ct-fator-cell">${_fatorCelulaHtml(it)}</td>
                  <td><input type="number" class="ct-input ct-cfg-mod" data-key="${it.key}" min="1" max="9999" value="${it.modulo || 1}"></td>
                  <td class="ct-num ct-pos">${it.cobertura != null
                      ? `${it.cobertura}<span class="ct-alvo-det">${it.consumo} + ${it.min}</span>`
                      : '—'}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
        <div class="req-form-actions">
          <button class="req-submit-btn" id="ctCfgSalvar">Salvar — ${_escHtml(BOARDS[sel]?.label || sel)}</button>
        </div>
        <div class="ct-proj-sec">
          <div class="req-sec-hdr">📈 Consumo projetado de ${_escHtml(BOARDS[sel]?.label || sel)} — o fim do ano se dimensiona sozinho</div>
          ${_projecaoHtml(sel)}
        </div>
      </div>
    </div>`;

    body.querySelector('#ctGeralPedir')?.addEventListener('click', () => _pedirContagemGeral(false, render));
    body.querySelector('#ctGeralCancelar')?.addEventListener('click', () => _pedirContagemGeral(true, render));

    body.querySelectorAll('.ct-aba').forEach(btn => btn.addEventListener('click', () => {
      _embAba = btn.dataset.aba;
      body.querySelectorAll('.ct-aba').forEach(b => b.classList.toggle('active', b === btn));
      body.querySelectorAll('.ct-painel').forEach(p => { p.hidden = p.dataset.painel !== _embAba; });
    }));

    body.querySelectorAll('.req-board-chip').forEach(btn =>
      btn.addEventListener('click', () => { sel = btn.dataset.b; render(); }));

    body.querySelectorAll('.ct-usar').forEach(btn => btn.addEventListener('click', () => {
      const inp = body.querySelector(`.ct-cfg-min[data-key="${btn.dataset.key}"]`);
      if (inp) { inp.value = btn.dataset.v; inp.focus(); }
    }));

    // Cobertura/piso: os "até dd/mm" acompanham a digitação; Aplicar grava e
    // recarrega tudo, porque alvo, piso sugerido e pedido mudam juntos.
    const surfers = ['delrey', 'minas', 'contagem', 'estacao'];
    const atualizaAte = (inpId, spanId) => {
      const v = parseFloat(body.querySelector(`#${inpId}`)?.value);
      const span = body.querySelector(`#${spanId}`);
      if (!span || !Number.isFinite(v) || v <= 0) return;
      const c = _consumoRede(surfers, v);
      span.textContent = `até ${_fmtData(_addMeses(_hojeBRT(), v))}${c == null ? '' : ` · ${c.toLocaleString('pt-BR')} sacolas na Surfers`}`;
    };
    body.querySelector('#ctLead')?.addEventListener('input', () => atualizaAte('ctLead', 'ctLeadAte'));
    body.querySelector('#ctPiso')?.addEventListener('input', () => atualizaAte('ctPiso', 'ctPisoAte'));
    body.querySelector('#ctParamsAplicar')?.addEventListener('click', async () => {
      const horizonteMeses = parseFloat(body.querySelector('#ctLead')?.value);
      const pisoMeses      = parseFloat(body.querySelector('#ctPiso')?.value);
      if (!Number.isFinite(horizonteMeses) || !Number.isFinite(pisoMeses)) { toast('Informe cobertura e piso em meses', true); return; }
      const btn = body.querySelector('#ctParamsAplicar');
      btn.disabled = true;
      try {
        const r = await apiFetch('POST', '/api/embalagens/params', { horizonteMeses, pisoMeses });
        S.embalagens = { ...S.embalagens, ...r };
        toast('Cobertura aplicada ✓');
        render();
      } catch (e) { toast('Erro: ' + e.message, true); btn.disabled = false; }
    });

    // Descartar a medição: o fator volta ao cadastrado ou ao padrão. Para a
    // sacola de papel o mix é uma medição só — sai P, M e G juntos.
    body.querySelectorAll('.ct-med-del').forEach(btn => btn.addEventListener('click', async () => {
      const it = itens.find(i => i.key === btn.dataset.key);
      const alvo = it?.mix ? 'sacolas' : btn.dataset.key;
      const msg = it?.mix
        ? 'Descartar a divisão P/M/G medida nas contagens? Volta ao padrão (ou ao que estiver digitado) até a próxima contagem medir de novo.'
        : `Descartar a medição de ${it?.nome || btn.dataset.key}? Volta ao padrão (ou ao que estiver digitado).`;
      if (!confirm(msg)) return;
      btn.disabled = true;
      try {
        const r = await apiFetch('DELETE', `/api/embalagens/medicao/${sel}/${encodeURIComponent(alvo)}`);
        S.embalagens.itens[sel] = r.itens;
        if (r.projecao) { if (!S.embalagens.projecao) S.embalagens.projecao = {}; S.embalagens.projecao[sel] = r.projecao; }
        toast('Medição descartada ✓');
        render();
      } catch (e) { toast('Erro: ' + e.message, true); btn.disabled = false; }
    }));

    _renderPedidoConsolidado(body.querySelector('#ctPedidoBody'));

    body.querySelector('#ctCfgSalvar')?.addEventListener('click', async () => {
      const config = {};
      const byKey = Object.fromEntries(itens.map(i => [i.key, i]));
      body.querySelectorAll('.ct-cfg-min').forEach(inp => {
        config[inp.dataset.key] = { min: parseInt(inp.value) || 0, modulo: 1, porTicket: 0 };
      });
      body.querySelectorAll('.ct-cfg-mod').forEach(inp => {
        if (config[inp.dataset.key]) config[inp.dataset.key].modulo = Math.max(1, parseInt(inp.value) || 1);
      });
      // Em branco = automático (0 no servidor). Sacola vai em % e o servidor
      // normaliza — o que importa é a proporção entre as três.
      body.querySelectorAll('.ct-cfg-share').forEach(inp => {
        if (!config[inp.dataset.key]) return;
        const v = inp.value === '' ? 0 : (parseFloat(inp.value) || 0);
        config[inp.dataset.key].porTicket = byKey[inp.dataset.key]?.mix ? v / 100 : v;
      });
      const spvInp = body.querySelector('.ct-cfg-spv');
      const sacolasPorVenda = spvInp ? (spvInp.value === '' ? 0 : (parseFloat(spvInp.value) || 0)) : undefined;
      const btn = body.querySelector('#ctCfgSalvar');
      btn.disabled = true;
      try {
        const r = await apiFetch('POST', `/api/embalagens/config/${sel}`, { config, ...(sacolasPorVenda !== undefined ? { sacolasPorVenda } : {}) });
        S.embalagens.itens[sel] = r.itens;
        if (r.projecao) { if (!S.embalagens.projecao) S.embalagens.projecao = {}; S.embalagens.projecao[sel] = r.projecao; }
        toast('Salvo ✓');
        render();
      } catch (e) { toast('Erro: ' + e.message, true); btn.disabled = false; }
    });
  }

  if (!boards.length) {
    body.innerHTML = '<div class="req-empty">Nenhuma loja disponível.</div>';
    return;
  }
  render();
}

// Aba aberta da tela de embalagens do admin. Lembra entre aberturas, para quem
// volta da loja para lançar entrega não cair de novo no pedido.
let _embAba = 'estoque';

// Botão da contagem geral: pede que todas as lojas contem hoje. Enquanto
// alguma não contou, mostra quantas faltam e deixa cancelar.
function _contagemGeralBtnHtml() {
  const st = Object.values(S.embalagens?.status || {});
  const pend = st.filter(s => s?.geral);
  if (pend.length) {
    return `<span class="ct-geral-pend">📣 Contagem geral pedida em ${_fmtData(pend[0].geral.data)} · ${pend.length === 1 ? "falta 1 loja" : `faltam ${pend.length} lojas`}
      <button class="req-link-btn" id="ctGeralCancelar">cancelar</button></span>`;
  }
  return `<button class="req-action-btn" id="ctGeralPedir">📣 Pedir contagem geral hoje</button>`;
}

async function _pedirContagemGeral(cancelar, depois) {
  const msg = cancelar
    ? 'Cancelar o pedido de contagem geral? As lojas voltam ao ciclo normal de 15 dias.'
    : 'Pedir que TODAS as lojas contem as embalagens hoje?\n\nCada loja vê o aviso de contagem atrasada até contar. Depois o ciclo de 15 dias recomeça a partir dessa contagem.';
  if (!confirm(msg)) return;
  try {
    const r = await apiFetch('POST', '/api/embalagens/contagem-geral', cancelar ? { cancelar: true } : {});
    S.embalagens = { ...S.embalagens, status: r.status };
    toast(cancelar ? 'Pedido cancelado ✓' : 'Contagem geral pedida ✓');
    _updateLojaAcaoBadge?.();
    depois();
  } catch (e) { toast('Erro: ' + e.message, true); }
}

function _renderReqLojaView(body) {
  const board = S.user.board;
  let showForm = true;
  function render() {
    if (showForm) {
      body.innerHTML = _reqFormHtml(board);
      body.querySelector('#reqHistBtn').addEventListener('click', () => { showForm = false; render(); });
      _initReqForm(body, board, () => { showForm = false; render(); });
    } else {
      _renderReqLojaHistory(body, board, () => { showForm = true; render(); });
    }
  }
  render();
}

function _reqFormHtml(board) {
  return `<div class="req-form-wrap">
    <div class="req-form-top">
      <h3 class="req-form-title">Nova Requisição — ${BOARDS[board]?.label || board}</h3>
      <button class="req-link-btn" id="reqHistBtn">Ver histórico →</button>
    </div>
    <p class="req-hint">Embalagem não se pede por aqui — ela sai da <b>contagem</b>, para entrar no pedido consolidado da rede. Use a aba <b>Contagem Embalagens</b>.</p>
    <div class="req-section">
      <div class="req-sec-hdr">🗂 Materiais — clique para selecionar o que precisa</div>
      <div class="req-mat-grid">
        ${MATERIAIS_ITEMS.map(item => `<button type="button" class="req-mat-btn" data-item="${_escHtml(item)}">${_escHtml(item)}</button>`).join('')}
      </div>
    </div>
    <div class="req-section">
      <div class="req-sec-hdr">Observação (opcional)</div>
      <textarea class="req-obs" id="reqObs" placeholder="Ex: urgente, falta desde semana passada…" maxlength="500" rows="3"></textarea>
    </div>
    <div class="req-form-actions">
      <button class="req-submit-btn" id="reqSubmitBtn">Enviar Requisição</button>
    </div>
  </div>`;
}

function _initReqForm(body, board, onSuccess) {
  body.querySelectorAll('.req-mat-btn').forEach(btn =>
    btn.addEventListener('click', () => btn.classList.toggle('active'))
  );
  body.querySelector('#reqSubmitBtn').addEventListener('click', async () => {
    const materiais = [...body.querySelectorAll('.req-mat-btn.active')].map(b => b.dataset.item);
    if (!materiais.length) { toast('Selecione ao menos um material', true); return; }
    const observacao = body.querySelector('#reqObs').value.trim();
    const btn = body.querySelector('#reqSubmitBtn');
    btn.disabled = true;
    try {
      const req = await apiFetch('POST', '/api/requisicoes', { embalagens: {}, materiais, observacao });
      S.requisicoes = [...(S.requisicoes || []), req];
      _updateLojaAcaoBadge();
      toast('Requisição enviada ✓');
      onSuccess();
    } catch(e) { toast('Erro: '+e.message, true); btn.disabled = false; }
  });
}

function _renderReqLojaHistory(body, board, onBack) {
  const items = (S.requisicoes || []).filter(x => x.board === board)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  body.innerHTML = `<div class="req-form-wrap">
    <div class="req-form-top">
      <h3 class="req-form-title">Histórico de Requisições</h3>
      <button class="req-link-btn" id="reqBackBtn">← Nova requisição</button>
    </div>
    ${!items.length
      ? '<div class="req-empty">Nenhuma requisição enviada ainda</div>'
      : items.map(req => `
        <div class="req-hist-card">
          <div class="req-hist-card-top">
            <span class="req-hist-date">${new Date(req.createdAt).toLocaleDateString('pt-BR')}</span>
            ${_reqStatusBadge(req.status)}
          </div>
          ${Object.keys(req.embalagens||{}).length ? `<div class="req-hist-row"><b>Embalagens:</b> ${Object.entries(req.embalagens).map(([k,v])=>`${k}: <b>${v}</b>`).join(', ')}</div>` : ''}
          ${(req.materiais||[]).length ? `<div class="req-hist-row"><b>Materiais:</b> ${req.materiais.join(', ')}</div>` : ''}
          ${req.observacao ? `<div class="req-hist-obs">"${_escHtml(req.observacao)}"</div>` : ''}
        </div>`).join('')}
  </div>`;
  body.querySelector('#reqBackBtn').addEventListener('click', onBack);
}

function _renderReqAdminView(body) {
  let filterStatus = 'pendente';
  let filterBoard  = '';
  let openRec      = null;   // id da requisição com o formulário de recebimento aberto
  const STORE_BOARDS = ['delrey','minas','contagem','estacao','tommy','lez','site'];
  const NEXT_STATUS = {
    'pendente':     [['em-separacao','Em Separação'],['enviado','Enviado']],
    'em-separacao': [['enviado','Enviado']],
    'enviado':      [['recebido','Recebido']],
    'recebido':     [],
  };

  function render() {
    let items = (S.requisicoes || []);
    if (filterStatus !== 'all') items = items.filter(x => x.status === filterStatus);
    if (filterBoard) items = items.filter(x => x.board === filterBoard);
    items = [...items].sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    body.innerHTML = `<div class="req-admin-wrap">
      <div class="req-admin-filters">
        <div class="req-status-tabs">
          ${[['pendente','Pendente'],['em-separacao','Em Separação'],['enviado','Enviado'],['recebido','Recebido'],['all','Todas']].map(([s,l]) =>
            `<button class="req-stab${filterStatus===s?' active':''}" data-s="${s}">${l}</button>`).join('')}
        </div>
        <div class="req-board-chips">
          <button class="req-board-chip${filterBoard===''?' active':''}" data-b="" style="--rbc:var(--muted)">Todas</button>
          ${STORE_BOARDS.map(b => `<button class="req-board-chip${filterBoard===b?' active':''}" data-b="${b}" style="--rbc:${BOARDS[b]?.color||'var(--muted)'}">${BOARDS[b]?.label||b}</button>`).join('')}
        </div>
      </div>
      <div class="req-admin-list">
        ${!items.length
          ? '<div class="req-empty">Nenhuma requisição encontrada</div>'
          : items.map(req => {
              const sc = BOARDS[req.board]?.color || 'var(--muted)';
              const sl = BOARDS[req.board]?.label  || req.board;
              const dt = new Date(req.createdAt).toLocaleDateString('pt-BR');
              const recTot = _reqRecebidoTotal(req);
              // Item com módulo mostra a caixa fechada (é assim que o pedido sai
              // pro fornecedor); os demais continuam em peças.
              const embalHtml = Object.entries(req.embalagens||{}).map(([k,v]) => {
                const m = (req.embalagensModulos||{})[k];
                const det = m ? ` <span style="opacity:.65">(${m.modulos} × ${m.modulo}${m.cod ? ` · ${_escHtml(m.cod)}` : ''})</span>` : '';
                const r = recTot[k] || 0;
                const rec = r ? ` <span class="req-rec-mark${r >= v ? ' ok' : ''}">recebido ${r}</span>` : '';
                return `<span class="req-embal-tag">${_escHtml(k)}: <b>${v}</b>${det}${rec}</span>`;
              }).join('');
              const matHtml = (req.materiais||[]).map(m =>
                `<span class="req-mat-tag">${m}</span>`).join('');
              // Embalagem não fecha no botão: o que entra na medição de consumo é a
              // quantidade que chegou de verdade, na data em que chegou. Por isso a
              // requisição de embalagem troca o "Recebido" pelo lançamento da entrega.
              const temEmbal = !!Object.keys(req.embalagens||{}).length;
              const actions = (NEXT_STATUS[req.status]||[])
                .filter(([s]) => !(temEmbal && s === 'recebido'))
                .map(([s,l]) => `<button class="req-action-btn" data-id="${req.id}" data-status="${s}">${l}</button>`)
                .join('')
                + (temEmbal && req.status !== 'recebido'
                    ? `<button class="req-action-btn req-rec-open" data-id="${req.id}">Receber</button>` : '');
              const recHtml = (req.recebimentos||[]).map((rc, i) => `<div class="req-rec-line">
                  <span class="req-rec-date">${(rc.data||'').split('-').reverse().join('/')}</span>
                  <span class="req-rec-itens">${Object.entries(rc.qtd||{}).map(([n,q]) => `${_escHtml(n)} <b>${q}</b>`).join(' · ')}</span>
                  <span class="req-rec-por">${_escHtml(rc.por||'—')}</span>
                  <button class="req-rec-del" data-id="${req.id}" data-idx="${i}" title="Desfazer este lançamento">✕</button>
                </div>`).join('');
              const recForm = openRec !== req.id ? '' : `<div class="req-rec-form">
                <div class="req-rec-form-hdr">Lance o que chegou de verdade — é isso que vira consumo medido</div>
                <label class="req-rec-data">Data da entrega
                  <input type="date" class="req-rec-input-data" value="${_hojeBRT()}" max="${_hojeBRT()}">
                </label>
                <div class="req-rec-grid">
                  ${Object.entries(req.embalagens||{}).map(([k,v]) => `<div class="req-rec-row">
                    <span class="req-rec-nome">${_escHtml(k)}</span>
                    <span class="req-rec-ped">pedido ${v}${recTot[k] ? ` · já lançado ${recTot[k]}` : ''}</span>
                    <input type="number" class="req-rec-qtd" data-nome="${_escHtml(k)}" min="0" max="999999" value="${Math.max(0, v - (recTot[k]||0))}">
                  </div>`).join('')}
                </div>
                <div class="req-rec-actions">
                  <button class="req-action-btn req-rec-save" data-id="${req.id}">Confirmar recebimento</button>
                  <button class="req-link-btn req-rec-cancel">Cancelar</button>
                </div>
              </div>`;
              return `<div class="req-admin-item">
                <div class="req-admin-item-hdr">
                  <div style="display:flex;align-items:center;gap:.6rem;flex-wrap:wrap">
                    <span style="font-weight:700;color:${sc}">${sl}</span>
                    <span style="color:var(--muted);font-size:.78rem">${dt} · ${_escHtml(req.createdBy)}</span>
                    ${_reqStatusBadge(req.status)}
                  </div>
                  <div style="display:flex;gap:.4rem;align-items:center">
                    ${actions}
                    <button class="req-del-btn" data-id="${req.id}" title="Excluir">✕</button>
                  </div>
                </div>
                ${embalHtml ? `<div class="req-admin-tags">${embalHtml}</div>` : ''}
                ${matHtml   ? `<div class="req-admin-tags req-mat-wrap">${matHtml}</div>` : ''}
                ${req.observacao ? `<div class="req-admin-obs">"${_escHtml(req.observacao)}"</div>` : ''}
                ${recHtml ? `<div class="req-rec-list">${recHtml}</div>` : ''}
                ${recForm}
                ${req.updatedAt ? `<div class="req-admin-upd">Atualizado ${new Date(req.updatedAt).toLocaleDateString('pt-BR')} por ${_escHtml(req.updatedBy||'—')}</div>` : ''}
              </div>`;
            }).join('')}
      </div>
    </div>`;

    body.querySelectorAll('.req-stab').forEach(btn =>
      btn.addEventListener('click', () => { filterStatus = btn.dataset.s; render(); }));
    body.querySelectorAll('.req-board-chip').forEach(btn =>
      btn.addEventListener('click', () => { filterBoard = btn.dataset.b; render(); }));

    body.querySelectorAll('.req-action-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = parseInt(btn.dataset.id); btn.disabled = true;
        try {
          const upd = await apiFetch('PATCH', `/api/requisicoes/${id}`, { status: btn.dataset.status });
          const i = S.requisicoes.findIndex(x => x.id === id);
          if (i >= 0) S.requisicoes[i] = upd;
          _updateLojaAcaoBadge(); render();
        } catch(e) { toast('Erro: '+e.message, true); btn.disabled = false; }
      });
    });
    body.querySelectorAll('.req-rec-open').forEach(btn =>
      btn.addEventListener('click', () => { openRec = parseInt(btn.dataset.id); render(); }));
    body.querySelectorAll('.req-rec-cancel').forEach(btn =>
      btn.addEventListener('click', () => { openRec = null; render(); }));

    body.querySelectorAll('.req-rec-save').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id   = parseInt(btn.dataset.id);
        const card = btn.closest('.req-admin-item');
        const data = card.querySelector('.req-rec-input-data')?.value;
        const qtd  = {};
        card.querySelectorAll('.req-rec-qtd').forEach(inp => {
          const q = parseInt(inp.value) || 0;
          if (q > 0) qtd[inp.dataset.nome] = q;
        });
        if (!data) { toast('Informe a data da entrega', true); return; }
        if (!Object.keys(qtd).length) { toast('Informe o que chegou', true); return; }
        btn.disabled = true;
        try {
          const r = await apiFetch('POST', `/api/requisicoes/${id}/recebimento`, { data, qtd });
          const i = S.requisicoes.findIndex(x => x.id === id);
          if (i >= 0) S.requisicoes[i] = r.item;
          openRec = null;
          toast(r.completa ? 'Recebimento lançado ✓ requisição fechada' : 'Recebimento parcial lançado ✓');
          if (r.aviso) alert(r.aviso);
          _updateLojaAcaoBadge(); render();
        } catch(e) { toast('Erro: '+e.message, true); btn.disabled = false; }
      });
    });

    body.querySelectorAll('.req-rec-del').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Desfazer este lançamento de recebimento?')) return;
        const id = parseInt(btn.dataset.id);
        btn.disabled = true;
        try {
          const r = await apiFetch('DELETE', `/api/requisicoes/${id}/recebimento/${btn.dataset.idx}`);
          const i = S.requisicoes.findIndex(x => x.id === id);
          if (i >= 0) S.requisicoes[i] = r.item;
          _updateLojaAcaoBadge(); render();
        } catch(e) { toast('Erro: '+e.message, true); btn.disabled = false; }
      });
    });

    body.querySelectorAll('.req-del-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Excluir esta requisição?')) return;
        const id = parseInt(btn.dataset.id);
        await apiFetch('DELETE', `/api/requisicoes/${id}`).catch(()=>{});
        S.requisicoes = S.requisicoes.filter(x => x.id !== id);
        _updateLojaAcaoBadge(); render();
      });
    });
  }
  render();
}

// ── Retirada Colaborador ──────────────────────────────────────────────────────

const RET_STATUS = {
  pendente:  { label: 'Pendente',  cls: 'ret-status-pend'  },
  aprovada:  { label: 'Aprovada',  cls: 'ret-status-aprov' },
  recusada:  { label: 'Recusada',  cls: 'ret-status-recus' },
  retirada:  { label: 'Retirada',  cls: 'ret-status-paga'  },
};

const RET_DESCONTO = 0.30; // 30% desconto funcionário

function _retBadge(status) {
  const s = RET_STATUS[status] || RET_STATUS.pendente;
  return `<span class="ret-status-badge ${s.cls}">${s.label}</span>`;
}

function _retBrl(v) { return 'R$ ' + (v||0).toFixed(2).replace('.',','); }

function _retCardHtml(r) {
  const precoDesc = (r.precoCheio||0) * (1 - RET_DESCONTO);
  const totalDesc = precoDesc * (r.quantidade||1);
  return `<div class="ret-hist-card">
    <div class="ret-hist-top">
      <span class="ret-colab">${_escHtml(r.colaborador)}</span>
      ${_retBadge(r.status)}
      <span class="ret-date">${new Date(r.createdAt).toLocaleDateString('pt-BR')}</span>
    </div>
    <div class="ret-prod-grid">
      ${r.grupo    ? `<span><b>Grupo:</b> ${_escHtml(r.grupo)}</span>`    : ''}
      ${r.marca    ? `<span><b>Marca:</b> ${_escHtml(r.marca)}</span>`    : ''}
      ${r.referencia ? `<span><b>Ref.:</b> ${_escHtml(r.referencia)}</span>` : ''}
      ${r.cor      ? `<span><b>Cor:</b> ${_escHtml(r.cor)}</span>`        : ''}
      ${r.tamanho  ? `<span><b>Tam.:</b> ${_escHtml(r.tamanho)}</span>`   : ''}
      <span><b>Qtd.:</b> ${r.quantidade||1}</span>
      <span><b>Preço cheio:</b> ${_retBrl(r.precoCheio)}</span>
      <span><b>c/ 30% desc.:</b> <span style="color:var(--up);font-weight:700">${_retBrl(totalDesc)}</span></span>
    </div>
    ${r.observacao ? `<div class="ret-obs">"${_escHtml(r.observacao)}"</div>` : ''}
  </div>`;
}

function _renderRetiradaLojaView(body) {
  const board = S.user.board;
  let showForm = true;

  function calcDesc() {
    const preco = parseFloat(body.querySelector('#retPreco')?.value) || 0;
    const qtd   = parseInt(body.querySelector('#retQtd')?.value)     || 1;
    const desc  = preco * (1 - RET_DESCONTO) * qtd;
    const el = body.querySelector('#retDescCalc');
    if (el) el.textContent = desc > 0 ? `→ com desconto: ${_retBrl(desc)}` : '';
  }

  function render() {
    if (showForm) {
      const boardEmps = (S.employees||[]).filter(e => e.board === board && !e.inativo);
      body.innerHTML = `<div class="ret-form-wrap">
        <div class="req-form-top">
          <h3 class="req-form-title">Retirada Colaborador — ${BOARDS[board]?.label || board}</h3>
          <button class="req-link-btn" id="retHistBtn">Ver histórico →</button>
        </div>
        <div class="ret-form-grid">
          <div class="ret-field">
            <label>Colaborador</label>
            <select id="retColab">
              <option value="">— selecione —</option>
              ${boardEmps.map(e => `<option value="${_escHtml(e.apelido||e.name)}">${_escHtml(e.apelido||e.name)}</option>`).join('')}
              <option value="__outro">Outro (digitar)</option>
            </select>
          </div>
          <div class="ret-field" id="retColabOutroWrap" style="display:none">
            <label>Nome do colaborador</label>
            <input type="text" id="retColabOutro" placeholder="Digite o nome">
          </div>
          <div class="ret-field"><label>Grupo</label><input type="text" id="retGrupo" placeholder="Ex: Calçados, Roupas…"></div>
          <div class="ret-field"><label>Marca</label><input type="text" id="retMarca" placeholder="Ex: Nike, Adidas…"></div>
          <div class="ret-field"><label>Referência</label><input type="text" id="retRef" placeholder="Cód. do produto"></div>
          <div class="ret-field"><label>Cor</label><input type="text" id="retCor" placeholder="Ex: Preto, Azul…"></div>
          <div class="ret-field"><label>Tamanho</label><input type="text" id="retTam" placeholder="Ex: M, 38, G…"></div>
          <div class="ret-field"><label>Quantidade</label><input type="number" id="retQtd" min="1" value="1"></div>
          <div class="ret-field">
            <label>Preço Cheio (R$)</label>
            <input type="number" id="retPreco" step="0.01" min="0.01" placeholder="0,00">
            <span id="retDescCalc" style="font-size:.8rem;color:var(--up);margin-top:.25rem;display:block"></span>
          </div>
          <div class="ret-field" style="grid-column:1/-1">
            <label>Observação (opcional)</label>
            <textarea id="retObs" rows="2" maxlength="400" placeholder="Detalhes adicionais…"></textarea>
          </div>
        </div>
        <div style="background:rgba(88,166,255,.08);border:1px solid rgba(88,166,255,.25);border-radius:8px;padding:.6rem .9rem;margin-bottom:.9rem;font-size:.85rem;color:var(--accent)">
          <b>Desconto funcionário: 30%</b> — o valor final com desconto será calculado automaticamente.
        </div>
        <button class="ret-submit-btn" id="retSubmitBtn">Enviar Solicitação</button>
      </div>`;

      body.querySelector('#retHistBtn').addEventListener('click', () => { showForm = false; render(); });
      body.querySelector('#retColab').addEventListener('change', function() {
        body.querySelector('#retColabOutroWrap').style.display = this.value === '__outro' ? '' : 'none';
      });
      body.querySelector('#retPreco').addEventListener('input', calcDesc);
      body.querySelector('#retQtd').addEventListener('input', calcDesc);

      body.querySelector('#retSubmitBtn').addEventListener('click', async () => {
        const selColab    = body.querySelector('#retColab').value;
        const colaborador = selColab === '__outro'
          ? body.querySelector('#retColabOutro').value.trim() : selColab;
        const grupo      = body.querySelector('#retGrupo').value.trim();
        const marca      = body.querySelector('#retMarca').value.trim();
        const referencia = body.querySelector('#retRef').value.trim();
        const cor        = body.querySelector('#retCor').value.trim();
        const tamanho    = body.querySelector('#retTam').value.trim();
        const quantidade = parseInt(body.querySelector('#retQtd').value) || 1;
        const precoCheio = parseFloat(body.querySelector('#retPreco').value) || 0;
        const observacao = body.querySelector('#retObs').value.trim();

        if (!colaborador) { toast('Selecione o colaborador', true); return; }
        if (precoCheio <= 0) { toast('Informe o preço cheio', true); return; }

        const btn = body.querySelector('#retSubmitBtn');
        btn.disabled = true;
        try {
          const ret = await apiFetch('POST', '/api/retiradas',
            { colaborador, grupo, marca, referencia, cor, tamanho, quantidade, precoCheio, observacao });
          S.retiradas = [...(S.retiradas||[]), ret];
          _updateLojaAcaoBadge();
          toast('Solicitação enviada ✓');
          showForm = false; render();
        } catch(e) { toast('Erro: '+e.message, true); btn.disabled = false; }
      });
    } else {
      const items = (S.retiradas||[]).filter(x => x.board === board)
        .sort((a,b) => b.createdAt.localeCompare(a.createdAt));
      body.innerHTML = `<div class="ret-form-wrap">
        <div class="req-form-top">
          <h3 class="req-form-title">Histórico de Retiradas</h3>
          <button class="req-link-btn" id="retBackBtn">← Nova solicitação</button>
        </div>
        ${!items.length ? '<div class="req-empty">Nenhuma solicitação enviada ainda</div>'
          : items.map(_retCardHtml).join('')}
      </div>`;
      body.querySelector('#retBackBtn').addEventListener('click', () => { showForm = true; render(); });
    }
  }
  render();
}

function _renderRetiradaAdminView(body) {
  let filterStatus = 'pendente';
  let filterBoard  = '';
  const NEXT_RET = {
    pendente: [['aprovada','Aprovar'],['recusada','Recusar']],
    aprovada: [['retirada','Marcar Retirada']],
    recusada: [],
    retirada: [],
  };

  function render() {
    let items = (S.retiradas||[]);
    if (filterStatus !== 'all') items = items.filter(x => x.status === filterStatus);
    if (filterBoard) items = items.filter(x => x.board === filterBoard);
    items = [...items].sort((a,b) => b.createdAt.localeCompare(a.createdAt));

    body.innerHTML = `<div class="req-admin-wrap">
      <div class="req-admin-filters">
        <div class="req-status-tabs">
          ${[['pendente','Pendente'],['aprovada','Aprovada'],['recusada','Recusada'],['retirada','Retirada'],['all','Todas']].map(([s,l]) =>
            `<button class="req-stab${filterStatus===s?' active':''}" data-s="${s}">${l}</button>`).join('')}
        </div>
        <div class="req-board-chips">
          <button class="req-board-chip${filterBoard===''?' active':''}" data-b="" style="--rbc:var(--muted)">Todas</button>
          ${Object.keys(BOARDS).filter(b=>b!=='escritorio').map(b =>
            `<button class="req-board-chip${filterBoard===b?' active':''}" data-b="${b}" style="--rbc:${BOARDS[b]?.color||'var(--muted)'}">${BOARDS[b]?.label||b}</button>`).join('')}
        </div>
      </div>
      <div class="req-admin-list">
        ${!items.length ? '<div class="req-empty">Nenhuma solicitação encontrada</div>'
          : items.map(r => {
              const sc = BOARDS[r.board]?.color||'var(--muted)';
              const sl = BOARDS[r.board]?.label||r.board;
              const precoDesc = (r.precoCheio||0) * (1 - RET_DESCONTO) * (r.quantidade||1);
              const actions = (NEXT_RET[r.status]||[]).map(([s,l]) =>
                `<button class="req-action-btn${s==='recusada'?' req-del-btn':''}" data-id="${r.id}" data-status="${s}">${l}</button>`).join('');
              return `<div class="req-admin-item">
                <div class="req-admin-item-hdr">
                  <div style="display:flex;align-items:center;gap:.5rem;flex-wrap:wrap">
                    <span style="font-size:.8rem;font-weight:700;color:${sc}">${sl}</span>
                    <span class="ret-colab">${_escHtml(r.colaborador)}</span>
                    <span class="ret-valor">${_retBrl(precoDesc)}</span>
                    ${_retBadge(r.status)}
                    <span class="req-admin-upd">${new Date(r.createdAt).toLocaleDateString('pt-BR')}</span>
                  </div>
                  <div style="display:flex;gap:.4rem">${actions}</div>
                </div>
                <div class="ret-prod-grid" style="margin-top:.35rem">
                  ${r.grupo ? `<span><b>Grupo:</b> ${_escHtml(r.grupo)}</span>` : ''}
                  ${r.marca ? `<span><b>Marca:</b> ${_escHtml(r.marca)}</span>` : ''}
                  ${r.referencia ? `<span><b>Ref.:</b> ${_escHtml(r.referencia)}</span>` : ''}
                  ${r.cor ? `<span><b>Cor:</b> ${_escHtml(r.cor)}</span>` : ''}
                  ${r.tamanho ? `<span><b>Tam.:</b> ${_escHtml(r.tamanho)}</span>` : ''}
                  <span><b>Qtd.:</b> ${r.quantidade||1}</span>
                  <span><b>Cheio:</b> ${_retBrl(r.precoCheio)}</span>
                </div>
                ${r.observacao ? `<div class="ret-obs">"${_escHtml(r.observacao)}"</div>` : ''}
              </div>`;
            }).join('')}
      </div>
    </div>`;

    body.querySelectorAll('.req-stab').forEach(b => b.addEventListener('click', () => { filterStatus = b.dataset.s; render(); }));
    body.querySelectorAll('.req-board-chip').forEach(b => b.addEventListener('click', () => { filterBoard = b.dataset.b; render(); }));
    body.querySelectorAll('.req-action-btn[data-id]').forEach(btn => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const updated = await apiFetch('PATCH', `/api/retiradas/${btn.dataset.id}/status`, { status: btn.dataset.status });
        const idx = (S.retiradas||[]).findIndex(x => x.id === parseInt(btn.dataset.id));
        if (idx >= 0) S.retiradas[idx] = updated;
        _updateLojaAcaoBadge(); render();
      } catch(e) { toast('Erro: '+e.message, true); btn.disabled = false; }
    }));
  }
  render();
}

// ── Adiantamento Funcionários ─────────────────────────────────────────────

const ADI_STATUS = {
  pendente:  { label: 'Pendente',  cls: 'ret-status-pend'  },
  aprovado:  { label: 'Aprovado',  cls: 'ret-status-aprov' },
  recusado:  { label: 'Recusado',  cls: 'ret-status-recus' },
  pago:      { label: 'Pago',      cls: 'ret-status-paga'  },
};

function _adiBadge(status) {
  const s = ADI_STATUS[status] || ADI_STATUS.pendente;
  return `<span class="ret-status-badge ${s.cls}">${s.label}</span>`;
}

function _adiBrl(v) { return 'R$ ' + (v||0).toFixed(2).replace('.',','); }

function _renderAdiantamentoLojaView(body) {
  const board = S.user.board;
  let showForm = true;

  function render() {
    if (showForm) {
      const boardEmps = (S.employees||[]).filter(e => e.board === board && !e.inativo);
      body.innerHTML = `<div class="ret-form-wrap">
        <div class="req-form-top">
          <h3 class="req-form-title">Adiantamento — ${BOARDS[board]?.label || board}</h3>
          <button class="req-link-btn" id="adiHistBtn">Ver histórico →</button>
        </div>
        <div class="adi-emp-list">
          ${boardEmps.map(e => {
            const nome = _escHtml(e.apelido || e.name);
            return `<div class="adi-emp-row">
              <span class="adi-emp-nome">${nome}</span>
              <div class="adi-emp-valor-wrap">
                <span class="adi-brl-prefix">R$</span>
                <input type="number" class="adi-valor-input" data-nome="${nome}" data-emp="${e.id}" step="0.01" min="0.01" placeholder="0,00">
              </div>
            </div>`;
          }).join('')}
        </div>
        <div class="ret-field" style="margin-top:.75rem">
          <label>Observação (opcional)</label>
          <textarea id="adiObs" rows="2" maxlength="400" placeholder="Motivo ou detalhes adicionais…"></textarea>
        </div>
        <button class="ret-submit-btn" id="adiSubmitBtn">Enviar Solicitação</button>
      </div>`;

      body.querySelector('#adiHistBtn').addEventListener('click', () => { showForm = false; render(); });
      body.querySelector('#adiSubmitBtn').addEventListener('click', async () => {
        const observacao = body.querySelector('#adiObs').value.trim();
        const solicitacoes = [];
        body.querySelectorAll('.adi-valor-input').forEach(input => {
          const valor = parseFloat(input.value) || 0;
          if (valor > 0) solicitacoes.push({ colaborador: input.dataset.nome, empId: parseInt(input.dataset.emp) || null, valor });
        });

        if (!solicitacoes.length) { toast('Informe o valor de pelo menos um funcionário', true); return; }

        const btn = body.querySelector('#adiSubmitBtn');
        btn.disabled = true;
        try {
          for (const s of solicitacoes) {
            const adi = await apiFetch('POST', '/api/adiantamentos', { ...s, observacao });
            S.adiantamentos = [...(S.adiantamentos||[]), adi];
          }
          _updateLojaAcaoBadge();
          toast(solicitacoes.length === 1 ? 'Solicitação enviada ✓' : `${solicitacoes.length} solicitações enviadas ✓`);
          showForm = false; render();
        } catch(e) { toast('Erro: '+e.message, true); btn.disabled = false; }
      });
    } else {
      const items = (S.adiantamentos||[]).filter(x => x.board === board)
        .sort((a,b) => b.createdAt.localeCompare(a.createdAt));
      body.innerHTML = `<div class="ret-form-wrap">
        <div class="req-form-top">
          <h3 class="req-form-title">Histórico de Adiantamentos</h3>
          <button class="req-link-btn" id="adiBackBtn">← Nova solicitação</button>
        </div>
        ${!items.length ? '<div class="req-empty">Nenhuma solicitação enviada ainda</div>'
          : items.map(r => `<div class="ret-hist-card">
            <div class="ret-hist-top">
              <span class="ret-colab">${_escHtml(r.colaborador)}</span>
              <span class="ret-valor">${_adiBrl(r.valor)}</span>
              ${_adiBadge(r.status)}
              <span class="ret-date">${new Date(r.createdAt).toLocaleDateString('pt-BR')}</span>
            </div>
            ${r.observacao ? `<div class="ret-obs">"${_escHtml(r.observacao)}"</div>` : ''}
          </div>`).join('')}
      </div>`;
      body.querySelector('#adiBackBtn').addEventListener('click', () => { showForm = true; render(); });
    }
  }
  render();
}

function _renderAdiantamentoAdminView(body) {
  _renderAdiAdminGerenciar(body);
}

function _renderAdiAdminLancar(content, onSuccess) {
  const STORE_BOARDS = Object.keys(BOARDS).filter(b => b && b !== 'escritorio');
  let filterBoard = STORE_BOARDS[0] || '';

  function renderForm() {
    const emps = (S.employees||[]).filter(e => e.board === filterBoard && !e.inativo);
    const cor  = BOARDS[filterBoard]?.color || 'var(--muted)';
    content.innerHTML = `<div class="ret-form-wrap">
      <div class="req-board-chips" style="margin-bottom:.9rem">
        ${STORE_BOARDS.map(b =>
          `<button class="req-board-chip${filterBoard===b?' active':''}" data-b="${b}" style="--rbc:${BOARDS[b]?.color||'var(--muted)'}">${BOARDS[b]?.label||b}</button>`).join('')}
      </div>
      <div class="adi-emp-list">
        ${emps.length
          ? emps.map(e => {
              const nome = _escHtml(e.apelido || e.name);
              return `<div class="adi-emp-row">
                <span class="adi-emp-nome">${nome}</span>
                <div class="adi-emp-valor-wrap">
                  <span class="adi-brl-prefix">R$</span>
                  <input type="number" class="adi-valor-input" data-nome="${nome}" data-emp="${e.id}" step="0.01" min="0.01" placeholder="0,00">
                </div>
              </div>`;
            }).join('')
          : '<div class="req-empty">Nenhum funcionário ativo nesta loja</div>'}
      </div>
      ${emps.length ? `
      <div class="ret-field" style="margin-top:.75rem">
        <label>Observação (opcional)</label>
        <textarea id="adiAdminObs" rows="2" maxlength="400" placeholder="Motivo ou detalhes adicionais…"></textarea>
      </div>
      <button class="ret-submit-btn" id="adiAdminSubmitBtn">Enviar Solicitação</button>` : ''}
    </div>`;

    content.querySelectorAll('.req-board-chip').forEach(b => b.addEventListener('click', () => {
      filterBoard = b.dataset.b; renderForm();
    }));

    const submitBtn = content.querySelector('#adiAdminSubmitBtn');
    if (submitBtn) {
      submitBtn.addEventListener('click', async () => {
        const observacao = content.querySelector('#adiAdminObs').value.trim();
        const solicitacoes = [];
        content.querySelectorAll('.adi-valor-input').forEach(input => {
          const valor = parseFloat(input.value) || 0;
          if (valor > 0) solicitacoes.push({ colaborador: input.dataset.nome, empId: parseInt(input.dataset.emp) || null, valor });
        });
        if (!solicitacoes.length) { toast('Informe o valor de pelo menos um funcionário', true); return; }
        submitBtn.disabled = true;
        try {
          for (const s of solicitacoes) {
            const adi = await apiFetch('POST', '/api/adiantamentos', { ...s, observacao, board: filterBoard });
            S.adiantamentos = [...(S.adiantamentos||[]), adi];
          }
          toast(solicitacoes.length === 1 ? 'Solicitação enviada ✓' : `${solicitacoes.length} solicitações enviadas ✓`);
          onSuccess();
        } catch(e) { toast('Erro: '+e.message, true); submitBtn.disabled = false; }
      });
    }
  }
  renderForm();
}

function _renderAdiAdminGerenciar(content) {
  let filterStatus = 'pendente';
  let filterBoard  = '';
  const NEXT_ADI = {
    pendente: [['aprovado','Aprovar'],['recusado','Recusar']],
    aprovado: [['pago','Marcar Pago']],
    recusado: [],
    pago:     [],
  };

  function render() {
    let items = (S.adiantamentos||[]);
    if (filterStatus !== 'all') items = items.filter(x => x.status === filterStatus);
    if (filterBoard) items = items.filter(x => x.board === filterBoard);
    items = [...items].sort((a,b) => b.createdAt.localeCompare(a.createdAt));

    content.innerHTML = `<div class="req-admin-wrap">
      <div class="req-admin-filters">
        <div class="req-status-tabs">
          ${[['pendente','Pendente'],['aprovado','Aprovado'],['recusado','Recusado'],['pago','Pago'],['all','Todos']].map(([s,l]) =>
            `<button class="req-stab${filterStatus===s?' active':''}" data-s="${s}">${l}</button>`).join('')}
        </div>
        <div class="req-board-chips">
          <button class="req-board-chip${filterBoard===''?' active':''}" data-b="" style="--rbc:var(--muted)">Todas</button>
          ${Object.keys(BOARDS).filter(b=>b!=='escritorio').map(b =>
            `<button class="req-board-chip${filterBoard===b?' active':''}" data-b="${b}" style="--rbc:${BOARDS[b]?.color||'var(--muted)'}">${BOARDS[b]?.label||b}</button>`).join('')}
        </div>
      </div>
      <div class="req-admin-list">
        ${!items.length ? '<div class="req-empty">Nenhuma solicitação encontrada</div>'
          : items.map(r => {
              const sc = BOARDS[r.board]?.color||'var(--muted)';
              const sl = BOARDS[r.board]?.label||r.board;
              const actions = (NEXT_ADI[r.status]||[]).map(([s,l]) =>
                `<button class="req-action-btn${s==='recusado'?' req-del-btn':''}" data-id="${r.id}" data-status="${s}">${l}</button>`).join('');
              return `<div class="req-admin-item">
                <div class="req-admin-item-hdr">
                  <div style="display:flex;align-items:center;gap:.5rem;flex-wrap:wrap">
                    <span style="font-size:.8rem;font-weight:700;color:${sc}">${sl}</span>
                    <span class="ret-colab">${_escHtml(r.colaborador)}</span>
                    <span class="ret-valor">${_adiBrl(r.valor)}</span>
                    ${_adiBadge(r.status)}
                    <span class="req-admin-upd">${new Date(r.createdAt).toLocaleDateString('pt-BR')} · ${_escHtml(r.createdBy||'')}</span>
                  </div>
                  <div style="display:flex;gap:.4rem">${actions}</div>
                </div>
                ${r.observacao ? `<div class="ret-obs" style="margin-top:.35rem">"${_escHtml(r.observacao)}"</div>` : ''}
                ${r.updatedAt ? `<div class="req-admin-upd">Atualizado ${new Date(r.updatedAt).toLocaleDateString('pt-BR')} por ${_escHtml(r.updatedBy||'—')}</div>` : ''}
              </div>`;
            }).join('')}
      </div>
    </div>`;

    content.querySelectorAll('.req-stab').forEach(b => b.addEventListener('click', () => { filterStatus = b.dataset.s; render(); }));
    content.querySelectorAll('.req-board-chip').forEach(b => b.addEventListener('click', () => { filterBoard = b.dataset.b; render(); }));
    content.querySelectorAll('.req-action-btn[data-id]').forEach(btn => btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const updated = await apiFetch('PATCH', `/api/adiantamentos/${btn.dataset.id}/status`, { status: btn.dataset.status });
        const idx = (S.adiantamentos||[]).findIndex(x => x.id === parseInt(btn.dataset.id));
        if (idx >= 0) S.adiantamentos[idx] = updated;
        _updateLojaAcaoBadge(); render();
      } catch(e) { toast('Erro: '+e.message, true); btn.disabled = false; }
    }));
  }
  render();
}

function _renderDadosLojaAcaoView(body) {
  const STORE_BOARDS = Object.keys(BOARDS).filter(b => b && b !== 'escritorio');
  const userBoard = S.user?.board;

  // Vindo do aviso do mês fechado: abre naquele mês (só desta vez)
  const alvo = _dadosFolhaMes; _dadosFolhaMes = null;
  const ano = alvo?.year || S.year, mes = alvo?.month || S.month;
  if (userBoard) {
    _renderDadosFolha(body, userBoard, ano, mes, S.allEmployees || S.employees);
    return;
  }

  // Admin: seletor de loja
  let filterBoard = alvo?.board || STORE_BOARDS[0] || '';
  function render() {
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `<div style="padding:.75rem 1.25rem .25rem">
      <div class="req-board-chips">
        ${STORE_BOARDS.map(b =>
          `<button class="req-board-chip${filterBoard===b?' active':''}" data-b="${b}" style="--rbc:${BOARDS[b]?.color||'var(--muted)'}">${BOARDS[b]?.label||b}</button>`).join('')}
      </div>
    </div>
    <div id="dadosLojaAcaoContent"></div>`;
    body.innerHTML = '';
    body.appendChild(wrapper);
    wrapper.querySelectorAll('.req-board-chip').forEach(btn => btn.addEventListener('click', () => {
      filterBoard = btn.dataset.b; render();
    }));
    _renderDadosFolha(body.querySelector('#dadosLojaAcaoContent'), filterBoard, ano, mes, S.allEmployees || S.employees);
  }
  render();
}

function initLojaAcaoModal() {
  document.getElementById('lojaAcaoBtn').addEventListener('click', openLojaAcaoModal);
  document.getElementById('lojaAcaoClose').addEventListener('click', closeLojaAcaoModal);
  document.getElementById('lojaAcaoOverlay').addEventListener('click', e => {
    if (e.target.id === 'lojaAcaoOverlay') closeLojaAcaoModal();
  });
}

function initBoletasModal() {
  document.getElementById('boletasBtn').addEventListener('click', () => openBoletasModal('list'));
  document.getElementById('boletasClose').addEventListener('click', closeBoletasModal);
  document.getElementById('boletasOverlay').addEventListener('click', e => {
    if (e.target.id === 'boletasOverlay') closeBoletasModal();
  });
}

// ── Users Management ───────────────────────────────────────────────────────
const BOARD_LABELS = {
  '': 'Admin', escritorio: 'Escritório', delrey: 'Del Rey', minas: 'Minas',
  contagem: 'Contagem', estacao: 'Estação', tommy: 'Tommy', lez: 'Lez a Lez', site: 'Site'
};
const SUPERVISOR_STORES = [
  ['delrey','Del Rey'],['minas','Minas'],['contagem','Contagem'],
  ['estacao','Estação'],['tommy','Tommy'],['lez','Lez a Lez']
];
// "lista:<loja>" é o login do aparelho do salão: só abre a lista da vez da loja.
const TIPO_OPTIONS = [
  ['admin','Admin'],['supervisor','Supervisor'],['escritorio','Escritório'],
  ['delrey','Del Rey'],['minas','Minas'],['contagem','Contagem'],
  ['estacao','Estação'],['tommy','Tommy'],['lez','Lez a Lez'],
  ['lista:delrey','Lista da vez — Del Rey'],['lista:minas','Lista da vez — Minas'],
  ['lista:contagem','Lista da vez — Contagem'],['lista:estacao','Lista da vez — Estação'],
  ['lista:tommy','Lista da vez — Tommy']
];
function userTipo(u) {
  if (u.lojas && u.lojas.length) return 'supervisor';
  if (u.lista) return 'lista:' + u.board;
  return u.board || 'admin';
}
// Tipo escolhido no seletor → campos que o servidor guarda.
function camposDoTipo(tipo, lojasMarcadas) {
  if (tipo === 'supervisor') return { board: null, lojas: lojasMarcadas, lista: false };
  if (tipo === 'admin') return { board: null, lojas: null, lista: false };
  if (tipo.startsWith('lista:')) return { board: tipo.slice(6), lojas: null, lista: true };
  return { board: tipo, lojas: null, lista: false };
}

async function _loadUsersList() {
  const list = document.getElementById('usersList');
  list.innerHTML = '<div class="users-loading">Carregando…</div>';
  try {
    const users = await apiFetch('GET', '/api/users');
    if (!users.length) { list.innerHTML = '<div class="users-loading">Nenhum usuário</div>'; return; }
    // Conta de admin é território do dono. A própria lista diz quem é ele, então
    // não precisa de mais um campo só para a tela saber com quem está falando.
    const souDono = users.some(u => u.dono && u.username === S.user?.username);
    list.innerHTML = `
      <table class="users-table">
        <thead><tr>
          <th class="users-th">Usuário</th>
          <th class="users-th">Nome</th>
          <th class="users-th">Acesso</th>
          <th class="users-th">Nova Senha</th>
          <th class="users-th"></th>
        </tr></thead>
        <tbody>
        ${users.map(u => {
          const tipo = userTipo(u);
          const euMesmo = u.username === S.user?.username;
          // Linha de outro admin, e quem olha não é o dono: fica só de leitura.
          // O servidor recusa de qualquer jeito — a tela é que não deve oferecer
          // um botão que só vai dar erro.
          const bloqueada = !souDono && u.admin && !euMesmo;
          // Ninguém suspende a si mesmo (ficaria trancado do lado de fora) e
          // ninguém suspende a conta dona — inclusive ela própria.
          const protegido = u.dono || euMesmo || bloqueada;
          const ro = bloqueada ? ' disabled' : '';
          return `
          <tr class="users-tr${u.suspenso ? ' users-tr-susp' : ''}" data-user="${u.username}">
            <td class="users-td users-td-user">${u.username}${u.dono ? '<span class="users-chip users-chip-dono" title="Conta dona — só ela altera a si mesma">dono</span>' : ''}${u.admin && !u.dono ? `<span class="users-chip users-chip-admin"${bloqueada ? ' title="Conta de admin — só o dono altera"' : ''}>admin</span>` : ''}${u.suspenso ? '<span class="users-chip users-chip-susp">suspenso</span>' : ''}</td>
            <td class="users-td"><input class="users-input users-inline-input" data-field="label" value="${u.label}" placeholder="Nome"${ro}></td>
            <td class="users-td users-td-acesso">
              <select class="users-input users-select users-inline-input" data-field="tipo"${ro}>
                ${TIPO_OPTIONS.filter(([v]) => v !== 'admin' || souDono || tipo === 'admin').map(([v,l]) => `<option value="${v}"${tipo===v?' selected':''}>${l}</option>`).join('')}
              </select>
              <div class="users-supervisor-lojas${tipo==='supervisor' ? '' : ' hidden'}" data-role="lojas-box">
                ${SUPERVISOR_STORES.map(([v,l]) => `<label class="users-loja-chk"><input type="checkbox" value="${v}"${(u.lojas||[]).includes(v)?' checked':''}> ${l}</label>`).join('')}
              </div>
            </td>
            <td class="users-td"><input class="users-input users-inline-input" data-field="password" type="text" placeholder="${bloqueada ? '—' : '••••••'}" autocomplete="off"${ro}></td>
            <td class="users-td users-td-actions">
              ${bloqueada ? '<span class="users-so-dono">só o dono</span>' : `<button class="users-save-btn" data-user="${u.username}">Salvar</button>`}
              ${protegido ? '' : `<button class="users-susp-btn${u.suspenso ? ' users-susp-on' : ''}" data-user="${u.username}" data-susp="${u.suspenso ? 0 : 1}">${u.suspenso ? 'Reativar' : 'Suspender'}</button>`}
              ${u.dono || bloqueada ? '' : `<button class="users-del-btn" data-user="${u.username}">Excluir</button>`}
            </td>
          </tr>`;}).join('')}
        </tbody>
      </table>`;

    list.querySelectorAll('[data-field="tipo"]').forEach(sel => {
      sel.addEventListener('change', () => {
        const box = sel.closest('td').querySelector('[data-role="lojas-box"]');
        if (box) box.classList.toggle('hidden', sel.value !== 'supervisor');
      });
    });

    list.querySelectorAll('.users-save-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const row = list.querySelector(`tr[data-user="${btn.dataset.user}"]`);
        const body = {};
        row.querySelectorAll('[data-field]').forEach(el => {
          if (el.dataset.field === 'tipo') {
            Object.assign(body, camposDoTipo(el.value,
              [...row.querySelectorAll('[data-role="lojas-box"] input:checked')].map(cb => cb.value)));
          } else if (el.dataset.field !== 'password') {
            if (el.value.trim()) body[el.dataset.field] = el.value.trim();
          } else if (el.value.trim()) {
            body.password = el.value.trim();
          }
        });
        try {
          await apiFetch('PUT', `/api/users/${btn.dataset.user}`, body);
          btn.textContent = '✓';
          setTimeout(() => btn.textContent = 'Salvar', 1500);
        } catch (e) { alert('Erro: ' + e.message); }
      });
    });

    // Suspender é um clique só, sem passar pelo Salvar: é uma decisão inteira em
    // si, e misturar com a edição da linha deixaria o acesso caindo por engano.
    list.querySelectorAll('.users-susp-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const quem = btn.dataset.user;
        const suspender = btn.dataset.susp === '1';
        if (suspender && !confirm(`Suspender o acesso de "${quem}"?

A sessão aberta cai no próximo clique e ele não entra mais até você reativar. A senha continua guardada.`)) return;
        try {
          await apiFetch('PUT', `/api/users/${quem}`, { suspenso: suspender });
          _loadUsersList();
        } catch (e) { alert('Erro: ' + e.message); }
      });
    });

    list.querySelectorAll('.users-del-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm(`Excluir usuário "${btn.dataset.user}"?`)) return;
        try {
          await apiFetch('DELETE', `/api/users/${btn.dataset.user}`);
          _loadUsersList();
        } catch (e) { alert('Erro: ' + e.message); }
      });
    });
  } catch (e) {
    list.innerHTML = `<div class="users-loading">Erro: ${e.message}</div>`;
  }
}

// Histórico de acessos — a rota só responde para o dono; para os outros o quadro fica escondido
async function _loadAcessos(usuario = '') {
  const box = document.getElementById('acessosBox');
  let d;
  try { d = await apiFetch('GET', '/api/acessos' + (usuario ? '?usuario=' + encodeURIComponent(usuario) : '')); }
  catch { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const dt = v => new Date(v).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
  const curto = ua => /iPhone|iPad/.test(ua) ? 'iPhone/iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Mac/.test(ua) ? 'Mac' : (ua ? 'outro' : '—');
  if (!usuario) {
    document.getElementById('acessosUltimos').innerHTML = '<b>Último acesso de cada um:</b> '
      + (d.ultimos.map(u => `${_escHtml(u._id)} ${dt(u.em)} (${_escHtml(u.origem)}, ${u.entradas}×)`).join(' · ') || 'nenhum ainda');
    const sel = document.getElementById('acessosFiltro');
    const nomes = [...new Set(d.lista.map(a => a.usuario))].sort();
    sel.innerHTML = '<option value="">Todos os usuários</option>' + nomes.map(n => `<option>${_escHtml(n)}</option>`).join('');
    sel.onchange = () => _loadAcessos(sel.value);
  }
  document.getElementById('acessosLista').innerHTML = `<table style="width:100%;border-collapse:collapse">
    <tr style="text-align:left;opacity:.7"><th>Quando</th><th>Usuário</th><th>Onde</th><th>Resultado</th><th>Aparelho</th><th>IP</th></tr>
    ${d.lista.map(a => `<tr style="border-top:1px solid rgba(128,128,128,.2)${a.ok ? '' : ';color:var(--down)'}"><td>${dt(a.em)}</td><td>${_escHtml(a.usuario)}</td><td>${_escHtml(a.origem)}</td>
      <td>${a.ok ? 'entrou' : _escHtml(a.motivo || 'recusado')}</td><td>${_escHtml(curto(a.navegador))}</td><td>${a.origem === 'NEXO' ? '—' : _escHtml(a.ip)}</td></tr>`).join('') || '<tr><td colspan="6">Nenhum acesso registrado ainda.</td></tr>'}
  </table>`;
}

function openUsersModal() {
  document.getElementById('usersOverlay').classList.remove('hidden');
  _loadUsersList();
  _loadAcessos();
  document.getElementById('newUsername').focus();
}

function closeUsersModal() {
  document.getElementById('usersOverlay').classList.add('hidden');
}

function initUsersModal() {
  document.getElementById('usersBtn').addEventListener('click', openUsersModal);
  document.getElementById('usersClose').addEventListener('click', closeUsersModal);
  document.getElementById('usersOverlay').addEventListener('click', e => {
    if (e.target === document.getElementById('usersOverlay')) closeUsersModal();
  });
  document.getElementById('newTipo').addEventListener('change', e => {
    document.getElementById('newLojasSupervisor').classList.toggle('hidden', e.target.value !== 'supervisor');
  });

  document.getElementById('addUserBtn').addEventListener('click', async () => {
    const username = document.getElementById('newUsername').value.trim();
    const label    = document.getElementById('newLabel').value.trim();
    const tipo     = document.getElementById('newTipo').value;
    const password = document.getElementById('newPassword').value.trim();
    const errEl    = document.getElementById('usersFormError');
    errEl.classList.add('hidden');
    if (!username || !password) { errEl.textContent = 'Usuário e senha são obrigatórios'; errEl.classList.remove('hidden'); return; }

    const campos = camposDoTipo(tipo,
      [...document.querySelectorAll('#newLojasSupervisor input:checked')].map(cb => cb.value));

    try {
      await apiFetch('POST', '/api/users', { username, label, ...campos, password });
      document.getElementById('newUsername').value = '';
      document.getElementById('newLabel').value = '';
      document.getElementById('newPassword').value = '';
      document.getElementById('newTipo').value = 'admin';
      document.getElementById('newLojasSupervisor').classList.add('hidden');
      document.querySelectorAll('#newLojasSupervisor input').forEach(cb => { cb.checked = false; });
      _loadUsersList();
    } catch (e) {
      errEl.textContent = e.message;
      errEl.classList.remove('hidden');
    }
  });
}

// ── Lista da Vez (Indeva) ─────────────────────────────────────────────────

function _attachIndevaTouchDrag(cards, zones, onDrop) {
  cards.forEach(card => {
    let startX, startY, ghost = null, dragging = false, activeZone = null;

    card.addEventListener('touchstart', e => {
      const t = e.touches[0];
      startX = t.clientX; startY = t.clientY;
      dragging = false; ghost = null; activeZone = null;
    }, { passive: true });

    card.addEventListener('touchmove', e => {
      const t = e.touches[0];
      const dx = t.clientX - startX, dy = t.clientY - startY;

      if (!dragging && Math.hypot(dx, dy) > 8) {
        dragging = true;
        const rect = card.getBoundingClientRect();
        ghost = card.cloneNode(true);
        Object.assign(ghost.style, {
          position: 'fixed', zIndex: '9999',
          left: rect.left + 'px', top: rect.top + 'px',
          width: rect.width + 'px',
          opacity: '0.88', pointerEvents: 'none',
          transform: 'scale(1.05) rotate(1.5deg)',
          boxShadow: '0 10px 32px rgba(0,0,0,.5)',
          transition: 'none', borderRadius: '10px',
        });
        document.body.appendChild(ghost);
        card.style.opacity = '0.2';
      }

      if (!dragging) return;
      e.preventDefault();

      const rect = card.getBoundingClientRect();
      ghost.style.left = (t.clientX - rect.width / 2) + 'px';
      ghost.style.top  = (t.clientY - rect.height / 2) + 'px';

      ghost.style.display = 'none';
      const el = document.elementFromPoint(t.clientX, t.clientY);
      ghost.style.display = '';
      const zone = el?.closest('.indeva-drop-zone');
      if (zone !== activeZone) {
        zones.forEach(z => z.classList.remove('indeva-drop-hover'));
        if (zone) zone.classList.add('indeva-drop-hover');
        activeZone = zone;
      }
    }, { passive: false });

    card.addEventListener('touchend', () => {
      if (!ghost) return;
      ghost.remove(); ghost = null;
      card.style.opacity = '';
      zones.forEach(z => z.classList.remove('indeva-drop-hover'));
      if (activeZone) onDrop(activeZone, parseInt(card.dataset.id));
      dragging = false; activeZone = null;
    });
  });
}
const INDEVA_STORES = ['delrey','minas','contagem','estacao','tommy'];
const INDEVA_MOTIVOS = ['Troca','Troca com diferença','Preço','Tamanho / Modelagem','Não gostou do produto',
  'Sem estoque no tamanho','Só estava olhando','Voltará depois','Concorrência','Outro'];

let _indevaBoard     = null;
let _indevaView      = 'hoje';
let _indevaLastState = null;

function openIndevaModal() {
  const userBoard = S.user?.board;
  const isAdmin = !userBoard;
  const isEscritorio = userBoard === 'escritorio';
  if (!isAdmin && !isEscritorio && !INDEVA_STORES.includes(userBoard)) return;
  if (!_indevaBoard) _indevaBoard = (isAdmin || isEscritorio) ? INDEVA_STORES[0] : userBoard;
  document.getElementById('indevaOverlay').classList.remove('hidden');
  _buildIndevaTabs();
  _loadIndeva();
}

function closeIndevaModal() {
  document.getElementById('indevaOverlay').classList.add('hidden');
}

function _buildIndevaTabs() {
  const isAdmin = !S.user?.board;
  const isEscritorio = S.user?.board === 'escritorio';
  const tabsEl = document.getElementById('indevaStoreTabs');
  // Cor da loja aberta pinta o cabeçalho, contadores e o próximo da fila
  if (window.INDEVA_STANDALONE) document.body.style.setProperty('--loja', BOARDS[_indevaBoard]?.color || 'var(--accent)');
  if (!isAdmin && !isEscritorio) { tabsEl.innerHTML = ''; return; }
  tabsEl.innerHTML = '';
  INDEVA_STORES.forEach(bk => {
    const btn = document.createElement('button');
    btn.className = 'perf-tab-btn';
    btn.dataset.board = bk;
    btn.textContent = BOARDS[bk]?.label || bk;
    const color = BOARDS[bk]?.color || 'var(--muted)';
    btn.style.borderColor = color;
    btn.style.background  = bk === _indevaBoard ? color : 'transparent';
    btn.style.color       = bk === _indevaBoard ? 'var(--on-accent)' : color;
    btn.addEventListener('click', () => { _indevaBoard = bk; _buildIndevaTabs(); _loadIndeva(); });
    tabsEl.appendChild(btn);
  });
}

// fetch com tempo-limite: se o servidor engasga, mostra o erro em vez de
// deixar "Carregando…" para sempre
async function _indevaFetch(url, opts = {}, ms = 20000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    if (r.status === 401) {
      if (window.INDEVA_STANDALONE) window.location.href = '/';
      throw new Error('Sessão expirada — entre de novo');
    }
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!r.ok) throw new Error(data?.error || text || `Erro ${r.status}`);
    return data;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('O servidor demorou para responder.');
    if (e instanceof TypeError) throw new Error('Sem conexão com o servidor.');
    throw e;
  } finally { clearTimeout(timer); }
}

function _indevaErro(body, msg, tentarDeNovo) {
  body.innerHTML = `<div style="padding:2rem;text-align:center">
    <div style="color:var(--down);margin-bottom:1rem">${msg}</div>
    <button class="indeva-pill indeva-retry-btn">Tentar de novo</button>
  </div>`;
  body.querySelector('.indeva-retry-btn').addEventListener('click', () => (tentarDeNovo || _loadIndeva)());
}

// Cada carga/ação ganha um número; resposta de uma troca de aba antiga não
// sobrescreve a tela da aba atual
let _indevaSeq     = 0;
let _indevaOcupado = false;

// silencioso: atualiza sem trocar a tela por "Carregando…" (e erro vira só aviso)
async function _loadIndeva(silencioso = false) {
  const body  = document.getElementById('indevaBody');
  const seq   = ++_indevaSeq;
  const board = _indevaBoard, view = _indevaView;
  if (!silencioso) body.innerHTML = '<div style="padding:2rem;color:var(--muted);text-align:center">Carregando…</div>';
  try {
    if (view === 'horarios') return await _loadIndevaHorarios(body, seq);
    const data = await _indevaFetch(view === 'historico'
      ? `/api/indeva/${board}/historico?de=${_indevaHistFiltro.de}&ate=${_indevaHistFiltro.ate}`
      : `/api/indeva/${board}`);
    if (seq !== _indevaSeq) return;
    _indevaLimpaCharts();
    if (view === 'historico') _renderIndevaHistorico(body, data);
    else _renderIndeva(body, data);
  } catch (e) {
    if (seq !== _indevaSeq) return;
    if (silencioso) toast('Não foi possível atualizar a lista: ' + e.message, true);
    else _indevaErro(body, e.message);
  }
}

// Ações da tela de hoje (entrar, atender, vendeu…). Uma por vez: toque duplo
// em "Vendeu" não registra a venda duas vezes.
async function _indevaAcao(url, opts) {
  if (_indevaOcupado) return null;
  _indevaOcupado = true;
  const body = document.getElementById('indevaBody');
  const seq  = ++_indevaSeq;
  body.classList.add('indeva-ocupado');
  try {
    const state = await _indevaFetch(url, opts);
    if (seq === _indevaSeq && _indevaView === 'hoje') _renderIndeva(body, state);
    return state;
  } catch (e) {
    toast('Erro: ' + e.message, true);
    return null;
  } finally {
    _indevaOcupado = false;
    body.classList.remove('indeva-ocupado');
  }
}

function _indevaPost(acao, payload) {
  return _indevaAcao(`/api/indeva/${_indevaBoard}/${acao}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
}

function _renderIndeva(body, state) {
  _indevaLastState = state;
  const { fila, atendendo, atendimentos } = state;
  const multiAtend = state.multiAtend || {};
  const atendArr = Array.isArray(atendendo) ? atendendo : (atendendo != null ? [atendendo] : []);
  const emps = (S.employees||[]).filter(e => e.board===_indevaBoard && isVend(e) && !e.inativo);
  const empById = Object.fromEntries(emps.map(e => [e.id, e]));
  const total  = atendimentos.length;
  const vendas = atendimentos.filter(a => a.vendeu).length;
  const conv   = total > 0 ? Math.round(vendas/total*100) : 0;
  const convCls = conv>=50?'conv-ok':conv>=30?'conv-warn':'conv-no';
  const disponiveis = emps.filter(e => !fila.includes(e.id) && !atendArr.includes(e.id));

  const vendorStats = {};
  for (const a of atendimentos) {
    if (!vendorStats[a.empId]) vendorStats[a.empId] = { total:0, vendas:0 };
    vendorStats[a.empId].total++;
    if (a.vendeu) vendorStats[a.empId].vendas++;
  }

  function motivoChipsHtml(empId) {
    return INDEVA_MOTIVOS.map(m =>
      `<button class="indeva-motivo-chip" data-motivo="${m}" data-id="${empId}">${m}</button>`
    ).join('');
  }

  function atendCard(emp) {
    const st = vendorStats[emp.id];
    const todayCount = st?.total || 0;
    const multiCount = multiAtend[emp.id] || 1;
    return `<div class="indeva-atend-card" data-empid="${emp.id}">
      <div class="indeva-atend-card-top">
        ${empAvatarHtml(emp, 44)}
        <div class="indeva-atend-card-info">
          <div class="indeva-atend-name">${emp.apelido||emp.name}</div>
          ${multiCount > 1 ? `<div class="indeva-multi-badge">${multiCount} clientes</div>` : ''}
          ${todayCount > 0 ? `<div class="indeva-atend-count">${todayCount} atend. hoje</div>` : ''}
        </div>
        <button class="indeva-mais-um-btn" data-id="${emp.id}" title="Mais um cliente">+1</button>
        <button class="indeva-remove-btn indeva-atend-close" data-id="${emp.id}" title="Remover">✕</button>
      </div>
      <div class="indeva-action-btns">
        <button class="indeva-vendeu-btn" data-id="${emp.id}">✓ Vendeu</button>
        <button class="indeva-naov-btn" data-id="${emp.id}">✗ Não vendeu</button>
      </div>
      <div class="indeva-motivos-wrap hidden" data-motivos="${emp.id}">
        <div class="indeva-motivos-title">Motivo:</div>
        <div class="indeva-motivo-chips">${motivoChipsHtml(emp.id)}</div>
      </div>
    </div>`;
  }

  body.innerHTML = `
    <div class="indeva-hdr-stats">
      <div class="indeva-stat-pill"><span class="indeva-stat-val">${total}</span><span class="indeva-stat-lbl">atend.</span></div>
      <div class="indeva-stat-pill ${convCls}"><span class="indeva-stat-val">${conv}%</span><span class="indeva-stat-lbl">conversão</span></div>
      <div class="indeva-stat-pill"><span class="indeva-stat-val">${vendas}</span><span class="indeva-stat-lbl">venda${vendas!==1?'s':''}</span></div>
      <div class="indeva-stat-pill"><span class="indeva-stat-val">${fila.length}</span><span class="indeva-stat-lbl">na fila</span></div>
    </div>
    <div class="indeva-kanban">
      <div class="indeva-col">
        <div class="indeva-col-hdr">Disponíveis <span class="indeva-col-count">${disponiveis.length}</span></div>
        <div class="indeva-pool" id="indevaPool">
          ${disponiveis.length===0
            ? '<div class="indeva-col-empty">Todos na fila</div>'
            : disponiveis.map(e => `
              <div class="indeva-vendor-card indeva-draggable" draggable="true" data-id="${e.id}" data-empid="${e.id}">
                ${empAvatarHtml(e, 36)}
                <div class="indeva-vendor-info">
                  <span class="indeva-vendor-name">${e.apelido||e.name}</span>
                  ${vendorStats[e.id] ? `<span class="indeva-vendor-sub">${vendorStats[e.id].total} atend.</span>` : ''}
                </div>
              </div>`).join('')}
        </div>
      </div>
      <div class="indeva-col">
        <div class="indeva-col-hdr">Em Espera <span class="indeva-col-count">${fila.length}</span></div>
        <div class="indeva-drop-zone" id="indevaEspera" data-zone="espera">
          ${fila.length===0
            ? '<div class="indeva-drop-hint">Clique em um vendedor para entrar na fila</div>'
            : fila.map((id,i) => {
                const e = empById[id]; if (!e) return '';
                return `<div class="indeva-queue-card indeva-draggable${i===0?' indeva-next-up':''}" draggable="true" data-id="${e.id}" data-empid="${e.id}">
                  <span class="indeva-q-pos">${i+1}</span>
                  ${empAvatarHtml(e, 36)}
                  <div class="indeva-vendor-info">
                    <span class="indeva-vendor-name">${e.apelido||e.name}</span>
                    ${vendorStats[e.id] ? `<span class="indeva-vendor-sub">${vendorStats[e.id].total} atend.</span>` : ''}
                  </div>
                  ${i===0 ? '<span class="indeva-next-badge">Próx.</span>' : ''}
                  <button class="indeva-remove-btn" data-id="${e.id}" title="Remover">✕</button>
                </div>`;
              }).join('')}
        </div>
      </div>
      <div class="indeva-col indeva-col-atend-wrap">
        <div class="indeva-col-hdr">Em Atendimento <span class="indeva-col-count">${atendArr.length}</span></div>
        <div class="indeva-drop-zone indeva-atend-zone" id="indevaAtend" data-zone="atendimento">
          ${atendArr.length === 0
            ? '<div class="indeva-drop-hint">Clique ou arraste um vendedor da fila</div>'
            : atendArr.map(id => { const e = empById[id]; return e ? atendCard(e) : ''; }).join('')}
        </div>
      </div>
    </div>
    <div class="indeva-log-wrap">
      <div class="indeva-section-title">Atendimentos de Hoje</div>
      ${total===0
        ? '<div class="indeva-log-empty">Nenhum atendimento registrado ainda</div>'
        : `<div class="indeva-log">${[...atendimentos].reverse().map(a=>
            `<div class="indeva-log-item ${a.vendeu?'log-venda':'log-naov'}">
              <span class="log-hora">${a.hora}</span>
              <span class="log-nome">${a.nome}</span>
              <span class="log-result">${a.vendeu?'✓ Vendeu':'✗ '+(a.motivo||'Não vendeu')}</span>
              <button class="log-del-btn" data-atid="${a.id}" title="Apagar atendimento">✕</button>
            </div>`).join('')}</div>`}
    </div>`;

  const pool     = body.querySelector('#indevaPool');
  const espera   = body.querySelector('#indevaEspera');
  const atendZone = body.querySelector('#indevaAtend');
  let dragId = null;

  body.querySelectorAll('.indeva-draggable').forEach(card => {
    card.addEventListener('dragstart', e => {
      dragId = parseInt(card.dataset.id);
      card.classList.add('indeva-dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    card.addEventListener('dragend', () => card.classList.remove('indeva-dragging'));
  });

  [espera, atendZone].forEach(zone => {
    if (!zone) return;
    zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('indeva-drop-hover'); });
    zone.addEventListener('dragleave', e => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('indeva-drop-hover'); });
    zone.addEventListener('drop', async e => {
      e.preventDefault(); zone.classList.remove('indeva-drop-hover');
      if (!dragId) return;
      const id = dragId; dragId = null;
      if (zone.dataset.zone === 'espera') await _indevaEntrar(id);
      else await _indevaAtender(id);
    });
  });

  _attachIndevaTouchDrag(
    [...body.querySelectorAll('.indeva-draggable')],
    [espera, atendZone].filter(Boolean),
    (zone, id) => {
      if (zone.dataset.zone === 'espera') _indevaEntrar(id);
      else _indevaAtender(id);
    }
  );

  pool?.querySelectorAll('.indeva-vendor-card').forEach(card =>
    card.addEventListener('click', () => _indevaEntrar(parseInt(card.dataset.empid)))
  );
  espera?.querySelectorAll('.indeva-queue-card').forEach(card =>
    card.addEventListener('click', e => {
      if (e.target.closest('.indeva-remove-btn') || e.target.closest('.indeva-meta-btn')) return;
      _indevaAtender(parseInt(card.dataset.empid));
    })
  );


  body.querySelectorAll('.indeva-mais-um-btn').forEach(btn =>
    btn.addEventListener('click', e => { e.stopPropagation(); _indevaMaisUm(parseInt(btn.dataset.id)); })
  );

  body.querySelectorAll('.indeva-remove-btn').forEach(btn =>
    btn.addEventListener('click', e => { e.stopPropagation(); _indevaSair(parseInt(btn.dataset.id)); })
  );

  body.querySelectorAll('.indeva-vendeu-btn').forEach(btn =>
    btn.addEventListener('click', async e => {
      await _indevaAtend(parseInt(e.currentTarget.dataset.id), true, null);
    })
  );
  body.querySelectorAll('.indeva-naov-btn').forEach(btn =>
    btn.addEventListener('click', e => {
      const id = e.currentTarget.dataset.id;
      const wrap = body.querySelector(`[data-motivos="${id}"]`);
      wrap?.classList.toggle('hidden');
    })
  );
  body.querySelectorAll('.indeva-motivo-chip').forEach(chip =>
    chip.addEventListener('click', async () => {
      const motivo = chip.dataset.motivo;
      const id = parseInt(chip.dataset.id);
      await _indevaAtend(id, false, motivo);
    })
  );
  body.querySelectorAll('.log-del-btn').forEach(btn =>
    btn.addEventListener('click', async e => {
      e.stopPropagation();
      await _indevaAcao(`/api/indeva/${_indevaBoard}/atendimento/${btn.dataset.atid}`, { method: 'DELETE' });
    })
  );
}

function _showIndevaGoalsOverlay(emp, state) {
  const pad = n => String(n).padStart(2,'0');
  const t   = new Date();
  const todayStr  = `${t.getFullYear()}-${pad(t.getMonth()+1)}-${pad(t.getDate())}`;
  const curPrefix = `${t.getFullYear()}-${pad(t.getMonth()+1)}-`;
  const daysInMonth = new Date(t.getFullYear(), t.getMonth()+1, 0).getDate();
  const defW        = +(100 / daysInMonth).toFixed(6); // igual ao faturamento diário e performance mensal

  const vsale       = S.vsales?.[emp.id] || { meta:{mensal:0}, entries:{} };
  const metaMensal  = vsale.meta?.mensal || 0;
  const todayEntry  = vsale.entries?.[todayStr] || {};
  const todayValor  = todayEntry.value || 0;
  const todayAtendMx = todayEntry.atendimentos || 0;
  const todayVendasMx = indevaMxEntrada(todayEntry);
  const todayPecas  = todayEntry.pecas || 0;

  // Meta diária — mesmo cálculo do faturamento diário
  const todayWeight = S.weights?.[todayStr] ?? defW;
  const todayMeta   = metaMensal * todayWeight / 100;
  const todayTicket = todayAtendMx > 0 ? todayValor / todayAtendMx : null;

  // Acumulado mensal — itera todos os dias do mês (igual ao performance mensal)
  let monthValor = 0, monthWeightAccum = 0;
  for (let day = 1; day <= daysInMonth; day++) {
    const ds = `${t.getFullYear()}-${pad(t.getMonth()+1)}-${pad(day)}`;
    if (ds > todayStr) break;
    monthWeightAccum += S.weights?.[ds] ?? defW;
    monthValor       += vsale.entries?.[ds]?.value || 0;
  }
  const metaAcum = metaMensal * monthWeightAccum / 100;
  const monthPct = metaAcum > 0 ? monthValor / metaAcum * 100 : null;

  // Semana
  const week = getWeekForDate(todayStr);
  const k    = calcWeekKpis(emp, week);

  // Indeva — atendimentos do dia deste vendedor
  const allAtend  = (state?.atendimentos || []);
  const empAtend  = allAtend.filter(a => a.empId === emp.id);
  const indevaTotal = empAtend.length;
  const indevaConv  = empAtend.filter(a => a.vendeu).length;
  const indevaConvPct = indevaTotal > 0 ? indevaConv / indevaTotal * 100 : null;

  // Usabilidade = quanto as vendas marcadas na lista batem com as NFs de venda do Microvix
  const usabilidade = indevaUsab(indevaConv, todayVendasMx);

  // Médias da loja (para comparativo)
  const boardEmps = (S.employees||[]).filter(e => e.board===emp.board && isVend(e) && !e.inativo);
  const lojaConvPct = allAtend.length > 0 ? allAtend.filter(a=>a.vendeu).length / allAtend.length * 100 : null;
  let lojaPASum = 0, lojaPACnt = 0, lojaVSum = 0, lojaASum = 0;
  for (const e of boardEmps) {
    const kk = calcWeekKpis(e, week);
    if (kk.pa != null) { lojaPASum += kk.pa; lojaPACnt++; }
    const en = S.vsales?.[e.id]?.entries?.[todayStr] || {};
    lojaVSum += en.value||0; lojaASum += en.atendimentos||0;
  }
  const lojaPA     = lojaPACnt > 0 ? lojaPASum / lojaPACnt : null;
  const lojaTicket = lojaASum  > 0 ? lojaVSum  / lojaASum  : null;

  // Detalhamento semanal (tab 2)
  const startDate = new Date(week.startStr + 'T00:00:00');
  const weekRows = [];
  for (let i = 0; i < 7; i++) {
    const d  = new Date(startDate); d.setDate(d.getDate()+i);
    const ds = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;
    const dayDIM = new Date(d.getFullYear(), d.getMonth()+1, 0).getDate();
    const dayDefW = +(100 / dayDIM).toFixed(6);
    const w  = S.weights?.[ds] ?? dayDefW;
    const meta    = metaMensal * w / 100;
    const entry   = vsale.entries?.[ds] || {};
    const vendido = entry.value || 0;
    const pct     = meta > 0 ? vendido / meta * 100 : null;
    const diff    = vendido - meta;
    const days    = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
    const dt      = new Date(ds + 'T12:00:00');
    weekRows.push({ ds, meta, vendido, pct, diff, future: ds > todayStr, lbl: `${days[dt.getDay()]} ${ds.slice(8)}/${ds.slice(5,7)}` });
  }

  // Helpers de formatação
  const fBRL  = v => v > 0 ? 'R$ ' + new Intl.NumberFormat('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v) : '—';
  const fPct  = v => v == null ? '—' : v.toFixed(1) + '%';
  const fDec  = v => v == null ? '—' : v.toFixed(2);
  const clsPct = v => v==null?'':v>=100?'ig-pos':v>=80?'ig-warn':'ig-neg';
  const arrow  = (val, ref) => {
    if (val==null || ref==null) return '';
    return val >= ref ? '<span class="ig-arrow ig-up">▲</span>' : '<span class="ig-arrow ig-dn">▼</span>';
  };
  const todayBarPct   = todayMeta > 0 ? Math.min(todayValor / todayMeta * 100, 100) : 0;
  const todayBarColor = todayBarPct>=100?'var(--up)':todayBarPct>=80?'var(--warn)':'var(--down)';
  const todayPctNum   = todayMeta > 0 ? todayValor / todayMeta * 100 : null;
  const weekVendido   = weekRows.filter(r => !r.future).reduce((s, r) => s + r.vendido, 0);
  const weekPct       = k.wMeta > 0 ? weekVendido / k.wMeta * 100 : null;
  const weekDiff      = weekVendido - k.wMeta;

  const overlay = document.createElement('div');
  overlay.className = 'ig-overlay';
  overlay.innerHTML = `
    <div class="ig-modal ig-modal-v2">
      <div class="ig-hdr">
        ${empAvatarHtml(emp, 52)}
        <div class="ig-hdr-info">
          <div class="ig-emp-name">${emp.apelido||emp.name}</div>
          <div class="ig-emp-cargo">${emp.cargo||''}</div>
        </div>
        <button class="ig-close">✕</button>
      </div>
      <div class="ig-tabs">
        <button class="ig-tab active" data-tab="indicadores">Indicadores</button>
        <button class="ig-tab" data-tab="semana">Semana</button>
      </div>

      <div class="ig-tab-body" data-tab="indicadores">
        <div class="ig-kpi-grid">
          <div class="ig-kpi-card">
            <div class="ig-kpi-lbl">Taxa de conversão</div>
            <div class="ig-kpi-val">${fPct(indevaConvPct)} ${arrow(indevaConvPct, lojaConvPct)}</div>
            <div class="ig-kpi-ref">Loja: ${fPct(lojaConvPct)}</div>
          </div>
          <div class="ig-kpi-card">
            <div class="ig-kpi-lbl">PA (peças/atend.)</div>
            <div class="ig-kpi-val">${fDec(k.pa)} ${arrow(k.pa, lojaPA)}</div>
            <div class="ig-kpi-ref">Loja: ${fDec(lojaPA)}</div>
          </div>
          <div class="ig-kpi-card">
            <div class="ig-kpi-lbl">Ticket médio</div>
            <div class="ig-kpi-val">${fBRL(todayTicket)} ${arrow(todayTicket, lojaTicket)}</div>
            <div class="ig-kpi-ref">Loja: ${fBRL(lojaTicket)}</div>
          </div>
          <div class="ig-kpi-card">
            <div class="ig-kpi-lbl">Usabilidade</div>
            <div class="ig-kpi-val ${usabilidade==null?'':usabilidade>=90?'ig-pos':'ig-neg'}">${fPct(usabilidade)}</div>
            <div class="ig-kpi-ref">${indevaConv} vendas lista / ${todayVendasMx} Microvix</div>
          </div>
        </div>

        <div class="ig-section">
          <div class="ig-section-lbl">Vendas de hoje</div>
          <div class="ig-today-row">
            <div class="ig-today-block">
              <div class="ig-today-sub">Vendido</div>
              <div class="ig-today-val" style="color:${todayBarColor}">${fBRL(todayValor)}</div>
            </div>
            <div class="ig-today-pct ${clsPct(todayPctNum)}">${fPct(todayPctNum)}</div>
            <div class="ig-today-block ig-today-block-meta">
              <div class="ig-today-sub">Meta do Dia</div>
              <div class="ig-today-meta-val">${fBRL(todayMeta)}</div>
            </div>
          </div>
          <div class="ig-bar-track"><div class="ig-bar-fill2" style="width:${todayBarPct}%;background:${todayBarColor}"></div></div>
        </div>

        <div class="ig-section">
          <div class="ig-section-lbl">Meta do Mês</div>
          <table class="ig-table">
            <thead><tr><th>Meta Acum.</th><th>Vendido AC</th><th>%</th></tr></thead>
            <tbody><tr>
              <td>${fBRL(metaAcum)}</td>
              <td>${fBRL(monthValor)}</td>
              <td class="${clsPct(monthPct)}">${fPct(monthPct)}</td>
            </tr></tbody>
          </table>
        </div>
      </div>

      <div class="ig-tab-body hidden" data-tab="semana">
        <div class="ig-section">
          <div class="ig-period-hdr">
            <span class="ig-period-dates">${week.startStr.slice(8)}/${week.startStr.slice(5,7)} — ${week.endStr.slice(8)}/${week.endStr.slice(5,7)}</span>
            <span class="ig-period-meta">Meta: ${fBRL(k.wMeta)}</span>
          </div>
          <table class="ig-table">
            <thead><tr><th>Dia</th><th>Meta</th><th>Vendido</th><th>%</th><th>Dif.</th></tr></thead>
            <tbody>
              ${weekRows.map(r => `<tr class="${r.future?'ig-tr-future':''}">
                <td>${r.lbl}</td>
                <td>${fBRL(r.meta)}</td>
                <td>${r.future?'—':fBRL(r.vendido)}</td>
                <td class="${r.future?'':clsPct(r.pct)}">${r.future?'—':fPct(r.pct)}</td>
                <td class="${r.future?'':(r.diff>=0?'ig-pos':'ig-neg')}">${r.future?'—':(r.diff>=0?'+':'')+fBRL(Math.abs(r.diff))}</td>
              </tr>`).join('')}
            </tbody>
            <tfoot><tr>
              <td><strong>Total</strong></td>
              <td>${fBRL(k.wMeta)}</td>
              <td><strong>${fBRL(weekVendido)}</strong></td>
              <td class="${clsPct(weekPct)}"><strong>${fPct(weekPct)}</strong></td>
              <td class="${weekDiff>=0?'ig-pos':'ig-neg'}"><strong>${(weekDiff>=0?'+':'')+fBRL(Math.abs(weekDiff))}</strong></td>
            </tr></tfoot>
          </table>
        </div>
      </div>
    </div>`;

  overlay.querySelectorAll('.ig-tab').forEach(btn =>
    btn.addEventListener('click', () => {
      overlay.querySelectorAll('.ig-tab').forEach(b => b.classList.remove('active'));
      overlay.querySelectorAll('.ig-tab-body').forEach(b => b.classList.add('hidden'));
      btn.classList.add('active');
      overlay.querySelector(`.ig-tab-body[data-tab="${btn.dataset.tab}"]`).classList.remove('hidden');
    })
  );
  overlay.querySelector('.ig-close').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', e => { if (e.target === overlay) overlay.remove(); });
  document.body.appendChild(overlay);
}

async function _indevaEntrar(empId) {
  const state = await _indevaPost('entrar', { empId });
  if (!state) return;
  const isFirstEntry = !state.atendimentos.some(a => a.empId === empId);
  if (isFirstEntry) {
    const emp = (S.employees||[]).find(e => e.id === empId);
    if (emp) _showIndevaGoalsOverlay(emp, state);
  }
}

function _indevaAtender(empId) { return _indevaPost('atender', { empId }); }
function _indevaSair(empId)    { return _indevaPost('sair', { empId }); }
function _indevaMaisUm(empId)  { return _indevaPost('mais-um', { empId }); }
function _indevaAtend(empId, vendeu, motivo) { return _indevaPost('atendimento', { empId, vendeu, motivo }); }

// Usabilidade = quanto a lista bate com o Microvix: 100% quando as vendas marcadas
// "Vendeu" são iguais às NFs de venda do dia; cada venda a mais OU a menos desconta
// (lista 8 ou 12 com MX 10 → 80%). Passa a negativo se o desvio for maior que o MX.
function indevaUsab(vendasLista, vendasMx) {
  if (!(vendasMx > 0)) return null;
  return 100 - Math.abs(vendasLista - vendasMx) / vendasMx * 100;
}

function indevaUsabCor(u) {
  return u == null ? 'var(--muted)' : u >= 90 ? 'var(--up)' : u >= 70 ? 'var(--warn)' : 'var(--down)';
}

// Vendas Microvix de um lançamento de vsales (dado antigo sem "vendas" usa o líquido)
function indevaMxEntrada(en) { return en?.vendas ?? en?.atendimentos ?? 0; }

// Gráficos Chart.js abertos na tela — destruídos antes de redesenhar
let _indevaCharts = [];
function _indevaLimpaCharts() { _indevaCharts.forEach(c => c.destroy()); _indevaCharts = []; }

function _indevaCoresGrafico() {
  const escuro = temaEscuroAgora();
  return {
    s1: escuro ? '#3987e5' : '#2a78d6',   // azul
    s2: escuro ? '#d95926' : '#eb6834',   // laranja
    s3: escuro ? '#199e70' : '#1baf7a',   // verde-água
    texto: cssVar('--muted', '#6B7080'),
    grade: cssVar('--border', '#DBDEE6'),
  };
}

function _indevaOpcoesGrafico(cores, { pct = false, legenda = true } = {}) {
  return {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: legenda, position: 'top', align: 'start',
        labels: { color: cores.texto, boxWidth: 10, boxHeight: 10, font: { size: 11 } } },
      tooltip: { callbacks: pct ? { label: c => `${c.dataset.label}: ${c.raw == null ? '—' : Math.round(c.raw) + '%'}` } : {} },
    },
    scales: {
      x: { grid: { display: false }, ticks: { color: cores.texto, font: { size: 10 } } },
      y: { grid: { color: cores.grade }, border: { display: false },
        ticks: { color: cores.texto, font: { size: 10 }, maxTicksLimit: 4, callback: v => pct ? v + '%' : v },
        ...(pct ? { suggestedMin: 0, suggestedMax: 100 } : { beginAtZero: true }) },
    },
  };
}

// Período do histórico: começa nos últimos 30 dias; os atalhos e as datas
// livres refazem a busca no servidor (que devolve só os dias do período).
const _isoDia = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const _INDEVA_ATALHOS = [['7', '7 dias'], ['30', '30 dias'], ['90', '90 dias'], ['mes', 'Este mês'], ['mesant', 'Mês passado']];
function _indevaPeriodoAtalho(qual) {
  const hoje = new Date();
  const menos = n => { const d = new Date(hoje); d.setDate(d.getDate() - n); return d; };
  if (qual === '7')  return { de: _isoDia(menos(6)),  ate: _isoDia(hoje) };
  if (qual === '30') return { de: _isoDia(menos(29)), ate: _isoDia(hoje) };
  if (qual === '90') return { de: _isoDia(menos(89)), ate: _isoDia(hoje) };
  if (qual === 'mes') return { de: _isoDia(new Date(hoje.getFullYear(), hoje.getMonth(), 1)), ate: _isoDia(hoje) };
  return { de: _isoDia(new Date(hoje.getFullYear(), hoje.getMonth() - 1, 1)),
           ate: _isoDia(new Date(hoje.getFullYear(), hoje.getMonth(), 0)) };
}
let _indevaHistFiltro = { atalho: '30', ..._indevaPeriodoAtalho('30') };
let _indevaHistOrdem  = 'mx';   // coluna que ordena o quadro por vendedor

// Usabilidade de um período somando o desvio de cada dia: um dia com venda a
// mais na lista não compensa outro com venda a menos. Mesma escala de
// indevaUsab (100% = bateu todo dia com o Microvix).
function indevaUsabPeriodo(pares) {
  const mx = pares.reduce((s, p) => s + p.mx, 0);
  if (!(mx > 0)) return null;
  return 100 - pares.reduce((s, p) => s + Math.abs(p.vl - p.mx), 0) / mx * 100;
}

function _renderIndevaHistorico(body, historico) {
  _indevaLimpaCharts();
  const doBoard = (S.employees||[]).filter(e => e.board===_indevaBoard);
  const empById = Object.fromEntries(doBoard.map(e => [e.id, e]));
  const days = Object.values(historico).sort((a,b) => b.date.localeCompare(a.date));

  const fPct = (n,d) => d > 0 ? Math.round(n/d*100)+'%' : '—';
  const fDate = s => {
    const [y,m,d] = s.split('-');
    const dt = new Date(+y,+m-1,+d);
    return dt.toLocaleDateString('pt-BR',{weekday:'short',day:'2-digit',month:'short'});
  };
  const fCurta = s => s.slice(8,10) + '/' + s.slice(5,7);
  const convCor = c => c == null ? 'var(--muted)' : c >= 50 ? 'var(--up)' : c >= 30 ? 'var(--warn)' : 'var(--down)';
  const nomeDe = (id, nome) => { const e = empById[id]; return e ? (e.apelido || e.name) : (nome || '—'); };

  function usabChip(usab) {
    if (usab === null) return '<span style="color:var(--muted)" title="Sem venda no Microvix">—</span>';
    return `<span style="font-weight:700;color:${indevaUsabCor(usab)}">${Math.round(usab)}%</span>`;
  }

  // Números do dia: lista (atendimentos, vendas) x Microvix (NFs de venda de todos os vendedores)
  function resumoDia(day) {
    const atend = day.atendimentos || [];
    const vendas = atend.filter(a => a.vendeu).length;
    const mx = Object.values(day.mx || {}).reduce((s, n) => s + n, 0);
    return { total: atend.length, vendas, mx, usab: indevaUsab(vendas, mx) };
  }

  // Por vendedor, num dia: atendimentos e vendas da lista + vendas do Microvix.
  // Quem vendeu no Microvix sem usar a lista também entra (é o que derruba a usabilidade).
  function vendedoresDoDia(day) {
    const vd = {};
    for (const a of day.atendimentos || []) {
      const v = (vd[a.empId] ||= { total: 0, vendas: 0, nome: a.nome, motivos: {} });
      v.total++;
      if (a.vendeu) v.vendas++;
      else if (a.motivo) v.motivos[a.motivo] = (v.motivos[a.motivo] || 0) + 1;
    }
    for (const id of Object.keys(day.mx || {})) {
      if (day.mx[id] > 0 && !vd[id]) vd[id] = { total: 0, vendas: 0, nome: null, motivos: {} };
    }
    for (const [id, v] of Object.entries(vd)) v.mx = day.mx?.[id] || 0;
    return vd;
  }

  function dayCard(day) {
    const atend = day.atendimentos || [];
    const r = resumoDia(day);
    const conv = r.total > 0 ? Math.round(r.vendas/r.total*100) : 0;
    const vendorData = vendedoresDoDia(day);

    const motivoMap = {};
    for (const a of atend) { if (!a.vendeu && a.motivo) motivoMap[a.motivo] = (motivoMap[a.motivo]||0)+1; }
    const motivos = Object.entries(motivoMap).sort((a,b)=>b[1]-a[1]).slice(0,4);

    const vendorRows = Object.entries(vendorData).map(([id, vd]) => ({
      nome: nomeDe(id, vd.nome), vd, mxV: vd.mx, u: indevaUsab(vd.vendas, vd.mx),
    })).sort((a,b) => b.vd.total - a.vd.total || b.mxV - a.mxV).map(({ nome, vd, mxV, u }) => `<tr>
        <td class="ih-td">${nome}</td>
        <td class="ih-td ih-num">${vd.total}</td>
        <td class="ih-td ih-num">${vd.vendas}</td>
        <td class="ih-td ih-num">${mxV||'—'}</td>
        <td class="ih-td ih-num">${usabChip(u)}</td>
        <td class="ih-td ih-num" style="color:${vd.total>0?(Math.round(vd.vendas/vd.total*100)>=50?'var(--up)':'var(--down)'):'var(--muted)'}">${fPct(vd.vendas,vd.total)}</td>
      </tr>`).join('');

    return `<div class="ih-day-card">
      <div class="ih-day-hdr">
        <span class="ih-day-date">${fDate(day.date)}</span>
        <span class="ih-day-pill">${r.total} atend.</span>
        <span class="ih-day-pill" style="color:${convCor(conv)}">${conv}% conv.</span>
        <span class="ih-day-pill">${r.vendas} vendas lista / ${r.mx} MX</span>
        <span class="ih-day-pill">Usab.: ${usabChip(r.usab)}</span>
      </div>
      ${vendorRows.length ? `
      <table class="ih-table">
        <thead><tr>
          <th class="ih-th">Vendedor</th>
          <th class="ih-th ih-num">Atend.</th>
          <th class="ih-th ih-num">Vendas lista</th>
          <th class="ih-th ih-num">Vendas MX</th>
          <th class="ih-th ih-num">Usab.</th>
          <th class="ih-th ih-num">Conv.</th>
        </tr></thead>
        <tbody>${vendorRows}</tbody>
      </table>` : ''}
      ${motivos.length ? `
      <div class="ih-motivos">
        ${motivos.map(([m,c])=>`<span class="ih-motivo-tag">${m} <strong>${c}</strong></span>`).join('')}
      </div>` : ''}
    </div>`;
  }

  // ── Período: totais + gráfico (conversão e usabilidade em %, atendimentos em barras)
  const cronologico = [...days].reverse();
  let aggTotal = 0, aggVendas = 0, aggMx = 0;
  const serie = cronologico.map(d => {
    const r = resumoDia(d);
    aggTotal += r.total; aggVendas += r.vendas; aggMx += r.mx;
    return { rot: fCurta(d.date), conv: r.total > 0 ? r.vendas/r.total*100 : null, usab: r.usab, total: r.total, vl: r.vendas, mx: r.mx };
  });
  const aggConv = aggTotal > 0 ? Math.round(aggVendas/aggTotal*100) : null;
  const aggUsab = indevaUsabPeriodo(serie);

  // ── Por vendedor no período
  const porVend = {};
  for (const d of cronologico) {
    for (const [id, v] of Object.entries(vendedoresDoDia(d))) {
      const p = (porVend[id] ||= { id, nome: v.nome, dias: 0, total: 0, vendas: 0, mx: 0, pares: [], motivos: {} });
      if (v.total > 0) p.dias++;
      p.total += v.total; p.vendas += v.vendas; p.mx += v.mx;
      p.pares.push({ vl: v.vendas, mx: v.mx });
      for (const [m, c] of Object.entries(v.motivos)) p.motivos[m] = (p.motivos[m] || 0) + c;
    }
  }
  const vendedores = Object.values(porVend).map(p => {
    const [motivo, qtd] = Object.entries(p.motivos).sort((a, b) => b[1] - a[1])[0] || [];
    return { ...p, nome: nomeDe(p.id, p.nome), conv: p.total > 0 ? p.vendas / p.total * 100 : null,
      usab: indevaUsabPeriodo(p.pares), motivo, qtdMotivo: qtd };
  });
  const ORDENS = {
    nome: (a, b) => a.nome.localeCompare(b.nome),
    dias: (a, b) => b.dias - a.dias,
    total: (a, b) => b.total - a.total,
    vendas: (a, b) => b.vendas - a.vendas,
    mx: (a, b) => b.mx - a.mx || b.total - a.total,
    usab: (a, b) => (b.usab ?? -1e9) - (a.usab ?? -1e9),
    conv: (a, b) => (b.conv ?? -1) - (a.conv ?? -1),
  };
  vendedores.sort(ORDENS[_indevaHistOrdem] || ORDENS.mx);
  const thOrd = (chave, rotulo, num = true) =>
    `<th class="ih-th${num ? ' ih-num' : ''} ih-th-ord${_indevaHistOrdem === chave ? ' on' : ''}" data-hist-ordem="${chave}" title="Ordenar">${rotulo}${_indevaHistOrdem === chave ? ' ▾' : ''}</th>`;
  const barra = (v, cor) => v == null ? '<span style="color:var(--muted)">—</span>'
    : `<span class="ih-barra"><i style="width:${Math.max(0, Math.min(100, v)).toFixed(0)}%;background:${cor}"></i></span><b style="color:${cor}">${Math.round(v)}%</b>`;

  const quadroVendedores = vendedores.length ? `
    <div class="ih-day-card">
      <div class="ih-day-hdr">
        <span class="ih-day-date">Por vendedor no período</span>
        <span class="ih-day-pill">${vendedores.length} vendedores</span>
      </div>
      <div class="ih-table-wrap"><table class="ih-table ih-table-vend">
        <thead><tr>
          ${thOrd('nome', 'Vendedor', false)}${thOrd('dias', 'Dias na lista')}${thOrd('total', 'Atend.')}
          ${thOrd('vendas', 'Vendas lista')}${thOrd('mx', 'Vendas MX')}${thOrd('usab', 'Usabilidade')}${thOrd('conv', 'Conversão')}
          <th class="ih-th">Mais perdeu por</th>
        </tr></thead>
        <tbody>${vendedores.map(v => `<tr>
          <td class="ih-td"><b>${v.nome}</b></td>
          <td class="ih-td ih-num">${v.dias}</td>
          <td class="ih-td ih-num">${v.total}</td>
          <td class="ih-td ih-num">${v.vendas}</td>
          <td class="ih-td ih-num">${v.mx || '—'}</td>
          <td class="ih-td ih-num ih-td-barra">${barra(v.usab, indevaUsabCor(v.usab))}</td>
          <td class="ih-td ih-num ih-td-barra">${barra(v.conv, convCor(v.conv))}</td>
          <td class="ih-td" style="color:var(--muted)">${v.motivo ? `${v.motivo} <strong style="color:var(--text)">${v.qtdMotivo}</strong>` : '—'}</td>
        </tr>`).join('')}</tbody>
      </table></div>
      <div class="ih-sum-nota">
        <b>Usabilidade</b>: quanto as vendas que o vendedor marcou na lista batem com as NFs dele no Microvix, dia a dia (100% = bateu todo dia; venda a mais ou a menos desconta).
        <b>Conversão</b>: vendas marcadas na lista ÷ atendimentos. Vendedor sem nenhum atendimento e com venda no Microvix vendeu sem usar a lista.
      </div>
    </div>` : '';

  const atalhos = _INDEVA_ATALHOS.map(([k, l]) =>
    `<button class="ih-filtro${_indevaHistFiltro.atalho === k ? ' active' : ''}" data-hist-atalho="${k}">${l}</button>`).join('');
  const filtro = `
    <div class="ih-filtros ih-hist-filtros">
      <div class="ih-filtro-grupo">${atalhos}</div>
      <div class="ih-filtro-grupo ih-datas">
        <label>De <input type="date" id="ihDe" value="${_indevaHistFiltro.de}" max="${_indevaHistFiltro.ate}"></label>
        <label>Até <input type="date" id="ihAte" value="${_indevaHistFiltro.ate}" min="${_indevaHistFiltro.de}"></label>
      </div>
    </div>`;

  const periodo = `${fCurta(_indevaHistFiltro.de)} a ${fCurta(_indevaHistFiltro.ate)}`;
  body.innerHTML = `
    ${filtro}
    ${days.length ? `
    <div class="ih-summary">
      <div class="ih-summary-left">
        <div class="ih-summary-lbl">${periodo} · ${days.length} ${days.length === 1 ? 'dia' : 'dias'} com lista</div>
        <div class="ih-summary-pills">
          <div class="ih-sum-pill"><span class="ih-sum-val">${aggTotal}</span><span class="ih-sum-lbl">atendimentos</span></div>
          <div class="ih-sum-pill"><span class="ih-sum-val" style="color:${convCor(aggConv)}">${aggConv == null ? '—' : aggConv + '%'}</span><span class="ih-sum-lbl">conversão</span></div>
          <div class="ih-sum-pill"><span class="ih-sum-val" style="color:${indevaUsabCor(aggUsab)}">${aggUsab==null?'—':Math.round(aggUsab)+'%'}</span><span class="ih-sum-lbl">usabilidade</span></div>
        </div>
        <div class="ih-sum-nota">Usabilidade: 100% quando as vendas marcadas na lista (${aggVendas}) batem com as NFs de venda do Microvix (${aggMx}) em todos os dias. Cada venda a mais ou a menos, em cada dia, desconta.</div>
      </div>
      <div class="ih-summary-chart">
        <div class="ih-chart-line"><canvas id="ihChartPct" aria-label="Conversão e usabilidade por dia"></canvas></div>
        <div class="ih-chart-bar"><canvas id="ihChartAt" aria-label="Atendimentos por dia"></canvas></div>
      </div>
    </div>
    ${quadroVendedores}
    <div class="ih-summary-lbl" style="margin:1rem 0 .5rem">Dia a dia</div>
    ${days.map(dayCard).join('')}`
    : '<div style="padding:2rem;text-align:center;color:var(--muted)">Nenhum dia com a lista usada nesse período.</div>'}`;

  body.querySelectorAll('[data-hist-atalho]').forEach(b => b.addEventListener('click', () => {
    _indevaHistFiltro = { atalho: b.dataset.histAtalho, ..._indevaPeriodoAtalho(b.dataset.histAtalho) };
    _loadIndeva();
  }));
  ['ihDe', 'ihAte'].forEach(id => body.querySelector('#' + id)?.addEventListener('change', () => {
    let de = body.querySelector('#ihDe').value, ate = body.querySelector('#ihAte').value;
    if (!de || !ate) return;
    // Data inicial depois da final: as duas viram o mesmo dia, em vez de não fazer nada.
    if (de > ate) { if (id === 'ihDe') ate = de; else de = ate; }
    _indevaHistFiltro = { atalho: null, de, ate };
    _loadIndeva();
  }));
  // Reordenar não busca de novo: só redesenha com os mesmos dados.
  body.querySelectorAll('[data-hist-ordem]').forEach(th => th.addEventListener('click', () => {
    _indevaHistOrdem = th.dataset.histOrdem;
    const rolagem = body.scrollTop;
    _renderIndevaHistorico(body, historico);
    body.scrollTop = rolagem;
  }));

  if (days.length && window.Chart) {
    const cores = _indevaCoresGrafico();
    const rotulos = serie.map(s => s.rot);
    const ponto = serie.length > 31 ? 0 : 4;
    const linha = (label, cor, dados) => ({ label, data: dados, borderColor: cor, backgroundColor: cor,
      borderWidth: 2, pointRadius: ponto, pointHoverRadius: 6, pointBorderColor: cssVar('--surface', '#fff'), pointBorderWidth: 2, tension: .25, spanGaps: true });
    _indevaCharts.push(new Chart(body.querySelector('#ihChartPct'), {
      type: 'line',
      data: { labels: rotulos, datasets: [
        linha('Conversão', cores.s1, serie.map(s => s.conv)),
        linha('Usabilidade', cores.s2, serie.map(s => s.usab)),
      ] },
      options: _indevaOpcoesGrafico(cores, { pct: true }),
    }));
    const optBar = _indevaOpcoesGrafico(cores, { legenda: false });
    optBar.plugins.title = { display: true, text: 'Atendimentos', align: 'start', color: cores.texto, font: { size: 11, weight: 'normal' }, padding: { bottom: 2 } };
    _indevaCharts.push(new Chart(body.querySelector('#ihChartAt'), {
      type: 'bar',
      data: { labels: rotulos, datasets: [{ label: 'Atendimentos', data: serie.map(s => s.total),
        backgroundColor: cores.s3, borderRadius: 4, maxBarThickness: 22 }] },
      options: optBar,
    }));
  }
}

// ── Análise por horário e escala ────────────────────────────────────────────
let _indevaHorFiltro = { dias: 30, dow: 'todos' };
let _indevaHorDados  = null;

const _INDEVA_DOW = { todos: null, semana: [1,2,3,4,5], sab: [6], dom: [0] };
const _INDEVA_DOW_NOME = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];

async function _loadIndevaHorarios(body, seq) {
  const data = await _indevaFetch(`/api/indeva/${_indevaBoard}/horarios?dias=${_indevaHorFiltro.dias}`);
  if (seq !== _indevaSeq) return;
  _indevaHorDados = data;
  _renderIndevaHorarios(body, data);
}

function _renderIndevaHorarios(body, data) {
  _indevaLimpaCharts();
  const dows = _INDEVA_DOW[_indevaHorFiltro.dow];
  const todos = data.dias || [];
  const dias = todos.filter(d => !dows || dows.includes(d.dow));
  const comLista = dias.filter(d => d.at > 0);
  const comMxHora = comLista.filter(d => d.mxComHora);
  const comEventos = comLista.filter(d => d.comEventos);

  // Média por dia em que a loja usou a lista (dia sem lista distorceria a média)
  const horas = {};
  for (const d of comLista) for (const [h, v] of Object.entries(d.horas)) {
    const x = (horas[h] ||= { at: 0, vl: 0, mx: 0, pres: 0 });
    x.at += v.at; x.vl += v.vl; x.pres += v.pres;
    if (d.mxComHora) x.mx += v.mx;
  }
  const nL = comLista.length || 1, nM = comMxHora.length || 1;
  const faixas = Object.keys(horas).sort().filter(h => horas[h].at > 0 || horas[h].mx > 0).map(h => {
    const x = horas[h];
    const pres = x.pres / nL;
    return { h, at: x.at / nL, vl: x.vl / nL, mx: comMxHora.length ? x.mx / nM : null,
      conv: x.at > 0 ? x.vl / x.at * 100 : null, pres, porVend: pres > 0 ? (x.at / nL) / pres : null };
  });

  const totAt = comLista.reduce((s, d) => s + d.at, 0), totVl = comLista.reduce((s, d) => s + d.vl, 0);
  const totMx = comLista.reduce((s, d) => s + d.mx, 0);
  const convMedia = totAt > 0 ? totVl / totAt * 100 : null;
  const usab = indevaUsab(totVl, totMx);

  // Os dados só sustentam conclusão com dias suficientes e lista batendo com o Microvix
  const avisos = [];
  if (comLista.length < 7) avisos.push(`Só ${comLista.length} dia(s) com a lista usada no período — são precisos pelo menos 7.`);
  if (usab != null && usab < 70) avisos.push(`A usabilidade no período é ${Math.round(usab)}%: a lista não está registrando todos os atendimentos, então o retrato por horário fica incompleto.`);
  if (!comMxHora.length) avisos.push('O horário das vendas do Microvix ainda não foi sincronizado para estes dias (passa a ser gravado a partir desta versão).');
  const confiavel = comLista.length >= 7 && (usab == null || usab >= 70);
  const notas = [
    'A hora de cada atendimento é a hora em que foi registrado (fim do atendimento).',
    comEventos.length < comLista.length
      ? 'Vendedores na loja: estimado pela primeira e última atividade de cada um na lista' + (comEventos.length ? '' : ' (entrada/saída da fila passa a ser registrada a partir desta versão)') + '. A escala de folgas só informa o dia, não o horário.'
      : 'Vendedores na loja: entre a primeira e a última atividade de cada um na lista (entrada na fila, atendimento, saída).',
  ];

  // Leituras
  const leituras = [];
  if (confiavel && faixas.length) {
    const atMedio = faixas.reduce((s, f) => s + f.at, 0) / faixas.length;
    const pico = [...faixas].sort((a, b) => b.at - a.at).slice(0, 3);
    leituras.push(`<strong>Maior movimento:</strong> ${pico.map(f => `${f.h}h (${f.at.toFixed(1)} atend./dia)`).join(', ')}.`);
    const fracos = faixas.filter(f => f.at >= atMedio && f.conv != null && convMedia != null && f.conv <= convMedia - 10);
    if (fracos.length) leituras.push(`<strong>Muitos atendimentos e poucas vendas:</strong> ${fracos.map(f => `${f.h}h (${Math.round(f.conv)}% de conversão x ${Math.round(convMedia)}% da média)`).join(', ')}. Vale ver abordagem, estoque e quem está escalado nesses horários.`);
    const comVend = faixas.filter(f => f.porVend != null);
    const pvMedio = comVend.length ? comVend.reduce((s, f) => s + f.porVend, 0) / comVend.length : null;
    if (pvMedio) {
      const curtos = comVend.filter(f => f.porVend >= pvMedio * 1.4 && f.at >= atMedio);
      const sobra  = comVend.filter(f => f.porVend <= pvMedio * 0.6 && f.pres >= 2);
      if (curtos.length) leituras.push(`<strong>Equipe curta para o movimento:</strong> ${curtos.map(f => `${f.h}h (${f.porVend.toFixed(1)} atend. por vendedor, média ${pvMedio.toFixed(1)})`).join(', ')}.`);
      if (sobra.length)  leituras.push(`<strong>Equipe sobrando para o movimento:</strong> ${sobra.map(f => `${f.h}h (${f.pres.toFixed(1)} vendedores para ${f.at.toFixed(1)} atend./dia)`).join(', ')}.`);
      if (curtos.length && sobra.length) leituras.push('Há horários com sobra e outros com falta: redistribuir a entrada/saída da equipe pode equilibrar sem aumentar o quadro.');
      else if (!curtos.length && !sobra.length) leituras.push('A equipe na loja acompanha o movimento ao longo do dia; nenhum horário destoa muito da média.');
    }
  }

  // Escala por dia da semana (folgas) x movimento e resultado
  const porDow = {};
  for (const d of comLista) {
    const x = (porDow[d.dow] ||= { n: 0, esc: 0, at: 0, vl: 0 });
    x.n++; x.esc += d.escalados; x.at += d.at; x.vl += d.vl;
  }
  const linhasDow = [1,2,3,4,5,6,0].filter(w => porDow[w]).map(w => {
    const x = porDow[w];
    const esc = x.esc / x.n, at = x.at / x.n;
    return { w, n: x.n, esc, at, conv: x.at > 0 ? x.vl / x.at * 100 : null, porEsc: esc > 0 ? at / esc : null };
  });

  const pill = (grupo, val, rot, ativo) => `<button class="ih-filtro${ativo ? ' active' : ''}" data-grupo="${grupo}" data-val="${val}">${rot}</button>`;
  const f1 = v => v == null ? '—' : v.toFixed(1);
  const fP = v => v == null ? '—' : Math.round(v) + '%';
  const corConv = v => v == null ? 'var(--muted)' : convMedia != null && v <= convMedia - 10 ? 'var(--down)' : convMedia != null && v >= convMedia + 10 ? 'var(--up)' : 'var(--text)';

  body.innerHTML = `
    <div class="ih-filtros">
      <div class="ih-filtro-grupo">${[14,30,60].map(n => pill('dias', n, `${n} dias`, _indevaHorFiltro.dias === n)).join('')}</div>
      <div class="ih-filtro-grupo">${[['todos','Todos os dias'],['semana','Seg a Sex'],['sab','Sábado'],['dom','Domingo']].map(([v, r]) => pill('dow', v, r, _indevaHorFiltro.dow === v)).join('')}</div>
    </div>
    ${avisos.length ? `<div class="ih-aviso${confiavel ? '' : ' ih-aviso-forte'}">
      ${confiavel ? '' : '<strong>Ainda não dá para concluir sobre a escala.</strong> Antes, é preciso coletar mais dados:'}
      <ul>${avisos.map(a => `<li>${a}</li>`).join('')}</ul>
      ${confiavel ? '' : 'Peça às vendedoras para registrar todo atendimento na lista (inclusive quem não comprou) e entrar/sair da fila ao chegar e sair. Os números abaixo são só um retrato parcial.'}
    </div>` : ''}
    ${leituras.length ? `<div class="ih-leituras"><div class="ih-summary-lbl">Leitura do período</div><ul>${leituras.map(l => `<li>${l}</li>`).join('')}</ul></div>` : ''}
    ${faixas.length ? `
    <div class="ih-day-card">
      <div class="ih-summary-lbl" style="margin-bottom:.4rem">Movimento por faixa de horário (média por dia, ${comLista.length} dia(s))</div>
      <div class="ih-chart-hor"><canvas id="ihChartHor" aria-label="Atendimentos e vendas por horário"></canvas></div>
      <div class="ih-table-wrap"><table class="ih-table">
        <thead><tr>
          <th class="ih-th">Faixa</th>
          <th class="ih-th ih-num">Atend.</th>
          <th class="ih-th ih-num">Vendas lista</th>
          <th class="ih-th ih-num">Conv.</th>
          <th class="ih-th ih-num">Vendas MX</th>
          <th class="ih-th ih-num">Vendedores na loja</th>
          <th class="ih-th ih-num">Atend./vendedor</th>
        </tr></thead>
        <tbody>${faixas.map(f => `<tr>
          <td class="ih-td">${f.h}h–${String(+f.h + 1).padStart(2,'0')}h</td>
          <td class="ih-td ih-num">${f1(f.at)}</td>
          <td class="ih-td ih-num">${f1(f.vl)}</td>
          <td class="ih-td ih-num" style="font-weight:700;color:${corConv(f.conv)}">${fP(f.conv)}</td>
          <td class="ih-td ih-num">${f1(f.mx)}</td>
          <td class="ih-td ih-num">${f1(f.pres)}</td>
          <td class="ih-td ih-num">${f1(f.porVend)}</td>
        </tr>`).join('')}</tbody>
      </table></div>
    </div>` : '<div style="padding:2rem;text-align:center;color:var(--muted)">Nenhum atendimento registrado na lista neste período.</div>'}
    ${linhasDow.length ? `
    <div class="ih-day-card">
      <div class="ih-summary-lbl" style="margin-bottom:.4rem">Escala x movimento por dia da semana</div>
      <div class="ih-table-wrap"><table class="ih-table">
        <thead><tr>
          <th class="ih-th">Dia</th>
          <th class="ih-th ih-num">Dias</th>
          <th class="ih-th ih-num">Escalados (sem folga)</th>
          <th class="ih-th ih-num">Atend./dia</th>
          <th class="ih-th ih-num">Atend. por escalado</th>
          <th class="ih-th ih-num">Conv.</th>
        </tr></thead>
        <tbody>${linhasDow.map(l => `<tr>
          <td class="ih-td">${_INDEVA_DOW_NOME[l.w]}</td>
          <td class="ih-td ih-num">${l.n}</td>
          <td class="ih-td ih-num">${f1(l.esc)}</td>
          <td class="ih-td ih-num">${f1(l.at)}</td>
          <td class="ih-td ih-num">${f1(l.porEsc)}</td>
          <td class="ih-td ih-num" style="font-weight:700;color:${corConv(l.conv)}">${fP(l.conv)}</td>
        </tr>`).join('')}</tbody>
      </table></div>
    </div>` : ''}
    <div class="ih-sum-nota" style="padding:0 .2rem 1rem">${notas.join(' ')}</div>`;

  body.querySelectorAll('.ih-filtro').forEach(b => b.addEventListener('click', () => {
    if (b.dataset.grupo === 'dias') { _indevaHorFiltro.dias = +b.dataset.val; _loadIndeva(); }
    else { _indevaHorFiltro.dow = b.dataset.val; _renderIndevaHorarios(body, _indevaHorDados); }
  }));

  if (faixas.length && window.Chart) {
    const cores = _indevaCoresGrafico();
    const barra = (label, cor, dados) => ({ label, data: dados, backgroundColor: cor, borderRadius: 4, maxBarThickness: 18 });
    _indevaCharts.push(new Chart(body.querySelector('#ihChartHor'), {
      type: 'bar',
      data: { labels: faixas.map(f => f.h + 'h'), datasets: [
        barra('Atendimentos (lista)', cores.s1, faixas.map(f => +f.at.toFixed(1))),
        barra('Vendas (lista)', cores.s2, faixas.map(f => +f.vl.toFixed(1))),
        ...(comMxHora.length ? [barra('Vendas (Microvix)', cores.s3, faixas.map(f => f.mx == null ? null : +f.mx.toFixed(1)))] : []),
      ] },
      options: _indevaOpcoesGrafico(cores),
    }));
  }
}

function initIndevaModal() {
  document.getElementById('indevaBtn').addEventListener('click', () => window.open('/indeva', '_blank'));
}

function _openIndevaCampanhasOverlay() {
  const board    = _indevaBoard;
  const today    = new Date().toISOString().slice(0, 10);
  const fmt      = d => d.split('-').reverse().join('/');
  const fBRL     = v => 'R$ ' + new Intl.NumberFormat('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v);
  const fmtKpi   = (kpi, v) => {
    if (kpi === 'vendas') return fBRL(v);
    if (kpi === 'pa')     return v.toFixed(2);
    return Math.round(v).toString();
  };

  const todasAtivas = (S.campaigns||[]).filter(c =>
    c.startDate <= today && c.endDate >= today &&
    (c.scope === 'rede' || (c.stores||[]).includes(board))
  );
  // Esta tela ranqueia vendedor a partir de S.vsales; campanha com KPI de loja
  // é apurada no backend e não tem como ser montada aqui.
  const activeCamps = todasAtivas.filter(c => !isKpiBackend(c.kpi));
  const soPorLoja   = !activeCamps.length && todasAtivas.length > 0;

  const overlay = document.createElement('div');
  overlay.className = 'ig-overlay';

  if (!activeCamps.length) {
    overlay.innerHTML = `<div class="ig-modal ig-modal-v2">
      <div class="ig-hdr"><div class="ig-hdr-info"><div class="ig-emp-name">Campanha</div></div><button class="ig-close">✕</button></div>
      <div class="ig-tab-body"><div style="color:var(--muted);text-align:center;padding:2rem;font-size:.9rem">${
        soPorLoja
          ? 'A campanha ativa é apurada no servidor — veja o ranking em Campanhas.'
          : 'Nenhuma campanha ativa.'
      }</div></div>
    </div>`;
  } else {
    const camp = activeCamps[0];
    const campEmps = (S.employees||[]).filter(e =>
      isVend(e) && !e.inativo &&
      participaCamp(camp, e.board)
    );
    const ranking = campEmps.map(emp => {
      const entries = (S.vsales?.[emp.id]||{}).entries || {};
      let v = 0, p = 0, a = 0;
      for (const [d, en] of Object.entries(entries)) {
        if (d >= camp.startDate && d <= camp.endDate) { v += en.value||0; p += en.pecas||0; a += en.atendimentos||0; }
      }
      const kpiValue = camp.kpi==='vendas'?v : camp.kpi==='pecas'?p : camp.kpi==='atendimentos'?a : (a>0?p/a:0);
      return { emp, kpiValue };
    }).sort((a,b) => b.kpiValue - a.kpiValue);

    const maxVal  = ranking.length ? Math.max(...ranking.map(r=>r.kpiValue), 0.001) : 0.001;
    const medals  = ['🥇','🥈','🥉'];

    overlay.innerHTML = `<div class="ig-modal ig-modal-v2">
      <div class="ig-hdr">
        <div class="ig-hdr-info">
          <div class="ig-emp-name">${camp.name}</div>
          <div class="ig-emp-cargo">${fmt(camp.startDate)} → ${fmt(camp.endDate)} · ${KPI_LABELS[camp.kpi]||camp.kpi}</div>
        </div>
        <button class="ig-close">✕</button>
      </div>
      <div class="ig-tab-body">
        <div class="indeva-camp-list">
          ${ranking.map((r,i) => {
            const pct   = maxVal > 0 ? r.kpiValue / maxVal * 100 : 0;
            const color = BOARDS[r.emp.board]?.color || 'var(--muted)';
            return `<div class="indeva-camp-row">
              <div class="indeva-camp-pos">${i<3?medals[i]:'#'+(i+1)}</div>
              ${empAvatarHtml(r.emp, 36)}
              <div class="indeva-camp-info">
                <div class="indeva-camp-name">${r.emp.apelido||r.emp.name}</div>
                <div class="indeva-camp-bar-wrap">
                  <div class="indeva-camp-bar" style="width:${pct.toFixed(1)}%;background:${color}"></div>
                </div>
              </div>
              <div class="indeva-camp-val">${fmtKpi(camp.kpi, r.kpiValue)}</div>
            </div>`;
          }).join('')}
        </div>
      </div>
    </div>`;
  }

  overlay.querySelector('.ig-close').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', e => { if (e.target===overlay) overlay.remove(); });
  document.body.appendChild(overlay);
}

function _openIndevaMetasOverlay() {
  const board   = _indevaBoard;
  const emps    = (S.employees||[]).filter(e => e.board===board && isVend(e) && !e.inativo);
  const pad     = n => String(n).padStart(2,'0');
  const t       = new Date();
  const todayStr = `${t.getFullYear()}-${pad(t.getMonth()+1)}-${pad(t.getDate())}`;
  const daysInMonth = new Date(t.getFullYear(), t.getMonth()+1, 0).getDate();
  const defW    = +(100/daysInMonth).toFixed(6);
  const todayW  = S.weights?.[todayStr] ?? defW;
  const week    = getWeekForDate(todayStr);

  const fBRL  = v => v > 0 ? 'R$ ' + new Intl.NumberFormat('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v) : '—';
  const fPct  = v => v==null ? '—' : v.toFixed(1)+'%';
  const clsPct = v => v==null?'':v>=100?'ig-pos':v>=80?'ig-warn':'ig-neg';

  const rows = emps.map(emp => {
    const vsale      = S.vsales?.[emp.id] || { meta:{mensal:0}, entries:{} };
    const mensal     = vsale.meta?.mensal || 0;
    const todayValor = vsale.entries?.[todayStr]?.value || 0;
    const todayMeta  = mensal * todayW / 100;
    const todayPct   = todayMeta > 0 ? todayValor / todayMeta * 100 : null;
    const k          = calcWeekKpis(emp, week);
    return { emp, todayValor, todayMeta, todayPct, k };
  }).sort((a,b) => (b.todayPct||0) - (a.todayPct||0));

  const overlay = document.createElement('div');
  overlay.className = 'ig-overlay';
  overlay.innerHTML = `<div class="ig-modal ig-modal-v2">
    <div class="ig-hdr">
      <div class="ig-hdr-info"><div class="ig-emp-name">Metas — ${BOARDS[board]?.label||board}</div></div>
      <button class="ig-close">✕</button>
    </div>
    <div class="ig-tab-body" style="padding:.5rem .6rem">
      <table class="ig-table">
        <thead><tr>
          <th>Vendedor</th>
          <th style="text-align:right">Meta Dia</th>
          <th style="text-align:right">Vendido</th>
          <th style="text-align:right">%</th>
        </tr></thead>
        <tbody>
          ${rows.map(r => `<tr class="indeva-metas-row" data-empid="${r.emp.id}" style="cursor:pointer">
            <td><div style="display:flex;align-items:center;gap:.45rem">${empAvatarHtml(r.emp, 26)}<span style="font-size:.82rem;font-weight:600">${r.emp.apelido||r.emp.name}</span></div></td>
            <td style="text-align:right;font-size:.78rem;color:var(--muted)">${fBRL(r.todayMeta)}</td>
            <td style="text-align:right;font-size:.82rem;font-weight:700">${fBRL(r.todayValor)}</td>
            <td style="text-align:right;font-size:.82rem;font-weight:700" class="${clsPct(r.todayPct)}">${fPct(r.todayPct)}</td>
          </tr>`).join('')}
        </tbody>
      </table>
      <div style="font-size:.65rem;color:var(--muted);text-align:center;padding-top:.5rem">Toque no vendedor para ver detalhes</div>
    </div>
  </div>`;

  overlay.querySelectorAll('.indeva-metas-row').forEach(row =>
    row.addEventListener('click', () => {
      const emp = (S.employees||[]).find(e => e.id === parseInt(row.dataset.empid));
      if (emp) { overlay.remove(); _showIndevaGoalsOverlay(emp, _indevaLastState); }
    })
  );
  overlay.querySelector('.ig-close').addEventListener('click', () => overlay.remove());
  overlay.addEventListener('click', e => { if (e.target===overlay) overlay.remove(); });
  document.body.appendChild(overlay);
}

// Vendas/metas do Microvix usadas nos painéis (Metas, Campanha, usabilidade).
// A tela fica aberta o dia todo no tablet: recarrega ao voltar para ela depois de 10 min.
let _indevaBaseEm = 0;

async function _indevaCarregarBase() {
  const now = new Date();
  const year = now.getFullYear(), month = now.getMonth() + 1;
  const boot = await _indevaFetch(`/api/indeva-boot/${year}/${month}`);
  S.year = year; S.month = month;
  const fotos = Object.fromEntries((S.employees || []).filter(e => e.foto).map(e => [e.id, e.foto]));
  S.employees   = (boot.employees || []).map(e => fotos[e.id] ? { ...e, foto: fotos[e.id] } : e);
  S.vsales      = boot.vsales      || {};
  S.weeklyMetas = boot.weeklyMetas || {};
  S.weights     = boot.weights     || {};
  S.campaigns   = boot.campaigns   || [];
  _indevaBaseEm = Date.now();
}

// Fotos em segundo plano (são pesadas); quando chegam, redesenha se ninguém estiver no meio de uma ação
function _indevaCarregarFotos() {
  _indevaFetch('/api/employees/photos', {}, 60000).then(photos => {
    if (!photos?.length) return;
    const byId = Object.fromEntries(photos.map(p => [p.id, p.foto]));
    for (const emp of S.employees) if (byId[emp.id]) emp.foto = byId[emp.id];
    const body = document.getElementById('indevaBody');
    const motivoAberto = body.querySelector('.indeva-motivos-wrap:not(.hidden)');
    if (_indevaView === 'hoje' && _indevaLastState && !_indevaOcupado && !motivoAberto)
      _renderIndeva(body, _indevaLastState);
  }).catch(() => {});
}

async function _indevaIniciarDados() {
  const body = document.getElementById('indevaBody');
  body.innerHTML = '<div style="padding:2rem;color:var(--muted);text-align:center">Carregando…</div>';
  try { await _indevaCarregarBase(); }
  catch (e) { _indevaErro(body, 'Não foi possível carregar os vendedores: ' + e.message, _indevaIniciarDados); return; }
  _loadIndeva();
  _indevaCarregarFotos();
}

async function initStandalone() {
  const body = document.getElementById('indevaBody');
  body.innerHTML = '<div style="padding:2rem;color:var(--muted);text-align:center">Carregando…</div>';
  try { S.user = await _indevaFetch('/api/me'); }
  catch (e) { _indevaErro(body, e.message, initStandalone); return; }

  const userBoard    = S.user?.board;
  const isAdmin      = !userBoard;
  const isEscritorio = userBoard === 'escritorio';

  if (!isAdmin && !isEscritorio && !INDEVA_STORES.includes(userBoard)) {
    body.innerHTML = '<div style="padding:2rem;color:var(--down)">Acesso não autorizado</div>';
    return;
  }

  _indevaBoard = (isAdmin || isEscritorio) ? INDEVA_STORES[0] : userBoard;
  document.title = `Lista da Vez${isAdmin || isEscritorio ? '' : ' — ' + (BOARDS[_indevaBoard]?.label || _indevaBoard)}`;

  // Botão Histórico — toggle entre hoje e histórico
  // Histórico e Horários alternam com a tela de hoje (clicar de novo volta para hoje)
  const pills = { historico: document.getElementById('indeva-hist-pill'), horarios: document.getElementById('indeva-hor-pill') };
  for (const [view, pill] of Object.entries(pills)) {
    pill?.addEventListener('click', () => {
      _indevaView = _indevaView === view ? 'hoje' : view;
      for (const [v, p] of Object.entries(pills)) p?.classList.toggle('active', v === _indevaView);
      _loadIndeva();
    });
  }

  document.getElementById('indeva-camp-pill')?.addEventListener('click', _openIndevaCampanhasOverlay);
  document.getElementById('indeva-meta-pill')?.addEventListener('click', _openIndevaMetasOverlay);

  const sair = document.getElementById('indeva-sair-pill');
  if (sair && S.user?.lista) {
    sair.classList.remove('hidden');
    sair.addEventListener('click', async () => {
      if (!confirm('Sair da lista da vez neste aparelho?')) return;
      try { await fetch('/api/logout', { method: 'POST' }); } catch {}
      location.href = '/';
    });
  }

  // Voltou para a aba depois de um tempo: atualiza a fila (outro aparelho pode ter mexido)
  // e, a cada 10 min, as vendas do Microvix
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || _indevaOcupado || !_indevaBaseEm) return;
    if (Date.now() - _indevaBaseEm > 10 * 60_000) {
      try { await _indevaCarregarBase(); } catch {}
    }
    if (_indevaView === 'hoje' && !document.querySelector('.ig-overlay')) _loadIndeva(true);
  });

  _buildIndevaTabs();
  _indevaIniciarDados();

  // Aviso único por aparelho de que a tela mudou
  try {
    if (localStorage.getItem('indevaLayout') !== '2') {
      localStorage.setItem('indevaLayout', '2');
      setTimeout(() => toast('Lista da Vez atualizada: tela nova e mais rápida', 'warn', 6000), 1200);
    }
  } catch {}
}

// ── DRE ─────────────────────────────────────────────────────────────────────

const DR = { loja: 'delrey', ano: new Date().getFullYear(), mes: new Date().getMonth() + 1, tab: 'resultado', monthly: {}, config: {}, receita_microvix: null, cmv_microvix: null };

function dreLojas() {
  return Object.entries(BOARDS).filter(([k]) => !['admin','escritorio','surfers'].includes(k));
}

function dreCalc(monthly, config, receita_auto) {
  const m = monthly || {}, c = config || {};
  const receita_bruta = m.receita_bruta != null ? m.receita_bruta : (DR.receita_microvix || 0);

  // Deduções
  const simples = m.simples_abs != null ? m.simples_abs : receita_bruta * ((c.simples_pct || 0) / 100);
  const icms_difal = m.icms_difal || 0;
  const total_deducoes = simples + icms_difal;
  const receita_liquida = receita_bruta - total_deducoes;

  // Custos das vendas
  const cmv = m.cmv_abs != null ? m.cmv_abs : (DR.cmv_microvix != null ? DR.cmv_microvix : receita_bruta * ((c.cmv_pct || 0) / 100));
  const embalagens = m.embalagens || 0;
  const total_custos = cmv + embalagens;
  const lucro_bruto = receita_liquida - total_custos;

  // Salários
  const staff = c.staff || [];
  const salarios_fixos = m.salarios_fixos != null ? m.salarios_fixos : staff.reduce((s, e) => s + (parseFloat(e.fixo) || 0) * (parseInt(e.qnt) || 1), 0);
  const comissoes = m.comissoes != null ? m.comissoes : receita_bruta * ((c.comissao_pct || 0) / 100);
  const encargos = m.encargos != null ? m.encargos : (salarios_fixos + comissoes) * ((c.encargos_pct || 0) / 100);
  const escritorio = m.escritorio != null ? m.escritorio : (salarios_fixos + comissoes + encargos) * ((c.escritorio_pct || 0) / 100);
  const premiacoes = m.premiacoes || 0;
  const total_salarios = salarios_fixos + comissoes + encargos + escritorio + premiacoes;

  // Ponto comercial
  const aluguel_min = m.aluguel_min != null ? m.aluguel_min : (c.aluguel_min || 0);
  const aluguel_pct = m.aluguel_pct || 0;
  const condominio  = m.condominio  != null ? m.condominio  : (c.condominio  || 0);
  const fpp         = m.fpp         != null ? m.fpp         : (c.fpp         || 0);
  const ar_cond     = m.ar_cond     != null ? m.ar_cond     : (c.ar_cond     || 0);
  const iptu        = m.iptu        != null ? m.iptu        : (c.iptu        || 0);
  const energia     = m.energia     != null ? m.energia     : (c.energia     || 0);
  const total_ponto = aluguel_min + aluguel_pct + condominio + fpp + ar_cond + iptu + energia;

  // Administrativo
  const caixinha    = m.caixinha    || 0;
  const sistema_erp = m.sistema_erp != null ? m.sistema_erp : (c.sistema_erp || 0);
  const contab      = m.contab      != null ? m.contab      : (c.contab      || 0);
  const seguro      = m.seguro      || 0;
  const plano_saude = m.plano_saude != null ? m.plano_saude : (c.plano_saude || 0);
  const diversas    = m.diversas    || 0;
  const telefone    = m.telefone    != null ? m.telefone    : (c.telefone    || 0);
  const total_adm   = caixinha + sistema_erp + contab + seguro + plano_saude + diversas + telefone;

  // Marketing
  const publicidade = m.publicidade || 0;

  // Financeiro operacional
  const desc_maquineta = m.desc_maquineta != null ? m.desc_maquineta : receita_bruta * ((c.desc_maquineta_pct || 0) / 100);
  const tarifa_rede    = m.tarifa_rede || 0;
  const total_fin_op   = desc_maquineta + tarifa_rede;

  const total_despesas = total_salarios + total_ponto + total_adm + publicidade + total_fin_op;
  const resultado_op   = lucro_bruto - total_despesas;

  // Resultado financeiro (abaixo da linha)
  const juros       = m.juros       || 0;
  const emprestimos = m.emprestimos || 0;
  const resultado_fin = juros + emprestimos;

  const resultado_liq = resultado_op - resultado_fin;

  return {
    receita_bruta, simples, icms_difal, total_deducoes, receita_liquida,
    cmv, embalagens, total_custos, lucro_bruto,
    salarios_fixos, comissoes, encargos, escritorio, premiacoes, total_salarios,
    aluguel_min, aluguel_pct, condominio, fpp, ar_cond, iptu, energia, total_ponto,
    caixinha, sistema_erp, contab, seguro, plano_saude, diversas, telefone, total_adm,
    publicidade, desc_maquineta, tarifa_rede, total_fin_op,
    total_despesas, resultado_op, juros, emprestimos, resultado_fin, resultado_liq,
  };
}

function dreR(v) {
  if (v == null || isNaN(v) || v === 0) return '<span class="dre-zero">—</span>';
  const fmt = Math.abs(v).toLocaleString('pt-BR', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  return `<span class="${v < 0 ? 'dre-neg' : 'dre-pos'}">${v < 0 ? '-' : ''}R$ ${fmt}</span>`;
}
function dreP(v, base) {
  if (!base) return '';
  const pct = (v / base * 100).toFixed(1);
  return `<span class="${v < 0 ? 'dre-neg' : 'dre-zero'}">${pct}%</span>`;
}

function renderDreResultado(body) {
  const c = dreCalc(DR.monthly, DR.config, DR.receita_auto);
  const rb = c.receita_bruta;

  function row(label, val, { cls = '', sub = false, pct = true } = {}) {
    const trCls = ['dre-row', sub ? 'dre-sub' : '', cls].filter(Boolean).join(' ');
    return `<tr class="${trCls}">
      <td class="dre-lbl">${label}</td>
      <td class="dre-val">${dreR(val)}</td>
      <td class="dre-pct">${pct && rb ? dreP(val, rb) : ''}</td>
    </tr>`;
  }
  function section(label) {
    return `<tr><td colspan="3" class="dre-section">${label}</td></tr>`;
  }
  function total(label, val, { cls = '' } = {}) {
    return `<tr class="dre-total ${cls}"><td class="dre-lbl">${label}</td><td class="dre-val">${dreR(val)}</td><td class="dre-pct">${rb ? dreP(val, rb) : ''}</td></tr>`;
  }

  // Monthly variable inputs
  const m = DR.monthly || {};
  function inp(field, val, auto = false) {
    const v = val != null ? val : '';
    return `<input class="dre-inp${auto ? ' auto-val' : ''}" data-field="${field}" type="number" step="0.01" value="${typeof val === 'number' ? val.toFixed(2) : ''}" placeholder="${auto ? '(auto)' : '0,00'}">`;
  }
  function inpPct(field, val) {
    return `<input class="dre-inp" data-field="${field}" type="number" step="0.01" value="${val != null ? val : ''}" placeholder="0,00">`;
  }

  const receita_mx_flag = m.receita_bruta == null && DR.receita_microvix != null;
  const cmv_mx_flag     = m.cmv_abs == null && DR.cmv_microvix != null;

  const fmtBRL = v => v != null ? 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';

  body.innerHTML = `<div class="dre-resultado">
    <div class="dre-table-wrap">
      <table class="dre-table">
        ${section('(+) RECEITA OPERACIONAL')}
        ${row('Venda de Produtos', c.receita_bruta)}
        ${section('(-) DEDUÇÕES DA RECEITA')}
        ${row('SIMPLES Nacional', -c.simples, { sub: true })}
        ${row('ICMS Difal', -c.icms_difal, { sub: true })}
        ${total('(=) RECEITA LÍQUIDA', c.receita_liquida)}
        ${section('(-) CUSTOS DAS VENDAS')}
        ${row('CMV', -c.cmv, { sub: true })}
        ${row('Embalagens', -c.embalagens, { sub: true })}
        ${total('(=) LUCRO BRUTO', c.lucro_bruto)}
        ${section('(-) DESPESAS OPERACIONAIS')}
        ${row('SALÁRIOS', -c.total_salarios)}
        ${row('Salários Fixos', -c.salarios_fixos, { sub: true })}
        ${row('Comissões', -c.comissoes, { sub: true })}
        ${row('Encargos', -c.encargos, { sub: true })}
        ${row('Escritório', -c.escritorio, { sub: true })}
        ${row('Premiações', -c.premiacoes, { sub: true })}
        ${row('PONTO COMERCIAL', -c.total_ponto)}
        ${row('Aluguel Mínimo', -c.aluguel_min, { sub: true })}
        ${row('Aluguel Percentual', -c.aluguel_pct, { sub: true })}
        ${row('Condomínio', -c.condominio, { sub: true })}
        ${row('FPP', -c.fpp, { sub: true })}
        ${row('Ar Condicionado', -c.ar_cond, { sub: true })}
        ${row('IPTU', -c.iptu, { sub: true })}
        ${row('Energia Elétrica', -c.energia, { sub: true })}
        ${row('ADMINISTRATIVO', -c.total_adm)}
        ${row('Caixinha', -c.caixinha, { sub: true })}
        ${row('Sistema ERP', -c.sistema_erp, { sub: true })}
        ${row('Contabilidade', -c.contab, { sub: true })}
        ${row('Seguro', -c.seguro, { sub: true })}
        ${row('Plano de Saúde', -c.plano_saude, { sub: true })}
        ${row('Despesas Diversas', -c.diversas, { sub: true })}
        ${row('Telefone/Internet', -c.telefone, { sub: true })}
        ${row('MARKETING', -c.publicidade)}
        ${row('Publicidade', -c.publicidade, { sub: true })}
        ${row('DESPESAS FINANCEIRAS', -c.total_fin_op)}
        ${row('Desconto Maquineta', -c.desc_maquineta, { sub: true })}
        ${row('Tarifa Rede', -c.tarifa_rede, { sub: true })}
        ${total('(=) RESULTADO OPERACIONAL', c.resultado_op)}
        ${section('(-) RESULTADO FINANCEIRO')}
        ${row('Juros', -c.juros, { sub: true })}
        ${row('Empréstimos', -c.emprestimos, { sub: true })}
        ${total('(=) RESULTADO LÍQUIDO', c.resultado_liq, { cls: 'dre-resultado-liq' })}
      </table>
    </div>
    <div class="dre-inputs">
      <div class="dre-inp-section">Receita
        ${DR.receita_microvix != null ? `<span class="dre-mx-badge">Microvix: ${fmtBRL(DR.receita_microvix)}</span>` : ''}
      </div>
      <div class="dre-inp-row">
        <label class="${receita_mx_flag ? 'dre-inp-auto' : ''}">Receita Bruta ${receita_mx_flag ? '(Microvix)' : ''}</label>
        ${inp('receita_bruta', m.receita_bruta, receita_mx_flag)}
      </div>
      ${DR.receita_microvix != null && m.receita_bruta != null ? `<div class="dre-mx-apply-row"><button class="dre-mx-apply" id="dreApplyReceita">← Usar Microvix (${fmtBRL(DR.receita_microvix)})</button></div>` : ''}
      <div class="dre-inp-section">Deduções</div>
      <div class="dre-inp-row"><label>SIMPLES (R$) <small style="font-size:.7rem;color:var(--muted)">${DR.config?.simples_pct || 0}%</small></label>${inp('simples_abs', m.simples_abs)}</div>
      <div class="dre-inp-row"><label>ICMS Difal</label>${inp('icms_difal', m.icms_difal)}</div>
      <div class="dre-inp-section">Custos
        ${DR.cmv_microvix != null ? `<span class="dre-mx-badge">Microvix: ${fmtBRL(DR.cmv_microvix)}</span>` : ''}
      </div>
      <div class="dre-inp-row"><label>CMV (R$) ${cmv_mx_flag ? '<span class="dre-inp-auto">(Microvix)</span>' : `<small style="font-size:.7rem;color:var(--muted)">${DR.config?.cmv_pct || 0}%</small>`}</label>${inp('cmv_abs', m.cmv_abs, cmv_mx_flag)}</div>
      ${DR.cmv_microvix != null && m.cmv_abs != null ? `<div class="dre-mx-apply-row"><button class="dre-mx-apply" id="dreApplyCmv">← Usar Microvix (${fmtBRL(DR.cmv_microvix)})</button></div>` : ''}
      <div class="dre-inp-row"><label>Embalagens</label>${inp('embalagens', m.embalagens)}</div>
      <div class="dre-inp-section">Salários</div>
      <div class="dre-inp-row"><label>Salários Fixos <small style="font-size:.7rem;color:var(--muted)">(config)</small></label>${inp('salarios_fixos', m.salarios_fixos)}</div>
      <div class="dre-inp-row"><label>Comissões <small style="font-size:.7rem;color:var(--muted)">${DR.config?.comissao_pct || 0}%</small></label>${inp('comissoes', m.comissoes)}</div>
      <div class="dre-inp-row"><label>Encargos <small style="font-size:.7rem;color:var(--muted)">${DR.config?.encargos_pct || 0}%</small></label>${inp('encargos', m.encargos)}</div>
      <div class="dre-inp-row"><label>Escritório <small style="font-size:.7rem;color:var(--muted)">${DR.config?.escritorio_pct || 0}%</small></label>${inp('escritorio', m.escritorio)}</div>
      <div class="dre-inp-row"><label>Premiações</label>${inp('premiacoes', m.premiacoes)}</div>
      <div class="dre-inp-section">Ponto Comercial</div>
      <div class="dre-inp-row"><label>Aluguel Mínimo <small style="font-size:.7rem;color:var(--muted)">(config)</small></label>${inp('aluguel_min', m.aluguel_min)}</div>
      <div class="dre-inp-row"><label>Aluguel Percentual</label>${inp('aluguel_pct', m.aluguel_pct)}</div>
      <div class="dre-inp-section">Administrativo</div>
      <div class="dre-inp-row"><label>Caixinha</label>${inp('caixinha', m.caixinha)}</div>
      <div class="dre-inp-row"><label>Despesas Diversas</label>${inp('diversas', m.diversas)}</div>
      <div class="dre-inp-row"><label>Seguro</label>${inp('seguro', m.seguro)}</div>
      <div class="dre-inp-section">Financeiro</div>
      <div class="dre-inp-row"><label>Desconto Maquineta <small style="font-size:.7rem;color:var(--muted)">${DR.config?.desc_maquineta_pct || 0}%</small></label>${inp('desc_maquineta', m.desc_maquineta)}</div>
      <div class="dre-inp-row"><label>Tarifa Rede</label>${inp('tarifa_rede', m.tarifa_rede)}</div>
      <div class="dre-inp-row"><label>Publicidade</label>${inp('publicidade', m.publicidade)}</div>
      <div class="dre-inp-section">Resultado Financeiro</div>
      <div class="dre-inp-row"><label>Juros</label>${inp('juros', m.juros)}</div>
      <div class="dre-inp-row"><label>Empréstimos</label>${inp('emprestimos', m.emprestimos)}</div>
      <div class="dre-save-bar">
        <button class="dre-save-btn" id="dreSaveBtn">Salvar</button>
      </div>
    </div>
  </div>`;

  body.querySelector('#dreApplyReceita')?.addEventListener('click', () => {
    DR.monthly.receita_bruta = null;
    renderDreResultado(body);
  });
  body.querySelector('#dreApplyCmv')?.addEventListener('click', () => {
    DR.monthly.cmv_abs = null;
    renderDreResultado(body);
  });

  // Live recalc on input change
  body.querySelectorAll('.dre-inp').forEach(inp => {
    inp.addEventListener('input', () => {
      const v = parseFloat(inp.value);
      DR.monthly[inp.dataset.field] = isNaN(v) ? null : v;
      renderDreResultado(body);
    });
  });

  body.querySelector('#dreSaveBtn').addEventListener('click', async () => {
    try {
      await apiFetch('PUT', `/api/dre/${DR.ano}/${DR.mes}/${DR.loja}`, DR.monthly);
      toast('DRE salva ✓');
    } catch(e) { toast('Erro: ' + e.message, true); }
  });
}

function renderDreConfig(body) {
  const c = DR.config || {};
  const staff = c.staff || [];

  function cfgRow(label, field, pct = false) {
    const v = c[field] != null ? c[field] : '';
    return `<div class="dre-config-row">
      <label>${label}</label>
      <input class="dre-config-inp" data-cfield="${field}" type="number" step="${pct ? '0.01' : '1'}" value="${v}" placeholder="0">
    </div>`;
  }

  body.innerHTML = `<div class="dre-config">
    <div class="dre-config-grid">
      <div class="dre-config-section">
        <div class="dre-config-section-title">Taxas (%)</div>
        ${cfgRow('SIMPLES (%)', 'simples_pct', true)}
        ${cfgRow('CMV (%)', 'cmv_pct', true)}
        ${cfgRow('Comissão (%)', 'comissao_pct', true)}
        ${cfgRow('Encargos sobre Folha (%)', 'encargos_pct', true)}
        ${cfgRow('Escritório rateio (%)', 'escritorio_pct', true)}
        ${cfgRow('Desconto Maquineta (%)', 'desc_maquineta_pct', true)}
        <div class="dre-config-section-title" style="margin-top:1rem">Ponto Comercial</div>
        ${cfgRow('Aluguel Mínimo', 'aluguel_min')}
        ${cfgRow('Condomínio', 'condominio')}
        ${cfgRow('FPP', 'fpp')}
        ${cfgRow('Ar Condicionado', 'ar_cond')}
        ${cfgRow('IPTU', 'iptu')}
        ${cfgRow('Energia Elétrica', 'energia')}
      </div>
      <div class="dre-config-section">
        <div class="dre-config-section-title">Administrativo</div>
        ${cfgRow('Sistema ERP', 'sistema_erp')}
        ${cfgRow('Contabilidade', 'contab')}
        ${cfgRow('Plano de Saúde', 'plano_saude')}
        ${cfgRow('Telefone/Internet', 'telefone')}
        <div class="dre-config-section-title" style="margin-top:1rem">Quadro de Pessoal (Padrão)</div>
        <table class="dre-staff-table">
          <thead><tr><th>Qnt</th><th>Função</th><th>Salário Fixo</th><th></th></tr></thead>
          <tbody id="dreStaffBody">
            ${staff.map((e, i) => `<tr>
              <td><input type="number" data-si="${i}" data-sk="qnt" value="${e.qnt || 1}" min="1" style="width:45px"></td>
              <td><input type="text" data-si="${i}" data-sk="funcao" value="${e.funcao || ''}"></td>
              <td><input type="number" data-si="${i}" data-sk="fixo" value="${e.fixo || 0}" step="0.01"></td>
              <td><button class="dre-staff-del-btn" data-si="${i}">✕</button></td>
            </tr>`).join('')}
          </tbody>
        </table>
        <button class="dre-staff-add-btn" id="dreStaffAdd">+ Linha</button>
      </div>
    </div>
    <div class="dre-save-bar">
      <button class="dre-save-btn" id="dreConfigSaveBtn">Salvar Configuração</button>
    </div>
  </div>`;

  body.querySelectorAll('.dre-config-inp').forEach(inp => {
    inp.addEventListener('change', () => {
      DR.config[inp.dataset.cfield] = parseFloat(inp.value) || 0;
    });
  });

  function wireStaff() {
    body.querySelectorAll('[data-si]').forEach(inp => {
      inp.addEventListener('change', () => {
        const i = parseInt(inp.dataset.si);
        const k = inp.dataset.sk;
        if (!DR.config.staff) DR.config.staff = [];
        if (!DR.config.staff[i]) DR.config.staff[i] = {};
        DR.config.staff[i][k] = k === 'funcao' ? inp.value : (parseFloat(inp.value) || 0);
      });
    });
    body.querySelectorAll('.dre-staff-del-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const i = parseInt(btn.dataset.si);
        DR.config.staff.splice(i, 1);
        renderDreConfig(body);
      });
    });
  }
  wireStaff();

  body.querySelector('#dreStaffAdd').addEventListener('click', () => {
    if (!DR.config.staff) DR.config.staff = [];
    DR.config.staff.push({ qnt: 1, funcao: '', fixo: 0 });
    renderDreConfig(body);
  });

  body.querySelector('#dreConfigSaveBtn').addEventListener('click', async () => {
    try {
      await apiFetch('PUT', `/api/dre/config/${DR.loja}`, DR.config);
      toast('Configuração salva ✓');
    } catch(e) { toast('Erro: ' + e.message, true); }
  });
}

function renderDreHistorico(body) {
  body.innerHTML = `<div class="dre-historico"><p style="color:var(--muted);font-size:.82rem">Carregando…</p></div>`;
  apiFetch('GET', `/api/dre/historico/${DR.loja}`).then(docs => {
    if (!docs.length) { body.innerHTML = `<div class="dre-historico"><p style="color:var(--muted);font-size:.82rem">Nenhum registro salvo.</p></div>`; return; }
    const rows = docs.map(doc => {
      const cfg = DR.config || {};
      const c = dreCalc(doc, cfg, 0);
      const mesLabel = `${MONTHS_PT[doc.mes - 1].slice(0,3)}/${String(doc.ano).slice(2)}`;
      return `<tr>
        <td>${mesLabel}</td>
        <td>${dreR(c.receita_bruta)}</td>
        <td>${dreR(c.lucro_bruto)}</td>
        <td>${dreR(c.resultado_op)}</td>
        <td>${dreR(c.resultado_liq)}</td>
        <td>${c.receita_bruta ? (c.resultado_liq / c.receita_bruta * 100).toFixed(1) + '%' : '—'}</td>
      </tr>`;
    }).join('');
    body.innerHTML = `<div class="dre-historico">
      <table class="dre-hist-table">
        <thead><tr><th style="text-align:left">Mês</th><th>Receita</th><th>Lucro Bruto</th><th>Resultado Op.</th><th>Resultado Líq.</th><th>Margem</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  }).catch(e => { body.innerHTML = `<div class="dre-historico"><p style="color:var(--down)">Erro: ${e.message}</p></div>`; });
}

async function loadDreData() {
  const body = document.getElementById('dreBody');
  body.innerHTML = `<div style="padding:2rem;color:var(--muted);font-size:.82rem">Carregando…</div>`;
  try {
    const data = await apiFetch('GET', `/api/dre/${DR.ano}/${DR.mes}/${DR.loja}`);
    DR.monthly = data.monthly || {};
    DR.config  = data.config  || {};
    DR.receita_microvix = data.receita_microvix;
    DR.cmv_microvix     = data.cmv_microvix;
    renderDreTab();
  } catch(e) {
    body.innerHTML = `<div style="padding:2rem;color:var(--down)">Erro: ${e.message}</div>`;
  }
}

function renderDreTab() {
  const body = document.getElementById('dreBody');
  document.querySelectorAll('.dre-tab').forEach(t => t.classList.toggle('active', t.dataset.dtab === DR.tab));
  if (DR.tab === 'resultado') renderDreResultado(body);
  else if (DR.tab === 'config') renderDreConfig(body);
  else renderDreHistorico(body);
}

function openDreModal() {
  document.getElementById('dreOverlay').classList.remove('hidden');
  _updateDreMesLabel();
  loadDreData();
}
function closeDreModal() {
  document.getElementById('dreOverlay').classList.add('hidden');
}
function _updateDreMesLabel() {
  document.getElementById('dreMesLabel').textContent = `${MONTHS_PT[DR.mes - 1]} ${DR.ano}`;
}

function initDreModal() {
  document.getElementById('dreBtn')?.addEventListener('click', openDreModal);
  document.getElementById('dreClose').addEventListener('click', closeDreModal);
  document.getElementById('dreOverlay').addEventListener('click', e => { if (e.target.id === 'dreOverlay') closeDreModal(); });

  // Populate loja select
  const sel = document.getElementById('dreLojaSelect');
  dreLojas().forEach(([k, v]) => {
    const opt = document.createElement('option');
    opt.value = k; opt.textContent = v.label;
    sel.appendChild(opt);
  });
  sel.value = DR.loja;
  sel.addEventListener('change', () => { DR.loja = sel.value; loadDreData(); });

  document.getElementById('drePrev').addEventListener('click', () => {
    DR.mes--; if (DR.mes < 1) { DR.mes = 12; DR.ano--; }
    _updateDreMesLabel(); loadDreData();
  });
  document.getElementById('dreNext').addEventListener('click', () => {
    DR.mes++; if (DR.mes > 12) { DR.mes = 1; DR.ano++; }
    _updateDreMesLabel(); loadDreData();
  });

  document.querySelectorAll('.dre-tab').forEach(btn => {
    btn.addEventListener('click', () => { DR.tab = btn.dataset.dtab; renderDreTab(); });
  });
}

// ── Menu superior por categoria ─────────────────────────────────────────────
function initNavCategorias() {
  const triggers = document.querySelectorAll('.nav-cat-trigger');
  triggers.forEach(trigger => {
    trigger.addEventListener('click', (e) => {
      e.stopPropagation();
      const drop = trigger.nextElementSibling;
      const wasOpen = drop.classList.contains('nav-cat-open');
      document.querySelectorAll('.nav-cat-dropdown.nav-cat-open').forEach(d => d.classList.remove('nav-cat-open'));
      document.querySelectorAll('.nav-cat-trigger.nav-cat-open').forEach(t => t.classList.remove('nav-cat-open'));
      if (!wasOpen) { drop.classList.add('nav-cat-open'); trigger.classList.add('nav-cat-open'); }
    });
  });
  document.addEventListener('click', () => {
    document.querySelectorAll('.nav-cat-dropdown.nav-cat-open').forEach(d => d.classList.remove('nav-cat-open'));
    document.querySelectorAll('.nav-cat-trigger.nav-cat-open').forEach(t => t.classList.remove('nav-cat-open'));
  });
  // Fecha o dropdown ao escolher um item, sem interferir no clique do botão original
  document.querySelectorAll('.nav-cat-dropdown').forEach(drop => {
    drop.addEventListener('click', () => {
      drop.classList.remove('nav-cat-open');
      drop.previousElementSibling?.classList.remove('nav-cat-open');
      fechaGaveta();   // no celular o item escolhido também fecha a gaveta
    });
  });

  // ── Gaveta do celular ──────────────────────────────────────────────────
  // Em tela estreita as seis categorias não cabem lado a lado, então a linha 2
  // inteira vira uma gaveta que o hambúrguer abre. O CSS é quem decide quando:
  // aqui só se liga e desliga a classe no <body>.
  const toggle = document.getElementById('navToggle');
  const scrim  = document.getElementById('navScrim');

  function fechaGaveta() {
    if (!document.body.classList.contains('nav-aberto')) return;
    document.body.classList.remove('nav-aberto');
    toggle?.setAttribute('aria-expanded', 'false');
    document.querySelectorAll('.nav-cat-dropdown.nav-cat-open').forEach(d => d.classList.remove('nav-cat-open'));
    document.querySelectorAll('.nav-cat-trigger.nav-cat-open').forEach(t => t.classList.remove('nav-cat-open'));
  }

  toggle?.addEventListener('click', (e) => {
    e.stopPropagation();   // senão o listener global fecharia no mesmo clique
    const abrindo = !document.body.classList.contains('nav-aberto');
    if (abrindo) {
      document.body.classList.add('nav-aberto');
      toggle.setAttribute('aria-expanded', 'true');
    } else fechaGaveta();
  });

  scrim?.addEventListener('click', fechaGaveta);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') fechaGaveta(); });
  // Voltou para tela larga com a gaveta aberta: a linha 2 volta a ser barra.
  window.addEventListener('resize', () => { if (window.innerWidth > 820) fechaGaveta(); });
}

// ── Init ───────────────────────────────────────────────────────────────────
function init() {
  if (window.INDEVA_STANDALONE) { initStandalone(); return; }
  initLoginForm();
  initNavCategorias();
  initPerfModal();
  initDailyModal();
  initCaixaConf();
  initFolgasModal();
  initWeightsModal();
  initWeeklyModal();
  initFuncionariosModal();
  initCampanhasModal();
  initDadosLojasModal();
  initIndevaModal();
  initLojaAcaoModal();
  initBoletasModal();
  initUsersModal();
  initDreModal();
  initJustificativaModal();
  document.getElementById('logoutBtn').addEventListener('click', logout);
  const btnTema = document.getElementById('themeBtn');
  if (btnTema) {
    btnTema.addEventListener('click', alternaTema);
    // Sincroniza o ícone: o tema foi aplicado antes de o DOM existir.
    aplicaTema(document.documentElement.getAttribute('data-theme'));
  }
  document.getElementById('btnPrev').addEventListener('click', () => navigate(-1));
  document.getElementById('btnNext').addEventListener('click', () => navigate(1));

  const resetToken = new URLSearchParams(location.search).get('reset');
  if (resetToken) {
    showResetPasswordPage(resetToken);
  } else {
    checkAuth();
  }
}

init();
