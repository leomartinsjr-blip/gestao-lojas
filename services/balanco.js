// ════════════════════════════════════════════════════════════════════════════
// BALANÇO DE LOJA — leitura do coletor × estoque do Microvix
// ════════════════════════════════════════════════════════════════════════════
// Faz no gestão o que hoje é "Enviar arquivo + Processar balanço" no Microvix
// só para conferir: a loja lê os códigos de barras, o TXT sobe aqui, o estoque
// da data vem da WebAPI e sai a Lista de Críticas (PDF), a planilha de
// recontagem no modelo do escritório e, no fim, o TXT corrigido que vai para o
// Microvix uma vez só, já com as recontagens.
//
// Estoque "na hora": o LinxProdutosInventario devolve o saldo do fim do dia.
// Se o balanço tem hora, os movimentos daquele dia depois da hora são
// desfeitos (venda volta ao estoque, entrada sai) — é o saldo que o Microvix
// mostraria se o relatório fosse processado naquele horário.

const {
  fetchEstoque, fetchMovimento, buildRequest, postRequest, parseCsv, parseBrNum,
} = require('./microvix');

const normBarra = s => String(s || '').replace(/\D/g, '').replace(/^0+/, '');
const num = v => parseBrNum(String(v ?? '0'));
// Número da nota sem zeros à esquerda; "dd/mm/aaaa ..." → "aaaa-mm-dd"
const normDoc = s => String(s || '').replace(/\D/g, '').replace(/^0+/, '');
const isoDe = s => { const m = String(s || '').match(/^(\d{2})\/(\d{2})\/(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : ''; };
const hojeISO = () => new Date(Date.now() - 3 * 3600e3).toISOString().slice(0, 10);

// "70-FLIP FLOPS" / "B4-JACKETS" → "FLIP FLOPS" / "JACKETS": é como o grupo
// aparece na coluna Setor da planilha
const grupoCurto = g => String(g || '').replace(/^\s*[A-Z0-9]{1,4}\s*-\s*/i, '').trim() || '(SEM GRUPO)';

// ── Leitura do coletor ─────────────────────────────────────────────────────
// Aceita "codigo,qtde" (o formato do Microvix), ";" ou tab como separador, e
// linha só com o código (conta 1). O mesmo código repetido soma.
function parseLeitura(texto) {
  const porBarra = new Map();
  const invalidas = [];
  String(texto || '').split(/\r?\n/).forEach((linha, i) => {
    const t = linha.trim();
    if (!t) return;
    const [codRaw, qRaw] = t.split(/[,;\t ]+/);
    const barra = String(codRaw || '').replace(/\D/g, '');
    const q = qRaw === undefined || qRaw === '' ? 1 : Number(String(qRaw).replace(',', '.'));
    if (!barra || !Number.isFinite(q)) { invalidas.push({ linha: i + 1, texto: t.slice(0, 60) }); return; }
    const k = normBarra(barra);
    const cur = porBarra.get(k);
    if (cur) cur.q += q; else porBarra.set(k, { barra, q, ordem: porBarra.size });
  });
  let pecas = 0;
  for (const v of porBarra.values()) pecas += v.q;
  return { porBarra, pecas, codigos: porBarra.size, invalidas };
}

// ── Chamada genérica à WebAPI ──────────────────────────────────────────────
async function linx(cmd, cnpj, chave, params, timeout = 90_000) {
  const raw = await postRequest(buildRequest(cmd, cnpj, params, chave), timeout);
  if (raw.includes('<ResponseSuccess>False</ResponseSuccess>')) {
    const msg = (raw.match(/<Message>([^<]+)<\/Message>/) || [])[1] || 'Erro desconhecido';
    throw new Error(`Microvix API (${cmd}): ${msg}`);
  }
  return parseCsv(raw);
}

// ── Cadastro de produtos (nome, referência, setor, linha) ──────────────────
// O catálogo geral do gestão não guarda código nem descrição completa (com
// tamanho), que a Lista de Críticas precisa. Nada disso fica gravado: o Atlas
// é o gratuito (512 MB) e uma cópia do portal da Tommy (82 mil produtos)
// sozinha disparou o alerta de espaço. Cada processamento percorre o
// LinxProdutos e guarda em memória só os produtos do balanço, e para assim
// que achou todos.
function criarCadastro(getNexoDb) {
  const enxuto = r => ({
    cod:   String(r.cod_produto || '').trim(),
    barra: String(r.cod_barra || '').trim(),
    nome:  String(r.nome || '').replace(/\s+/g, ' ').trim(),
    ref:   String(r.referencia || '').trim(),
    setor: String(r.desc_setor || '').trim(),
    linha: String(r.desc_linha || '').trim(),
  });

  async function buscarMicrovix(cnpj, chave, { cods = [], barrasN = [] }, onProgress) {
    const faltaCod = new Set(cods), faltaBarra = new Set(barrasN);
    const out = { porCod: new Map(), porBarra: new Map() };
    const fim = hojeISO();
    let ts = 0, lidos = 0;
    for (let page = 0; page < 200 && (faltaCod.size || faltaBarra.size); page++) {
      const rows = await linx('LinxProdutos', cnpj, chave, [
        { id: 'timestamp', valor: String(ts) },
        { id: 'dt_update_inicio', valor: '2000-01-01' },
        { id: 'dt_update_fim', valor: fim },
      ], 120_000);
      if (!rows.length) break;
      for (const r of rows) {
        const p = enxuto(r);
        if (!p.cod) continue;
        const bn = normBarra(p.barra);
        // o código gerencial às vezes é lido no lugar do código de barras
        const gerencial = faltaBarra.has(p.cod);
        if (!faltaCod.has(p.cod) && !faltaBarra.has(bn) && !gerencial) continue;
        out.porCod.set(p.cod, p);
        out.porBarra.set(bn, p);
        if (gerencial) out.porBarra.set(p.cod, p);
        faltaCod.delete(p.cod); faltaBarra.delete(bn); faltaBarra.delete(p.cod);
      }
      lidos += rows.length;
      onProgress?.(lidos);
      const maxTs = Math.max(...rows.map(r => parseInt(r.timestamp) || 0));
      if (maxTs <= ts || rows.length < 5000) break;
      ts = maxTs;
    }
    return out;
  }

  // Um produto avulso, quando a varredura não achou
  async function buscarUm(cnpj, chave, cod) {
    const rows = await linx('LinxProdutos', cnpj, chave, [
      { id: 'timestamp', valor: '0' },
      { id: 'dt_update_inicio', valor: '2000-01-01' },
      { id: 'dt_update_fim', valor: hojeISO() },
      { id: 'cod_produto', valor: String(cod) },
    ]);
    return rows[0] ? enxuto(rows[0]) : null;
  }

  // Cadastro do NEXO: ele já mantém o portal das Surfers inteiro (coleção
  // produtos, _id = cod_produto). Se estiver no mesmo Mongo e for o mesmo
  // portal (a amostra do estoque bate código e código de barras), usa ele em
  // vez de guardar uma segunda cópia. A Tommy é outro portal e cai na própria.
  async function nexoServe(amostra) {
    const ndb = getNexoDb?.();
    if (!ndb || !amostra.length) return null;
    try {
      const col = ndb.collection('produtos');
      const docs = await col.find({ _id: { $in: amostra.map(a => a.cod) } }, { projection: { cod_barra: 1 } }).toArray();
      const porCod = new Map(docs.map(d => [String(d._id), normBarra(d.cod_barra)]));
      const batem = amostra.filter(a => porCod.get(a.cod) === normBarra(a.barra)).length;
      if (batem < amostra.length * 0.9) return null;
      const doNexo = d => ({ cod: String(d._id), barra: String(d.cod_barra || ''), nome: String(d.nome || '').replace(/\s+/g, ' ').trim(),
        ref: String(d.referencia || '').trim(), setor: String(d.setor || '').trim(), linha: String(d.linha || '').trim() });
      return async function buscarNexo({ cods = [], barrasN = [] }) {
        const variantes = barrasN.flatMap(b => [b, b.padStart(8, '0'), b.padStart(13, '0')]);
        const ds = await col.find({ $or: [{ _id: { $in: [...cods, ...barrasN] } }, { cod_barra: { $in: variantes } }] },
          { projection: { cod_barra: 1, nome: 1, referencia: 1, setor: 1, linha: 1 } }).toArray();
        const out = { porCod: new Map(), porBarra: new Map() };
        for (const d of ds) {
          const p = doNexo(d);
          out.porCod.set(p.cod, p);
          out.porBarra.set(normBarra(p.barra), p);
          if (barrasN.includes(p.cod)) out.porBarra.set(p.cod, p); // código gerencial lido no lugar do de barras
        }
        return out;
      };
    } catch (e) { console.warn('[balanco] cadastro do NEXO indisponível:', e.message); return null; }
  }

  return { buscarMicrovix, buscarUm, nexoServe };
}

// ── Processamento ──────────────────────────────────────────────────────────
// Devolve todos os itens do escopo (lidos + com saldo), já com grupo, preço,
// vendas e entradas do período para a causa provável.
// inicio: primeiro dia da contagem (vendas do início até a data contam como venda).
// notasPendentes: notas autorizadas no Recebimento de NF e ainda não armazenadas
// pela loja — as entradas delas explicam falta mesmo fora da janela de trânsito.
async function processar({ cnpj, chave, data, hora, inicio, agrupar, diasTransito = 7, leituraTexto, cadastro, onEtapa, notasPendentes = [] }) {
  const etapa = onEtapa || (() => {});
  const leitura = parseLeitura(leituraTexto);
  if (!leitura.codigos) throw new Error('O arquivo não tem nenhum código de barras.');

  etapa('Buscando o estoque no Microvix…');
  const inv = await fetchEstoque(cnpj, chave, data);
  const portal = String(inv[0]?.portal || '').trim() || cnpj;

  const est = new Map();        // cod → saldo
  const barraDoCod = new Map(); // cod → código de barras
  const codDaBarra = new Map(); // barraN → cod
  for (const r of inv) {
    const cod = String(r.cod_produto || '').trim();
    if (!cod) continue;
    est.set(cod, (est.get(cod) || 0) + num(r.quantidade));
    if (r.cod_barra) { barraDoCod.set(cod, String(r.cod_barra).trim()); codDaBarra.set(normBarra(r.cod_barra), cod); }
  }

  // Movimento: janela do trânsito até o dia do balanço
  const dIni = new Date(data + 'T12:00:00Z');
  dIni.setUTCDate(dIni.getUTCDate() - Math.max(0, Number(diasTransito) || 0));
  const iniTransito = dIni.toISOString().slice(0, 10);
  const iniVendas = inicio && inicio < data ? inicio : data;
  // Nota pendente: busca desde alguns dias antes de ela ser lançada no card (até 60 dias)
  const limite = new Date(data + 'T12:00:00Z'); limite.setUTCDate(limite.getUTCDate() - 60);
  const notas = notasPendentes.map(n => {
    const d = new Date(String(n.addedAt || data).slice(0, 10) + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() - 10);
    return { ...n, numN: normDoc(n.numero), desde: d.toISOString().slice(0, 10) };
  }).filter(n => n.numN);
  const iniMov = [iniTransito, iniVendas, ...notas.map(n => n.desde)].reduce((a, b) => (b < a ? b : a));
  const iniMovOk = iniMov < limite.toISOString().slice(0, 10) ? limite.toISOString().slice(0, 10) : iniMov;
  const numerosPendentes = new Map(notas.map(n => [n.numN, n]));
  etapa('Buscando vendas e entradas do período…');
  // Até hoje: os ajustes de estoque lançados depois da data do balanço também valem
  // (a loja/escritório corrige no Microvix e reprocessa). O resto depois da data é ignorado.
  const fimMov = hojeISO() > data ? hojeISO() : data;
  const mov = await fetchMovimento(cnpj, iniMovOk, fimMov, chave).catch(e => { console.warn('[balanco] movimento:', e.message); return []; });
  const porNota = new Map(); // numN → Map(cod → qtd)
  const notasDoCod = new Map(); // cod → Set(número da nota pendente)
  // Falta explicada por entrada (nota pendente, transferência ou nota recente): já sai
  // com a observação para a loja, com o número e a quantidade de cada uma
  const obsNota = (cod, faltou) => {
    const nfs = transitoNF.get(cod) || [];
    if (!faltou || !nfs.length) return '';
    return nfs.map(n => n.pend ? `Nota ${n.n} pendente de entrega: ${n.q} pç`
      : n.tp === 'T' ? `Transferência ${n.n} de ${n.d}: ${n.q} pç`
      : `NF ${n.n} de ${n.d}: ${n.q} pç`).join(' · ');
  };

  const dataBR = data.split('-').reverse().join('/');
  const vendas = new Map(), transito = new Map(), transitoNF = new Map();
  let movDepoisDaHora = 0;
  const ajustesDepois = new Map(); // cod → quantidade ajustada depois da contagem (+ entra, − sai)
  const somaAjuste = (cod, op, q) => {
    const d = op === 'S' ? -q : (op === 'E' || op === 'DS') ? q : 0;
    if (!d) return;
    est.set(cod, (est.get(cod) || 0) + d);
    ajustesDepois.set(cod, (ajustesDepois.get(cod) || 0) + d);
  };
  for (const r of mov) {
    if (r.cancelado === 'S' || r.excluido === 'S') continue;
    const cod = String(r.cod_produto || '').trim();
    if (!cod) continue;
    const q = num(r.quantidade);
    const op = String(r.operacao || '').trim().toUpperCase();
    const tipo = String(r.tipo_transacao || '').trim().toUpperCase();
    const doDia = String(r.data_documento || '').startsWith(dataBR);
    const dia = isoDe(r.data_documento);
    const serie = String(r.serie || '').trim().toUpperCase();
    const ajuste = serie === 'J' || tipo === 'J' || !parseInt(r.documento || '0');

    // Depois da data do balanço: só o ajuste de estoque entra (é a correção da contagem)
    if (dia && dia > data) {
      if (ajuste) somaAjuste(cod, op, q);
      continue;
    }
    // Saldo na hora do balanço: desfaz o que entrou/saiu depois — menos o ajuste,
    // que já é a correção da contagem e fica valendo
    if (hora && doDia && String(r.hora_lancamento || '') > hora && !ajuste) {
      if (op === 'S') est.set(cod, (est.get(cod) || 0) + q);
      else if (op === 'E' || op === 'DS') est.set(cod, (est.get(cod) || 0) - q);
      movDepoisDaHora++;
      continue;
    }
    if (ajuste) continue;
    if (op === 'S' && tipo === 'V' && dia && dia >= iniVendas && dia <= data) vendas.set(cod, (vendas.get(cod) || 0) + q);
    const notaPend = op === 'E' ? numerosPendentes.get(normDoc(r.documento)) : null;
    if (notaPend) {
      const m = porNota.get(notaPend.numN) || new Map();
      m.set(cod, (m.get(cod) || 0) + q);
      porNota.set(notaPend.numN, m);
      const ns = notasDoCod.get(cod) || new Set();
      ns.add(notaPend.numero);
      notasDoCod.set(cod, ns);
    }
    if (op === 'E' && !/devolu/i.test(r.desc_cfop || '') && ((dia && dia >= iniTransito) || notaPend)) {
      transito.set(cod, (transito.get(cod) || 0) + q);
      const nfs = transitoNF.get(cod) || [];
      const doc = String(r.documento || '').trim(), d = String(r.data_documento || '').slice(0, 5);
      // Transferência entre lojas: série 999 / tipo T / CFOP de transferência
      const transf = serie === '999' || tipo === 'T' || /transfer/i.test(r.desc_cfop || '');
      const ja = nfs.find(x => normDoc(x.n) === normDoc(doc));
      if (ja) ja.q += q;
      else nfs.push({ n: notaPend ? notaPend.numero : doc, d, q, ...(transf ? { tp: 'T' } : {}), ...(notaPend ? { pend: true } : {}) });
      transitoNF.set(cod, nfs);
    }
  }

  // Código de barras lido → produto
  const lidoPorCod = new Map();
  const barrasSemCod = [];
  for (const [bn, v] of leitura.porBarra) {
    const cod = codDaBarra.get(bn);
    if (cod) lidoPorCod.set(cod, { ...v, q: (lidoPorCod.get(cod)?.q || 0) + v.q });
    else barrasSemCod.push(bn);
  }

  etapa('Conferindo o cadastro dos produtos…');
  const amostra = [...barraDoCod].slice(0, 40).map(([cod, barra]) => ({ cod, barra }));
  const buscarNexo = await cadastro.nexoServe(amostra);
  const codsEscopo = new Set([...lidoPorCod.keys()]);
  for (const [cod, q] of est) if (q !== 0) codsEscopo.add(cod);
  const consulta = { cods: [...codsEscopo], barrasN: barrasSemCod };
  let info = buscarNexo ? await buscarNexo(consulta)
    : await cadastro.buscarMicrovix(cnpj, chave, consulta, n => etapa(`Lendo o cadastro de produtos no Microvix… ${n.toLocaleString('pt-BR')} produtos`));

  const naoCadastrados = [];
  for (const bn of barrasSemCod) {
    const p = info.porBarra.get(bn);
    const v = leitura.porBarra.get(bn);
    if (p) {
      lidoPorCod.set(p.cod, { ...v, q: (lidoPorCod.get(p.cod)?.q || 0) + v.q });
      codsEscopo.add(p.cod);
      if (!barraDoCod.has(p.cod)) barraDoCod.set(p.cod, p.barra);
    } else naoCadastrados.push(v);
  }

  // Produto com saldo que não veio na sincronização: busca um a um (raro)
  const faltam = [...codsEscopo].filter(c => !info.porCod.has(c)).slice(0, 150);
  for (const c of faltam) {
    try { const p = await cadastro.buscarUm(cnpj, chave, c); if (p) info.porCod.set(c, p); }
    catch (e) { console.warn('[balanco] produto', c, e.message); }
  }

  etapa('Buscando os preços de venda…');
  const preco = new Map();
  const custo = new Map(); // custo médio (ou o de tabela): a perda vai para a DRE a custo
  const det = await linx('LinxProdutosDetalhes', cnpj, chave, [
    { id: 'data_mov_ini', valor: '2000-01-01' },
    { id: 'data_mov_fim', valor: hojeISO() },
    { id: 'timestamp', valor: '0' },
  ]).catch(e => { console.warn('[balanco] detalhes:', e.message); return []; });
  for (const r of det) {
    preco.set(String(r.cod_produto).trim(), num(r.preco_venda));
    custo.set(String(r.cod_produto).trim(), num(r.custo_medio) || num(r.preco_custo));
  }
  // Lido sem saldo não vem no detalhe geral — pergunta produto a produto
  const semPreco = [...codsEscopo].filter(c => !preco.has(c)).slice(0, 150);
  for (const c of semPreco) {
    try {
      const r = await linx('LinxProdutosDetalhes', cnpj, chave, [
        { id: 'data_mov_ini', valor: '2000-01-01' }, { id: 'data_mov_fim', valor: hojeISO() },
        { id: 'timestamp', valor: '0' }, { id: 'cod_produto', valor: c },
      ]);
      if (r[0]) { preco.set(c, num(r[0].preco_venda)); custo.set(c, num(r[0].custo_medio) || num(r[0].preco_custo)); }
    } catch (e) { console.warn('[balanco] preço', c, e.message); }
  }

  // Setor igual em tudo (na Tommy é sempre "TOMMY HILFIGER") não separa nada:
  // agrupa pela linha, como o Microvix faz lá
  if (agrupar !== 'linha') {
    const setores = new Set([...codsEscopo].map(c => info.porCod.get(c)?.setor).filter(Boolean));
    if (setores.size <= 1) agrupar = 'linha';
  }
  const itens = [];
  for (const cod of codsEscopo) {
    const p = info.porCod.get(cod) || {};
    const lido = lidoPorCod.get(cod);
    const grupo = (agrupar === 'linha' ? p.linha : p.setor) || '(SEM GRUPO)';
    itens.push({
      c: cod,
      b: lido?.barra || barraDoCod.get(cod) || p.barra || '',
      d: p.nome || '(sem cadastro)',
      r: p.ref || '',
      g: grupo,
      e: Math.round((est.get(cod) || 0) * 1000) / 1000,
      l: lido ? lido.q : 0,
      lido: !!lido,
      o: lido ? lido.ordem : null,
      p: preco.get(cod) || 0,
      cu: custo.get(cod) || 0,
      v: vendas.get(cod) || 0,
      t: transito.get(cod) || 0,
      ...(ajustesDepois.get(cod) ? { aj: ajustesDepois.get(cod) } : {}),
      ...(transitoNF.get(cod) ? { tn: transitoNF.get(cod) } : {}),
      rc: null, ob: obsNota(cod, (lido ? lido.q : 0) < (est.get(cod) || 0)),
    });
  }
  // Código lido que o Microvix não conhece: entra para não sumir da conferência
  for (const v of naoCadastrados) {
    itens.push({ c: '', b: v.barra, d: 'CÓDIGO NÃO CADASTRADO', r: '', g: '(NÃO CADASTRADO)',
      e: 0, l: v.q, lido: true, o: v.ordem, p: 0, v: 0, t: 0, rc: null, ob: '' });
  }
  itens.sort((a, b) => a.g.localeCompare(b.g) || a.r.localeCompare(b.r) || a.d.localeCompare(b.d));

  return {
    itens,
    portal,
    leitura: { codigos: leitura.codigos, pecas: leitura.pecas, invalidas: leitura.invalidas },
    janelaTransito: { ini: iniTransito, fim: data },
    janelaVendas: { ini: iniVendas, fim: data },
    notasPendentes: notas.map(n => {
      const m = porNota.get(n.numN);
      return { id: n.id, numero: n.numero, texto: n.texto, addedAt: n.addedAt, lancada: !!m,
        itens: m ? [...m].map(([c, q]) => ({ c, q })) : [] };
    }),
    movDepoisDaHora,
    ajustesDepois: { itens: ajustesDepois.size, pecas: [...ajustesDepois.values()].reduce((a, v) => a + v, 0) },
    naoCadastrados: naoCadastrados.length,
    agrupar,
  };
}

// ── Custo dos itens (para a DRE) ───────────────────────────────────────────
// Para os balanços gravados antes de o custo ser guardado. O código pode ser o
// cod_produto ou o de barras (os resultados antigos da Tommy usam o de barras).
// É o custo médio de hoje; sem ele, o de tabela.
async function buscarCustos(cnpj, chave, codigos, cadastro) {
  const out = new Map();
  const cu = r => num(r.custo_medio) || num(r.preco_custo);
  const params = [{ id: 'data_mov_ini', valor: '2000-01-01' }, { id: 'data_mov_fim', valor: hojeISO() }, { id: 'timestamp', valor: '0' }];
  const det = await linx('LinxProdutosDetalhes', cnpj, chave, params).catch(e => { console.warn('[balanco] custos:', e.message); return []; });
  const porCod = new Map(), porBarra = new Map();
  for (const r of det) {
    porCod.set(String(r.cod_produto).trim(), cu(r));
    if (r.cod_barra) porBarra.set(normBarra(r.cod_barra), cu(r));
  }
  const faltam = [];
  for (const k of new Set(codigos.map(String))) {
    const v = porCod.get(k) || porBarra.get(normBarra(k));
    if (v) out.set(k, v); else faltam.push(k);
  }
  // Sem saldo hoje não vem no detalhe geral: acha o cod_produto no cadastro e pergunta um a um
  let cad = { porCod: new Map(), porBarra: new Map() };
  if (faltam.length && cadastro) {
    cad = await cadastro.buscarMicrovix(cnpj, chave, { cods: faltam, barrasN: faltam.map(normBarra) })
      .catch(e => { console.warn('[balanco] custos/cadastro:', e.message); return cad; });
  }
  for (const k of faltam.slice(0, 400)) {
    const cod = cad.porCod.get(k)?.cod || cad.porBarra.get(normBarra(k))?.cod || k;
    try {
      const r = await linx('LinxProdutosDetalhes', cnpj, chave, [...params, { id: 'cod_produto', valor: cod }]);
      if (r[0] && cu(r[0])) out.set(k, cu(r[0]));
    } catch (e) { console.warn('[balanco] custo', k, e.message); }
  }
  return out;
}

// ── Regras da recontagem (as mesmas fórmulas da planilha) ──────────────────
// Quanto da diferença cada origem explica (abate), contra a quantidade contada
// (recontada quando houver). Nota pendente no Recebimento de NF é a origem
// confiável; transferência e nota recente explicam, mas a loja confirma.
function abatimentos(it) {
  const contado = it.rc === null || it.rc === undefined || it.rc === '' ? it.l : Number(it.rc);
  const dif = contado - it.e;
  const falta = dif < 0 ? -dif : 0, sobra = dif > 0 ? dif : 0;
  const tPend = (it.tn || []).filter(n => n.pend).reduce((a, n) => a + n.q, 0);
  // Nota pendente: as peças não estão na loja — o esperado é estoque − nota (abate inteira se há falta)
  const trNota = falta > 0 ? tPend : 0;
  const trOutros = Math.min(Math.max(0, falta - tPend), Math.max(0, (it.t || 0) - tPend));
  const venda = Math.min(sobra, it.v || 0);
  // Trânsito explica a diferença toda quando, abatido, não sobra nem falta nada
  const explicaTransito = dif < 0 && dif + trNota + trOutros === 0;
  return { dif, trNota, trOutros, venda, explicaTransito, liquida: dif + trNota + trOutros - venda };
}
// VER TRÂNSITO só resolve sozinho (sem recontagem) quando a nota pendente cobre a falta toda
const transitoSoPorNota = it => { const a = abatimentos(it); return a.explicaTransito && !a.trOutros; };

function causaProvavel(it) {
  const dif = it.l - it.e;
  if (dif < 0 && abatimentos(it).explicaTransito) return 'VER TRÂNSITO';
  if (it.v > 0 && Math.abs(dif) === it.v) return 'VER VENDA';
  if (it.v > 0) return 'VENDA PARCIAL';
  return 'A RECONTAR';
}
// Balanço com foto obrigatória: recontagem lançada pela loja sem foto não vale —
// o item fica SEM FOTO e a divergência continua (a apurar). Status dado pelo
// escritório e recontagem lançada pelo escritório (re) não pedem foto.
// Contou 0: não há peça para fotografar — vai sem foto e vale direto, sem passar
// pela conferência (decisão do Leonardo, 30/11/2026: o escritório só confere foto).
const contouZero = it => it.rc !== null && it.rc !== undefined && it.rc !== '' && Number(it.rc) === 0;
function semFoto(it, bal) {
  return !!bal?.exigeFoto && !it.st && !it.re && !(it.fotos || []).length && !contouZero(it)
    && !(it.rc === null || it.rc === undefined || it.rc === '');
}
// Com foto obrigatória, a recontagem da loja (quantidade + foto) só vale depois
// de o escritório conferir a foto: A CONFERIR até aprovar, RECUSADO se recusar.
function aConferir(it, bal) {
  return !!bal?.exigeFoto && !it.st && !it.re && !(it.rc === null || it.rc === undefined || it.rc === '')
    && (it.fotos || []).length > 0 && !it.cf;
}
const recusado = (it, bal) => !!bal?.exigeFoto && !it.st && !it.re && it.cf && it.cf.ok === false;
function statusItem(it, bal) {
  if (it.st) return it.st;
  if (it.rc === null || it.rc === undefined || it.rc === '') return causaProvavel(it);
  if (semFoto(it, bal)) return 'SEM FOTO';
  if (aConferir(it, bal)) return 'A CONFERIR';
  if (recusado(it, bal)) return 'RECUSADO';
  const rc = Number(it.rc);
  if (rc === it.e) return 'OK';
  if (rc < it.e && abatimentos(it).explicaTransito) return 'VER TRÂNSITO';
  return 'DIVERGENTE';
}
// Diferença que fica depois da recontagem. Item que o escritório deu como OK, troca,
// venda ou trânsito (ou trânsito automático depois de recontado) não conta: fica 0.
// null = ainda pendente.
const EXPLICADO = ['OK', 'TROCA', 'VER VENDA', 'VER TRÂNSITO'];
function difFinal(it, bal) {
  const recontado = it.rc !== null && it.rc !== undefined && it.rc !== '';
  if (semFoto(it, bal) || aConferir(it, bal) || recusado(it, bal)) return null;
  // Venda ou trânsito automático (pela venda do período ou pela nota) já explica: não fica pendente
  const s = statusItem(it, bal);
  if (EXPLICADO.includes(s) && (it.st || recontado || s === 'VER VENDA' || (s === 'VER TRÂNSITO' && transitoSoPorNota(it)))) return 0;
  return recontado ? Number(it.rc) - it.e + abatimentos(it).trNota : null;
}

// Trocas sugeridas: o que sobrou × o que faltou (diferença final, recontada ou
// lida). Primeiro pela mesma referência e preço; depois pelo mesmo setor e
// preço. Setores diferentes não trocam. Item explicado por venda ou trânsito fica fora.
// Na loja a troca é: entra (devolução) o código que sobrou, sai o que faltou.
function sugerirTrocas(bal) {
  const fd = it => (it.rc === null || it.rc === undefined || it.rc === '' ? it.l : Number(it.rc)) - it.e;
  const lista = itensRecontagem(bal).filter(it => it.c && !['VER VENDA', 'VER TRÂNSITO', 'VENDA PARCIAL'].includes(statusItem(it, bal)));
  const sobras = lista.filter(it => fd(it) > 0).map(it => ({ it, q: fd(it) }));
  const faltas = lista.filter(it => fd(it) < 0).map(it => ({ it, q: -fd(it) }));
  const trocas = [];
  const casar = (criterio, mesmo) => {
    for (const f of faltas) {
      for (const s of sobras) {
        if (!f.q) break;
        if (!s.q || s.it.p !== f.it.p || !mesmo(s.it, f.it)) continue;
        const q = Math.min(f.q, s.q);
        f.q -= q; s.q -= q;
        trocas.push({ criterio, q, p: f.it.p, setor: grupoCurto(f.it.g),
          entra: { c: s.it.c, d: s.it.d, r: s.it.r }, sai: { c: f.it.c, d: f.it.d, r: f.it.r } });
      }
    }
  };
  casar('referência', (a, b) => a.r && a.r === b.r);
  casar('setor', (a, b) => grupoCurto(a.g) === grupoCurto(b.g));
  return trocas;
}
// Itens que vão para a recontagem: lidos com diferença (e, se o balanço pedir,
// os que têm saldo e não foram lidos)
// Balanço antigo importado da planilha e finalizado: item que não foi recontado
// mas tem observação (venda, troca, transferência para defeito, nota…) ou é
// explicado por venda/trânsito já tinha sido resolvido pelo escritório. Não é
// perda: fica fora da recontagem e dos totais. A coluna AJUSTADO?/REGULARIZADO?
// da planilha entra junto na observação e não conta como explicação. Item que o
// escritório marcou DIVERGENTE ou A RECONTAR na planilha fica. Item supérfluo
// (bloco, chaveiro, display, material de PDV — "ITEM SUPERFLUO, RETIRAR ESTOQUE"),
// ajuste errado de balanço passado e troca ("TROCAR COM 881139") saem sempre:
// não são perda da loja no mês.
const obsPlanilha = it => String(it.ob || '').replace(/(^|\s·\s)(AJUSTADO|REGULARIZADO): .*$/, '').trim();
const SUPERFLUO = /SUP[EÉ]RF(LU|UL)O|AJUSTE ERRADO|\bTROCA|TIRAR (DO )?ESTOQUE|DEVOLVID|DEFEITO/i;
function resolvidoNaPlanilha(bal, it) {
  if (bal.origem !== 'planilha' || bal.status !== 'finalizado') return false;
  if (SUPERFLUO.test(obsPlanilha(it))) return true;
  if (it.rc !== null && it.rc !== undefined && it.rc !== '') return false;
  if (it.st === 'DIVERGENTE' || it.st === 'A RECONTAR') return false;
  return !!obsPlanilha(it) || ['VER VENDA', 'VER TRÂNSITO'].includes(statusItem(it, bal));
}
// Código lido que não existe no Microvix não entra na recontagem nem nos totais:
// é etiqueta errada ou leitura errada. Fica numa lista à parte (naoCadastradosDe).
const NAO_CADASTRADO = '(NÃO CADASTRADO)';
const naoCadastradosDe = bal => (bal.itens || []).filter(it => it.g === NAO_CADASTRADO)
  .sort((a, b) => (a.o ?? 0) - (b.o ?? 0));
function itensRecontagem(bal) {
  const fora = new Set(bal.gruposFora || []);
  return (bal.itens || []).filter(it => it.g !== NAO_CADASTRADO && !fora.has(it.g) && it.l !== it.e && (it.lido || bal.incluirNaoLidos)
    && !resolvidoNaPlanilha(bal, it));
}

function resumo(bal) {
  const lista = itensRecontagem(bal);
  const porGrupo = new Map();
  const tot = { grupo: 'TOTAL', itens: 0, recontados: 0, ok: 0, divergentes: 0, pendentes: 0,
    impactoSistema: 0, impactoConfirmado: 0, impactoApurar: 0,
    explicadoVenda: 0, vendas: 0, explicadoTransito: 0, transito: 0, pecasDif: 0, pecasDifFinal: 0,
    impactoCusto: 0, semCusto: 0, abNota: 0, abTransito: 0, abVenda: 0, difLiquida: 0 };
  for (const it of lista) {
    const g = grupoCurto(it.g);
    if (!porGrupo.has(g)) porGrupo.set(g, { ...tot, grupo: g, itens: 0, recontados: 0, ok: 0, divergentes: 0, pendentes: 0,
      impactoSistema: 0, impactoConfirmado: 0, impactoApurar: 0, explicadoVenda: 0, vendas: 0, explicadoTransito: 0, transito: 0, pecasDif: 0, pecasDifFinal: 0,
      impactoCusto: 0, semCusto: 0, abNota: 0, abTransito: 0, abVenda: 0, difLiquida: 0 });
    const s = statusItem(it, bal);
    const dif = it.l - it.e;
    const recontado = it.rc !== null && it.rc !== undefined && it.rc !== '';
    const df = difFinal(it, bal);
    for (const o of [porGrupo.get(g), tot]) {
      o.itens++;
      if (recontado) o.recontados++;
      if (df === null) o.pendentes++;
      if (s === 'OK') o.ok++;
      if (s === 'DIVERGENTE') o.divergentes++;
      if (s === 'VER VENDA') o.explicadoVenda++;
      if (s === 'VER TRÂNSITO') o.explicadoTransito++;
      o.impactoSistema += dif * it.p;
      if (df !== null) o.impactoConfirmado += df * it.p;
      else o.impactoApurar += dif * it.p;
      o.vendas += it.v || 0;
      o.transito += it.t || 0;
      o.pecasDif += dif;
      o.pecasDifFinal += df !== null ? df : dif;
      const ab = abatimentos(it);
      o.abNota += ab.trNota; o.abTransito += ab.trOutros; o.abVenda += ab.venda; o.difLiquida += ab.liquida;
      // O mesmo impacto final (confirmado + a apurar), a custo: é o que vai para a DRE
      const q = df !== null ? df : dif;
      o.impactoCusto += q * (it.cu || 0);
      if (q && !it.cu) o.semCusto++;
    }
  }
  const fora = new Set(bal.gruposFora || []);
  const escopo = (bal.itens || []).filter(it => !fora.has(it.g));
  // Importado de planilha só traz os itens com diferença: total de peças não existe
  const daPlanilha = bal.origem === 'planilha';
  const pecasLidas = daPlanilha ? null : escopo.reduce((a, it) => a + it.l, 0);
  const pecasEstoque = daPlanilha ? null : escopo.reduce((a, it) => a + it.e, 0);
  return {
    grupos: [...porGrupo.values()].sort((a, b) => a.grupo.localeCompare(b.grupo)),
    total: tot,
    pecasLidas, pecasEstoque,
    naoLidos: escopo.filter(it => !it.lido && it.e !== 0).length,
    pecasNaoLidas: escopo.filter(it => !it.lido).reduce((a, it) => a + it.e, 0),
  };
}

// ── TXT corrigido: leitura + recontagens, no formato do Microvix ───────────
function txtCorrigido(bal) {
  const linhas = [];
  const fora = new Set(bal.gruposFora || []);
  const itens = (bal.itens || []).filter(it => it.b && !fora.has(it.g));
  // Recontado vale a recontagem; explicado (OK/troca/venda/trânsito) fica com o estoque do sistema
  const final = it => { const df = difFinal(it, bal); return df === null ? it.l : Math.max(0, it.e + df); };
  const lidos = itens.filter(it => it.lido).sort((a, b) => a.o - b.o);
  for (const it of lidos) linhas.push(`${it.b},${final(it)}`);
  // Não lido que a loja achou na recontagem
  for (const it of itens) if (!it.lido && final(it) > 0) linhas.push(`${it.b},${final(it)}`);
  return linhas.join('\r\n') + '\r\n';
}

// Recontagem cega: o que a loja vê de cada item, sem estoque, leitura nem
// diferença, e com um status que não entrega se o número bateu.
function statusLoja(it, bal) {
  const s = statusItem(it, bal);
  if (it.rc === null || it.rc === undefined || it.rc === '') {
    if (it.st) return 'CONFERIDO';
    // Transferência/nota recente: a loja confirma se a peça chegou; só a nota pendente dispensa
    return s === 'VER VENDA' || (s === 'VER TRÂNSITO' && transitoSoPorNota(it)) ? 'EXPLICADO' : 'RECONTAR';
  }
  if (s === 'SEM FOTO') return 'FALTA FOTO';
  if (s === 'A CONFERIR') return 'ENVIADO';
  if (s === 'RECUSADO') return 'RECONTAR DE NOVO';
  return bal?.exigeFoto || it.st ? 'CONFERIDO' : 'ENVIADO';
}
function itemParaLoja(it, bal) {
  // Estoque e leitura a loja vê (decisão do Leonardo, 18/11); preço, custo, venda e trânsito não
  const { v, t, tn, p, cu, ...resto } = it;
  // Trânsito que a loja precisa saber: nota pendente (não está na loja) e transferência/nota recente (confirmar se chegou)
  const np = (tn || []).filter(n => n.pend).reduce((a, n) => a + n.q, 0);
  const tf = Math.max(0, (t || 0) - np);
  return { ...resto, ...(np ? { np } : {}), ...(tf ? { tf } : {}), sl: statusLoja(it, bal) };
}

// Faltou numa loja × sobrou em outra (o mesmo código): peça que pode ter ido para a
// loja errada numa transferência ou foi bipada no lugar de outra. A diferença de cada
// item é a final (recontada) quando houver, senão a da leitura; item explicado por
// venda/trânsito dá 0 e fica fora. outros = balanços de outras lojas (um por loja).
function cruzarLojas(bal, outros) {
  const difs = b => {
    const m = new Map();
    for (const it of itensRecontagem(b)) {
      if (!it.c) continue;
      const df = difFinal(it, b);
      const q = df ?? (it.l - it.e);
      if (q) m.set(String(it.c), { it, q, confirmado: df !== null });
    }
    return m;
  };
  const aqui = difs(bal);
  const lados = (outros || []).map(o => ({ o, m: difs(o) }));
  const itens = [];
  for (const [c, x] of aqui) {
    const outras = [];
    for (const { o, m } of lados) {
      const y = m.get(c);
      if (y && Math.sign(y.q) !== Math.sign(x.q)) outras.push({ id: o.id, board: o.board, data: o.data, q: y.q, confirmado: y.confirmado });
    }
    if (!outras.length) continue;
    // Peças que se explicam entre as lojas: o menor dos dois lados
    const casadas = Math.min(Math.abs(x.q), outras.reduce((a, y) => a + Math.abs(y.q), 0));
    itens.push({ c, d: x.it.d, r: x.it.r, g: grupoCurto(x.it.g), p: x.it.p, q: x.q, confirmado: x.confirmado, casadas, outras });
  }
  return itens.sort((a, b) => (a.q < 0 ? 0 : 1) - (b.q < 0 ? 0 : 1) || a.g.localeCompare(b.g) || b.casadas * b.p - a.casadas * a.p);
}

module.exports = {
  abatimentos, cruzarLojas,
  statusLoja, itemParaLoja,
  parseLeitura, processar, criarCadastro, causaProvavel, statusItem, difFinal, sugerirTrocas,
  itensRecontagem, naoCadastradosDe, NAO_CADASTRADO, resumo, txtCorrigido, grupoCurto, normBarra, buscarCustos,
};
