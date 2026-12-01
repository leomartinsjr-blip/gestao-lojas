// Premiação mensal por % sobre a meta (campanha do mês) — 01/12/2026.
//
// Primeira campanha: dezembro/2026, com as regras de "Premiações DEZEMBRO 25":
//   loja ≥ 100% da meta  → gerente R$ 2.000 · caixa R$ 300
//   vendedores           → 1º lugar da rede em % sobre a meta individual (≥ 100%) R$ 1.500
//                          todo vendedor ≥ 100% da meta individual R$ 750
//                          (o 1º lugar não acumula os R$ 750, salvo com "acumula")
//   loja com maior %     → confraternização até R$ 1.000 (fica fora da folha)
// Tudo é sempre % sobre a meta, nunca valor vendido. Valores e limiar ficam na
// config do mês (db.premiacoesMensais['YYYY-MM']) e são editáveis na tela.
//
// Quem concorre segue a premiação semanal (calcPremiacaoSemanal no server.js):
// vendedor, sub-gerente e gerente vendedor concorrem como vendedor; gerente e
// gerente vendedor levam o prêmio de gerente; cargo com "caixa" leva o de caixa;
// supervisor/sócio fica de fora. Precisa estar na loja e com vínculo no último dia
// do mês (desligado antes não recebe).
//
// Mês em curso: o % de referência é o projetado (a tela mostra quem está "no ritmo");
// mês fechado: o % realizado, e só aí o prêmio vira "ganho" e vai para a folha.

const PADRAO = Object.freeze({
  limiar: 100, gerente: 2000, caixa: 300, primeiro: 1500, acima: 750,
  acumula: false, confraternizacao: 1000,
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
  const campeas = topLoja ? lojasOut.filter(l => l.bateu && r1(l.ref) === r1(topLoja.ref)) : [];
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

  const concorrem = vendedores.filter(v => v.elegivel && bate(v.ref));
  const lider = concorrem[0];
  const primeiros = lider ? concorrem.filter(v => r1(v.ref) === r1(lider.ref)) : [];
  for (const v of vendedores) {
    v.primeiro = primeiros.includes(v);
    v.bateu = bate(v.ref);
    v.premios = [];
    if (!v.elegivel) continue;
    if (v.primeiro) { v.premios.push('primeiro'); premio(v, 'primeiro', cfg.primeiro, `${fmtPct(v.ref)} da meta, maior da rede`); }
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

// Linhas para a folha: só mês fechado e campanha salva e ativa
const NOME_TIPO = { primeiro: '1º lugar', acima: 'meta individual', gerente: 'gerente', caixa: 'caixa' };
const RE_LINHA_FOLHA = /^premia[çc][ãa]o mensal/i;
function linhasFolha(resultado) {
  const out = {};
  if (!resultado || !resultado.fechado) return out;
  for (const p of resultado.premios) {
    (out[p.empId] = out[p.empId] || []).push({ nome: `Premiação mensal · ${NOME_TIPO[p.tipo] || p.tipo} (${p.detalhe})`, valor: p.valor, board: p.board, tipo: p.tipo });
  }
  return out;
}

module.exports = { PADRAO, normalizarConfig, tipoCargo, calcular, linhasFolha, RE_LINHA_FOLHA };
