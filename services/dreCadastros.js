'use strict';
// Cadastros da DRE/Resultados: custos do escritório e percentuais que antes ficavam
// em planilha. O que é editado aqui vale para todos os meses ainda não finalizados.

const r2 = v => Math.round(v * 100) / 100;
const norm = s => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ');

const SEIS = ['delrey', 'minas', 'contagem', 'estacao', 'tommy', 'lez'];
const CINCO = ['delrey', 'minas', 'contagem', 'tommy', 'lez'];
// Quem pode entrar no rateio dos custos do escritório. O SITE entrou em 05/12/2026
// ("com o site vendendo, distribuir as despesas pra ele também"), desmarcado por padrão.
const RATEIO = [...SEIS, 'site'];

// origem: fixo (valor) · folha (pessoa na folha do board site) · faturas (fornecedor)
const PADRAO = {
  escritorio: [
    // Ingrid é PJ: só férias, 1/3 e 13º (1/12 + 1/36 + 1/12). Laura não tem encargo.
    { id: 'ingrid', nome: 'Ingrid', origem: 'folha', termo: 'INGRID', encargosPct: 19.44, lojas: SEIS },
    { id: 'laura', nome: 'Laura', origem: 'folha', termo: 'LAURA', encargosPct: 0, lojas: SEIS },
    { id: 'sala-aluguel', nome: 'Sala: aluguel e IPTU', origem: 'faturas', termo: 'ED MONTEREY', empresa: 'site', lojas: SEIS },
    { id: 'sala-condominio', nome: 'Sala: condomínio', origem: 'faturas', termo: 'CONDOMINIO SHOPPING', empresa: 'site', lojas: SEIS },
    { id: 'sala-energia', nome: 'Sala: energia', origem: 'faturas', termo: 'CEMIG', empresa: 'site', lojas: SEIS },
    { id: 'plano', nome: 'Plano de saúde Leonardo e Leila', origem: 'fixo', valor: 2249.16, lojas: CINCO },
    { id: 'magnum', nome: 'Magnum (técnico de informática)', origem: 'faturas', termo: 'MAGNUM', lojas: CINCO },
    { id: 'mantuano', nome: 'Mantuano (MN Advogados)', origem: 'fixo', valor: 1401.08, lojas: SEIS },
  ],
  percentuais: { encargos: 29, aluguelPct: 5, icmsSite: 9.31, icmsLez: 8.98, embalagemLez: 1.4, proLabore: 30000 },
  // Retirada de cada sócio. Parte em branco: vale o total de percentuais.proLabore
  socios: [{ nome: 'Leonardo', valor: null }, { nome: 'Leila', valor: null }],
  // A Estação é à parte e tem os próprios sócios; paga R$ 2 mil por mês ao Leonardo
  sociosEstacao: [{ nome: 'Leonardo', valor: 2000 }, { nome: 'Leila', valor: null }, { nome: 'Regina', valor: null }],
};

function comPadrao(salvo) {
  return {
    // Cadastro salvo antes do campo encargosPct herda o valor padrão do mesmo custo
    escritorio: salvo?.escritorio?.length
      ? salvo.escritorio.map(i => ({ ...i, encargosPct: i.encargosPct ?? PADRAO.escritorio.find(p => p.id === i.id)?.encargosPct ?? 0 }))
      : PADRAO.escritorio,
    percentuais: { ...PADRAO.percentuais, ...(salvo?.percentuais || {}) },
    fornecedores: salvo?.fornecedores || [],
    socios: salvo?.socios?.length ? salvo.socios : PADRAO.socios,
    sociosEstacao: salvo?.sociosEstacao?.length ? salvo.sociosEstacao : PADRAO.sociosEstacao,
  };
}

// Pró-labore do mês: soma das partes dos sócios; sem parte preenchida, o total cadastrado
const somaSocios = lista => r2((lista || []).reduce((t, s) => t + (Number(s.valor) || 0), 0));

function proLaboreDe(cfg) {
  const partes = (cfg.socios || []).filter(s => s.valor != null && s.valor !== '');
  return partes.length ? r2(partes.reduce((t, s) => t + Number(s.valor), 0)) : Number(cfg.percentuais?.proLabore) || 0;
}

// Lista [{ nome, linha }] vira { NOME: linha }. É lista porque nome de fornecedor
// tem ponto ("S.A"), o que não serve como chave no Mongo.
const escolhidosDe = config => Object.fromEntries((config?.fornecedores || []).map(f => [f.nome, f.linha]));

function validar(body) {
  const lista = Array.isArray(body?.escritorio) ? body.escritorio : null;
  if (!lista) return 'Lista de custos inválida';
  for (const i of lista) {
    if (!String(i.nome || '').trim()) return 'Todo custo precisa de nome';
    if (!['fixo', 'folha', 'faturas'].includes(i.origem)) return `Origem inválida em ${i.nome}`;
    if (i.origem === 'fixo' && !(Number(i.valor) >= 0)) return `Valor inválido em ${i.nome}`;
    if (i.encargosPct != null && !(Number(i.encargosPct) >= 0)) return `Encargos inválidos em ${i.nome}`;
    if (i.origem !== 'fixo' && !String(i.termo || '').trim()) return `Informe a busca em ${i.nome}`;
    if (!Array.isArray(i.lojas) || !i.lojas.length || i.lojas.some(l => !RATEIO.includes(l))) return `Escolha as lojas de ${i.nome}`;
  }
  for (const lista of [body.socios, body.sociosEstacao]) {
    if (lista == null) continue;
    if (!Array.isArray(lista)) return 'Lista de sócios inválida';
    for (const s of lista) {
      if (!String(s.nome || '').trim()) return 'Todo sócio precisa de nome';
      if (s.valor != null && s.valor !== '' && !(Number(s.valor) >= 0)) return `Retirada inválida de ${s.nome}`;
    }
  }
  for (const [k, v] of Object.entries(body.percentuais || {}))
    if (!(k in PADRAO.percentuais) || !(Number(v) >= 0)) return `Percentual inválido: ${k}`;
  return null;
}

// lancamentos: [{ b, f, v }] do mês · pessoas: [{ nome, valor }] da folha do escritório
function calcularEscritorio({ itens, pessoas, lancamentos }) {
  const porLoja = {}, detalhe = [], usados = new Set();
  for (const item of itens) {
    let valor = 0;
    const termo = norm(item.termo);
    if (item.origem === 'fixo') valor = Number(item.valor) || 0;
    if (item.origem === 'folha') valor = pessoas.filter(p => norm(p.nome).includes(termo)).reduce((s, p) => s + p.valor, 0);
    if (item.origem === 'faturas') {
      for (const l of lancamentos) {
        if (!norm(l.f).includes(termo) || (item.empresa && l.b !== item.empresa)) continue;
        valor += l.v;
        usados.add(l);
      }
    }
    valor *= 1 + (Number(item.encargosPct) || 0) / 100;
    const cota = valor / item.lojas.length;
    const lojas = {};
    for (const b of item.lojas) { lojas[b] = r2(cota); porLoja[b] = (porLoja[b] || 0) + cota; }
    detalhe.push({ nome: `${item.nome}: ${r2(valor).toLocaleString('pt-BR', { minimumFractionDigits: 2 })} ÷ ${item.lojas.length}`, lojas });
  }
  for (const b of Object.keys(porLoja)) porLoja[b] = r2(porLoja[b]);
  return { porLoja, detalhe, usados };
}

module.exports = { escolhidosDe, PADRAO, comPadrao, validar, calcularEscritorio, proLaboreDe, somaSocios, SEIS, RATEIO };
