'use strict';
// Pagali (gateway do site desde 30/10/2026): taxas das vendas do mês para a DRE.
// API: https://docs.pagali.com.br (InfraPSP). Só leitura de recebíveis (/v1/payables).
//
// Taxa do mês = fee + anticipationFee dos recebíveis das vendas criadas no mês
// (data da venda, mesma regra da Conferência das lojas — Leonardo, 05/12/2026).
// Valores da API em centavos. Recebível cancelado não conta; os de débito (estorno,
// chargeback) entram com a taxa que a Pagali informar neles.
//
// Chave no Render (nunca no código): PAGALI_API_KEY e PAGALI_API_SECRET. Se a chave
// vier inteira como "chave.segredo", PAGALI_API_KEY sozinha basta.

const BASE = (process.env.PAGALI_URL || 'https://api.pagali.com.br').replace(/\/+$/, '');
const POR_PAGINA = 100;

// Chave e segredo; "chave.segredo" numa variável só também serve
function partes() {
  let k = String(process.env.PAGALI_API_KEY || '').trim();
  let s = String(process.env.PAGALI_API_SECRET || '').trim();
  if (k && !s && k.includes('.')) { const i = k.indexOf('.'); s = k.slice(i + 1); k = k.slice(0, i); }
  // Segredo colado já como "chave.segredo" (o painel da Pagali mostra assim): tira a chave
  if (k && s.startsWith(`${k}.`)) s = s.slice(k.length + 1);
  else if (s.includes('.') && !k.includes('.')) {
    const i = s.indexOf('.');
    if (i === k.length || i === 21) s = s.slice(i + 1);
  }
  return k ? { k, s } : null;
}
const configurado = () => !!partes();

// A doc aceita "Bearer chave.segredo" e "Basic chave:segredo". Tenta os formatos e
// guarda o que funcionou (o primeiro testado deu 401 em 05/12/2026).
function cabecalhos() {
  const p = partes();
  if (!p) return [];
  const lista = [];
  // O que funcionou (05/12/2026): a "Key" do painel já vem completa, "ipsp_….segredo",
  // e vai sozinha no Bearer. Ela pode estar em qualquer uma das duas variáveis.
  for (const v of [process.env.PAGALI_API_KEY, process.env.PAGALI_API_SECRET].map(x => String(x || '').trim()))
    if (v.startsWith('ipsp_') && v.includes('.')) lista.push(`Bearer ${v}`);
  if (p.s) {
    lista.push(`Basic ${Buffer.from(`${p.k}:${p.s}`).toString('base64')}`);
    lista.push(`Bearer ${p.k}.${p.s}`);
    // as variáveis já foram coladas trocadas no Render: tenta a ordem inversa também
    lista.push(`Bearer ${p.s}.${p.k}`);
    lista.push(`Basic ${Buffer.from(`${p.s}:${p.k}`).toString('base64')}`);
  } else lista.push(`Bearer ${p.k}`);
  return lista;
}
let cabecalhoBom = null;

// Mês "AAAA-MM" → início e fim em horário de Brasília
// (a API quer UTC com "Z": 00:00 de Brasília = 03:00Z; com "-03:00" deu erro 500)
function periodo(mes) {
  const [a, m] = mes.split('-').map(Number);
  const de = new Date(Date.UTC(a, m - 1, 1, 3, 0, 0, 0));
  const ate = new Date(Date.UTC(a, m, 1, 3, 0, 0, 0) - 1);
  return { de: de.toISOString(), ate: ate.toISOString() };
}

async function chamar(caminho, params) {
  const url = `${BASE}${caminho}?${new URLSearchParams(params)}`;
  const tentativas = cabecalhoBom ? [cabecalhoBom] : cabecalhos();
  let ultimo = null;
  for (const auth of tentativas) {
    const r = await fetch(url, { headers: { Authorization: auth, Accept: 'application/json' }, signal: AbortSignal.timeout(60_000) });
    const txt = await r.text();
    if (r.status === 401 || r.status === 403) { ultimo = `${r.status}: ${txt.slice(0, 200)}`; continue; }
    if (!r.ok) throw new Error(`Pagali ${caminho} respondeu ${r.status}: ${txt.slice(0, 200)}`);
    cabecalhoBom = auth;
    try { return JSON.parse(txt); } catch { throw new Error(`Pagali ${caminho}: resposta não é JSON`); }
  }
  cabecalhoBom = null;
  const p = partes();
  throw new Error(`Pagali ${caminho} recusou a chave (${ultimo}). Chave com ${p ? p.k.length : 0} caracteres, segredo ${p && p.s ? 'presente' : 'ausente'}`);
}

// Lista paginada: a API devolve um array (ou { data: [...] }); para quando vem menos que a página
async function listarTudo(caminho, params, limitePaginas = 200) {
  const tudo = [];
  for (let page = 1; page <= limitePaginas; page++) {
    const r = await chamar(caminho, { ...params, page, pageSize: POR_PAGINA });
    const lista = Array.isArray(r) ? r : Array.isArray(r?.data) ? r.data : Array.isArray(r?.items) ? r.items : [];
    tudo.push(...lista);
    if (lista.length < POR_PAGINA) return tudo;
  }
  throw new Error(`Pagali ${caminho}: mais de ${limitePaginas} páginas — período grande demais`);
}

// Soma pura (testável): recebíveis → totais em reais
function somarTaxas(payables) {
  const t = { taxa: 0, antecipacao: 0, bruto: 0, recebiveis: 0, porMetodo: {}, debitos: 0 };
  for (const p of payables || []) {
    if (p.status === 'canceled') continue;
    if (p.isTransactionOwner === false) continue;
    const fee = Number(p.fee) || 0, ant = Number(p.anticipationFee) || 0, amt = Number(p.amount) || 0;
    t.taxa += fee; t.antecipacao += ant;
    t.bruto += p.type === 'debit' ? -amt : amt;
    if (p.type === 'debit') t.debitos++;
    t.recebiveis++;
    const m = (t.porMetodo[p.method || 'outro'] ||= { taxa: 0, antecipacao: 0, bruto: 0 });
    m.taxa += fee; m.antecipacao += ant; m.bruto += p.type === 'debit' ? -amt : amt;
  }
  const reais = c => Math.round(c) / 100;
  const porMetodo = Object.fromEntries(Object.entries(t.porMetodo).map(([k, v]) =>
    [k, { taxa: reais(v.taxa), antecipacao: reais(v.antecipacao), bruto: reais(v.bruto) }]));
  return { total: reais(t.taxa + t.antecipacao), taxa: reais(t.taxa), antecipacao: reais(t.antecipacao),
    bruto: reais(t.bruto), recebiveis: t.recebiveis, debitos: t.debitos, porMetodo };
}

async function taxasDoMes(mes) {
  if (!configurado()) return null;
  const { de, ate } = periodo(mes);
  const payables = await listarTudo('/v1/payables', { createdAtGte: de, createdAtLte: ate });
  return { mes, ...somarTaxas(payables), lidoEm: new Date().toISOString() };
}

// Formato de um valor sem expor o conteúdo
const formato = v => ({ tamanho: v.length, comecaIpsp: v.startsWith('ipsp_'), pontos: [...v].map((c, i) => c === '.' ? i : -1).filter(i => i >= 0),
  doisPontos: v.includes(':'), espacos: /\s/.test(v), prefixo: (v.match(/^[a-z]+_/) || [''])[0] });

// Testa cada formato de autenticação em produção e sandbox (só o status, sem segredo).
// Tenta as duas ordens (os valores já foram colados trocados) e cada valor sozinho.
async function testarAutenticacao() {
  const A = String(process.env.PAGALI_API_KEY || '').trim(), B = String(process.env.PAGALI_API_SECRET || '').trim();
  const b64 = (x, y) => Buffer.from(`${x}:${y}`).toString('base64');
  const variantes = [
    ['Bearer KEY.SECRET', `Bearer ${A}.${B}`], ['Bearer SECRET.KEY', `Bearer ${B}.${A}`],
    ['Basic b64(KEY:SECRET)', `Basic ${b64(A, B)}`], ['Basic b64(SECRET:KEY)', `Basic ${b64(B, A)}`],
    ['Bearer KEY', `Bearer ${A}`], ['Bearer SECRET', `Bearer ${B}`],
  ];
  const out = { chave: formato(A), segredo: formato(B), testes: [] };
  for (const base of ['https://api.pagali.com.br']) {
    for (const [nome, auth] of variantes) {
      try {
        const r = await fetch(`${base}/v1/merchants/me`, { headers: { Authorization: auth, Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
        out.testes.push({ formato: nome, status: r.status });
        if (r.ok) { cabecalhoBom = auth; break; }
      } catch (e) { out.testes.push({ formato: nome, erro: e.message.slice(0, 80) }); }
    }
  }
  return out;
}

async function testarAutenticacaoAntigo() {
  const p = partes();
  const nomes = p && p.s ? ['Basic base64(chave:segredo)', 'Bearer chave.segredo', 'Basic chave:segredo'] : ['Bearer chave'];
  const out = { chave: p ? { tamanhoChave: p.k.length, temSegredo: !!p.s, tamanhoSegredo: p.s ? p.s.length : 0 } : null, testes: [] };
  for (const base of ['https://api.pagali.com.br', 'https://api.sandbox.pagali.com.br']) {
    for (const [i, auth] of cabecalhos().entries()) {
      try {
        const r = await fetch(`${base}/v1/merchants/me`, { headers: { Authorization: auth, Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
        const txt = (await r.text()).slice(0, 120);
        out.testes.push({ base, formato: nomes[i], status: r.status, resposta: r.ok ? 'ok' : txt });
      } catch (e) { out.testes.push({ base, formato: nomes[i], erro: e.message.slice(0, 80) }); }
    }
  }
  return out;
}

// Diagnóstico só de leitura: quais endpoints respondem e o formato da resposta
async function diagnostico(mes) {
  const { de, ate } = periodo(mes);
  const testes = [
    ['/v1/merchants/me', {}], ['/v1/balance', {}],
    ['/v1/transactions', { page: 1, pageSize: 1 }],
    ['/v1/payables', { page: 1, pageSize: 1 }],
    ['/v1/payables', { page: 1, pageSize: 1, createdAtGte: de, createdAtLte: ate }],
    ['/v1/payable-summary', { paymentDateGte: de, paymentDateLte: ate }],
  ];
  const out = [];
  for (const [c, p] of testes) {
    try {
      const r = await chamar(c, p);
      const amostra = Array.isArray(r) ? r[0] : Array.isArray(r?.data) ? r.data[0] : r;
      out.push({ caminho: c, params: Object.keys(p), ok: true, forma: Array.isArray(r) ? `array(${r.length})` : Object.keys(r || {}).slice(0, 12),
        campos: amostra && typeof amostra === 'object' ? Object.keys(amostra).slice(0, 25) : null });
    } catch (e) { out.push({ caminho: c, params: Object.keys(p), ok: false, erro: e.message.slice(0, 160) }); }
  }
  return out;
}

module.exports = { configurado, taxasDoMes, somarTaxas, periodo, diagnostico, testarAutenticacao };
