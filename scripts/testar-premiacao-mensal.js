// Testes da premiação mensal por % sobre a meta: node scripts/testar-premiacao-mensal.js
const assert = require('node:assert');
const P = require('../services/premiacaoMensal');

let n = 0;
const t = (nome, fn) => { fn(); n++; console.log('✔', nome); };

const lojas = [
  { board: 'minas', label: 'MINAS', meta: 100000, venda: 112000, pct: 112, pctProj: 112 },
  { board: 'contagem', label: 'CONTAGEM', meta: 100000, venda: 105000, pct: 105, pctProj: 105 },
  { board: 'delrey', label: 'DEL REY', meta: 100000, venda: 90000, pct: 90, pctProj: 90 },
];
const pessoa = (id, board, cargo, pct, extra = {}) => ({ id, nome: 'P' + id, board, cargo, isVendedor: !/^gerente$|caixa/i.test(cargo), meta: 10000, venda: (pct || 0) * 100, pct, pctProj: pct, ativoNoFim: true, naLojaNoFim: true, ...extra });
const pessoas = [
  pessoa(1, 'minas', 'Vendedor', 130),
  pessoa(2, 'minas', 'Vendedor', 101),
  pessoa(3, 'contagem', 'Gerente Vendedor', 120),
  pessoa(4, 'delrey', 'Vendedor', 99.9),
  pessoa(5, 'minas', 'Gerente', null, { meta: 0 }),
  pessoa(6, 'minas', 'Caixa', null, { meta: 0 }),
  pessoa(7, 'delrey', 'Gerente', null, { meta: 0 }),
  pessoa(8, 'delrey', 'Caixa', null, { meta: 0 }),
  pessoa(9, 'contagem', 'Vendedor', 140, { ativoNoFim: false }),   // desligado antes do fim
  pessoa(10, 'contagem', 'Supervisor', 150),
];
const valorDe = (r, id, tipo) => r.premios.filter(p => p.empId === id && (!tipo || p.tipo === tipo)).reduce((s, p) => s + p.valor, 0);

t('mês fechado: prêmios pelas regras de dezembro', () => {
  const r = P.calcular({ lojas, pessoas, fechado: true, config: {} });
  assert.strictEqual(valorDe(r, 1, 'primeiro'), 1000);
  assert.strictEqual(valorDe(r, 1, 'acima'), 0, '1º lugar não acumula por padrão');
  assert.strictEqual(valorDe(r, 2), 500);
  assert.strictEqual(valorDe(r, 3, 'primeiro'), 1000, '1º lugar da Contagem (o 1º lugar é por loja)');
  assert.strictEqual(valorDe(r, 3, 'acima'), 0, '1º lugar leva só o dele');
  assert.strictEqual(valorDe(r, 3, 'gerente'), 2000, 'gerente vendedor leva o de gerente da loja que bateu');
  assert.strictEqual(valorDe(r, 4), 0, '99,9% não bate');
  assert.strictEqual(valorDe(r, 5), 2000);
  assert.strictEqual(valorDe(r, 6), 300);
  assert.strictEqual(valorDe(r, 7), 0, 'loja abaixo da meta');
  assert.strictEqual(valorDe(r, 8), 0);
  assert.strictEqual(valorDe(r, 9), 0, 'desligado antes do fim do mês');
  assert.strictEqual(valorDe(r, 10), 0, 'supervisor fica de fora');
  assert.deepStrictEqual(r.campeas, [], 'confraternização cancelada: padrão R$ 0');
  const rc = P.calcular({ lojas, pessoas, fechado: true, config: { confraternizacao: 1000 } });
  assert.deepStrictEqual(rc.campeas.map(c => c.board), ['minas'], 'com valor, a loja de maior % leva');
  assert.strictEqual(r.total, 1000 + 500 + 1000 + 2000 + 2000 + 300);
  assert.ok(r.premios.every(p => p.status === 'ganho'));
});

t('1º lugar de cada loja é o maior valor vendido entre quem passou da meta, não o maior %', () => {
  // P2 tem só 101% da meta, mas a meta dele é maior: vendeu R$ 25.250 contra R$ 13.000 do P1 (130%)
  const ps = pessoas.map(p => p.id === 2 ? { ...p, meta: 25000, venda: 25250 } : p);
  const r = P.calcular({ lojas, pessoas: ps, fechado: true, config: {} });
  assert.strictEqual(valorDe(r, 2, 'primeiro'), 1000);
  assert.strictEqual(valorDe(r, 2, 'acima'), 0, '1º lugar leva só o dele');
  assert.strictEqual(valorDe(r, 1), 500, 'P1 bateu a meta, leva o de meta individual');
  // quem vendeu mais mas não bateu a meta não concorre
  const ps2 = pessoas.map(p => p.id === 4 ? { ...p, meta: 50000, venda: 49950 } : p);
  assert.strictEqual(valorDe(P.calcular({ lojas, pessoas: ps2, fechado: true, config: {} }), 1, 'primeiro'), 1000);
});

t('acumula: 1º lugar também leva o prêmio de 100%', () => {
  const r = P.calcular({ lojas, pessoas, fechado: true, config: { acumula: true } });
  assert.strictEqual(valorDe(r, 1), 1500);
});

t('mês em curso usa o projetado e marca "no ritmo"', () => {
  const ls = lojas.map(l => ({ ...l, pct: 40, pctProj: l.pctProj }));
  const ps = pessoas.map(p => ({ ...p, pct: 30 }));
  const r = P.calcular({ lojas: ls, pessoas: ps, fechado: false, config: {} });
  assert.strictEqual(valorDe(r, 1, 'primeiro'), 1000);
  assert.ok(r.premios.every(p => p.status === 'no ritmo'));
});

t('sem ninguém acima de 100% não há 1º lugar nem loja campeã', () => {
  const r = P.calcular({ lojas: lojas.map(l => ({ ...l, pct: 95 })), pessoas: pessoas.map(p => ({ ...p, pct: 95 })), fechado: true, config: {} });
  assert.strictEqual(r.premios.length, 0);
  assert.strictEqual(r.campeas.length, 0);
});

t('prêmios por colaborador (mês fechado = ganho)', () => {
  const r = P.calcular({ lojas, pessoas, fechado: true, config: {} });
  const de = id => r.premios.filter(p => p.empId === id);
  assert.strictEqual(de(1).length, 1);
  assert.strictEqual(de(1)[0].detalhe, 'R$ 13.000 vendidos (130% da meta), maior venda da loja');
  assert.ok(r.premios.every(p => p.status === 'ganho'));
  assert.strictEqual(de(3).reduce((s, x) => s + x.valor, 0), 3000);
});

t('config: valores e limiar editáveis', () => {
  const c = P.normalizarConfig({ gerente: '2.500,00', limiar: 105, acumula: true, ativa: false });
  assert.strictEqual(c.gerente, 2500);
  assert.strictEqual(c.limiar, 105);
  assert.strictEqual(c.ativa, false);
  const r = P.calcular({ lojas, pessoas, fechado: true, config: { limiar: 110 } });
  assert.strictEqual(valorDe(r, 2), 0);
  assert.deepStrictEqual(r.lojas.filter(l => l.bateu).map(l => l.board), ['minas']);
});

t('cargos', () => {
  assert.strictEqual(P.tipoCargo('Sub-gerente'), 'subger');
  assert.strictEqual(P.tipoCargo('G. Vendedor'), 'gvend');
  assert.strictEqual(P.tipoCargo('Gerente'), 'gerente');
  assert.strictEqual(P.tipoCargo('Operadora de Caixa'), 'caixa');
  assert.strictEqual(P.tipoCargo('Sócio'), 'supervisor');
});

console.log(`\n${n} testes ok`);
