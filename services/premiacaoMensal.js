// Prêmios de campanha por % sobre a meta (modal Campanhas do gestão) — 01/12/2026.
// Só calcula quem ganha; não lança nada sozinho na folha (a tela /premiacoes
// lista o que lançar à mão).
//
// Primeira campanha: dezembro/2026, com as regras de "Premiações DEZEMBRO 26":
//   loja ≥ 100% da meta  → gerente R$ 2.000 · caixa R$ 300
//   vendedores           → 1º lugar DE CADA LOJA = MAIOR VALOR VENDIDO da loja entre
//                          quem passou de 100% da meta individual R$ 1.000
//                          todo vendedor ≥ 100% da meta individual R$ 500
//                          (o 1º lugar leva só o dele, salvo com "acumula")
//   loja com maior %     → confraternização: CANCELADA em 01/12/2026 (padrão R$ 0;
//                          só aparece se a campanha puser um valor)
// Vale de 01/12 a 31/12. Bater a meta é sempre % sobre a meta; só o 1º lugar
// olha o valor vendido (Leonardo, 01/12/2026). Valores e limiar ficam na
// campanha (campaign.premios) e são editáveis no formulário da campanha.
//
// Quem concorre segue a premiação semanal (calcPremiacaoSemanal no server.js):
// vendedor, sub-gerente e gerente vendedor concorrem como vendedor; gerente e
// gerente vendedor levam o prêmio de gerente; cargo com "caixa" leva o de caixa;
// supervisor/sócio fica de fora. Precisa estar na loja e com vínculo no último dia
// do mês (desligado antes não recebe).
//
// Mês em curso: o % de referência é o projetado (a tela mostra quem está "no ritmo");
// mês fechado: o % realizado, e só aí o prêmio vira "ganho".

const PADRAO = Object.freeze({
  limiar: 100, gerente: 2000, caixa: 300, primeiro: 1000, acima: 500,
  acumula: false, confraternizacao: 0,
});

const num = (v, padrao) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : padrao;
};

function normalizarConfig(c = {}) {
  return {
    ativa: c.ativa !== false,
    nome: String(c.nome || '').trim().slice(0, 80),
    limiar: num(c.limiar, PADRAO.limiar) || PADRAO.limiar,
    gerente: num(c.gerente, PADRAO.gerente),
    caixa: num(c.caixa, PADRAO.caixa),
    primeiro: num(c.primeiro, PADRAO.primeiro),
    acima: num(c.acima, PADRAO.acima),
    acumula: c.acumula === true,
    confraternizacao: num(c.confraternizacao, PADRAO.confraternizacao),
  };
}

// Mesmas regras de cargo da premiação semanal
function tipoCargo(cargo) {
  const t = String(cargo || '').toLowerCase();
  if (/supervisor|sócio|socio/.test(t)) return 'supervisor';
  const gvend = /g\.?\s*vend/.test(t) || /gerente\s+vend/.test(t);
  if (/^sub/.test(t) && /gerente/.test(t)) return 'subger';
  if (gvend) return 'gvend';
  if (/gerente/.test(t)) return 'gerente';
  if (/caixa/.test(t)) return 'caixa';
  return 'outro';
}

const r1 = v => v == null ? null : Math.round(v * 10) / 10;
const fmtPct = v => `${String(r1(v)).replace('.', ',')}%`;

// lojas:   [{ board, label, meta, venda, projecao, pct, pctProj }]
// pessoas: [{ id, nome, board, cargo, isVendedor, omni, meta, venda, projecao, pct, pctProj, ativoNoFim, naLojaNoFim }]
function calcular({ lojas = [], pessoas = [], fechado = false, config }) {
  const cfg = normalizarConfig(config);
  const ref = x => (fechado ? x.pct : x.pctProj) ?? null;
  const bate = p => p != null && p >= cfg.limiar;
  const status = ganhou => ganhou ? (fechado ? 'ganho' : 'no ritmo') : (fechado ? 'perdido' : 'abaixo');

  const lojasOut = lojas.filter(l => l.meta > 0).map(l => ({ ...l, ref: ref(l), bateu: bate(ref(l)) }))
    .sort((a, b) => (b.ref ?? -1) - (a.ref ?? -1));
  const bateuLoja = new Map(lojasOut.map(l => [l.board, l.bateu]));
  const topLoja = lojasOut.find(l => l.bateu);
  const campeas = topLoja && cfg.confraternizacao > 0 ? lojasOut.filter(l => l.bateu && r1(l.ref) === r1(topLoja.ref)) : [];
  for (const l of lojasOut) l.campea = campeas.includes(l);

  const premios = [];
  const premio = (p, tipo, valor, detalhe) => {
    if (!(valor > 0)) return;
    premios.push({ empId: p.id, nome: p.nome, board: p.board, tipo, valor, detalhe, status: status(true) });
  };
  const elegivelNoFim = p => p.ativoNoFim !== false && p.naLojaNoFim !== false;

  // Vendedores
  const vendedores = pessoas.filter(p => {
    const t = tipoCargo(p.cargo);
    if (t === 'supervisor' || p.omni) return false;
    return t === 'gvend' || t === 'subger' || (t !== 'gerente' && p.isVendedor !== false);
  }).filter(p => p.meta > 0)
    .map(p => ({ ...p, ref: ref(p), elegivel: elegivelNoFim(p) }))
    .sort((a, b) => (b.ref ?? -1) - (a.ref ?? -1));

  // 1º lugar DE CADA LOJA: o MAIOR VALOR VENDIDO da loja entre quem passou da
  // meta individual (mês em curso: o vendido projetado; fechado: o realizado)
  const valorRef = v => (fechado ? v.venda : (v.projecao ?? v.venda)) || 0;
  const concorrem = vendedores.filter(v => v.elegivel && bate(v.ref));
  const topoLoja = new Map();
  for (const v of concorrem) topoLoja.set(v.board, Math.max(topoLoja.get(v.board) || 0, valorRef(v)));
  const primeiros = concorrem.filter(v => topoLoja.get(v.board) > 0 && Math.round(valorRef(v)) === Math.round(topoLoja.get(v.board)));
  const brl0 = v => 'R$ ' + Math.round(v).toLocaleString('pt-BR');
  for (const v of vendedores) {
    v.primeiro = primeiros.includes(v);
    v.bateu = bate(v.ref);
    v.premios = [];
    if (!v.elegivel) continue;
    if (v.primeiro) { v.premios.push('primeiro'); premio(v, 'primeiro', cfg.primeiro, `${brl0(valorRef(v))} vendidos (${fmtPct(v.ref)} da meta), maior venda da loja`); }
    if (v.bateu && (!v.primeiro || cfg.acumula)) { v.premios.push('acima'); premio(v, 'acima', cfg.acima, `${fmtPct(v.ref)} da meta`); }
  }

  // Gerente e caixa: loja que bateu a meta
  const equipeLoja = [];
  for (const p of pessoas) {
    const t = tipoCargo(p.cargo);
    const tipo = (t === 'gerente' || t === 'gvend') ? 'gerente' : (t === 'caixa' ? 'caixa' : null);
    if (!tipo) continue;
    const l = lojasOut.find(x => x.board === p.board);
    const ganhou = !!bateuLoja.get(p.board) && elegivelNoFim(p);
    equipeLoja.push({ id: p.id, nome: p.nome, board: p.board, cargo: p.cargo, tipo, elegivel: elegivelNoFim(p), ganhou });
    if (ganhou) premio(p, tipo, cfg[tipo], `loja ${fmtPct(l.ref)} da meta`);
  }

  const total = Math.round(premios.reduce((s, x) => s + x.valor, 0) * 100) / 100;
  return {
    config: cfg, fechado,
    lojas: lojasOut, vendedores, equipeLoja, premios,
    campeas: campeas.map(l => ({ board: l.board, label: l.label, ref: l.ref, valor: cfg.confraternizacao, status: status(true) })),
    total,
  };
}

module.exports = { PADRAO, normalizarConfig, tipoCargo, calcular };
