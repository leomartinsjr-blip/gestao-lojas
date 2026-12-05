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

function credencial() {
  const k = String(process.env.PAGALI_API_KEY || '').trim();
  const s = String(process.env.PAGALI_API_SECRET || '').trim();
  if (!k) return null;
  return s ? `${k}.${s}` : k;
}
const configurado = () => !!credencial();

// Mês "AAAA-MM" → início e fim em horário de Brasília
function periodo(mes) {
  const [a, m] = mes.split('-').map(Number);
  const fim = new Date(Date.UTC(a, m, 0)).getUTCDate();
  return { de: `${mes}-01T00:00:00.000-03:00`, ate: `${mes}-${String(fim).padStart(2, '0')}T23:59:59.999-03:00` };
}

async function chamar(caminho, params) {
  const url = `${BASE}${caminho}?${new URLSearchParams(params)}`;
  const r = await fetch(url, { headers: { Authorization: `Bearer ${credencial()}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(60_000) });
  const txt = await r.text();
  if (!r.ok) throw new Error(`Pagali ${caminho} respondeu ${r.status}: ${txt.slice(0, 200)}`);
  try { return JSON.parse(txt); } catch { throw new Error(`Pagali ${caminho}: resposta não é JSON`); }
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

module.exports = { configurado, taxasDoMes, somarTaxas, periodo };
