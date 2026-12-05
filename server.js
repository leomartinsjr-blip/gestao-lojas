require('dotenv').config();
const express    = require('express');
const compress   = require('compression');
const session    = require('express-session');
const { MongoStore } = require('connect-mongo');
const multer     = require('multer');
const path       = require('path');
const fs         = require('fs');
const XLSX       = require('xlsx');
const ExcelJS    = require('exceljs');
const { MongoClient } = require('mongodb');
const cron       = require('node-cron');
const nodemailer = require('nodemailer');
// Mesma tabela que o navegador carrega em <script src="/perf-hist.js">
const { PERF_HIST } = require('./public/perf-hist.js');
const crypto     = require('crypto');
const { runSync, runSyncHoje, runSync30Dias, runSyncRetroativo, getStatus, setLastSync, setSalesSink } = require('./services/microvixSync');
const crmFeed = require('./services/crmFeed');
const trafego = require('./services/trafego');
const premiacaoMensal = require('./services/premiacaoMensal');

const app  = express();
const PORT = process.env.PORT || 3000;

// ── Storage paths ──────────────────────────────────────────────────────────
const DATA_DIR    = process.env.DATA_DIR || __dirname;
const DATA_FILE   = path.join(DATA_DIR,  'data.json');
const USERS_FILE  = path.join(DATA_DIR,  'users.json');
const UPLOADS_DIR = path.join(DATA_DIR,  'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// Seed users/data from bundle if not present
const SEED_USERS = path.join(__dirname, 'users.json');
const SEED_DATA  = path.join(__dirname, 'data.json');
if (!fs.existsSync(USERS_FILE) && fs.existsSync(SEED_USERS))
  fs.copyFileSync(SEED_USERS, USERS_FILE);
if (!fs.existsSync(DATA_FILE) && fs.existsSync(SEED_DATA))
  fs.copyFileSync(SEED_DATA, DATA_FILE);

// ── MongoDB ────────────────────────────────────────────────────────────────
const MONGODB_URI = process.env.MONGODB_URI || '';
let mongoDb = null;

async function initMongo() {
  if (!MONGODB_URI) return;
  const client = new MongoClient(MONGODB_URI, {
    serverSelectionTimeoutMS: 30000,  // tempo para encontrar primário no Atlas (cold start pode ser lento)
    tls: !/^mongodb:\/\/(localhost|127\.0\.0\.1)[:/]/.test(MONGODB_URI),  // Mongo local de teste não tem TLS
    tlsAllowInvalidCertificates: false,
    maxPoolSize: 20,        // M0 suporta 500 conexões totais; o salvamento do catálogo em chunks
                            // (services/_saveCatalogMongo) usa várias conexões em paralelo — 10 era
                            // pouco e deixava outras operações (ex: conferência) na fila por dezenas
                            // de segundos até o gateway do Render cortar com 502
    minPoolSize: 1,
    maxIdleTimeMS: 30000,   // fecha conexões ociosas após 30s
    connectTimeoutMS: 30000,
    monitorCommands: true,  // medidor de banda (services/trafego.js)
    // Compressão no fio: o catálogo e o documento principal são texto e
    // encolhem várias vezes — e o Render cobra a banda trocada com o Atlas
    compressors: ['zlib'],
  });
  trafego.monitorarMongo(client);
  await client.connect();
  mongoDb = client.db('gestao_lojas');
  setInterval(() => trafego.gravar(mongoDb).catch(e => console.warn('[trafego]', e.message)), 10 * 60_000);

  // one-time migration from data.json if MongoDB collection is empty
  const existing = await mongoDb.collection('store').findOne({ _id: 'main' });
  if (!existing && fs.existsSync(DATA_FILE)) {
    try {
      const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      await mongoDb.collection('store').insertOne({ _id: 'main', ...data });
      console.log('✅  Dados migrados de data.json para MongoDB');
    } catch (e) { console.warn('Migração data.json falhou:', e.message); }
  }

  // Migração única: move fotos dos funcionários para documento separado
  // Isso reduz o documento principal de ~10MB para ~2MB
  try {
    const photosDoc = await mongoDb.collection('store').findOne({ _id: 'photos' });
    if (!photosDoc) {
      const mainDoc = await mongoDb.collection('store').findOne({ _id: 'main' });
      const emps = mainDoc?.employees || [];
      const photoData = {};
      for (const emp of emps) {
        if (emp.foto) photoData[String(emp.id)] = emp.foto;
      }
      await mongoDb.collection('store').insertOne({ _id: 'photos', data: photoData });
      if (Object.keys(photoData).length > 0) {
        // Remove fotos do documento principal
        await mongoDb.collection('store').updateOne(
          { _id: 'main' },
          { $set: { employees: emps.map(({ foto, ...e }) => e) } }
        );
        _photoCache = photoData;
        console.log(`✅  ${Object.keys(photoData).length} fotos migradas para documento separado`);
      } else {
        _photoCache = {};
      }
    } else {
      _photoCache = photosDoc.data || {};
    }
  } catch (e) { console.warn('Migração de fotos falhou:', e.message); _photoCache = {}; }

  // Migração única: users.json → MongoDB (senhas sobrevivem a redeploys)
  const usersDoc = await mongoDb.collection('users').findOne({ _id: 'main' });
  if (!usersDoc) {
    try {
      const f = fs.existsSync(USERS_FILE) ? USERS_FILE : SEED_USERS;
      const seed = JSON.parse(fs.readFileSync(f, 'utf8'));
      await mongoDb.collection('users').insertOne({ _id: 'main', ...seed });
      _usersCache = seed;
      console.log('✅  Usuários migrados de users.json para MongoDB');
    } catch (e) { console.warn('Migração users.json falhou:', e.message); }
  } else {
    const { _id, ...users } = usersDoc;
    _usersCache = users;
    console.log(`✅  Usuários carregados do MongoDB (${Object.keys(users).length})`);
    // Patch: copia emails do users.json para o MongoDB se estiverem faltando
    try {
      const seedFile = fs.existsSync(SEED_USERS) ? SEED_USERS : null;
      if (seedFile) {
        const seed = JSON.parse(fs.readFileSync(seedFile, 'utf8'));
        let updated = false;
        for (const [k, v] of Object.entries(seed)) {
          if (v.email && users[k] && !users[k].email) {
            users[k].email = v.email;
            updated = true;
          }
        }
        if (updated) {
          await mongoDb.collection('users').replaceOne({ _id: 'main' }, { _id: 'main', ...users });
          _usersCache = users;
          console.log('✅  Emails sincronizados do users.json para MongoDB');
        }
      }
    } catch (e) { console.warn('Patch de emails falhou:', e.message); }
  }

  console.log('✅  MongoDB conectado');
}

// ── DB helpers (async) ─────────────────────────────────────────────────────
// Cache de leitura: evita round-trips ao MongoDB quando não houve escrita.
// writeDB() invalida o cache para garantir dados frescos na próxima leitura.
let _dbCache      = null;
let _dbCacheDirty = false;

// Fotos armazenadas em documento separado { _id:'photos', data:{ empId: base64 } }
// Isso mantém o documento principal pequeno (<2MB) para leitura rápida
let _photoCache = null; // { empId: foto }

async function readPhotos() {
  if (_photoCache) return _photoCache;
  if (mongoDb) {
    const doc = await mongoDb.collection('store').findOne({ _id: 'photos' });
    _photoCache = doc?.data || {};
  } else {
    _photoCache = {};
  }
  return _photoCache;
}

async function writePhoto(empId, foto) {
  if (!_photoCache) await readPhotos();
  const key = String(empId);
  if (foto) _photoCache[key] = foto;
  else delete _photoCache[key];
  if (mongoDb) {
    await mongoDb.collection('store').replaceOne(
      { _id: 'photos' },
      { _id: 'photos', data: _photoCache },
      { upsert: true }
    );
  }
}

async function readDB() {
  if (_dbCache && !_dbCacheDirty) return _dbCache;
  if (mongoDb) {
    const doc = await mongoDb.collection('store').findOne({ _id: 'main' });
    if (!doc) { _dbCache = { nextId: 1, months: {}, cards: {} }; _dbCacheDirty = false; return _dbCache; }
    const { _id, contasPagar: _cp, ...data } = doc; // exclui contasPagar (migrado para cpFaturas)
    _dbCache = data;
    _dbCacheDirty = false;
    return _dbCache;
  }
  if (!fs.existsSync(DATA_FILE)) { _dbCache = { nextId: 1, months: {}, cards: {} }; return _dbCache; }
  try { _dbCache = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); _dbCacheDirty = false; return _dbCache; }
  catch { _dbCache = { nextId: 1, months: {}, cards: {} }; return _dbCache; }
}

// O documento principal tem alguns MB e o Render cobra a banda que o servidor
// troca com o Atlas. Duas economias:
//  • sem mudança desde a última gravação inteira, não regrava (o sync de hoje
//    roda a cada 5 min e de noite quase nunca muda nada);
//  • opts.caminhos (Set de "a.b.c") grava só esses campos com $set/$unset —
//    o sync do Microvix sabe exatamente quais entradas de vsales mexeu.
let _hashGravado = null;

function _caminhosSemRedundancia(caminhos) {
  const lista = [...caminhos].sort();
  return lista.filter(c => !lista.some(p => p !== c && c.startsWith(p + '.')));
}

async function writeDB(data, opts = {}) {
  _dbCache = data;
  _dbCacheDirty = false; // já temos o dado atualizado em cache
  if (mongoDb) {
    const caminhos = opts.caminhos ? _caminhosSemRedundancia(opts.caminhos) : null;
    const seguros = caminhos && caminhos.every(c => c.split('.').every(p => p && !p.startsWith('$')));
    if (caminhos && seguros) {
      if (!caminhos.length) return;
      const $set = {}, $unset = {};
      for (const c of caminhos) {
        const valor = c.split('.').reduce((o, k) => (o == null ? undefined : o[k]), data);
        if (valor === undefined) $unset[c] = ''; else $set[c] = valor;
      }
      await mongoDb.collection('store').updateOne({ _id: 'main' }, {
        ...(Object.keys($set).length ? { $set } : {}),
        ...(Object.keys($unset).length ? { $unset } : {}),
      });
      _hashGravado = null;   // o banco mudou por fora da gravação inteira
      return;
    }
    const hash = crypto.createHash('sha1').update(JSON.stringify(data)).digest('hex');
    if (hash === _hashGravado) return;
    await mongoDb.collection('store').replaceOne(
      { _id: 'main' },
      { _id: 'main', ...data },
      { upsert: true }
    );
    _hashGravado = hash;
    return;
  }
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
}

// Cada fatura = documento individual em cpFaturas; meta em cpMeta.
// Isso evita acumular tudo em memória e mantém o store principal leve.
async function readContasPagar(dtIni, dtFin) {
  if (mongoDb) {
    const query = {};
    if (dtIni || dtFin) {
      query.vencimento = {};
      if (dtIni) query.vencimento.$gte = dtIni;
      if (dtFin) query.vencimento.$lte = dtFin;
    }
    const [rows, meta] = await Promise.all([
      mongoDb.collection('cpFaturas').find(query).toArray(),
      mongoDb.collection('cpMeta').findOne({ _id: 'main' }),
    ]);
    const { _id, ...m } = meta || {};
    return { rows, syncedAt: m.syncedAt || null, dtIni: m.dtIni, dtFin: m.dtFin, errors: m.errors || [] };
  }
  const db = await readDB();
  const cp = db.contasPagar || { rows: [], syncedAt: null };
  const rows = (cp.rows || []).filter(r => {
    if (!dtIni && !dtFin) return true;
    if (!r.vencimento) return true;
    if (dtIni && r.vencimento < dtIni) return false;
    if (dtFin && r.vencimento > dtFin) return false;
    return true;
  });
  return { ...cp, rows };
}

// Faturas de uma loja em duas leituras. O LinxFaturas filtra pela data de EMISSÃO:
//  1. histórico: emitidas de 2020 até hoje (pesada: a Del Rey passa de 120 mil linhas)
//  2. emissão futura: até o fim do ano seguinte — a programação anual lançada no
//     Microvix com emissão 01/01/2027 etc. (pequena). Antes de 12/11/2026 não era lida.
// Se o histórico der timeout, a programação entra mesmo assim (troca só as de emissão futura).
async function syncFaturasLoja(board, cnpj, chave, today, { soFuturas = false } = {}) {
  const amanha = new Date(Date.parse(today + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
  const fimProx = `${+today.slice(0, 4) + 1}-12-31`;
  const ler = async (ini, fim) => {
    const rows = [];
    await _fetchFaturas(cnpj, chave, ini, fim, r => {
      const fat = _normalizeFatura(r, board, board, today);
      if (fat && fat.isPagar) rows.push(fat);
    });
    return rows;
  };
  let futuras = null, erroFut = null, hist = null, erroHist = null;
  try { futuras = await ler(amanha, fimProx); } catch (e) { erroFut = e; }
  if (!soFuturas) try { hist = await ler('2020-01-01', today); } catch (e) { erroHist = e; }
  if (mongoDb) {
    const colF = mongoDb.collection('cpFaturas');
    if (hist) {
      // Futuras que não vieram agora: mantém as que já estavam gravadas
      const fut = futuras || await colF.find({ board, emissao: { $gt: today } }, { projection: { _id: 0 } }).toArray();
      await writeContasPagarBoard(board, [...hist, ...fut]);
    } else if (futuras) {
      await colF.deleteMany({ board, emissao: { $gt: today } });
      if (futuras.length) await colF.insertMany(futuras);
    }
  }
  const rows = [...(hist || []), ...(futuras || [])];
  const erro = erroHist ? `histórico: ${erroHist.message}${futuras ? ' (programação futura lida)' : ''}` : erroFut ? `emissão futura: ${erroFut.message}` : null;
  return { rows, erro, futuras: futuras ? futuras.length : null };
}

async function writeContasPagarBoard(board, rows) {
  if (mongoDb) {
    await mongoDb.collection('cpFaturas').deleteMany({ board });
    if (rows.length) await mongoDb.collection('cpFaturas').insertMany(rows);
    return;
  }
  // sem MongoDB: acumula no chamador para write único no JSON
}

async function writeContasPagarMeta(meta) {
  if (mongoDb) {
    await mongoDb.collection('cpMeta').replaceOne(
      { _id: 'main' },
      { _id: 'main', ...meta },
      { upsert: true }
    );
    return;
  }
  const db = await readDB();
  db.contasPagar = { ...(db.contasPagar || {}), ...meta };
  await writeDB(db);
}

function nextId(db) {
  const id = db.nextId;
  db.nextId = (db.nextId || 1) + 1;
  return id;
}

let _usersCache = null;

// Senhas guardadas como scrypt ("scrypt$sal$hash"). As antigas, em texto, continuam
// valendo até o próximo login certo, quando viram hash sozinhas — ninguém precisa trocar.
function hashSenha(s) {
  const sal = crypto.randomBytes(16).toString('hex');
  return `scrypt$${sal}$${crypto.scryptSync(String(s), sal, 32).toString('hex')}`;
}
function senhaConfere(user, s) {
  if (!user || typeof s !== 'string' || !s) return false;
  const g = String(user.password || '');
  if (g.startsWith('scrypt$')) {
    const [, sal, h] = g.split('$');
    const a = crypto.scryptSync(s, sal, 32), b = Buffer.from(h || '', 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  return g.length > 0 && g === s;
}
// Depois de um login certo: senha antiga em texto vira hash
function migrarSenha(key, s) {
  const users = readUsers();
  if (users[key] && !String(users[key].password || '').startsWith('scrypt$')) {
    users[key].password = hashSenha(s);
    writeUsers(users);
  }
}
const SENHA_MIN = 8;

function readUsers() {
  if (_usersCache) return _usersCache;
  const f = fs.existsSync(USERS_FILE) ? USERS_FILE : SEED_USERS;
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch { return {}; }
}

function writeUsers(users) {
  _usersCache = users;
  // Persiste no MongoDB — sobrevive a redeploys
  if (mongoDb) {
    mongoDb.collection('users').replaceOne(
      { _id: 'main' }, { _id: 'main', ...users }, { upsert: true }
    ).catch(e => console.warn('[Users] MongoDB write failed:', e.message));
  }
  // Fallback local (sem garantia em redeploy)
  try { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2)); } catch (_) {}
}

const BOARDS   = ['admin','escritorio','delrey','minas','contagem','estacao','tommy','lez'];
const BOARDS_LABEL = {
  delrey:'DEL REY', minas:'MINAS', contagem:'CONTAGEM',
  estacao:'ESTAÇÃO', tommy:'TOMMY', lez:'LEZ A LEZ',
  escritorio:'ESCRITÓRIO', site:'SITE',
};
const SECTIONS = ['performance','estoque_marca','estoque_grupo','pauta','pendencias'];

// CFOPs de saída sem venda real (bonificação/doação de mercadoria) — não representam
// dinheiro recebido nem venda; excluídos do Fechamento e da Conferência de Caixa.
const CFOP_SEM_RECEITA = new Set(['5910', '6910']);

// Ajuste de balanço/estoque no LinxMovimento: chega como operacao S/E no cod_vendedor
// padrão, documento 0, com 'J' no tipo_transacao (Tommy) ou na serie (Del Rey).
// Não é venda em loja nenhuma — mesma regra de services/microvixSync.js.
function isAjusteEstoque(r) {
  const serie = String(r.serie || r.serie_documento || r.num_serie || '').trim().toUpperCase();
  const tipo  = String(r.tipo_transacao || '').trim().toUpperCase();
  return serie === 'J' || tipo === 'J' || !parseInt(r.documento || '0');
}

// ── Embalagens: catálogo, mínimos e contagem quinzenal ──────────────────────
// Fonte única do que cada loja conta e pede. A loja conta em PEÇAS (é o que ela
// enxerga na prateleira); o pedido sai em MÓDULOS (caixa fechada do fornecedor),
// arredondado pra cima. O mínimo e o tamanho do módulo são por loja, cadastrados
// pelo admin — o catálogo abaixo é só o ponto de partida.
const EMBAL_STORE_BOARDS = BOARDS.filter(b => b !== 'admin' && b !== 'escritorio');
const EMBAL_DIAS_CONTAGEM = 15;

// O pedido não sai loja a loja: as Surfers compram num pedido só, e Tommy e
// Lez têm fornecedor próprio. O consolidado soma a falta das lojas do grupo.
const EMBAL_GRUPOS = [
  { key: 'surfers', label: 'Surfers',   boards: ['delrey', 'minas', 'contagem', 'estacao'] },
  { key: 'tommy',   label: 'Tommy',     boards: ['tommy'] },
  { key: 'lez',     label: 'Lez a Lez', boards: ['lez'] },
];

// porTicket = quantas unidades do item saem por VENDA. Para a maioria dos itens
// cada um tem o seu e somar não significa nada — Seda é o caso que deixa isso
// claro: ela sai por PEÇA, então o padrão dela é o PA da loja.
//
// A sacola de papel é a exceção, e é a regra que segura o pedido: toda venda
// leva UMA sacola, e P/M/G é só a divisão dessa sacola. Os três fatores somam
// exatamente `sacolasPorVenda` por construção (ver EMBAL_MIX_SACOLAS), então
// uma contagem chutada pode errar a proporção, mas nunca faz a loja "gastar"
// três sacolas por venda — foi o que dobrou o pedido de setembro/2026.
const EMBALAGENS_BASE = [
  { key: 'sacola-papel-p',   nome: 'Sacola de Papel P',            porTicket: 0.455 },
  { key: 'sacola-papel-m',   nome: 'Sacola de Papel M',            porTicket: 0.455 },
  { key: 'sacola-papel-g',   nome: 'Sacola de Papel G',            porTicket: 0.09  },
  { key: 'sacola-plastico',  nome: 'Sacola de Plástico',           porTicket: 0     },
  { key: 'seda',             nome: 'Seda',                         porPeca:   1     },
  { key: 'adesivo-presente', nome: 'Etiqueta Adesivo de Presente', porTicket: 0     },
];

// Itens que não estão no catálogo base, por loja.
const EMBALAGENS_EXTRA = {
  // A Lez a Lez vende envelope institucional na mesma loja das sacolas.
  lez: [
    { key: 'envelope-papel-m', nome: 'Envelope M Institucional', porTicket: 0 },
  ],
  // Catálogo Antilhas
  tommy: [
    { key: 'caixa-p',          nome: 'Caixa P (215x175x80)',          porTicket: 0 },
    { key: 'caixa-m',          nome: 'Caixa M (340x285x80)',          porTicket: 0 },
    { key: 'caixa-tf-g',       nome: 'CX Tampa/Fundo G (445x315x95)', porTicket: 0 },
    { key: 'envelope-papel-m', nome: 'Envelope Papel M (300x70x400)', porTicket: 0 },
  ],
};

// Consumo por venda que difere do padrão do catálogo, por loja.
// Na Surfers a seda só vai em compra de presente, então está longe do PA —
// o 0,15 abaixo é chute conservador e some assim que duas contagens seguidas
// derem o número real. Na Tommy a seda vale o PA: cada peça é embrulhada.
const EMBALAGENS_CONSUMO_LOJA = {
  delrey:   { seda: 0.15 },
  minas:    { seda: 0.15 },
  contagem: { seda: 0.15 },
  estacao:  { seda: 0.15 },
  lez:      { seda: 0.15 },
  // Tommy quase não usa a P — o padrão do catálogo (0,455) veio do pedido da
  // Surfers e não vale aqui. O peso foi para M e G. Estes três são chute com
  // formato, não medição: somam 0,90 por venda, deixando 10% para caixa e
  // envelope de presente. A medição das contagens substitui em dois ciclos.
  tommy:    { 'sacola-papel-p': 0.05, 'sacola-papel-m': 0.60, 'sacola-papel-g': 0.25 },
};

// As três sacolas de papel formam um mix: os fatores são fatias de UMA sacola
// por venda. O padrão de cada loja (EMBALAGENS_BASE / EMBALAGENS_CONSUMO_LOJA)
// e o que o admin cadastra são lidos como pesos e normalizados; a medição das
// contagens mede só a divisão, nunca o volume.
const EMBAL_MIX_SACOLAS = ['sacola-papel-p', 'sacola-papel-m', 'sacola-papel-g'];

// Quantas sacolas de papel saem por venda, NA MÉDIA — venda grande leva duas,
// peça pequena leva uma. O pedido de Natal/2025 (11.000 sacolas, ~10 meses,
// ~10.600 vendas) deu 1,04. Padrão 1; Tommy 0,9 porque ~10% das vendas vão em
// caixa ou envelope de presente.
const EMBAL_SACOLAS_POR_VENDA = { tommy: 0.90 };
// A contagem mede esse total também, mas só entra o que é crível: fora desta
// faixa é contagem errada (a Estação "gastou" 2,9 por venda em set/2026), e o
// ciclo fica marcado como suspeito em vez de virar pedido.
const EMBAL_SPV_MIN = 0.8, EMBAL_SPV_MAX = 2.0;

// Total em uso na loja: travado pelo admin > medido nas contagens > padrão.
function sacolasPorVenda(db, board) {
  const padrao = Number(EMBAL_SACOLAS_POR_VENDA[board]) > 0 ? Number(EMBAL_SACOLAS_POR_VENDA[board]) : 1;
  const admin  = Number((db?.embalagemSacolasPorVenda || {})[board]);
  const med    = (db?.embalagemMixSacolas || {})[board];
  const medido = med?.total > 0 ? { valor: med.total, data: med.totalData || null } : null;
  const suspeito = med?.suspeito ? { valor: med.suspeito.total, data: med.suspeito.data } : null;
  if (Number.isFinite(admin) && admin > 0) return { valor: admin, origem: 'admin', medido, suspeito, padrao };
  if (medido) return { valor: medido.valor, origem: 'medido', medido, suspeito, padrao };
  return { valor: padrao, origem: 'padrao', medido, suspeito, padrao };
}

// Sacola da Surfers (Embalagens & Cia). Não há código de catálogo — o pedido
// vai pelo nome do item. A G tem lote menor que as outras duas: ela sai bem
// menos, e fechar 100 nela seria quase um ano de estoque parado.
const EMBAL_LOTE_SURFERS = {
  'sacola-papel-p': { modulo: 100 },
  'sacola-papel-m': { modulo: 100 },
  'sacola-papel-g': { modulo:  50 },
};

// Códigos e peças/módulo do fornecedor, por loja. Só a Tommy tem código de
// catálogo (Antilhas). O admin pode sobrescrever o módulo item a item na tela
// de mínimos; isto aqui é só o padrão do fornecedor.
const EMBALAGENS_FORNECEDOR = {
  delrey:   EMBAL_LOTE_SURFERS,
  minas:    EMBAL_LOTE_SURFERS,
  contagem: EMBAL_LOTE_SURFERS,
  estacao:  EMBAL_LOTE_SURFERS,
  // Lez a Lez tem loja própria de material institucional. O módulo é a
  // quantidade mínima do site, que varia bastante de item para item.
  lez: {
    'sacola-papel-p':   { modulo: 50   },
    'sacola-papel-m':   { modulo: 50   },
    'sacola-papel-g':   { modulo: 50   },
    'envelope-papel-m': { modulo: 30   },
    'seda':             { modulo: 500  },
    'adesivo-presente': { modulo: 1000 },
  },
  tommy: {
    'sacola-papel-p':   { cod: 'IF00031', modulo: 25  },
    'sacola-papel-m':   { cod: 'IF00228', modulo: 25  },
    'sacola-papel-g':   { cod: 'IF00342', modulo: 25  },
    'seda':             { cod: 'IF00344', modulo: 200 },
    'adesivo-presente': { cod: 'IF00345', modulo: 1   },
    'caixa-p':          { cod: 'IF00688', modulo: 50  },
    'caixa-m':          { cod: 'IF00689', modulo: 25  },
    'caixa-tf-g':       { cod: 'IF00690', modulo: 20  },
    'envelope-papel-m': { cod: 'IF00343', modulo: 100 },
  },
};

// ── Dimensionamento do pedido ───────────────────────────────────────────────
// A conta é a que a operação usa:
//
//     pedido = consumo previsto dos próximos N meses + piso − estoque atual
//
// O horizonte anda pelo CALENDÁRIO, então atravessar dezembro puxa o volume de
// dezembro junto. É isso que faz o pedido do fim do ano ficar grande sozinho,
// sem ninguém lembrar de inflar.
const EMBAL_HORIZONTE_PADRAO = 3;  // meses de cobertura do pedido
const EMBAL_PISO_MESES_PADRAO = 2; // meses de estoque que a loja tem de ter na mão
const EMBAL_JANELA_NIVEL = 120;    // dias de histórico usados para medir o nível

// Meses de cobertura do pedido. Number(undefined) é NaN e NaN passa direto pelo
// ??, então o fallback precisa ser por isFinite.
function embalHorizonteMeses(db) {
  const v = Number(db?.embalagemParams?.horizonteMeses);
  return Number.isFinite(v) && v > 0 ? v : EMBAL_HORIZONTE_PADRAO;
}

// Meses de estoque que a loja precisa ter na mão. É o piso.
function embalPisoMeses(db) {
  const v = Number(db?.embalagemParams?.pisoMeses);
  return Number.isFinite(v) && v > 0 ? v : EMBAL_PISO_MESES_PADRAO;
}

// Quanto cada mês pesa contra o dia médio do ano, do histórico real de vendas.
// Cacheado: PERF_HIST é constante em runtime.
const _sazonalCache = {};

// Curva crua de uma loja e quantos anos completos ela tem.
function _curvaSazonal(board) {
  const DIAS_MES = [31,28,31,30,31,30,31,31,30,31,30,31];
  const soma = Array(12).fill(0), n = Array(12).fill(0);
  let anos = 0;
  for (const ano of [2023, 2024, 2025]) {
    const v = PERF_HIST[board]?.[ano];
    if (!v || v.some(x => x == null || x === 0)) continue;
    const mediaDia = v.reduce((s, x, i) => s + x / DIAS_MES[i], 0) / 12;
    if (!mediaDia) continue;
    anos++;
    v.forEach((x, i) => { soma[i] += (x / DIAS_MES[i]) / mediaDia; n[i]++; });
  }
  return { curva: soma.map((s, i) => (n[i] ? s / n[i] : 1)), anos };
}

// Um ano sozinho não é sazonalidade, é o que aconteceu naquele ano. A Tommy,
// por exemplo, só tem 2024 completo, e ali setembro deu 0,43 contra dezembro
// 3,83 — distorção de loja nova, não estação. Com menos de dois anos a curva
// entra pela média com a da rede, que tem três anos e o mesmo Natal.
function indiceSazonal(board) {
  if (_sazonalCache[board]) return _sazonalCache[board];
  const propria = _curvaSazonal(board);
  let idx;
  if (propria.anos >= 2) {
    idx = propria.curva;
  } else {
    const rede = _curvaSazonal('surfers').curva;
    idx = propria.anos === 1
      ? propria.curva.map((v, i) => (v + rede[i]) / 2)
      : rede;
  }
  _sazonalCache[board] = idx;
  return idx;
}

// Tickets/dia da loja, normalizados pela sazonalidade dos dias observados.
// Cada ticket é uma sacola. Devolve null quando não há histórico suficiente.
function nivelTickets(db, board, ateDateStr) {
  const idx = indiceSazonal(board);
  const fim = new Date(`${ateDateStr}T12:00:00`);
  const ini = new Date(fim); ini.setDate(ini.getDate() - EMBAL_JANELA_NIVEL);
  const iniStr = ini.toISOString().slice(0, 10);
  const porDia = {};
  for (const [key, vs] of Object.entries(db.vsales || {})) {
    // key = YYYY-MM-board-empId
    const partes = key.split('-');
    if (partes.slice(2, -1).join('-') !== board) continue;
    for (const [ds, en] of Object.entries(vs.entries || {})) {
      if (ds < iniStr || ds > ateDateStr) continue;
      if (!porDia[ds]) porDia[ds] = { tickets: 0, pecas: 0 };
      porDia[ds].tickets += en.atendimentos || 0;
      porDia[ds].pecas   += en.pecas || 0;
    }
  }
  const dias = Object.keys(porDia);
  if (dias.length < 20) return null;   // pouco histórico → cai no piso manual
  let tickets = 0, pecas = 0, pesoIdx = 0;
  for (const ds of dias) {
    tickets += porDia[ds].tickets;
    pecas   += porDia[ds].pecas;
    pesoIdx += idx[parseInt(ds.slice(5, 7)) - 1];
  }
  if (!(pesoIdx > 0) || !tickets) return null;
  return { nivel: tickets / pesoIdx, pa: pecas / tickets };
}

// Tickets previstos nos próximos N dias, andando pelo calendário.
function ticketsPrevistos(nivel, board, deDateStr, dias) {
  const DIAS_MES = [31,28,31,30,31,30,31,31,30,31,30,31];
  const idx = indiceSazonal(board);
  const d0 = new Date(`${deDateStr}T12:00:00`);
  let m = d0.getMonth(), dia = d0.getDate(), restam = dias, total = 0;
  while (restam > 0) {
    const disp = DIAS_MES[m] - dia + 1;
    const usa  = Math.min(disp, restam);
    total += nivel * idx[m] * usa;
    restam -= usa; dia = 1; m = (m + 1) % 12;
  }
  return total;
}

// Mesma coisa, mas em meses de calendário — 3 meses a partir de 15/out vai até
// 14/jan, não 90 dias corridos. É assim que o pedido é pensado.
function ticketsPrevistosMeses(nivel, board, deDateStr, meses) {
  const d0 = new Date(`${deDateStr}T12:00:00`);
  const fim = new Date(d0);
  fim.setMonth(fim.getMonth() + Math.floor(meses));
  const resto = meses - Math.floor(meses);
  if (resto > 0) fim.setDate(fim.getDate() + Math.round(resto * 30));
  return ticketsPrevistos(nivel, board, deDateStr, Math.round((fim - d0) / 86400000));
}

// Contagens de uma loja, da mais recente para a mais antiga. Duas no mesmo dia
// são a mesma contagem corrigida: a segunda vale, então o desempate é pela
// hora de criação — antes a ordenação estável devolvia a PRIMEIRA do dia, e a
// medição de Contagem em 17/09/2026 partiu de M=400 quando a loja tinha
// corrigido para 500.
function contagensDaLoja(db, board) {
  return (db.contagensEmbalagem || [])
    .filter(c => c.board === board)
    .sort((a, b) => (b.data || '').localeCompare(a.data || '')
                 || (b.createdAt || '').localeCompare(a.createdAt || ''));
}

// Última contagem da loja; com `antesDe`, a última de um dia ANTERIOR a essa
// data — é a "anterior" da medição, que nunca pode ser do mesmo dia.
function ultimaContagem(db, board, antesDe) {
  return contagensDaLoja(db, board).find(c => !antesDe || (c.data || '') < antesDe) || null;
}

// O que chegou na loja entre duas contagens (de < data <= ate), por chave de
// item. Vale o recebimento lançado — quantidade e data reais, que é o que
// existe de fato quando a entrega vem parcelada. Sem lançamento nenhum, cai no
// atalho antigo: a requisição inteira, na data em que ela virou "recebido".
// Fonte única de medirConsumo() e do aviso de aumento sem entrega na contagem.
function recebidoEntre(db, board, de, ate) {
  const recebido = {};
  const porNome = Object.fromEntries(embalagensDaLoja(db, board, ate).map(i => [i.nome, i.key]));
  const somar = (qtds) => {
    for (const [nome, qtd] of Object.entries(qtds || {})) {
      const k = porNome[nome];
      if (k) recebido[k] = (recebido[k] || 0) + (Number(qtd) || 0);
    }
  };
  // Entrega lançada direto na tela de embalagens — pelo admin, no rateio do
  // pedido único das Surfers, ou pela própria loja antes de contar. Guarda a
  // chave do item, não o nome.
  for (const e of (db.entregasEmbalagem || [])) {
    if (e.board !== board) continue;
    if (!(e.data > de && e.data <= ate)) continue;
    for (const [k, q] of Object.entries(e.itens || {})) {
      recebido[k] = (recebido[k] || 0) + (Number(q) || 0);
    }
  }
  for (const r of (db.requisicoes || [])) {
    if (r.board !== board) continue;
    if (r.recebimentos?.length) {
      for (const rc of r.recebimentos) {
        if (rc.data > de && rc.data <= ate) somar(rc.qtd);
      }
      continue;
    }
    if (r.status !== 'recebido') continue;
    const quando = (r.updatedAt || r.createdAt || '').slice(0, 10);
    if (quando <= de || quando > ate) continue;
    somar(r.embalagens);
  }
  return recebido;
}

// Item que a loja contou MAIS do que tinha na contagem anterior somada ao que
// recebeu desde então: só pode ser entrega não lançada (ou contagem anterior
// errada). Deixar passar dá consumo negativo, o item sai da medição e o mix
// P/M/G das sacolas não fecha naquele ciclo — por isso a contagem para e pede
// a entrega antes. Folga de 10 pç e 10% para não travar a loja por erro miúdo.
function aumentosSemEntrega(db, board, contagem, anterior, hoje) {
  if (!anterior?.contagem) return [];
  const recebido = recebidoEntre(db, board, anterior.data, hoje);
  const out = [];
  for (const it of embalagensDaLoja(db, board, hoje)) {
    const antes = anterior.contagem[it.key];
    const agora = contagem[it.key];
    if (antes == null || agora == null) continue;
    const tinha = antes + (recebido[it.key] || 0);
    const sobra = agora - tinha;
    if (sobra >= 10 && sobra >= tinha * 0.1)
      out.push({ key: it.key, nome: it.nome, antes, recebido: recebido[it.key] || 0, agora, sobra });
  }
  return out;
}

// Mede o consumo real entre a contagem anterior e a de agora:
//   consumo = tinha antes + recebeu no meio − tem agora
// Para as sacolas de papel isso vira a DIVISÃO P/M/G (mix); para os demais
// itens, consumo dividido pelos tickets do período. Só mede quando o período
// tem tamanho suficiente para significar algo. Quem suaviza e descarta o que
// não faz sentido é gravarConsumoMedido().
function medirConsumo(db, board, atual, anterior) {
  if (!anterior || !anterior.data || anterior.data >= atual.data) return null;
  const dias = Math.round((new Date(`${atual.data}T12:00:00`) - new Date(`${anterior.data}T12:00:00`)) / 86400000);
  if (dias < 5 || dias > 90) return null;

  const recebido = recebidoEntre(db, board, anterior.data, atual.data);

  // Tickets do período
  let tickets = 0;
  for (const [key, vs] of Object.entries(db.vsales || {})) {
    if (key.split('-').slice(2, -1).join('-') !== board) continue;
    for (const [ds, en] of Object.entries(vs.entries || {})) {
      if (ds > anterior.data && ds <= atual.data) tickets += en.atendimentos || 0;
    }
  }
  if (tickets < 20) return null;

  const consumo = {};
  for (const it of [...EMBALAGENS_BASE, ...(EMBALAGENS_EXTRA[board] || [])]) {
    const antes = anterior.contagem?.[it.key];
    const agora = atual.contagem?.[it.key];
    if (antes == null || agora == null) continue;
    const c = antes + (recebido[it.key] || 0) - agora;
    // Negativo significa entrada não registrada; não dá para medir nesse ciclo.
    if (c < 0) continue;
    consumo[it.key] = c;
  }

  // Mix das sacolas: só fecha com as três medidas no MESMO ciclo. Faltando uma
  // (negativa, por entrada não lançada), a divisão sairia torta — pula.
  let mix = null, total = null;
  const cs = EMBAL_MIX_SACOLAS.map(k => consumo[k]);
  if (cs.every(v => v != null)) {
    mix   = normalizarMix(Object.fromEntries(EMBAL_MIX_SACOLAS.map((k, i) => [k, cs[i]])));
    total = cs.reduce((s, v) => s + v, 0) / tickets;   // sacolas por venda do ciclo
  }

  // Demais itens: unidades por venda. Zero num ciclo é "não deu para ver",
  // não "a loja não usa" — Minas recebeu 100 G e contou 100 G, e o zero tirou
  // a G do pedido dela.
  const itens = {};
  for (const [k, c] of Object.entries(consumo)) {
    if (EMBAL_MIX_SACOLAS.includes(k) || c <= 0) continue;
    itens[k] = c / tickets;
  }
  if (!mix && !Object.keys(itens).length) return null;
  return { mix, total, itens, tickets, dias };
}

// Medição acima de tantas vezes o fator em uso é contagem errada, não consumo.
const EMBAL_SALTO_MAX = 3;

// Guarda a medição SUAVIZADA: média com o que estava em uso — inclusive na
// primeira vez, contra o padrão. Antes a primeira medição entrava crua e virava
// a régua sozinha; foi assim que uma contagem chutada dobrou o pedido.
// Devolve as chaves descartadas por salto absurdo, para quem quiser avisar.
function gravarConsumoMedido(db, board, medido, data) {
  if (!medido) return [];
  const descartados = [];
  const nv    = nivelTickets(db, board, data || todayBRT());
  const emUso = fatorConsumo(db, board, nv?.pa);

  if (medido.mix) {
    if (!db.embalagemMixSacolas) db.embalagemMixSacolas = {};
    const at   = db.embalagemMixSacolas[board] || {};
    const base = at.mix || emUso.sacolas.mix;
    const mix  = normalizarMix(Object.fromEntries(EMBAL_MIX_SACOLAS.map(k => [k, ((base[k] || 0) + medido.mix[k]) / 2])));
    const novo = { ...at, mix, data, cru: medido.mix };
    // Total: só dentro da faixa crível, e suavizado com o que estava em uso.
    // Fora dela fica registrado como suspeito — a tela mostra, o pedido ignora.
    if (medido.total >= EMBAL_SPV_MIN && medido.total <= EMBAL_SPV_MAX) {
      novo.total = (emUso.sacolasPorVenda + medido.total) / 2;
      novo.totalData = data;
      delete novo.suspeito;
    } else {
      novo.suspeito = { total: medido.total, data };
      descartados.push('sacolas-total');
    }
    db.embalagemMixSacolas[board] = novo;
  }

  if (!db.embalagemMix)      db.embalagemMix      = {};
  if (!db.embalagemMedidoEm) db.embalagemMedidoEm = {};
  const at = db.embalagemMix[board]      || {};
  const em = db.embalagemMedidoEm[board] || {};
  for (const [k, v] of Object.entries(medido.itens || {})) {
    const atual = emUso.fator[k] || 0;
    if (atual > 0 && v > EMBAL_SALTO_MAX * atual) { descartados.push(k); continue; }
    at[k] = at[k] > 0 ? (at[k] + v) / 2 : (atual > 0 ? (atual + v) / 2 : v);
    em[k] = data;
  }
  db.embalagemMix[board]      = at;
  db.embalagemMedidoEm[board] = em;
  return descartados;
}

// Pesos → fatias que somam 1. Null quando não há peso nenhum.
function normalizarMix(pesos) {
  const p = Object.fromEntries(EMBAL_MIX_SACOLAS.map(k => [k, Math.max(0, Number(pesos?.[k]) || 0)]));
  const soma = Object.values(p).reduce((s, v) => s + v, 0);
  if (!(soma > 0)) return null;
  return Object.fromEntries(EMBAL_MIX_SACOLAS.map(k => [k, p[k] / soma]));
}

function mixPadrao(board) {
  const daLoja = EMBALAGENS_CONSUMO_LOJA[board] || {};
  return normalizarMix(Object.fromEntries(EMBAL_MIX_SACOLAS.map(k => {
    const it = EMBALAGENS_BASE.find(i => i.key === k);
    return [k, daLoja[k] != null ? daLoja[k] : (it?.porTicket || 0)];
  }))) || Object.fromEntries(EMBAL_MIX_SACOLAS.map(k => [k, 1 / EMBAL_MIX_SACOLAS.length]));
}

// Divisão P/M/G em uso na loja. Precedência: cadastrado > medido > padrão —
// digitar é travar, apagar volta ao automático, igual ao piso.
//
// O admin digita FATIAS (0,43 = 43%). Com as três digitadas, a soma é
// normalizada para 1. Com só uma ou duas, a digitada fica fixa e o que sobra
// de 1 se divide entre as outras na proporção do automático (medido ou
// padrão) — travar o P em 50% não pode zerar M e G, que era o que acontecia
// quando a normalização rodava só sobre o que estava digitado.
function mixSacolas(db, board) {
  const cfg    = (db.embalagemConfig || {})[board] || {};
  const med    = (db.embalagemMixSacolas || {})[board];
  const medido = med?.mix ? normalizarMix(med.mix) : null;
  const auto   = medido || mixPadrao(board);
  const autoOrigem = medido ? 'medido' : 'padrao';

  const digitado = {};
  for (const k of EMBAL_MIX_SACOLAS) {
    const v = Number(cfg[k]?.porTicket);
    if (Number.isFinite(v) && v > 0) digitado[k] = v;
  }
  const fixos = Object.keys(digitado);
  const livres = EMBAL_MIX_SACOLAS.filter(k => !digitado[k]);
  const somaFixa = fixos.reduce((s, k) => s + digitado[k], 0);

  let mix, origem;
  if (!fixos.length) {
    mix = auto;
    origem = Object.fromEntries(EMBAL_MIX_SACOLAS.map(k => [k, autoOrigem]));
  } else if (!livres.length || somaFixa >= 1) {
    // tudo digitado (ou o digitado já fecha 100%): normaliza o que foi digitado
    mix = normalizarMix(digitado);
    origem = Object.fromEntries(EMBAL_MIX_SACOLAS.map(k => [k, 'admin']));
  } else {
    const resto = 1 - somaFixa;
    const somaAutoLivre = livres.reduce((s, k) => s + (auto[k] || 0), 0);
    mix = { ...digitado };
    for (const k of livres) mix[k] = resto * (somaAutoLivre > 0 ? (auto[k] || 0) / somaAutoLivre : 1 / livres.length);
    origem = Object.fromEntries(EMBAL_MIX_SACOLAS.map(k => [k, digitado[k] ? 'admin' : autoOrigem]));
  }
  return {
    mix,
    origem,
    data:   medido ? (med.data || null) : null,
    medido: medido ? { mix: medido, data: med.data || null } : null,
  };
}

// Consumo por venda de cada item, com a origem de cada número.
//   sacolas P/M/G — fatia do mix × sacolas por venda (somam 1 por construção)
//   demais        — cadastrado > medido (>0) > padrão do catálogo, que já vem
//                   preenchido para o sistema funcionar sem ninguém digitar.
// O medido antigo guardado como 0 é lido como "sem medição": era o zero de um
// ciclo sem consumo visível, e apagava o item do pedido.
function fatorConsumo(db, board, pa) {
  const cfg    = (db.embalagemConfig || {})[board] || {};
  const medido = (db.embalagemMix || {})[board] || {};
  const medEm  = (db.embalagemMedidoEm || {})[board] || {};
  const daLoja = EMBALAGENS_CONSUMO_LOJA[board] || {};
  const sac    = mixSacolas(db, board);
  const spvInfo = sacolasPorVenda(db, board);
  const spv    = spvInfo.valor;
  const fator = {}, origem = {};
  for (const it of [...EMBALAGENS_BASE, ...(EMBALAGENS_EXTRA[board] || [])]) {
    if (EMBAL_MIX_SACOLAS.includes(it.key)) {
      const o = sac.origem[it.key];
      fator[it.key]  = sac.mix[it.key] * spv;
      origem[it.key] = { origem: o, data: o === 'medido' ? sac.data : null, share: sac.mix[it.key],
                         medido: sac.medido ? { valor: sac.medido.mix[it.key], data: sac.medido.data } : null };
      continue;
    }
    const padrao = daLoja[it.key] != null ? daLoja[it.key]
                 : it.porPeca != null ? it.porPeca * (pa || 0)
                 : (it.porTicket || 0);
    const doAdmin = Number(cfg[it.key]?.porTicket);
    const temMed  = medido[it.key] > 0;
    if (Number.isFinite(doAdmin) && doAdmin > 0) { fator[it.key] = doAdmin;         origem[it.key] = { origem: 'admin',  data: null }; }
    else if (temMed)                              { fator[it.key] = medido[it.key];  origem[it.key] = { origem: 'medido', data: medEm[it.key] || null }; }
    else                                          { fator[it.key] = padrao;          origem[it.key] = { origem: 'padrao', data: null }; }
    origem[it.key].medido = temMed ? { valor: medido[it.key], data: medEm[it.key] || null } : null;
  }
  return { fator, origem, sacolas: sac, sacolasPorVenda: spv, spv: spvInfo };
}

// Duas coisas diferentes, de propósito:
//
//   min       — piso FIXO da loja, cadastrado pelo admin. É o alarme: abaixo
//               disso a loja precisa ser avisada. Número estável, que a equipe
//               da loja consegue guardar de cabeça.
//   cobertura — quanto o item vai consumir até a próxima entrega chegar, já
//               com a sazonalidade do calendário. É o que DIMENSIONA O PEDIDO.
//
// Separar os dois resolve o caso de novembro: a loja pode estar acima do piso
// e mesmo assim precisar de um pedido grande, porque dezembro está chegando.
// Peças por módulo. O que o admin cadastrou vence — mas só quando é de fato um
// lote (>1). A tela de mínimos sempre gravou 1 nas lojas que ainda não tinham
// catálogo do fornecedor, e esse 1 antigo ficaria por cima do lote quando o
// catálogo chegasse: a loja com piso já cadastrado continuaria pedindo em peça
// avulsa, e a que nunca foi salva pediria em caixa fechada. Mesmo item, mesmo
// fornecedor, número diferente conforme alguém tivesse clicado em Salvar.
function moduloEmbalagem(doAdmin, doFornecedor) {
  const m = Math.round(Number(doAdmin) || 0);
  if (m > 1) return m;
  return Math.max(1, Math.round(Number(doFornecedor) || 0));
}

function embalagensDaLoja(db, board, hoje, mesesOverride) {
  const cfg   = (db.embalagemConfig || {})[board] || {};
  const pad   = EMBALAGENS_FORNECEDOR[board] || {};
  const ref   = hoje || todayBRT();
  const meses = mesesOverride || embalHorizonteMeses(db);
  const ciclo = EMBAL_DIAS_CONTAGEM;
  const nv    = nivelTickets(db, board, ref);
  const { fator, origem, sacolasPorVenda: spv, spv: spvInfo } = fatorConsumo(db, board, nv?.pa);
  const prev  = nv ? ticketsPrevistosMeses(nv.nivel, board, ref, meses) : null;
  // Piso = os meses de estoque que a loja tem de ter na mão, medidos sobre o
  // consumo PREVISTO desses meses, não sobre um mês médio. Assim ele já sobe
  // antes de dezembro: 2 meses de dezembro é muito mais sacola que 2 meses de
  // janeiro, e um piso de mês médio cobriria só 6 dias no pico.
  const pisoM = embalPisoMeses(db);
  const plano = nv ? ticketsPrevistosMeses(nv.nivel, board, ref, pisoM) : null;

  return [...EMBALAGENS_BASE, ...(EMBALAGENS_EXTRA[board] || [])].map(it => {
    const f = fator[it.key];
    const ativo = prev != null && f > 0;
    const manual = Math.max(0, Number(cfg[it.key]?.min) || 0);
    const sugerido = ativo ? Math.ceil(plano * f) : null;
    return {
      key:    it.key,
      nome:   it.nome,
      cod:    pad[it.key]?.cod || null,
      // Sem piso cadastrado vale o sugerido — assim o alarme já funciona sem
      // ninguém digitar, e acompanha a venda. Cadastrar fixa o número.
      min:    manual > 0 ? manual : (sugerido || 0),
      minAuto: !(manual > 0),
      minSugerido: sugerido,
      // só o gasto previsto no horizonte
      consumo:     ativo ? Math.ceil(prev * f) : null,
      pisoMeses:   pisoM,
      // alvo = gastar os próximos N meses e AINDA terminar com o piso na mão
      cobertura:   ativo ? Math.ceil(prev * f) + (manual > 0 ? manual : (sugerido || 0)) : null,
      meses,
      porTicket:   f,
      // de onde veio o fator — é o que a tela mostra ao lado do número
      origem:      origem[it.key].origem,
      medidoEm:    origem[it.key].data,
      medido:      origem[it.key].medido,
      cadastrado:  Number(cfg[it.key]?.porTicket) > 0 ? Number(cfg[it.key].porTicket) : null,
      // sacola de papel: fatia de uma sacola por venda, não fator solto
      mix:         EMBAL_MIX_SACOLAS.includes(it.key),
      share:       origem[it.key].share ?? null,
      sacolasPorVenda: spv,
      // total em uso e de onde veio (só faz sentido nos itens do mix)
      spv:         EMBAL_MIX_SACOLAS.includes(it.key) ? spvInfo : null,
      modulo: moduloEmbalagem(cfg[it.key]?.modulo, pad[it.key]?.modulo),
    };
  });
}

// Alvo do pedido: cobrir o consumo previsto, não só voltar ao piso. Quando não
// há histórico para projetar, cai no piso fixo — comportamento antigo.
function alvoPedido(item) {
  return item.cobertura != null ? Math.max(item.cobertura, item.min) : item.min;
}

// Consumo projetado mês a mês, para o ano inteiro. É o que faz o pedido do fim
// do ano ser grande sozinho: dezembro vende ~3,2x janeiro no histórico, então o
// horizonte que atravessa dezembro puxa esse volume junto.
function projecaoAnual(db, board, hoje) {
  const DIAS_MES = [31,28,31,30,31,30,31,31,30,31,30,31];
  const ref = hoje || todayBRT();
  const nv  = nivelTickets(db, board, ref);
  if (!nv) return null;
  const idx   = indiceSazonal(board);
  const meses = idx.map((v, i) => Math.round(nv.nivel * v * DIAS_MES[i]));
  const total = meses.reduce((a, b) => a + b, 0);
  const pico  = meses.indexOf(Math.max(...meses));
  return { meses, total, pico, base100: meses.map(m => Math.round(m / meses[0] * 100)) };
}

// Cobertura prevista da loja: quantas sacolas ela vai gastar no horizonte e
// como isso se compara com o mês corrente. Usado para explicar o número na tela.
function coberturaLoja(db, board, hoje) {
  const ref   = hoje || todayBRT();
  const meses = embalHorizonteMeses(db);
  const nv = nivelTickets(db, board, ref);
  if (!nv) return { nivel: null, pa: null, meses, previsto: null, indice: null };
  const mesIdx = parseInt(ref.slice(5, 7)) - 1;
  return {
    nivel: nv.nivel,
    pa:    nv.pa,
    meses,
    previsto:  ticketsPrevistosMeses(nv.nivel, board, ref, meses),
    indice:    indiceSazonal(board)[mesIdx],
  };
}

// Falta em peças → módulos a pedir, sempre arredondando pra cima (caixa fechada).
// A falta é medida contra o ALVO (consumo previsto), não contra o piso: em
// novembro a loja pode estar acima do piso e ainda assim precisar pedir.
// `abaixoDoPiso` é o que dispara o alerta na tela da loja.
function sugestaoEmbalagem(item, contado) {
  const tem   = Math.max(0, Number(contado) || 0);
  const alvo  = alvoPedido(item);
  const falta = Math.max(0, alvo - tem);
  const modulos = falta > 0 ? Math.ceil(falta / item.modulo) : 0;
  return { alvo, falta, modulos, pecas: modulos * item.modulo, abaixoDoPiso: item.min > 0 && tem < item.min };
}

// Estoque de hoje não é o que a loja contou: entre a contagem e agora pode ter
// chegado entrega. Somar isso é o que impede o pedido de comprar de novo o que
// acabou de descer do caminhão — e o piso de acusar falta em loja abastecida.
//
// A contagem crua fica intacta no registro: medirConsumo() depende dela para
// fechar `antes + recebido − agora`, e somar aqui também zeraria a conta.
//
// Entrega na data da própria contagem conta como já contada — mesma convenção
// da janela de medirConsumo(), onde o dia da contagem anterior fica de fora.
function entreguesDesde(db, board, dataCorte) {
  const out = {};
  for (const e of (db.entregasEmbalagem || [])) {
    if (e.board !== board || !(e.data > dataCorte)) continue;
    for (const [k, q] of Object.entries(e.itens || {})) out[k] = (out[k] || 0) + (Number(q) || 0);
  }
  return out;
}

function addDias(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + n);
  return d.toISOString().slice(0, 10);
}

// Itens da última contagem que estão abaixo do piso da loja. É o que acende o
// aviso no painel, e é uma pergunta diferente da contagem atrasada: a loja pode
// estar em dia com o prazo e mesmo assim já ter furado o mínimo. Reaproveita o
// abaixoDoPiso da tela da loja para o painel nunca discordar da linha vermelha
// que o gerente vê na contagem.
function itensAbaixoDoPiso(db, board, itens) {
  const ultima = ultimaContagem(db, board);
  if (!ultima) return null;
  const entregue = entreguesDesde(db, board, ultima.data);
  const abaixo = [];
  for (const it of (itens || embalagensDaLoja(db, board))) {
    const contado = ultima.contagem?.[it.key];
    if (contado == null) continue;
    const ent = entregue[it.key] || 0;
    const s = sugestaoEmbalagem(it, contado + ent);
    if (s.abaixoDoPiso) abaixo.push({ key: it.key, nome: it.nome, contado: contado + ent, entregue: ent, min: it.min, falta: s.falta });
  }
  return { data: ultima.data, itens: abaixo };
}

// Status da contagem quinzenal de uma loja: quando foi a última, quando vence a
// próxima e há quantos dias está atrasada (nunca contou → atrasada desde já).
function statusContagem(db, board) {
  const ultima = ultimaContagem(db, board);
  const hoje = todayBRT();
  let proxima = ultima ? addDias(ultima.data, EMBAL_DIAS_CONTAGEM) : hoje;
  // Contagem geral pedida pelo escritório: vence na data do pedido para toda
  // loja que ainda não contou depois dele. Quando a loja conta, o ciclo de
  // 15 dias volta a correr a partir dessa contagem.
  const geral = db.embalagemContagemGeral;
  const geralPendente = !!geral?.em && (!ultima || (ultima.createdAt || '') < geral.em);
  if (geralPendente && geral.data < proxima) proxima = geral.data;
  const diasAtraso = Math.max(0, Math.round(
    (new Date(`${hoje}T12:00:00`) - new Date(`${proxima}T12:00:00`)) / 86400000));
  return {
    board,
    ultimaData: ultima?.data || null,
    ultimaPor:  ultima?.createdBy || null,
    proxima,
    atrasada: !ultima || hoje >= proxima,
    diasAtraso,
    geral: geralPendente ? { data: geral.data, por: geral.por || null } : null,
  };
}

function monthKey(y, m) { return `${y}-${String(m).padStart(2,'0')}`; }

// ── Pesos diários do SITE ────────────────────────────────────────────────────
// O % diário global é de loja física (sábado forte). O site fatura em dia útil:
// todo dia pesa 100/dias, o peso de sábado e domingo vai para a segunda seguinte
// e o fim de semana do fim do mês vai para o último dia útil. Mesma regra da aba
// Vendas do NEXO (pesosSite em integracao-site/src/vendasRegras.js). Se o SITE
// salvar pesos no modal, eles ficam em db.siteWeights e mandam sobre a regra.
function pesosSiteRegra(y, m) {
  const n = new Date(y, m, 0).getDate();
  const base = 100 / n;
  const dias = Array.from({ length: n }, (_, i) => `${monthKey(y, m)}-${String(i + 1).padStart(2, '0')}`);
  const dow = ds => new Date(ds + 'T12:00:00Z').getUTCDay();
  const pesos = Object.fromEntries(dias.map(d => [d, 0]));
  let guardado = 0;
  for (const d of dias) {
    const w = dow(d);
    if (w === 0 || w === 6) { guardado += base; continue; }
    pesos[d] += base + (w === 1 ? guardado : 0);
    if (w === 1) guardado = 0;
  }
  if (guardado) pesos[[...dias].reverse().find(d => ![0, 6].includes(dow(d)))] += guardado;
  return pesos;
}
// Pesos do mês ('AAAA-MM') para a loja — SITE tem os seus, as demais o global.
function pesosDoMes(db, mk, board) {
  if (board === 'site') {
    const salvo = (db.siteWeights || {})[mk];
    if (salvo && Object.keys(salvo).length) return salvo;
    const [y, m] = mk.split('-').map(Number);
    return pesosSiteRegra(y, m);
  }
  return (db.globalWeights || {})[mk] || {};
}
function cardKey(y, m, board, section) { return `${monthKey(y,m)}-${board}-${section}`; }

function ensureCard(db, y, m, board, section) {
  const mk = monthKey(y, m);
  if (!db.months[mk]) db.months[mk] = { id: nextId(db), year: y, month: m };
  const ck = cardKey(y, m, board, section);
  if (!db.cards[ck]) db.cards[ck] = { id: nextId(db), content: '', items: [], attachments: [] };
  return db.cards[ck];
}

// ── Multer ─────────────────────────────────────────────────────────────────
const storage = multer.diskStorage({
  destination: UPLOADS_DIR,
  filename: (req, file, cb) => {
    const unique = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, unique + path.extname(file.originalname));
  },
});
const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } });
const excelUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

// ── Session ────────────────────────────────────────────────────────────────
const sessionOpts = {
  secret: process.env.SESSION_SECRET || 'gestao-lojas-secret-key-2024',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 8 * 60 * 60 * 1000 },
};
if (MONGODB_URI) {
  sessionOpts.store = MongoStore.create({ mongoUrl: MONGODB_URI, dbName: 'gestao_lojas', ttl: 8 * 3600 });
}

// ── Email (recuperação de senha) ───────────────────────────────────────────
const emailTransporter = (process.env.EMAIL_USER && process.env.EMAIL_PASS)
  ? nodemailer.createTransport({
      service: 'gmail',
      auth: { user: process.env.EMAIL_USER, pass: process.env.EMAIL_PASS }
    })
  : null;

// Reset tokens: token → { username, expires }
const resetTokens = new Map();

app.use(compress());
app.use(express.json({ limit: '50mb' }));
app.use(session(sessionOpts));

// ── Login da lista da vez ───────────────────────────────────────────────────
// Conta que fica no aparelho do salão: abre só a lista da vez da própria loja.
// A equipe usava o login da loja, que abre o gestão inteiro e as vendas de
// todas as lojas. O bloqueio é aqui, no servidor, e não só no menu: digitar o
// endereço de outra tela ou chamar a API direto também não passa.
//
// A marca é lida do cadastro a cada pedido, não da sessão: marcar uma conta
// como "só lista" vale na hora, sem esperar ela sair e entrar de novo.
const LISTA_APIS = [
  /^\/api\/me$/, /^\/api\/logout$/, /^\/api\/change-password$/, /^\/api\/login$/,
  /^\/api\/indeva\/[a-z]+(\/.*)?$/, /^\/api\/indeva-boot\/\d+\/\d+$/, /^\/api\/employees\/photos$/,
];
function ehLoginLista(req) {
  const u = req.session?.user;
  return !!(u && readUsers()[u.username]?.lista);
}
app.use((req, res, next) => {
  if (!ehLoginLista(req)) return next();
  const p = req.path;
  if (p.startsWith('/api/')) {
    if (LISTA_APIS.some(r => r.test(p))) return next();
    return res.status(403).json({ error: 'Este login abre só a lista da vez' });
  }
  if (p.startsWith('/uploads/')) return res.status(403).end();
  // Qualquer página que não seja a lista (inclusive o painel em "/") volta para ela.
  const pagina = req.method === 'GET' && (p === '/' || p.endsWith('.html') || !path.extname(p));
  if (pagina && !/^\/indeva(\.html)?$/.test(p) && !p.startsWith('/manuais')) return res.redirect('/indeva');
  next();
});

// ── Manuais ─────────────────────────────────────────────────────────────────
// Índice e manuais em si. Antes do express.static de propósito: existe uma
// pasta public/manuais, e o static responderia /manuais com um 301 para
// /manuais/ — redirecionamento permanente, que o navegador guarda.
//
// Sem exigir login: manual não tem dado de ninguém, e gerente costuma abrir no
// celular, fora da sessão do sistema — pedir senha aí é a diferença entre ler
// o passo a passo e ligar para o escritório.
//
// A exceção são os manuais do escritório: o de cadastro traz mark-up por
// marca, e isso não pode ficar aberto para quem tiver o link.
const MANUAIS_ESCRITORIO = new Set(['cadastro-produto', 'produtos-site', 'pedidos-compra', 'contratos-locacao']);
app.get('/manuais', (req, res) => res.sendFile(path.join(__dirname, 'public/manuais.html')));
app.get('/manuais/:slug', (req, res) => {
  const slug = String(req.params.slug || '').replace(/[^a-z0-9-]/gi, '');
  const arq  = path.join(__dirname, 'public', 'manuais', slug + '.html');
  if (!slug || !fs.existsSync(arq)) return res.redirect('/manuais');
  if (MANUAIS_ESCRITORIO.has(slug)) {
    const u = req.session?.user;
    // Sem sessão: entra e volta para este manual (o login Site cairia no NEXO)
    if (!u) return res.redirect('/?voltar=' + encodeURIComponent('/manuais/' + slug));
    // Mesma regra do requireEscritorioOrAdmin, mais o supervisor fora. O manual do
    // NEXO (produtos-site) também abre para o login da loja Site (equipe do site)
    const site = slug === 'produtos-site' && u.board === 'site';
    if (!site && (u.board ? u.board !== 'escritorio' : (u.lojas && u.lojas.length))) return res.redirect('/manuais');
  }
  res.sendFile(arq);
});

// Serve JS/CSS sem cache para garantir que deploys chegam ao navegador
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders(res, filePath) {
    if (/\.(js|css)$/.test(filePath)) {
      res.setHeader('Cache-Control', 'no-store');
    }
  }
}));
app.use('/uploads', express.static(UPLOADS_DIR));

// ── Conta dona ──────────────────────────────────────────────────────────────
// Admin manda em tudo e em todos — menos nesta conta. Sem isso, qualquer admin
// troca a senha do dono na tela de Usuários e entra como ele em dois cliques,
// e o dono não teria como impedir nem como perceber.
const OWNER_USER = (process.env.OWNER_USER || 'leonardo').toLowerCase();

// Conta com poder de admin: sem loja e sem lojas supervisionadas.
const ehAdminUser = u => !!u && !u.board && !(u.lojas && u.lojas.length);
const souDono = req => req.session?.user?.username === OWNER_USER;

// Suspender só vale se derruba quem já está dentro: a sessão viva de um
// usuário suspenso morre no clique seguinte.
function sessaoSuspensa(req, res) {
  const u = readUsers()[req.session?.user?.username];
  if (!u?.suspenso) return false;
  req.session.destroy(() => {});
  res.status(401).json({ error: 'Acesso suspenso. Fale com o administrador.' });
  return true;
}

// ── Auth middleware ────────────────────────────────────────────────────────
function requireAuth(req, res, next) {
  if (!req.session?.user) return res.status(401).json({ error: 'Não autenticado' });
  if (sessaoSuspensa(req, res)) return;
  const users = readUsers();
  const u = users[req.session.user.username];
  if (u && u.passwordChangedAt) {
    if (!req.session.user.passwordChangedAt) {
      // Sessão antiga (criada antes do controle de senha) — sincroniza sem bloquear
      req.session.user.passwordChangedAt = u.passwordChangedAt;
    } else if (u.passwordChangedAt !== req.session.user.passwordChangedAt) {
      // Senha trocada por outra sessão — invalida
      req.session.destroy(() => {});
      return res.status(401).json({ error: 'Sessão expirada — senha alterada. Faça login novamente.' });
    }
  }
  next();
}

function requireAdmin(req, res, next) {
  if (!req.session?.user) return res.status(401).json({ error: 'Não autenticado' });
  if (sessaoSuspensa(req, res)) return;
  const u = req.session.user;
  if (u.board || (u.lojas && u.lojas.length))
    return res.status(403).json({ error: 'Acesso restrito' });
  next();
}

// ── Histórico de acessos (só o dono vê) ────────────────────────────────────
// Cada tentativa de entrar — no gestão ou no NEXO — com quem, quando, se entrou
// e de onde (IP e navegador). Guardado 180 dias.
function registrarAcesso(req, info) {
  if (!mongoDb) return;
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
  mongoDb.collection('acessos').insertOne({ em: new Date(), ip, navegador: String(req.headers['user-agent'] || '').slice(0, 200), ...info })
    .catch(e => console.warn('[acessos]', e.message));
}
let acessosIndice = false;
app.get('/api/acessos', requireAuth, async (req, res) => {
  if (!souDono(req)) return res.status(403).json({ error: 'Só o dono vê o histórico de acessos' });
  if (!mongoDb) return res.json({ lista: [], ultimos: [] });
  const c = mongoDb.collection('acessos');
  if (!acessosIndice) { acessosIndice = true; c.createIndex({ em: 1 }, { expireAfterSeconds: 180 * 86400 }).catch(() => {}); }
  const filtro = req.query.usuario ? { usuario: String(req.query.usuario).toLowerCase() } : {};
  const [lista, ultimos] = await Promise.all([
    c.find(filtro).sort({ em: -1 }).limit(300).toArray(),
    c.aggregate([{ $match: { ok: true } }, { $sort: { em: -1 } }, { $group: { _id: '$usuario', em: { $first: '$em' }, origem: { $first: '$origem' }, entradas: { $sum: 1 } } }, { $sort: { em: -1 } }]).toArray(),
  ]);
  res.json({ lista, ultimos });
});

// ── POST /api/login ────────────────────────────────────────────────────────
app.post('/api/login', (req, res) => {
  const { username, password } = req.body;
  const users = readUsers();
  const key   = (username || '').toLowerCase();
  const user  = users[key];
  if (!user || !senhaConfere(user, password)) {
    registrarAcesso(req, { usuario: key, origem: 'gestão', ok: false, motivo: user ? 'senha errada' : 'usuário não existe' });
    return res.status(401).json({ error: 'Usuário ou senha incorretos' });
  }
  // Depois da senha, não antes: quem erra a senha não fica sabendo se a conta
  // existe nem em que estado ela está.
  if (user.suspenso) {
    registrarAcesso(req, { usuario: key, origem: 'gestão', ok: false, motivo: 'suspenso' });
    return res.status(403).json({ error: 'Acesso suspenso. Fale com o administrador.' });
  }
  registrarAcesso(req, { usuario: key, origem: 'gestão', ok: true });
  migrarSenha(key, password);
  req.session.user = { username: key, board: user.board, lojas: user.lojas || null, label: user.label, passwordChangedAt: user.passwordChangedAt || null, mustChangePassword: !!user.mustChangePassword };
  res.json({ username: key, dono: key === OWNER_USER, board: user.board, lojas: user.lojas || null, label: user.label, mustChangePassword: !!user.mustChangePassword, lista: !!user.lista });
});

// ── POST /api/logout ───────────────────────────────────────────────────────
app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ ok: true }));
});

// ── POST /api/change-password  (próprio usuário) ───────────────────────────
app.post('/api/change-password', requireAuth, (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < SENHA_MIN) return res.status(400).json({ error: `Senha muito curta (mínimo ${SENHA_MIN} caracteres)` });
  const users = readUsers();
  const key = req.session.user.username;
  const ts = Date.now().toString();
  users[key].password = hashSenha(password);
  users[key].passwordChangedAt = ts;
  users[key].mustChangePassword = false;
  writeUsers(users);
  req.session.user.passwordChangedAt = ts;
  req.session.user.mustChangePassword = false;
  req.session.save(() => res.json({ ok: true }));
});

// ── POST /api/forgot-password (sem autenticação) ───────────────────────────
app.post('/api/forgot-password', async (req, res) => {
  const { username } = req.body || {};
  const users = readUsers();
  const key = (username || '').toLowerCase().trim();
  const user = users[key];
  if (!user || !user.email || !emailTransporter)
    return res.json({ ok: true }); // sempre sucede — não revela se usuário existe

  // Remove tokens anteriores do mesmo usuário e tokens expirados
  for (const [t, v] of resetTokens)
    if (v.username === key || v.expires < Date.now()) resetTokens.delete(t);

  const token = crypto.randomBytes(32).toString('hex');
  resetTokens.set(token, { username: key, expires: Date.now() + 60 * 60 * 1000 });

  const appUrl = process.env.APP_URL || 'https://gestao-lojas.onrender.com';
  const link = `${appUrl}/?reset=${token}`;

  try {
    await emailTransporter.sendMail({
      from: `"Gestão Operacional" <${process.env.EMAIL_USER}>`,
      to: user.email,
      subject: 'Redefinição de senha — Gestão Operacional',
      html: `<div style="font-family:sans-serif;max-width:480px;color:#1e2433">
        <h2 style="color:#3b82f6">Redefinição de senha</h2>
        <p>Olá, <strong>${user.label || key}</strong>!</p>
        <p>Clique no botão abaixo para redefinir sua senha. O link é válido por <strong>1 hora</strong>.</p>
        <p><a href="${link}" style="display:inline-block;background:#3b82f6;color:#fff;padding:10px 22px;border-radius:6px;text-decoration:none;font-weight:600;margin:8px 0">Redefinir senha</a></p>
        <p style="color:#64748b;font-size:.85rem">Se não foi você quem solicitou, ignore este email.</p>
      </div>`,
    });
    res.json({ ok: true });
  } catch (e) {
    console.error('Erro ao enviar email de reset:', e.message);
    res.status(500).json({ error: 'Erro ao enviar email. Contate o administrador.' });
  }
});

// ── POST /api/reset-password (sem autenticação) ────────────────────────────
app.post('/api/reset-password', (req, res) => {
  const { token, password } = req.body || {};
  if (!token || !password || password.length < SENHA_MIN)
    return res.status(400).json({ error: `Senha inválida (mínimo ${SENHA_MIN} caracteres)` });
  const entry = resetTokens.get(token);
  if (!entry || entry.expires < Date.now()) {
    resetTokens.delete(token);
    return res.status(400).json({ error: 'Link expirado ou inválido. Solicite uma nova redefinição.' });
  }
  const users = readUsers();
  const { username } = entry;
  if (!users[username]) return res.status(400).json({ error: 'Usuário não encontrado' });
  const ts = Date.now().toString();
  users[username].password = hashSenha(password);
  users[username].passwordChangedAt = ts;
  users[username].mustChangePassword = false;
  writeUsers(users);
  resetTokens.delete(token);
  res.json({ ok: true });
});

// ── GET /api/users  (admin) ────────────────────────────────────────────────
app.get('/api/users', requireAdmin, (req, res) => {
  const users = readUsers();
  const list = Object.entries(users).map(([username, u]) => ({
    username, label: u.label || username, board: u.board || null, lojas: u.lojas || null, email: u.email || null,
    suspenso: !!u.suspenso, dono: username === OWNER_USER, admin: ehAdminUser(u), lista: !!u.lista
  }));
  res.json(list);
});

// ── POST /api/users  (admin) ───────────────────────────────────────────────
app.post('/api/users', requireAdmin, (req, res) => {
  const { username, password, label, board, lojas, lista } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: 'Informe usuário e senha' });
  if (lista && !INDEVA_STORES.includes(board)) return res.status(400).json({ error: 'Login da lista da vez precisa de uma loja com lista' });
  const key = username.toLowerCase().trim();
  const users = readUsers();
  if (users[key]) return res.status(409).json({ error: 'Usuário já existe' });
  // Criar admin é criar um par: quem pode isso contorna qualquer trava sobre
  // os admins que já existem. Fica com o dono.
  if (!board && !(lojas && lojas.length) && !souDono(req))
    return res.status(403).json({ error: 'Só o dono cria conta de admin' });
  users[key] = { password: hashSenha(password), label: label || key, board: board || null, lojas: (lojas && lojas.length) ? lojas : null, mustChangePassword: true };
  if (lista) users[key].lista = true;
  writeUsers(users);
  res.json({ ok: true, username: key });
});

// ── PUT /api/users/:username  (admin) ─────────────────────────────────────
app.put('/api/users/:username', requireAdmin, (req, res) => {
  const key = req.params.username.toLowerCase();
  const users = readUsers();
  if (!users[key]) return res.status(404).json({ error: 'Usuário não encontrado' });
  if (key === OWNER_USER && req.session.user.username !== OWNER_USER)
    return res.status(403).json({ error: 'A conta do dono só é alterada por ela mesma' });
  const { password, label, board, email, lojas, suspenso, lista } = req.body || {};
  if (lista && !INDEVA_STORES.includes(board !== undefined ? board : users[key].board))
    return res.status(400).json({ error: 'Login da lista da vez precisa de uma loja com lista' });
  // Admin manda em loja, escritório e supervisor. Em outro admin, não: podia
  // suspender o colega, trocar a senha dele ou promover alguém e ficar sozinho
  // no comando. Mexer em conta de admin é do dono. Na própria conta cada um
  // mexe — não há degrau a subir aí.
  const euMesmo = key === req.session.user.username;
  if (!souDono(req) && !euMesmo) {
    if (ehAdminUser(users[key]))
      return res.status(403).json({ error: 'Só o dono altera contas de admin' });
    const alvoBoard = board !== undefined ? board : users[key].board;
    const alvoLojas = lojas !== undefined ? lojas : users[key].lojas;
    if (!alvoBoard && !(alvoLojas && alvoLojas.length))
      return res.status(403).json({ error: 'Só o dono promove alguém a admin' });
  }
  if (suspenso !== undefined) {
    if (key === req.session.user.username)
      return res.status(400).json({ error: 'Não dá para suspender o próprio acesso' });
    users[key].suspenso = !!suspenso;
  }
  if (password) {
    const ts = Date.now().toString();
    users[key].password = hashSenha(password);
    users[key].passwordChangedAt = ts;
    if (key === req.session.user.username) {
      // Admin alterando a própria senha: atualiza sessão para não invalidar
      req.session.user.passwordChangedAt = ts;
      users[key].mustChangePassword = false;
    } else {
      users[key].mustChangePassword = true;
    }
  }
  if (label !== undefined) users[key].label = label;
  if (board !== undefined) users[key].board = board;
  if (email !== undefined) users[key].email = email || null;
  if (lojas !== undefined) users[key].lojas = (lojas && lojas.length) ? lojas : null;
  if (lista !== undefined) { if (lista) users[key].lista = true; else delete users[key].lista; }
  writeUsers(users);
  if (password && key === req.session.user.username) {
    return req.session.save(() => res.json({ ok: true }));
  }
  res.json({ ok: true });
});

// ── DELETE /api/users/:username  (admin) ──────────────────────────────────
app.delete('/api/users/:username', requireAdmin, (req, res) => {
  const key = req.params.username.toLowerCase();
  if (key === req.session.user.username) return res.status(400).json({ error: 'Não pode excluir seu próprio usuário' });
  if (key === OWNER_USER) return res.status(403).json({ error: 'A conta do dono não pode ser excluída' });
  const users = readUsers();
  if (!users[key]) return res.status(404).json({ error: 'Usuário não encontrado' });
  if (ehAdminUser(users[key]) && !souDono(req))
    return res.status(403).json({ error: 'Só o dono exclui contas de admin' });
  delete users[key];
  writeUsers(users);
  res.json({ ok: true });
});

// ── GET /api/version — retorna commit hash atual (útil para verificar deploy) ──
app.get('/api/version', (req, res) => {
  const { execSync } = require('child_process');
  let commit = 'unknown';
  try { commit = execSync('git rev-parse --short HEAD', { cwd: __dirname }).toString().trim(); } catch {}
  res.json({ commit, deployedAt: new Date().toISOString() });
});

// ── GET /api/admin/trafego  (admin — banda de saída por origem) ───────────
// ?dias=N (padrão 3). Bytes do que o servidor troca com Mongo e Microvix —
// é o "Service-Initiated" que o Render cobra acima de 5 GB/mês.
app.get('/api/admin/trafego', requireAdmin, async (req, res) => {
  if (!mongoDb) return res.status(503).json({ error: 'MongoDB não configurado' });
  await trafego.gravar(mongoDb).catch(() => {});
  const dias = Math.min(parseInt(req.query.dias) || 3, 31);
  const docs = await mongoDb.collection('trafego').find().sort({ _id: -1 }).limit(dias).toArray();
  const mb = n => +(n / 1048576).toFixed(2);
  res.json(docs.map(d => {
    const cats = Object.entries(d.cat || {}).map(([k, v]) => ({ origem: k, ops: v.ops, enviadoMB: mb(v.env), recebidoMB: mb(v.rec), totalMB: mb(v.env + v.rec) }))
      .sort((a, b) => b.totalMB - a.totalMB);
    const tot = cats.reduce((a, c) => ({ env: a.env + c.enviadoMB, rec: a.rec + c.recebidoMB }), { env: 0, rec: 0 });
    return { dia: d._id, enviadoMB: +tot.env.toFixed(2), recebidoMB: +tot.rec.toFixed(2), origens: cats,
      porHora: Object.fromEntries(Object.entries(d.hora || {}).sort().map(([h, v]) => [h, mb(v.env + v.rec)])) };
  }));
});

// ── GET /api/backup  (admin — exporta dump completo do banco) ─────────────
app.get('/api/backup', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="gestao-lojas-backup-${ts}.json"`);
    res.send(JSON.stringify(db, null, 2));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/restore  (admin — restaura dump completo) ───────────────────
app.post('/api/restore', requireAdmin, async (req, res) => {
  try {
    const data = req.body;
    if (!data || typeof data !== 'object') return res.status(400).json({ error: 'JSON inválido' });
    await writeDB(data);
    res.json({ ok: true, msg: 'Banco restaurado com sucesso' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/me ────────────────────────────────────────────────────────────
app.get('/api/me', (req, res) => {
  if (!req.session?.user) return res.status(401).json({ error: 'Não autenticado' });
  res.json({ ...req.session.user, lista: ehLoginLista(req), dono: souDono(req) });
});

// ── GET /api/months ────────────────────────────────────────────────────────
app.get('/api/months', requireAuth, async (req, res) => {
  try {
    const db   = await readDB();
    const list = Object.values(db.months || {}).sort((a, b) =>
      b.year !== a.year ? b.year - a.year : b.month - a.month);
    res.json(list);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/data/:year/:month ─────────────────────────────────────────────
app.get('/api/data/:year/:month', requireAuth, async (req, res) => {
  try {
    const y = parseInt(req.params.year);
    const m = parseInt(req.params.month);
    if (isNaN(y) || isNaN(m)) return res.status(400).json({ error: 'Invalid params' });
    const db = await readDB();
    for (const board of BOARDS)
      for (const section of SECTIONS)
        ensureCard(db, y, m, board, section);
    await writeDB(db);
    const result = {};
    for (const board of BOARDS) {
      result[board] = {};
      for (const section of SECTIONS) {
        const card = db.cards[cardKey(y, m, board, section)];
        result[board][section] = { ...card };
      }
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/cards/:year/:month/:board/:section ────────────────────────────
app.put('/api/cards/:year/:month/:board/:section', requireAuth, async (req, res) => {
  try {
    const { year, month, board, section } = req.params;
    const db = await readDB();
    const ck = cardKey(parseInt(year), parseInt(month), board, section);
    if (!db.cards[ck]) return res.status(404).json({ error: 'Card not found' });
    db.cards[ck].content = req.body.content ?? '';
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/items/:year/:month/:board/:section ───────────────────────────
app.post('/api/items/:year/:month/:board/:section', requireAuth, async (req, res) => {
  try {
    const { year, month, board, section } = req.params;
    const { text } = req.body;
    if (!text?.trim()) return res.status(400).json({ error: 'text required' });
    const db = await readDB();
    const ck = cardKey(parseInt(year), parseInt(month), board, section);
    if (!db.cards[ck]) return res.status(404).json({ error: 'Card not found' });
    const item = { id: nextId(db), text: text.trim(), done: false, createdAt: new Date().toISOString() };
    db.cards[ck].items.push(item);
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/items/:year/:month/:board/:section/:itemId ────────────────────
app.put('/api/items/:year/:month/:board/:section/:itemId', requireAuth, async (req, res) => {
  try {
    const { year, month, board, section, itemId } = req.params;
    const db   = await readDB();
    const ck   = cardKey(parseInt(year), parseInt(month), board, section);
    const item = db.cards[ck]?.items.find(i => i.id === parseInt(itemId));
    if (!item) return res.status(404).json({ error: 'Item not found' });
    if (req.body.text !== undefined) item.text = req.body.text;
    if (req.body.done !== undefined) item.done = Boolean(req.body.done);
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/items/:year/:month/:board/:section/:itemId ─────────────────
app.delete('/api/items/:year/:month/:board/:section/:itemId', requireAuth, async (req, res) => {
  try {
    const { year, month, board, section, itemId } = req.params;
    const db = await readDB();
    const ck = cardKey(parseInt(year), parseInt(month), board, section);
    if (db.cards[ck]) db.cards[ck].items = db.cards[ck].items.filter(i => i.id !== parseInt(itemId));
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/attachments/:year/:month/:board/:section ─────────────────────
app.post('/api/attachments/:year/:month/:board/:section', requireAuth, upload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file' });
    const { year, month, board, section } = req.params;
    const db = await readDB();
    const ck = cardKey(parseInt(year), parseInt(month), board, section);
    if (!db.cards[ck]) return res.status(404).json({ error: 'Card not found' });
    const att = {
      id: nextId(db),
      filename: req.file.filename,
      originalName: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
      createdAt: new Date().toISOString(),
    };
    db.cards[ck].attachments.push(att);
    await writeDB(db);
    res.json(att);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/attachments/:year/:month/:board/:section/:attId ────────────
app.delete('/api/attachments/:year/:month/:board/:section/:attId', requireAuth, async (req, res) => {
  try {
    const { year, month, board, section, attId } = req.params;
    const db = await readDB();
    const ck = cardKey(parseInt(year), parseInt(month), board, section);
    if (db.cards[ck]) {
      const att = db.cards[ck].attachments.find(a => a.id === parseInt(attId));
      if (att) {
        try { fs.unlinkSync(path.join(UPLOADS_DIR, att.filename)); } catch {}
        db.cards[ck].attachments = db.cards[ck].attachments.filter(a => a.id !== parseInt(attId));
      }
    }
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/init — carregamento inicial em 1 chamada ────────────────────────
// Substitui ~50 chamadas individuais por 1 única leitura do MongoDB
app.get('/api/init', requireAuth, async (req, res) => {
  try {
    const { year: yStr, month: mStr } = req.query;
    const year  = parseInt(yStr)  || new Date().getFullYear();
    const month = parseInt(mStr)  || (new Date().getMonth() + 1);
    const mk    = monthKey(year, month);
    const prefix = `${mk}-`;

    const db = await readDB();
    const { board, lojas: userLojas } = req.session.user;
    const isSupervisor = !board && !!(userLojas && userLojas.length);
    const isAdminOrEscritorio = !board && !isSupervisor || board === 'escritorio';

    // Employees — sem foto para reduzir tamanho da resposta (fotos carregam em background)
    // Cada cadastro com a loja em que a pessoa estava no mês consultado
    const allEmps = (db.employees || []).map(e => comLojaDoMes(e, mk));
    const stripFoto = e => { const { foto, ...rest } = e; return rest; };
    const employees = isSupervisor
      ? allEmps.filter(e => userLojas.includes(e.board)).map(stripFoto)
      : (isAdminOrEscritorio ? allEmps : allEmps.filter(e => e.board === board)).map(stripFoto);

    // VSales for all employees this month
    const vsalesAll = db.vsales || {};
    const vsales = {};
    for (const emp of allEmps) {
      const key = `${mk}-${emp.board}-${emp.id}`;
      vsales[emp.id] = vsalesAll[key] || { meta: { mensal: 0 }, entries: {} };
    }

    // StoreFluxo for all boards
    const sfAll = db.storeFluxo || {};
    const storeFluxo = {};
    for (const [k, v] of Object.entries(sfAll)) {
      if (k.startsWith(prefix)) storeFluxo[k.slice(prefix.length)] = v;
    }

    // Campaigns filtered by board
    const allCamps = db.campaigns || [];
    const campaigns = isSupervisor
      ? allCamps.filter(c => c.scope === 'rede' || userLojas.some(l => c.stores.includes(l)))
      : board ? allCamps.filter(c => c.scope === 'rede' || c.stores.includes(board)) : allCamps;

    // Meeting items filtered by board
    const allMeeting = db.meetingItems || [];
    const meetingItems = allMeeting.filter(x =>
      isAdminOrEscritorio || (isSupervisor && userLojas.includes(x.board) && x.visibility === 'loja') || (x.board === board && x.visibility === 'loja')
    );

    // Requisições filtered by board
    const allReq = db.requisicoes || [];
    const requisicoes = allReq
      .filter(x => isAdminOrEscritorio || (isSupervisor ? userLojas.includes(x.board) : x.board === board))
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    // Retiradas filtered by board
    const retiradas = (db.retiradas || [])
      .filter(x => isAdminOrEscritorio || (isSupervisor ? userLojas.includes(x.board) : x.board === board))
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    // Adiantamentos filtered by board
    const adiantamentos = (db.adiantamentos || [])
      .filter(x => isAdminOrEscritorio || x.board === board)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    // Pendências — admin/escritorio only
    const pendencias = isAdminOrEscritorio ? (db.pendencias || []) : [];
    // Estoque da empresa 6 (SITE) fora do zero — card próprio, para Leonardo e Ingrid
    const estoqueSite = ['leonardo', 'ingrid'].includes(req.session.user.username) ? (db.estoqueSite || null) : null;

    // Embalagens: catálogo da loja + status da contagem quinzenal.
    // Vem no init para o badge e o card de aviso não precisarem de outra chamada.
    const embalBoards = isAdminOrEscritorio
      ? EMBAL_STORE_BOARDS
      : EMBAL_STORE_BOARDS.filter(b => isSupervisor ? userLojas.includes(b) : b === board);
    const embalagens = { itens: {}, status: {}, projecao: {}, piso: {}, diasContagem: EMBAL_DIAS_CONTAGEM, horizonteMeses: embalHorizonteMeses(db), pisoMeses: embalPisoMeses(db) };
    for (const b of embalBoards) {
      embalagens.itens[b]    = embalagensDaLoja(db, b);
      embalagens.status[b]   = statusContagem(db, b);
      embalagens.projecao[b] = projecaoAnual(db, b);
      embalagens.piso[b]     = itensAbaixoDoPiso(db, b, embalagens.itens[b]);
    }

    // Indeva stats for this month
    const indevaResult = {};
    const today = todayBRT();
    for (const brd of INDEVA_STORES) {
      const store = db.indeva?.[brd];
      if (!store) continue;
      const daily = {};
      for (const [date, dayData] of Object.entries(store.historico || {})) {
        if (!date.startsWith(prefix)) continue;
        if (!daily[date]) daily[date] = {};
        for (const a of (dayData.atendimentos || [])) {
          const key = String(a.empId);
          if (!daily[date][key]) daily[date][key] = { total: 0, conv: 0 };
          daily[date][key].total++;
          if (a.vendeu) daily[date][key].conv++;
        }
      }
      if (store.date?.startsWith(prefix)) {
        if (!daily[store.date]) daily[store.date] = {};
        for (const a of (store.atendimentos || [])) {
          const key = String(a.empId);
          if (!daily[store.date][key]) daily[store.date][key] = { total: 0, conv: 0 };
          daily[store.date][key].total++;
          if (a.vendeu) daily[store.date][key].conv++;
        }
      }
      const monthly = {};
      for (const dayStats of Object.values(daily)) {
        for (const [key, s] of Object.entries(dayStats)) {
          if (!monthly[key]) monthly[key] = { total: 0, conv: 0 };
          monthly[key].total += s.total;
          monthly[key].conv  += s.conv;
        }
      }
      indevaResult[brd] = { daily, monthly };
    }

    const semPremio = _diasSemPremio(db, employees, `${year - 1}-01-01`, `${year}-12-31`);
    res.json({
      diasSemPremio: Object.fromEntries(Object.entries(semPremio).map(([id, dias]) => [id, [...dias]])),
      employees,
      weights:      (db.globalWeights || {})[mk] || {},
      siteWeights:  pesosDoMes(db, mk, 'site'),
      vsales,
      weeklyMetas:  (db.weeklyMetas   || {})[mk] || {},
      folgas:       (db.folgas || []).filter(f => f.date.startsWith(prefix)),
      storeFluxo,
      campaigns,
      nfItems:      db.nfItems      || [],
      boletas:      db.boletas      || [],
      meetingItems,
      // Quando este usuário abriu a pauta pela última vez — o aviso do topo do
      // painel só mostra o que a loja mandou depois disso.
      pautaVisto:   (db.pautaVistos || {})[req.session.user.username] || null,
      pendencias,
      estoqueSite,
      embalagens,
      requisicoes,
      retiradas,
      adiantamentos,
      indevaStats:  indevaResult,
      dailySalesMeta: Object.fromEntries(
        BOARDS.filter(b => b !== 'admin' && b !== 'escritorio').map(b => [
          b, db.dailySales?.[`${mk}-${b}`]?.meta?.mensal || 0
        ])
      ),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/dailysales-meta/:year/:month ──────────────────────────────────
app.get('/api/dailysales-meta/:year/:month', requireAuth, async (req, res) => {
  try {
    const mk = monthKey(parseInt(req.params.year), parseInt(req.params.month));
    const db = await readDB();
    const result = Object.fromEntries(
      BOARDS.filter(b => b !== 'admin' && b !== 'escritorio').map(b => [
        b, db.dailySales?.[`${mk}-${b}`]?.meta?.mensal || 0
      ])
    );
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/employees ─────────────────────────────────────────────────────
app.get('/api/employees', requireAuth, async (req, res) => {
  try {
    const db     = await readDB();
    const photos = await readPhotos();
    const emps   = (db.employees || []).map(e => photos[e.id] ? { ...e, foto: photos[e.id] } : e);
    const { board } = req.session.user;
    const isAdminOrEscritorio = !board || board === 'escritorio';
    // ?historico=1: inclui quem já passou pela loja (planilha de meses antigos)
    const daLoja = req.query.historico ? (e => passouPelaLoja(e, board)) : (e => e.board === board);
    res.json(isAdminOrEscritorio ? emps : emps.filter(daLoja));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/employees/photos — só id+foto para lazy-load após init ────────
app.get('/api/employees/photos', requireAuth, async (req, res) => {
  try {
    const photos = await readPhotos();
    let lista = Object.entries(photos).map(([id, foto]) => ({ id: parseInt(id), foto }));
    // O login da lista vê só a equipe da própria loja.
    if (ehLoginLista(req)) {
      const db = await readDB();
      const daLoja = new Set((db.employees || []).filter(e => e.board === req.session.user.board).map(e => e.id));
      lista = lista.filter(p => daLoja.has(p.id));
    }
    res.json(lista);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/employees ────────────────────────────────────────────────────
app.post('/api/employees', requireAuth, async (req, res) => {
  try {
    const { name, board, cpf, nascimento, admissao, admissaoContrato, contrato1, contrato2, cargo, salario, comissaoSemMeta, comissao, comissaoMeta2, comissaoSuper, comissaoVR, aberturaLoja, comissaoGerente, inssRate, vtRate, salarioFixo, quebraCaixa, banco, conta, isVendedor, omniChannel, inativo, desligamento, apelido, microvixCod, supervisedBoards } = req.body;
    if (!name?.trim() || !board) return res.status(400).json({ error: 'name and board required' });
    if (!nascimento) return res.status(400).json({ error: 'Data de nascimento obrigatória' });
    const db = await readDB();
    if (!db.employees) db.employees = [];
    const emp = {
      id: nextId(db), name: name.trim(), board,
      apelido: apelido || '',
      microvixCod: microvixCod ? String(microvixCod).trim() : '',
      cpf: cpf || '', nascimento: nascimento || '', admissao: admissao || '',
      // Data do contrato de admissão (opcional): base da experiência; admissao é a entrada real na loja
      admissaoContrato: admissaoContrato || '',
      contrato1: parseInt(contrato1) || 0, contrato2: parseInt(contrato2) || 0,
      cargo: cargo || '',
      salario: parseFloat(salario) || 0,
      comissaoSemMeta: parseFloat(comissaoSemMeta) || 0, comissao: parseFloat(comissao) || 0,
      comissaoMeta2: parseFloat(comissaoMeta2) || 0, comissaoSuper: parseFloat(comissaoSuper) || 0,
      comissaoVR: parseFloat(comissaoVR) || 0, aberturaLoja: parseFloat(aberturaLoja) || 0,
      comissaoGerente: parseFloat(comissaoGerente) || 0,
      inssRate: parseFloat(inssRate) || 0, vtRate: parseFloat(vtRate) || 0,
      salarioFixo: parseFloat(salarioFixo) || 0, quebraCaixa: parseFloat(quebraCaixa) || 0,
      banco: banco || '', conta: conta || '',
      isVendedor: isVendedor !== false,
      omniChannel: omniChannel === true || omniChannel === 'true',
      inativo: inativo === true || inativo === 'true',
      desligamento: desligamento || '',
      supervisedBoards: Array.isArray(supervisedBoards) ? supervisedBoards : [],
    };
    db.employees.push(emp);
    redistribuirAposCadastro(db, null, emp);
    await writeDB(db);
    res.json(emp);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/employees/:id ─────────────────────────────────────────────────
app.put('/api/employees/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { name, board, cpf, nascimento, admissao, admissaoContrato, contrato1, contrato2, cargo, salario, comissaoSemMeta, comissao, comissaoMeta2, comissaoSuper, comissaoVR, aberturaLoja, comissaoGerente, inssRate, vtRate, salarioFixo, quebraCaixa, banco, conta, isVendedor, omniChannel, inativo, desligamento, apelido, microvixCod, foto, supervisedBoards } = req.body;
    if (!name?.trim() || !board) return res.status(400).json({ error: 'name and board required' });
    if (!nascimento) return res.status(400).json({ error: 'Data de nascimento obrigatória' });
    const db  = await readDB();
    const idx = (db.employees || []).findIndex(e => e.id === id);
    if (idx === -1) return res.status(404).json({ error: 'not found' });
    // Se foto === '' → remover; se foto !== undefined → atualizar; se undefined → não mudar
    if (foto === '') await writePhoto(id, null);
    const manter = (val, campo) => val !== undefined ? (parseFloat(val) || 0) : (db.employees[idx][campo] || 0);
    const antes = { ...db.employees[idx] };
    // Mudou de loja: o passado fica gravado em historicoLojas, a não ser que
    // seja só correção de cadastro. transferenciaData = primeiro dia na loja nova.
    let historicoLojas = antes.historicoLojas || [];
    const mesesTransf = [];
    if (antes.board && board !== antes.board && !req.body.correcaoLoja) {
      const inicio = /^\d{4}-\d{2}-\d{2}$/.test(req.body.transferenciaData || '') ? req.body.transferenciaData : todayBRT();
      const ate = _addDia(inicio, -1);
      const ultimo = historicoLojas.reduce((m, h) => (h.ate > m ? h.ate : m), '');
      if (ultimo && ate <= ultimo)
        return res.status(400).json({ error: `A transferência tem de ser depois da última troca de loja (${ultimo.split('-').reverse().join('/')})` });
      historicoLojas = [...historicoLojas, { board: antes.board, ate,
        registradoEm: new Date().toISOString(), registradoPor: req.session.user.label || req.session.user.username }];
      mesesTransf.push(...mesesAteHoje(inicio));
    }
    db.employees[idx] = {
      ...db.employees[idx], name: name.trim(), board,
      apelido: apelido || '',
      microvixCod: microvixCod !== undefined ? String(microvixCod).trim() : (db.employees[idx].microvixCod || ''),
      cpf: cpf || '', nascimento: nascimento || '', admissao: admissao || '',
      // Data do contrato de admissão (opcional): base da experiência; admissao é a entrada real na loja
      admissaoContrato: admissaoContrato || '',
      contrato1: parseInt(contrato1) || 0, contrato2: parseInt(contrato2) || 0,
      cargo: cargo || '',
      // Dados de folha saíram do cadastro (ficam na configuração da folha): quando
      // não vêm no corpo, mantém o que já estava gravado em vez de zerar.
      salario: manter(salario, 'salario'),
      comissaoSemMeta: manter(comissaoSemMeta, 'comissaoSemMeta'), comissao: manter(comissao, 'comissao'),
      comissaoMeta2: manter(comissaoMeta2, 'comissaoMeta2'), comissaoSuper: manter(comissaoSuper, 'comissaoSuper'),
      comissaoVR: manter(comissaoVR, 'comissaoVR'), aberturaLoja: manter(aberturaLoja, 'aberturaLoja'),
      comissaoGerente: manter(comissaoGerente, 'comissaoGerente'),
      inssRate: manter(inssRate, 'inssRate'), vtRate: manter(vtRate, 'vtRate'),
      salarioFixo: manter(salarioFixo, 'salarioFixo'), quebraCaixa: manter(quebraCaixa, 'quebraCaixa'),
      banco: banco || '', conta: conta || '',
      isVendedor: isVendedor !== false,
      omniChannel: omniChannel === true || omniChannel === 'true',
      inativo: inativo === true || inativo === 'true',
      desligamento: desligamento || '',
      supervisedBoards: Array.isArray(supervisedBoards) ? supervisedBoards : (db.employees[idx].supervisedBoards || []),
      ...(historicoLojas.length ? { historicoLojas } : {}),
    };
    redistribuirAposCadastro(db, antes, db.employees[idx], mesesTransf);
    await writeDB(db);
    res.json(db.employees[idx]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/employees/:id/readmitir ─────────────────────────────────────
// Quem foi desligado e voltou: o período que acabou vai para emp.passagens
// (fica no histórico e continua valendo para os meses em que trabalhou) e o
// cadastro abre um período novo a partir da nova admissão. O id é o mesmo,
// então vendas, folhas e férias antigas continuam ligadas à pessoa.
app.post('/api/employees/:id/readmitir', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const { admissao, board, cargo } = req.body || {};
    if (!/^\d{4}-\d{2}-\d{2}$/.test(admissao || '')) return res.status(400).json({ error: 'Informe a data da nova admissão' });
    const db  = await readDB();
    const idx = (db.employees || []).findIndex(e => e.id === id);
    if (idx === -1) return res.status(404).json({ error: 'not found' });
    const emp = db.employees[idx];
    if (!emp.desligamento) return res.status(400).json({ error: 'Para readmitir, o cadastro precisa ter a data de desligamento da passagem anterior' });
    if (admissao <= emp.desligamento) return res.status(400).json({ error: `A nova admissão tem de ser depois do desligamento (${emp.desligamento.split('-').reverse().join('/')})` });
    const antes = { ...emp, passagens: [...(emp.passagens || [])] };
    const passagem = {
      admissao: emp.admissao || '', admissaoContrato: emp.admissaoContrato || '',
      contrato1: emp.contrato1 || 0, contrato2: emp.contrato2 || 0,
      desligamento: emp.desligamento, board: emp.board, cargo: emp.cargo || '',
      registradoEm: new Date().toISOString(),
      registradoPor: req.session.user.label || req.session.user.username,
    };
    // voltou para outra loja: a loja antiga fica no histórico até o desligamento
    const historicoLojas = (board && board !== emp.board)
      ? [...(emp.historicoLojas || []), { board: emp.board, ate: emp.desligamento,
          registradoEm: passagem.registradoEm, registradoPor: passagem.registradoPor }]
      : emp.historicoLojas;
    db.employees[idx] = {
      ...emp,
      ...(historicoLojas ? { historicoLojas } : {}),
      passagens: [...(emp.passagens || []), passagem],
      // contrato de experiência fica como estava: quem decide se o novo período
      // tem experiência é o escritório, editando o cadastro depois
      admissao, admissaoContrato: '',
      desligamento: '', inativo: false,
      ...(board ? { board } : {}),
      ...(cargo ? { cargo } : {}),
    };
    // refaz a meta dos meses da passagem que fechou e do período novo
    redistribuirAposCadastro(db, antes, db.employees[idx]);
    await writeDB(db);
    res.json(db.employees[idx]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/employees/:id ──────────────────────────────────────────────
// Exclusão definitiva do cadastro (apaga histórico ligado ao id) — só admin.
app.delete('/api/employees/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    const removido = (db.employees || []).find(e => e.id === id);
    db.employees = (db.employees || []).filter(e => e.id !== id);
    db.folgas    = (db.folgas    || []).filter(f => f.employeeId !== id);
    if (removido) redistribuirAposCadastro(db, removido, null);
    await writePhoto(id, null); // remove foto do documento separado
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/employees/:id/photo ──────────────────────────────────────────
// Armazena foto no documento separado 'photos' (não polui o documento principal)
app.post('/api/employees/:id/photo', requireAuth, upload.single('photo'), async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if (!req.file) return res.status(400).json({ error: 'No file' });
    const db  = await readDB();
    const idx = (db.employees || []).findIndex(e => e.id === id);
    if (idx === -1) return res.status(404).json({ error: 'not found' });

    let fileData;
    if (req.file.path) {
      fileData = fs.readFileSync(req.file.path);
      try { fs.unlinkSync(req.file.path); } catch {}
    } else {
      fileData = req.file.buffer;
    }
    const mime = req.file.mimetype || 'image/jpeg';
    const dataUrl = `data:${mime};base64,${fileData.toString('base64')}`;

    await writePhoto(id, dataUrl);
    res.json({ url: dataUrl });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/folgas/:year/:month ───────────────────────────────────────────
app.get('/api/folgas/:year/:month', requireAuth, async (req, res) => {
  try {
    const prefix = monthKey(parseInt(req.params.year), parseInt(req.params.month));
    const db = await readDB();
    res.json((db.folgas || []).filter(f => f.date.startsWith(prefix)));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/folgas ───────────────────────────────────────────────────────
app.post('/api/folgas', requireAuth, async (req, res) => {
  try {
    const { employeeId, date } = req.body;
    if (!employeeId || !date) return res.status(400).json({ error: 'employeeId and date required' });
    const db = await readDB();
    if (!db.folgas) db.folgas = [];
    const exists = db.folgas.find(f => f.employeeId === employeeId && f.date === date);
    if (exists) return res.json(exists);
    const folga = { id: nextId(db), employeeId, date };
    db.folgas.push(folga);
    await writeDB(db);
    res.json(folga);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/folgas/:id ─────────────────────────────────────────────────
app.delete('/api/folgas/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    db.folgas = (db.folgas || []).filter(f => f.id !== id);
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/ausencias ────────────────────────────────────────────────────
app.get('/api/ausencias', requireAuth, async (req, res) => {
  try {
    const db  = await readDB();
    const { board } = req.session.user;
    const isAdm = !board || board === 'escritorio';
    const { tipo } = req.query;
    let items = (db.ausencias || []).filter(x => isAdm || x.board === board);
    if (tipo) items = items.filter(x => x.tipo === tipo);
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json(items);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/ausencias ───────────────────────────────────────────────────
app.post('/api/ausencias', requireAuth, async (req, res) => {
  try {
    const sessionBoard = req.session.user.board;
    const isAdm = !sessionBoard || sessionBoard === 'escritorio';
    const board = isAdm ? (req.body.board || '') : sessionBoard;
    if (!board) return res.status(400).json({ error: 'Informe a loja' });
    const { tipo, colaborador, dataInicio, dataFim, observacao } = req.body;
    if (!['atestado', 'ferias'].includes(tipo)) return res.status(400).json({ error: 'Tipo inválido' });
    if (!colaborador?.trim()) return res.status(400).json({ error: 'Colaborador obrigatório' });
    if (!dataInicio) return res.status(400).json({ error: 'Data início obrigatória' });
    if (!dataFim)    return res.status(400).json({ error: 'Data fim obrigatória' });
    const db = await readDB();
    if (!db.ausencias) db.ausencias = [];
    // Vínculo com o colaborador: quem usa compara o empId; o nome fica como rótulo
    const empId = parseInt(req.body.empId) ||
      (db.employees || []).find(e => e.board === board && !e.inativo && _adiNomeIgual(e, colaborador))?.id || null;
    const item = {
      id: nextId(db), tipo, board, empId,
      colaborador: colaborador.trim(),
      dataInicio, dataFim,
      observacao: (observacao || '').trim(),
      createdAt: new Date().toISOString(),
      createdBy: req.session.user.label || req.session.user.username,
    };
    db.ausencias.push(item);
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/ausencias/:id ─────────────────────────────────────────────
app.delete('/api/ausencias/:id', requireAuth, async (req, res) => {
  try {
    const id  = parseInt(req.params.id);
    const db  = await readDB();
    const item = (db.ausencias || []).find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Não encontrado' });
    const { board } = req.session.user;
    const isAdm = !board || board === 'escritorio';
    if (!isAdm && item.board !== board) return res.status(403).json({ error: 'Sem acesso' });
    db.ausencias = db.ausencias.filter(x => x.id !== id);
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/dados-folha/:year/:month/:board ──────────────────────────────
app.get('/api/dados-folha/:year/:month/:board', requireAuth, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const user = req.session.user;
    const isAdmin = !user.board || user.board === 'escritorio';
    if (!isAdmin && user.board !== board) return res.status(403).json({ error: 'Sem acesso' });
    const db  = await readDB();
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    res.json((db.dadosFolha || {})[key] || { feriados: [], extensoes: [], faltas: [], vr: '', abertura: '', instagram: '', obs: '' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/dados-folha/:year/:month/:board ─────────────────────────────
app.post('/api/dados-folha/:year/:month/:board', requireAuth, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const user = req.session.user;
    const isAdmin = !user.board || user.board === 'escritorio';
    if (!isAdmin && user.board !== board) return res.status(403).json({ error: 'Sem acesso' });
    const db  = await readDB();
    if (!db.dadosFolha) db.dadosFolha = {};
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    // Salvar de novo não desfaz o "já enviei" da loja
    const enviado = db.dadosFolha[key]?.enviado;
    db.dadosFolha[key] = { ...req.body, ...(enviado ? { enviado } : {}) };
    await writeDB(db);
    res.json(db.dadosFolha[key]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// A partir do dia 1 a loja tem de mandar os Dados p/ Folha do mês que fechou.
// GET devolve o mês passado e quem já marcou; POST marca/desmarca a loja.
const _mesPassadoBRT = () => {
  const d = new Date(Date.now() - 3 * 3600e3);
  const y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  return m === 1 ? { year: y - 1, month: 12 } : { year: y, month: m - 1 };
};
app.get('/api/dados-folha-pendencia', requireAuth, async (req, res) => {
  try {
    const { year, month } = _mesPassadoBRT();
    const db = await readDB();
    const pref = `${year}-${String(month).padStart(2,'0')}-`;
    const enviados = {};
    for (const [k, v] of Object.entries(db.dadosFolha || {})) if (k.startsWith(pref) && v?.enviado) enviados[k.slice(pref.length)] = v.enviado;
    const user = req.session.user;
    const isAdmin = !user.board || user.board === 'escritorio';
    res.json({ year, month, enviados: isAdmin ? enviados : (enviados[user.board] ? { [user.board]: enviados[user.board] } : {}) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/dados-folha/:year/:month/:board/enviado', requireAuth, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const user = req.session.user;
    const isAdmin = !user.board || user.board === 'escritorio';
    if (!isAdmin && user.board !== board) return res.status(403).json({ error: 'Sem acesso' });
    const db  = await readDB();
    if (!db.dadosFolha) db.dadosFolha = {};
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    const cur = db.dadosFolha[key] || { feriados: [], extensoes: [], faltas: [], vr: '', abertura: '', instagram: '', obs: '' };
    if (req.body?.enviado === false) delete cur.enviado;
    else cur.enviado = { por: user.label || user.username || '', em: new Date().toISOString() };
    db.dadosFolha[key] = cur;
    await writeDB(db);
    res.json({ ok: true, enviado: cur.enviado || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/dailysales/:year/:month/:board ────────────────────────────────
app.get('/api/dailysales/:year/:month/:board', requireAuth, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const db  = await readDB();
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    let data  = db.dailySales?.[key] || { meta: { mensal: 0, weights: {} }, entries: {} };
    if (typeof data.meta !== 'object') data = { meta: { mensal: data.meta || 0, weights: {} }, entries: data.entries || {} };
    if (!data.meta.weights) data.meta.weights = {};
    res.json(data);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Redistribuição da Meta da Loja entre os vendedores ─────────────────────
// A meta mês de cada vendedor (vsales …meta.mensal) é gravada quando se salva
// a Meta da Loja no Fechamento Diário: para cada dia, meta do dia ÷ vendedores
// ativos naquele dia. Quem entra ou sai no meio do mês muda essa divisão, então
// o cadastro do colaborador refaz a conta aqui — mesma regra do front
// (computeSellerDayGoals/sellerDayGoal em public/app.js).
function redistribuirMetaLoja(db, board, y, m) {
  const mk = monthKey(y, m);
  const metaLoja = db.dailySales?.[`${mk}-${board}`]?.meta?.mensal || 0;
  if (!(metaLoja > 0)) return false;
  const first = `${mk}-01`;
  const emps = (db.employees || []).filter(e =>
    e.isVendedor !== false && naLojaNoPeriodo(e, board, first, ''));
  if (!emps.length) return false;
  const days = new Date(y, m, 0).getDate();
  const defW = +(100 / days).toFixed(6);
  const pesos = pesosDoMes(db, mk, board);
  if (!db.vsales) db.vsales = {};
  const vac = id => db.vsales[`${mk}-${board}-${id}`]?.meta?.vacationDays || [];
  const total = {};
  for (let d = 1; d <= days; d++) {
    const ds = `${mk}-${String(d).padStart(2, '0')}`;
    const nActive = Math.max(1, emps.filter(e => !e.omniChannel && naLojaNoDia(e, board, ds) &&
      !vac(e.id).includes(ds)).length);
    const metaDia = metaLoja * (pesos[ds] ?? defW) / 100 / nActive;
    for (const e of emps) {
      const ativo = naLojaNoDia(e, board, ds);
      if (e.omniChannel || !ativo || vac(e.id).includes(ds)) continue;
      total[e.id] = (total[e.id] || 0) + metaDia;
    }
  }
  for (const e of emps) {
    const key = `${mk}-${board}-${e.id}`;
    if (!db.vsales[key]) db.vsales[key] = { meta: { mensal: 0 }, entries: {} };
    if (!db.vsales[key].meta) db.vsales[key].meta = { mensal: 0 };
    db.vsales[key].meta.mensal = total[e.id] || 0;
  }
  return true;
}

// ── Vínculo: passagens pela empresa ───────────────────────────────────────
// Quem saiu e voltou tem o período atual (admissao/desligamento no cadastro)
// e as passagens anteriores em emp.passagens. Estar na empresa num dia é
// estar dentro de qualquer um desses períodos. admOverride troca só a
// admissão do período atual (fallback de quem não tem admissão cadastrada).
function periodosDoVinculo(e, admOverride) {
  const atual = { admissao: (admOverride !== undefined ? admOverride : e.admissao) || '', desligamento: e.desligamento || '' };
  return [...(Array.isArray(e.passagens) ? e.passagens : []), atual];
}
function vinculoNoDia(e, ds, admOverride) {
  return periodosDoVinculo(e, admOverride).some(p =>
    (!p.admissao || p.admissao <= ds) && (!p.desligamento || p.desligamento >= ds));
}
function vinculoNoPeriodo(e, ini, fim) {
  return periodosDoVinculo(e).some(p =>
    (!p.admissao || p.admissao <= fim) && (!p.desligamento || p.desligamento >= ini));
}
// Já tinha saído de vez antes deste dia (nenhum período chega até ele).
function saiuAntesDe(e, ds) {
  return periodosDoVinculo(e).every(p => p.desligamento && p.desligamento < ds);
}

// ── Histórico de lojas ────────────────────────────────────────────────────
// emp.historicoLojas = [{ board, ate }]: esteve na loja `board` até o dia
// `ate` (inclusive). Depois do último `ate` vale emp.board. Assim quem mudou
// de loja (transferência ou readmissão em outra loja) continua aparecendo na
// loja antiga nos meses em que trabalhou lá.
function _addDia(ds, n) {
  const d = new Date(ds + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10);
}
function trechosDeLoja(e) {
  const hist = (Array.isArray(e.historicoLojas) ? e.historicoLojas : [])
    .filter(h => h && h.board && h.ate).slice().sort((a, b) => a.ate.localeCompare(b.ate));
  const out = []; let ini = '';
  for (const h of hist) { out.push({ board: h.board, ini, fim: h.ate }); ini = _addDia(h.ate, 1); }
  out.push({ board: e.boardAtual || e.board, ini, fim: '' });
  return out;
}
function lojaNoDia(e, ds) {
  return (trechosDeLoja(e).find(t => (!t.ini || t.ini <= ds) && (!t.fim || t.fim >= ds)) || {}).board || e.board;
}
function passouPelaLoja(e, board) {
  return trechosDeLoja(e).some(t => t.board === board);
}
// Na empresa E nessa loja no dia.
function naLojaNoDia(e, board, ds, admOverride) {
  return lojaNoDia(e, ds) === board && vinculoNoDia(e, ds, admOverride);
}
// Teve algum dia na loja dentro de [ini, fim] (fim vazio = sem limite).
function naLojaNoPeriodo(e, board, ini, fim) {
  return trechosDeLoja(e).some(t => {
    if (t.board !== board) return false;
    const a = !t.ini || (ini && t.ini < ini) ? ini : t.ini;
    const b = !t.fim || (fim && t.fim > fim) ? fim : t.fim;
    if (a && b && a > b) return false;
    return vinculoNoPeriodo(e, a || '0000-01-01', b || '9999-12-31');
  });
}
// Loja do mês: onde passou mais dias do mês (empate fica com a mais recente).
// Sem vínculo no mês, a loja atual.
function lojaDoMes(e, mk) {
  if (!Array.isArray(e.historicoLojas) || !e.historicoLojas.length) return e.board;
  if (e.boardAtual) return e.board;   // já projetado
  const [y, m] = mk.split('-').map(Number);
  const n = new Date(y, m, 0).getDate();
  const dias = {};
  for (let d = 1; d <= n; d++) {
    const ds = `${mk}-${String(d).padStart(2, '0')}`;
    if (!vinculoNoDia(e, ds)) continue;
    const b = lojaNoDia(e, ds); dias[b] = (dias[b] || 0) + 1;
  }
  let best = e.board, max = 0;
  for (const [b, q] of Object.entries(dias)) if (q >= max) { best = b; max = q; }
  return best;
}
// O cadastro como era no mês: board trocado pela loja do mês.
function comLojaDoMes(e, mk) {
  const b = lojaDoMes(e, mk);
  // boardAtual guarda a loja de hoje: trechosDeLoja precisa dela
  return b === e.board ? e : { ...e, board: b, boardAtual: e.board };
}

// Meses a refazer quando muda loja, admissão, desligamento, vendedor ou Omni:
// os meses das datas de admissão e desligamento (antes e depois da mudança),
// o mês corrente e o próximo. Só mexe em mês com Meta da Loja cadastrada.
function mesesAteHoje(inicio) {
  const out = [];
  const fim = new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 7);
  let [y, m] = inicio.slice(0, 7).split('-').map(Number);
  for (let i = 0; i < 36; i++) {
    const mk = `${y}-${String(m).padStart(2, '0')}`;
    if (mk > fim) break;
    out.push(mk); m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}
function redistribuirAposCadastro(db, antes, depois, mesesExtra = []) {
  const pega = e => e ? { board: e.board, adm: e.admissao || '', desl: e.desligamento || '',
    vend: e.isVendedor !== false, omni: !!e.omniChannel } : null;
  const a = pega(antes), d = pega(depois);
  const mudouDatas = !a || !d || a.adm !== d.adm || a.desl !== d.desl;
  const mudouResto = !a || !d || a.board !== d.board || a.vend !== d.vend || a.omni !== d.omni;
  if (!mudouDatas && !mudouResto && !mesesExtra.length) return [];
  const meses = new Set(mesesExtra);
  for (const x of [a, d]) if (x) for (const dt of [x.adm, x.desl])
    if (/^\d{4}-\d{2}/.test(dt)) meses.add(dt.slice(0, 7));
  // Mês corrente e o próximo (se a meta dele já foi lançada) sempre entram:
  // quem saiu em novembro não pode continuar dividindo a meta de dezembro.
  const hoje = new Date(Date.now() - 3 * 3600_000);
  const prox = new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth() + 1, 1));
  meses.add(hoje.toISOString().slice(0, 7));
  meses.add(prox.toISOString().slice(0, 7));
  const boards = new Set([a?.board, d?.board].filter(Boolean));
  const feitos = [];
  for (const mk of meses) {
    const [y, m] = mk.split('-').map(Number);
    for (const b of boards) if (redistribuirMetaLoja(db, b, y, m)) feitos.push(`${mk}-${b}`);
  }
  return feitos;
}

// ── POST /api/dailysales/:year/:month/:board/meta ──────────────────────────
app.post('/api/dailysales/:year/:month/:board/meta', requireAuth, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const db  = await readDB();
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    if (!db.dailySales) db.dailySales = {};
    if (!db.dailySales[key]) db.dailySales[key] = { meta: { mensal: 0, weights: {} }, entries: {} };
    const rec = db.dailySales[key];
    if (typeof rec.meta !== 'object') rec.meta = { mensal: rec.meta || 0, weights: {} };
    if (!rec.meta.weights) rec.meta.weights = {};
    if (req.body.mensal  !== undefined) rec.meta.mensal  = parseFloat(req.body.mensal) || 0;
    if (req.body.weights !== undefined) rec.meta.weights = req.body.weights;
    await writeDB(db);
    res.json({ ok: true, meta: rec.meta });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/dailysales/:year/:month/:board/:date ──────────────────────────
app.put('/api/dailysales/:year/:month/:board/:date', requireAuth, async (req, res) => {
  try {
    const { year, month, board, date } = req.params;
    const db  = await readDB();
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    if (!db.dailySales) db.dailySales = {};
    if (!db.dailySales[key]) db.dailySales[key] = { meta: 0, entries: {} };
    db.dailySales[key].entries[date] = {
      value: parseFloat(req.body.value) || 0,
      pecas: parseInt(req.body.pecas)   || 0,
      fluxo: parseInt(req.body.fluxo)   || 0,
    };
    await writeDB(db);
    res.json(db.dailySales[key].entries[date]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/dailysales/:year/:month/:board/:date ───────────────────────
app.delete('/api/dailysales/:year/:month/:board/:date', requireAuth, async (req, res) => {
  try {
    const { year, month, board, date } = req.params;
    const db  = await readDB();
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    if (db.dailySales?.[key]?.entries?.[date]) delete db.dailySales[key].entries[date];
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/weights/:year/:month ──────────────────────────────────────────
app.get('/api/weights/:year/:month', requireAuth, async (req, res) => {
  try {
    const key = monthKey(parseInt(req.params.year), parseInt(req.params.month));
    const db  = await readDB();
    res.json(pesosDoMes(db, key, req.query.board));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/weights/:year/:month ─────────────────────────────────────────
app.post('/api/weights/:year/:month', requireAuth, async (req, res) => {
  try {
    const key = monthKey(parseInt(req.params.year), parseInt(req.params.month));
    const db  = await readDB();
    // SITE guarda os seus à parte; as lojas físicas dividem o global
    const campo = req.query.board === 'site' ? 'siteWeights' : 'globalWeights';
    if (!db[campo]) db[campo] = {};
    db[campo][key] = req.body.weights || {};
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/board-settings ───────────────────────────────────────────────
app.get('/api/board-settings', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.boardSettings || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/board-settings/:board ────────────────────────────────────────
app.put('/api/board-settings/:board', requireAuth, async (req, res) => {
  try {
    const { board } = req.params;
    const db = await readDB();
    if (!db.boardSettings) db.boardSettings = {};
    db.boardSettings[board] = { ...(db.boardSettings[board] || {}), ...req.body };
    await writeDB(db);
    res.json({ ok: true, settings: db.boardSettings[board] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DADOS DAS LOJAS (CNPJ / IE / IM / endereços) ──────────────────────────
// Texto livre: blocos separados por linha em branco, um por empresa/filial.
// Serve de conteúdo inicial enquanto ninguém salvou nada.
const DADOS_LOJAS_SEED = `Razão Social: LMJ COMERCIO DE ARTIGOS DO VESTUARIO EIRELI - EPP
CNPJ: 28.519.094/0001-29
IE: 003032074.00-48
IM: 1.044.066/001-4
Av. Presidente Carlos Luz, 3001, Loja 3051 - Bairro: Caiçara - Cep: 31250-010 - Belo Horizonte/MG
Tel.: (31) 3415 8692 – (31) 9 7181 8026
Insta: @SurfersConceptStore

Razão Social: LMJ COMERCIO DE ARTIGOS DO VESTUARIO EIRELI - EPP
CNPJ: 28.519.094/0002-00
IE: 003032074.01-29
IM: 1.044.066/002-2
Av. Del Rey, 111, sala 505 - Bloco A - Bairro: Caiçara - Cep: 30775-240 - Belo Horizonte/MG
Tel.: (31) 3317 8692
Insta: @lojasurfers

Razão Social: LMJ COMERCIO DE ARTIGOS DO VESTUARIO EIRELI - EPP
CNPJ: 28.519.094/0003-90
IE: 003032074.02-00
IM: 72097281-0
Av. Severino Ballesteros Rodrigues, 850, Loja 2112 - Bairro: Cabral - Cep: 32.146-025 - Contagem/MG
Tel.: (31) 2557-5415 – (31) 9 8586-5615
Insta: @surfers.contagem

Razão Social: JDG COMERCIO DE ARTIGOS DO VESTUARIO EIRELI
CNPJ: 32.473.768/0001-79
IE: 003355950.00-44
IM: 1.125.819/001-4
Av. Cristiano Machado, 4000, Loja 148 - Bairro: União - Cep: 31.160-900 - Belo Horizonte/MG
Tel.: (31) 3789-8692 – (31) 9 8423-6975
Insta: @surfers_minas

Razão Social: JDG COMERCIO DE ARTIGOS DO VESTUARIO EIRELI - EPP
CNPJ: 32.473.768/0002-50
IE: 0033559500125
IM: 11258190022
Av. Del Rey, 111, sala 505 - Bloco A - Bairro: Caiçara - Cep: 30775-240 - Belo Horizonte/MG
Insta: @lojasurfers

Razão Social: PV COMERCIO DE ARTIGOS DO VESTUARIO EIRELI - EPP
CNPJ: 35.041.602/0001-71
IE: 0035581630097
IM: 72107199-0
Av. Severino Ballesteros Rodrigues, 850, Loja 2028 - Bairro: Cabral - Cep: 32.146-025 - Contagem/MG
Tel.: (31) 2557-5415
Insta: @surfers.contagem

Razão Social: PV COMERCIO DE ARTIGOS DO VESTUARIO EIRELI - EPP
CNPJ: 35.041.602/0002-52
IE: 0035581630178
IM: 11819990014
Av. Del Rey, 111, sala 505 - Bloco A - Bairro: Caiçara - Cep: 30775-240 - Belo Horizonte/MG
Tel.: (31) 3317 8692
Insta: @lojasurfers

Razão Social: PV COMERCIO DE ARTIGOS DO VESTUARIO EIRELI - EPP
CNPJ: 35.041.602/0003-33
IE: 0035581630259
IM: 11819990014
Av. Presidente Carlos Luz, 3001, Loja 3051 - Bairro: Caiçara - Cep: 31250-010 - Belo Horizonte/MG
Tel.: (31) 3415 8392 – (31) 9 7181 8026
Insta: @SurfersConceptStore

Razão Social: TTS COMÉRCIO DE ARTIGOS DO VESTUÁRIO LTDA FILIAL
Nome Fantasia: SURFER'S BEACHCULTURE
CNPJ: 11.106.478/0002-06
IE: 0013781050181
IM: 2454760023
Av. Cristiano Machado, 11833, Loja 2076 - Bairro: Vila Clóris - Cep: 31.744-007 - Belo Horizonte/MG
Tel.: (31) 3118 9638 – (31) 9369-7984
Insta: @Surfersestacaobh

Razão Social: TRIBE COMÉRCIO DE ARTIGOS DO VESTUÁRIO LTDA
Nome Fantasia: TRIBE CONCEPT STORE
CNPJ: 10.209.859/0001-69
IE: 0010813080088
IM: 227702/001-4
Av. Presidente Carlos Luz, 3001, Loja 3111, Piso 3 - Bairro: Caiçara - Cep: 31250-010 - Belo Horizonte/MG
Tel.: (31) 3415-7284

Razão Social: TRIBE COMÉRCIO DE ARTIGOS DO VESTUÁRIO LTDA FILIAL
Nome Fantasia: TRIBE
CNPJ: 10.209.859/0002-40
Av. Otacilio Campelo Ribeiro, 2801, Loja 288 - Bairro: Eldorado - Cep: 35702-153 - Sete Lagoas/MG
Tel.: (31) 3773-5547

Razão Social: TRIBE COMERCIO DE ARTIGOS DO VESTUARIO LTDA - ME
CNPJ: 10.209.859/0003-20
IE: 001081308.02-40
Av. Del Rey, 111 - Bloco A - Sala 505 - Bairro: Caiçara - Cep: 30775-240 - Belo Horizonte/MG
Tel.: (31) 3889-8560

Razão Social: LF COMÉRCIO DE ARTIGOS DO VESTUÁRIO
Nome Fantasia: LEZ A LEZ
CNPJ: 44.602.345/0001-90
IE: 44559930023
IM: 13556500018
Av. Presidente Carlos Luz, 3001, Loja 3111, Piso 3 - Bairro: Caiçara - Cep: 31250-010 - Belo Horizonte/MG
Tel.: (31) 3656-6388

Razão Social: 3L COMÉRCIO DE ARTIGOS DO VESTUÁRIO
Nome Fantasia: TOMMY HILFIGER
CNPJ: 60.509.746/0001-57
IE: 51800000073
IM: 16563040013
Av. Presidente Carlos Luz, 3001, Loja 2026, Piso 2 - Bairro: Caiçara - Cep: 31250-010 - Belo Horizonte/MG
Tel.: (31) 3568-0061`;

// ── GET /api/dados-lojas ──────────────────────────────────────────────────
app.get('/api/dados-lojas', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    const d  = db.dadosLojas;
    if (!d || !String(d.text || '').trim())
      return res.json({ text: DADOS_LOJAS_SEED, updatedAt: null, updatedBy: null, seed: true });
    res.json({ text: d.text, updatedAt: d.updatedAt || null, updatedBy: d.updatedBy || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/dados-lojas ──────────────────────────────────────────────────
app.put('/api/dados-lojas', requireAdmin, async (req, res) => {
  try {
    const text = String(req.body?.text ?? '');
    const db = await readDB();
    db.dadosLojas = {
      text,
      updatedAt: new Date().toISOString(),
      updatedBy: req.session.user.username,
    };
    await writeDB(db);
    res.json({ ok: true, ...db.dadosLojas });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── VITRINES DAS LOJAS (medidas para adesivos/comunicação visual) ─────────
// { lojas: { minas: [{ nome, largura, altura, obs }] }, updatedAt, updatedBy }
// Medidas em cm. Cada loja pode ter várias vitrines/vidros.
const VITRINE_LOJAS = ['delrey', 'minas', 'contagem', 'estacao', 'tommy', 'lez'];
const VITRINES_SEED = { minas: [{ nome: 'Vitrine', largura: 151, altura: 298, obs: '' }] };

function _vitrineNum(v) {
  const n = parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : null;
}

app.get('/api/vitrines-lojas', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    const v  = db.vitrinesLojas;
    if (!v) return res.json({ lojas: VITRINES_SEED, updatedAt: null, updatedBy: null, seed: true });
    res.json({ lojas: v.lojas || {}, updatedAt: v.updatedAt || null, updatedBy: v.updatedBy || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/vitrines-lojas', requireAdmin, async (req, res) => {
  try {
    const src = req.body?.lojas || {};
    const lojas = {};
    for (const k of VITRINE_LOJAS) {
      const list = Array.isArray(src[k]) ? src[k] : [];
      lojas[k] = list
        .map(x => ({
          nome:    String(x?.nome ?? '').trim().slice(0, 60),
          largura: _vitrineNum(x?.largura),
          altura:  _vitrineNum(x?.altura),
          obs:     String(x?.obs ?? '').trim().slice(0, 200),
        }))
        .filter(x => x.nome || x.largura || x.altura || x.obs)
        .slice(0, 20);
    }
    const db = await readDB();
    db.vitrinesLojas = { lojas, updatedAt: new Date().toISOString(), updatedBy: req.session.user.username };
    await writeDB(db);
    res.json({ ok: true, ...db.vitrinesLojas });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/vsales/:year/:month/:board/:empId ─────────────────────────────
app.get('/api/vsales/:year/:month/:board/:empId', requireAuth, async (req, res) => {
  try {
    const { year, month, board, empId } = req.params;
    const key = `${monthKey(parseInt(year), parseInt(month))}-${board}-${empId}`;
    const db  = await readDB();
    res.json((db.vsales || {})[key] || { meta: { mensal: 0 }, entries: {} });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vsales/:year/:month/:board/:empId/meta ───────────────────────
app.post('/api/vsales/:year/:month/:board/:empId/meta', requireAuth, async (req, res) => {
  try {
    const { year, month, board, empId } = req.params;
    const key = `${monthKey(parseInt(year), parseInt(month))}-${board}-${empId}`;
    const db  = await readDB();
    if (!db.vsales) db.vsales = {};
    if (!db.vsales[key]) db.vsales[key] = { meta: { mensal: 0 }, entries: {} };
    if (req.body.mensal !== undefined)
      db.vsales[key].meta.mensal = parseFloat(req.body.mensal) || 0;
    if (req.body.vacationDays !== undefined)
      db.vsales[key].meta.vacationDays = req.body.vacationDays;
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/vsales/:year/:month/:board/:empId/:date ───────────────────────
app.put('/api/vsales/:year/:month/:board/:empId/:date', requireAuth, async (req, res) => {
  try {
    const { year, month, board, empId, date } = req.params;
    const key = `${monthKey(parseInt(year), parseInt(month))}-${board}-${empId}`;
    const db  = await readDB();
    if (!db.vsales) db.vsales = {};
    if (!db.vsales[key]) db.vsales[key] = { meta: { mensal: 0 }, entries: {} };
    db.vsales[key].entries[date] = {
      value:        parseFloat(req.body.value)      || 0,
      pecas:        parseInt(req.body.pecas)        || 0,
      atendimentos: parseInt(req.body.atendimentos) || 0,
    };
    await writeDB(db);
    res.json(db.vsales[key].entries[date]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/vsales/:year/:month/:board/:empId/:date ────────────────────
app.delete('/api/vsales/:year/:month/:board/:empId/:date', requireAuth, async (req, res) => {
  try {
    const { year, month, board, empId, date } = req.params;
    const key = `${monthKey(parseInt(year), parseInt(month))}-${board}-${empId}`;
    const db  = await readDB();
    if (db.vsales?.[key]?.entries?.[date]) delete db.vsales[key].entries[date];
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/perf-monthly-total/:board/:year/:month ─────────────────────────
app.get('/api/perf-monthly-total/:board/:year/:month', requireAuth, async (req, res) => {
  try {
    const { board, year, month } = req.params;
    const y = parseInt(year), m = parseInt(month);
    const mk = y + '-' + String(m).padStart(2, '0');
    const db  = await readDB();
    const boards = board === 'surfers' ? ['delrey','minas','contagem','estacao','site'] : [board];
    const emps  = (db.employees || []).filter(e => boards.includes(e.board) && e.isVendedor !== false);
    let total = 0;
    for (const emp of emps) {
      const key = mk + '-' + emp.board + '-' + emp.id;
      const vsData = db.vsales?.[key];
      if (!vsData?.entries) continue;
      for (const v of Object.values(vsData.entries)) total += (v.value || 0);
    }
    res.json({ board, year: y, month: m, total: Math.round(total) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/excel/:year/:month/:board — download fechamento ──────────────
// Vendedores do Excel do fechamento: os mesmos que a tela mostra no mês
// (desligado antes do mês fica de fora).
function vendedoresDoFechamento(db, board, y, m) {
  const primeiro = `${y}-${String(m).padStart(2, '0')}-01`;
  return (db.employees || []).filter(e => e.isVendedor !== false
    && naLojaNoPeriodo(e, board, primeiro, '')).map(e => e.board === board ? e : { ...e, board, boardAtual: e.board });
}

// Nome da aba de cada vendedor. O Excel recusa nome com * ? : \ / [ ], com
// mais de 31 caracteres ou repetido (sem diferenciar maiúscula), e um caso
// desses derrubava o download inteiro. O upload usa a mesma função para achar
// o vendedor pela aba.
function abasDoFechamento(emps) {
  const usados = new Set(['total']);
  const abas = new Map();
  for (const e of emps) {
    const base = String(e.apelido || e.name || '').replace(/[*?:\\/[\]]/g, '-').trim().slice(0, 31) || `Vendedor ${e.id}`;
    let nome = base, n = 2;
    while (usados.has(nome.toLowerCase())) {
      const suf = ` (${n++})`;
      nome = base.slice(0, 31 - suf.length) + suf;
    }
    usados.add(nome.toLowerCase());
    abas.set(e.id, nome);
  }
  return abas;
}

app.get('/api/excel/:year/:month/:board', requireAuth, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const y = parseInt(year), m = parseInt(month);
    const db  = await readDB();
    const pad = n => String(n).padStart(2, '0');
    const N   = new Date(y, m, 0).getDate();
    const DAY_PT    = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
    const MONTHS_PT = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho',
                       'Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
    const BOARD_NAMES  = { delrey:'Del Rey', minas:'Minas', contagem:'Contagem',
                           estacao:'Estação', tommy:'Tommy', lez:'Lez' };
    const BOARD_COLORS = { delrey:'FF4F8B5A', minas:'FF3A7BD5', contagem:'FFE8833A',
                           estacao:'FF9B59B6', tommy:'FFE74C3C', lez:'FF1ABC9C' };
    const storeColor = BOARD_COLORS[board] || 'FF4F8B5A';
    const storeName  = BOARD_NAMES[board]  || board;

    const emps     = vendedoresDoFechamento(db, board, y, m);
    const abas     = abasDoFechamento(emps);
    const mkKey    = `${y}-${pad(m)}`;
    const dsKey    = `${y}-${pad(m)}-${board}`;
    const metaLoja = db.dailySales?.[dsKey]?.meta?.mensal || 0;
    const gWeights = pesosDoMes(db, mkKey, board);
    const defW     = 100 / N;

    const vsMap = {};
    for (const emp of emps) {
      vsMap[emp.id] = db.vsales?.[`${y}-${pad(m)}-${board}-${emp.id}`] || { meta: { mensal: 0 }, entries: {} };
    }

    function sellerDayGoal(empId, ds) {
      // Canal Omni: soma no total da loja, mas não recebe fatia da meta nem participa da divisão
      if (emps.find(e => e.id === empId)?.omniChannel) return 0;
      const vac = vsMap[empId]?.meta?.vacationDays || [];
      if (metaLoja > 0) {
        if (vac.includes(ds)) return 0;
        const w = gWeights[ds] ?? defW;
        const nActive = emps.filter(e => !e.omniChannel && !(vsMap[e.id]?.meta?.vacationDays || []).includes(ds)).length;
        return nActive > 0 ? (metaLoja * w / 100) / nActive : 0;
      }
      return (vsMap[empId]?.meta?.mensal || 0) * (gWeights[ds] ?? defW) / 100;
    }

    function sellerMensal(empId) {
      if (metaLoja > 0) {
        let s = 0;
        for (let d = 1; d <= N; d++) s += sellerDayGoal(empId, `${y}-${pad(m)}-${pad(d)}`);
        return s;
      }
      return vsMap[empId]?.meta?.mensal || 0;
    }

    const C = {
      HDR_BG:   { type:'pattern', pattern:'solid', fgColor:{ argb:'FF1C2333' } },
      HDR_FG:   { bold:true, color:{ argb:'FFFFFFFF' }, size:10, name:'Calibri' },
      TITLE_BG: (argb) => ({ type:'pattern', pattern:'solid', fgColor:{ argb } }),
      TITLE_FG: { bold:true, color:{ argb:'FFFFFFFF' }, size:11, name:'Calibri' },
      CALC_BG:  { type:'pattern', pattern:'solid', fgColor:{ argb:'FFF0F4FA' } },
      EDIT_BG:  { type:'pattern', pattern:'solid', fgColor:{ argb:'FFFFFFFF' } },
      WE_BG:    { type:'pattern', pattern:'solid', fgColor:{ argb:'FFF5F5F5' } },
      TOT_BG:   { type:'pattern', pattern:'solid', fgColor:{ argb:'FF1C2333' } },
      TOT_FG:   { bold:true, color:{ argb:'FFFFFFFF' }, size:10, name:'Calibri' },
      POS_FG:   { bold:true, color:{ argb:'FF276749' } },
      NEG_FG:   { bold:true, color:{ argb:'FF9B2335' } },
      BORDER:   { style:'thin', color:{ argb:'FFD0D7DE' } },
    };
    const thinBorder = { top:C.BORDER, left:C.BORDER, bottom:C.BORDER, right:C.BORDER };
    const fmtBRL = '#,##0.00', fmtPct = '0.00"%"', fmtDec = '0.00', fmtInt = '0';

    async function buildSheet(wb, sheetName, empId) {
      const ws = wb.addWorksheet(sheetName, { views:[{ state:'frozen', ySplit:3 }] });
      ws.columns = [
        { key:'data',  width:12 }, { key:'dia',   width:6  },
        { key:'metad', width:15 }, { key:'metaa', width:16 },
        { key:'pct',   width:10 }, { key:'dev',   width:14 },
        { key:'real',  width:16 }, { key:'proj',  width:14 },
        { key:'ppct',  width:10 },
        { key:'pcs',   width:7  }, { key:'atd',   width:8  },
        { key:'pa',    width:7  },
      ];
      const isTotal = empId === 'total';
      const empSheetNames = isTotal ? emps.map(e => abas.get(e.id)) : [];
      const crossSum = (col, row) => {
        if (!empSheetNames.length) return null;
        const refs = empSheetNames.map(n => `'${n.replace(/'/g, "''")}'!${col}${row}`);
        return refs.length === 1 ? refs[0] : `SUM(${refs.join(',')})`;
      };
      const mensal  = isTotal
        ? emps.reduce((s,e) => s + sellerMensal(e.id), 0)
        : sellerMensal(empId);

      ws.mergeCells('A1:L1');
      const titleCell = ws.getCell('A1');
      const empObj    = emps.find(e => e.id === empId);
      const subtitle  = isTotal ? 'TOTAL DA LOJA' : (empObj ? (empObj.apelido || empObj.name) : sheetName);
      titleCell.value = `${storeName.toUpperCase()} — ${MONTHS_PT[m-1].toUpperCase()} ${y} — ${subtitle.toUpperCase()}`;
      titleCell.fill  = C.TITLE_BG(storeColor);
      titleCell.font  = C.TITLE_FG;
      titleCell.alignment = { horizontal:'center', vertical:'middle' };
      ws.getRow(1).height = 22;

      ws.mergeCells('A2:L2');
      const subCell = ws.getCell('A2');
      subCell.value = `Meta Mensal: R$ ${mensal.toLocaleString('pt-BR',{minimumFractionDigits:2})}`;
      subCell.fill  = { type:'pattern', pattern:'solid', fgColor:{ argb:'FF252E3D' } };
      subCell.font  = { bold:true, color:{ argb:'FFADBAC7' }, size:9, name:'Calibri' };
      subCell.alignment = { horizontal:'center', vertical:'middle' };
      ws.getRow(2).height = 16;

      const HEADS = ['DATA','DIA','META DIÁRIA','META ACUMULADA','% ATING','DESVIO','VALOR REALIZADO','PROJEÇÃO','% PROJ','PÇ','ATEND','PA'];
      const hrow = ws.getRow(3);
      hrow.height = 18;
      HEADS.forEach((h, i) => {
        const cell = hrow.getCell(i + 1);
        cell.value = h; cell.fill = C.HDR_BG; cell.font = C.HDR_FG;
        cell.alignment = { horizontal:'center', vertical:'middle', wrapText:true };
        cell.border = thinBorder;
      });

      const weightAcumByDay = {};
      let wRunning = 0;
      for (let d = 1; d <= N; d++) {
        const ds = `${y}-${pad(m)}-${pad(d)}`;
        wRunning += (gWeights[ds] ?? defW) / 100;
        weightAcumByDay[d] = +wRunning.toFixed(8);
      }

      // Pré-calcula valores por dia para gravar result junto com a fórmula
      const dayData = [];
      for (let d = 1; d <= N; d++) {
        const ds = `${y}-${pad(m)}-${pad(d)}`;
        let metaDia = 0, valor = 0, pecas = 0, atend = 0, hasEntry = false;
        if (isTotal) {
          for (const e of emps) {
            metaDia += sellerDayGoal(e.id, ds);
            const en = vsMap[e.id]?.entries?.[ds];
            if (en) { hasEntry = true; valor += en.value||0; pecas += en.pecas||0; atend += en.atendimentos||0; }
          }
        } else {
          metaDia = sellerDayGoal(empId, ds);
          const en = vsMap[empId]?.entries?.[ds];
          hasEntry = !!en;
          valor = en?.value||0; pecas = en?.pecas||0; atend = en?.atendimentos||0;
        }
        dayData.push({ ds, metaDia, valor, pecas, atend, hasEntry });
      }

      // Totais acumulados
      let metaAcum = 0, valorAcum = 0;

      for (let d = 1; d <= N; d++) {
        const { ds, metaDia, valor, pecas, atend, hasEntry } = dayData[d - 1];
        metaAcum  += metaDia;
        valorAcum += valor;

        const dow  = new Date(y, m - 1, d).getDay();
        const isWE = dow === 0 || dow === 6;
        const rowN = d + 3;
        const row  = ws.getRow(rowN);
        row.height = 16;
        const cRow = rowN;
        const wAcum = weightAcumByDay[d];

        const pctAting = metaAcum > 0 ? valorAcum / metaAcum * 100 : null;
        const desvio   = metaAcum > 0 ? valorAcum - metaAcum : null;
        const proj     = wAcum > 0 && valorAcum > 0 ? valorAcum / wAcum : null;
        const pa       = atend > 0 ? pecas / atend : null;

        // Aba TOTAL: totalmente bloqueada (sem edição manual); demais: G, J, K editáveis
        const EDITABLE = isTotal ? new Set() : new Set([7, 10, 11]);
        const set = (col, val, fmt, bg, fg) => {
          const cell = row.getCell(col);
          cell.value = val;
          if (fmt && fmt !== '@') cell.numFmt = fmt;
          cell.fill   = bg || (isWE ? C.WE_BG : C.EDIT_BG);
          if (fg) cell.font = fg;
          cell.border = thinBorder;
          cell.alignment = { horizontal: col <= 2 ? 'center' : 'right', vertical:'middle' };
          cell.protection = { locked: !EDITABLE.has(col) };
        };

        const projPct = mensal > 0 && proj != null ? proj / mensal * 100 : null;

        set(1, `${pad(d)}/${pad(m)}`, '@');
        set(2, DAY_PT[dow], '@');
        set(3, metaDia > 0 ? +metaDia.toFixed(4) : null, fmtBRL, isWE ? C.WE_BG : C.CALC_BG);
        set(4, { formula: d===1 ? `C${cRow}` : `D${cRow-1}+C${cRow}`, result: +metaAcum.toFixed(2) },
            fmtBRL, isWE ? C.WE_BG : C.CALC_BG);
        set(5, { formula:`IF(D${cRow}>0,SUM(G4:G${cRow})/D${cRow}*100,"")`, result: pctAting ?? '' },
            fmtPct, isWE ? C.WE_BG : C.CALC_BG);
        set(6, { formula:`IF(D${cRow}>0,SUM(G4:G${cRow})-D${cRow},"")`, result: desvio ?? '' },
            fmtBRL, isWE ? C.WE_BG : C.CALC_BG);
        if (isTotal) {
          const fG = crossSum('G', cRow), fJ = crossSum('J', cRow), fK = crossSum('K', cRow);
          set(7,  { formula: fG, result: hasEntry ? +valor.toFixed(2) : 0 }, fmtBRL, isWE ? C.WE_BG : C.CALC_BG);
          set(10, { formula: fJ, result: pecas  || 0 }, fmtInt, isWE ? C.WE_BG : C.CALC_BG);
          set(11, { formula: fK, result: atend  || 0 }, fmtInt, isWE ? C.WE_BG : C.CALC_BG);
        } else {
          set(7,  hasEntry ? +valor.toFixed(2) : null, fmtBRL);
          set(10, pecas > 0 ? pecas : null, fmtInt);
          set(11, atend > 0 ? atend : null, fmtInt);
        }
        set(8, { formula:`IF(SUM(G4:G${cRow})>0,SUM(G4:G${cRow})/${wAcum},"")`, result: proj ?? '' },
            fmtBRL, isWE ? C.WE_BG : C.CALC_BG);
        set(9, { formula:`IF(H${cRow}>0,H${cRow}/${mensal}*100,"")`, result: projPct ?? '' },
            fmtPct, isWE ? C.WE_BG : C.CALC_BG);
        set(12, { formula:`IF(K${cRow}>0,J${cRow}/K${cRow},"")`, result: pa ?? '' },
            fmtDec, isWE ? C.WE_BG : C.CALC_BG);
      }

      const totRow = ws.getRow(N + 4);
      totRow.height = 18;
      const d1 = 4, dLast = N + 3;
      const tR = N + 4;
      [
        ['TOTAL', '@'],
        ['', '@'],
        [{ formula:`SUM(C${d1}:C${dLast})` }, fmtBRL],
        [{ formula:`D${dLast}` },              fmtBRL],
        [{ formula:`IF(D${tR}>0,G${tR}/D${tR}*100,"")` },   fmtPct],
        [{ formula:`IF(D${tR}>0,G${tR}-D${tR},"")` },       fmtBRL],
        [{ formula:`SUM(G${d1}:G${dLast})` }, fmtBRL],
        [{ formula:`IF(G${tR}>0,G${tR}/${weightAcumByDay[N]},"")` }, fmtBRL],
        [{ formula:`IF(H${tR}>0,H${tR}/${mensal}*100,"")` }, fmtPct],
        [{ formula:`SUM(J${d1}:J${dLast})` }, fmtInt],
        [{ formula:`SUM(K${d1}:K${dLast})` }, fmtInt],
        [{ formula:`IF(K${tR}>0,J${tR}/K${tR},"")` }, fmtDec],
      ].forEach(([val, fmt], i) => {
        const cell = totRow.getCell(i + 1);
        cell.value = val; if (fmt && fmt !== '@') cell.numFmt = fmt;
        cell.fill = C.TOT_BG; cell.font = C.TOT_FG;
        cell.border = thinBorder;
        cell.alignment = { horizontal: i < 2 ? 'center' : 'right', vertical:'middle' };
        cell.protection = { locked: true };
      });

      // Formatação condicional: % PROJ (coluna I) — verde ≥100%, amarelo ≥80%, vermelho <80%
      const cfRef = `I4:I${N + 4}`;
      ws.addConditionalFormatting({
        ref: cfRef,
        rules: [
          { type:'cellIs', operator:'greaterThanOrEqual', formulae:[100], priority:1,
            style:{ fill:{ type:'pattern', pattern:'solid', bgColor:{ argb:'C6EFCE' } },
                    font:{ color:{ argb:'276749' }, bold:true } } },
          { type:'cellIs', operator:'greaterThanOrEqual', formulae:[80],  priority:2,
            style:{ fill:{ type:'pattern', pattern:'solid', bgColor:{ argb:'FFEB9C' } },
                    font:{ color:{ argb:'9C5700' }, bold:true } } },
          { type:'cellIs', operator:'lessThan',           formulae:[80],  priority:3,
            style:{ fill:{ type:'pattern', pattern:'solid', bgColor:{ argb:'FFC7CE' } },
                    font:{ color:{ argb:'9B2335' }, bold:true } } },
        ],
      });

      for (let r = 1; r <= 3; r++)
        ws.getRow(r).eachCell(cell => { cell.protection = { locked: true }; });

      await ws.protect('', {
        selectLockedCells: true, selectUnlockedCells: true,
        formatCells: false, formatColumns: false, formatRows: false,
        insertRows: false, deleteRows: false, sort: false, autoFilter: false,
      });
    }

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Gestão Lojas'; wb.created = new Date();
    wb.calcProperties = { fullCalcOnLoad: true };
    await buildSheet(wb, 'TOTAL', 'total');
    for (const emp of emps)
      await buildSheet(wb, abas.get(emp.id), emp.id);

    res.setHeader('Content-Disposition', `attachment; filename="fechamento-${board}-${pad(m)}-${y}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ── GET /api/excel-vendedor/:year/:month/:board — Fechamento Vendedor p/ impressão ──
// Uma aba por vendedor, no layout de controle manual (DATA/T/META/VENDA/ITENS/
// TICKETS/P.A/P.M/%/AT CLIENTES/CADASTROS), com META diária já calculada pela
// mesma fonte única do sistema (metaLoja/pesos/férias) e total semanal (sáb–sex).
app.get('/api/excel-vendedor/:year/:month/:board', requireAuth, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const user = req.session.user;
    const isAdminOrEscritorio = !user.board || user.board === 'escritorio';
    if (!isAdminOrEscritorio && user.board !== board) return res.status(403).json({ error: 'Sem acesso' });

    const y = parseInt(year), m = parseInt(month);
    const db  = await readDB();
    const pad = n => String(n).padStart(2, '0');
    const DAY_PT    = ['Dom','Seg','Ter','Qua','Qui','Sex','Sáb'];
    const MONTHS_PT = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho',
                       'Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
    const BOARD_NAMES = { delrey:'Del Rey', minas:'Minas', contagem:'Contagem',
                          estacao:'Estação', tommy:'Tommy', lez:'Lez' };
    const storeName = BOARD_NAMES[board] || board;

    const isVendedor = e => e.isVendedor !== false;
    const firstOfMonth = `${y}-${pad(m)}-01`;
    const emps = (db.employees || []).filter(e => isVendedor(e) &&
      naLojaNoPeriodo(e, board, firstOfMonth, '')).map(e => e.board === board ? e : { ...e, board, boardAtual: e.board });
    const abasVend = abasDoFechamento(emps);

    // Config (metaLoja/pesos) por mês, com cache — dias de semanas incompletas
    // no início/fim do mês (sáb–sex) usam a config do mês a que realmente pertencem.
    const cfgCache = {};
    function monthCfg(yy, mm) {
      const k = `${yy}-${pad(mm)}`;
      if (cfgCache[k]) return cfgCache[k];
      const dsKey   = `${yy}-${pad(mm)}-${board}`;
      const metaLoja = db.dailySales?.[dsKey]?.meta?.mensal || 0;
      const gWeights = pesosDoMes(db, k, board);
      const N = new Date(yy, mm, 0).getDate();
      cfgCache[k] = { metaLoja, gWeights, defW: 100 / N };
      return cfgCache[k];
    }

    function sellerDayGoal(empId, dateObj) {
      const yy = dateObj.getFullYear(), mm = dateObj.getMonth() + 1, dd = dateObj.getDate();
      const ds = `${yy}-${pad(mm)}-${pad(dd)}`;
      const emp = emps.find(e => e.id === empId);
      if (emp?.omniChannel) return 0;
      const vsKeyFor = eid => `${yy}-${pad(mm)}-${board}-${eid}`;
      const vac = db.vsales?.[vsKeyFor(empId)]?.meta?.vacationDays || [];
      if (vac.includes(ds)) return 0;
      const { metaLoja, gWeights, defW } = monthCfg(yy, mm);
      const w = gWeights[ds] ?? defW;
      if (metaLoja > 0) {
        const nActive = emps.filter(e => !e.omniChannel &&
          !(db.vsales?.[vsKeyFor(e.id)]?.meta?.vacationDays || []).includes(ds)).length;
        return nActive > 0 ? (metaLoja * w / 100) / nActive : 0;
      }
      return (db.vsales?.[vsKeyFor(empId)]?.meta?.mensal || 0) * w / 100;
    }

    // Intervalo dom→sáb que cobre o mês inteiro em semanas completas
    // (mesma convenção de semana — Domingo a Sábado — usada em getWeekForDate/Meta Semanal)
    const rangeStart = new Date(y, m - 1, 1);
    while (rangeStart.getDay() !== 0) rangeStart.setDate(rangeStart.getDate() - 1);
    const rangeEnd = new Date(y, m, 0);
    while (rangeEnd.getDay() !== 6) rangeEnd.setDate(rangeEnd.getDate() + 1);
    const days = [];
    for (let d = new Date(rangeStart); d <= rangeEnd; d.setDate(d.getDate() + 1)) days.push(new Date(d));

    const HEADS = ['DATA','T','META','VENDA','ITENS','TICKETS','P.A','P.M','%','AT CLIENTES','CADASTROS'];
    const fmtBRL = '#,##0.00';
    const titleFill = { type:'pattern', pattern:'solid', fgColor:{ argb:'FF1C2333' } };
    const titleFont = { bold:true, color:{ argb:'FFFFFFFF' }, size:11, name:'Calibri' };
    const hdrFill   = { type:'pattern', pattern:'solid', fgColor:{ argb:'FFE8EAED' } };
    const hdrFont   = { bold:true, size:10, name:'Calibri' };
    const totFill   = { type:'pattern', pattern:'solid', fgColor:{ argb:'FFF0F4FA' } };
    const totFont   = { bold:true, size:10, name:'Calibri' };
    const thinBorder = { top:{style:'thin',color:{argb:'FFD0D7DE'}}, left:{style:'thin',color:{argb:'FFD0D7DE'}},
                          bottom:{style:'thin',color:{argb:'FFD0D7DE'}}, right:{style:'thin',color:{argb:'FFD0D7DE'}} };

    function buildSheet(wb, sheetName, empId) {
      const ws = wb.addWorksheet(sheetName, { views:[{ state:'frozen', ySplit:2 }] });
      ws.columns = [
        { key:'data', width:11 }, { key:'t', width:6 }, { key:'meta', width:13 },
        { key:'venda', width:13 }, { key:'itens', width:9 }, { key:'tickets', width:10 },
        { key:'pa', width:8 }, { key:'pm', width:8 }, { key:'pct', width:9 },
        { key:'atcli', width:12 }, { key:'cad', width:11 },
      ];
      ws.pageSetup = {
        orientation: 'portrait', paperSize: 9, // A4
        fitToPage: true, fitToWidth: 1, fitToHeight: 1,
        horizontalCentered: true, verticalCentered: true,
        margins: { left:0.25, right:0.25, top:0.3, bottom:0.3, header:0.15, footer:0.15 },
        printTitlesRow: '1:2',
      };
      const numWeeks = days.length / 7;
      const lastRow  = 2 + days.length + numWeeks; // 2 header rows + dias + linhas de total semana
      ws.pageSetup.printArea = `A1:K${lastRow}`;

      ws.mergeCells('A1:K1');
      const title = ws.getCell('A1');
      title.value = `LOJA ${storeName.toUpperCase()} — ${MONTHS_PT[m-1].toUpperCase()}/${y}`;
      title.fill = titleFill; title.font = titleFont;
      title.alignment = { horizontal:'center', vertical:'middle' };
      ws.getRow(1).height = 20;

      const hrow = ws.getRow(2);
      hrow.height = 18;
      HEADS.forEach((h, i) => {
        const cell = hrow.getCell(i + 1);
        cell.value = h; cell.fill = hdrFill; cell.font = hdrFont;
        cell.alignment = { horizontal:'center', vertical:'middle', wrapText:true };
        cell.border = thinBorder;
      });

      let r = 3, weekStartRow = 3;
      days.forEach(d => {
        const row = ws.getRow(r);
        row.getCell(1).value = `${pad(d.getDate())}/${pad(d.getMonth()+1)}`;
        row.getCell(2).value = DAY_PT[d.getDay()];
        const meta = sellerDayGoal(empId, d);
        const mc = row.getCell(3);
        mc.value = meta > 0 ? +meta.toFixed(2) : null;
        mc.numFmt = fmtBRL;
        for (let c = 1; c <= 11; c++) row.getCell(c).border = thinBorder;
        r++;
        if (d.getDay() === 6) { // sábado = fecha a semana (dom-sáb)
          const wr = ws.getRow(r);
          wr.getCell(1).value = 'TOTAL SEMANA';
          const tc = wr.getCell(3);
          tc.value = { formula: `SUM(C${weekStartRow}:C${r-1})` };
          tc.numFmt = fmtBRL;
          for (let c = 1; c <= 11; c++) {
            wr.getCell(c).fill = totFill; wr.getCell(c).font = totFont;
            wr.getCell(c).border = thinBorder;
          }
          r++;
          weekStartRow = r;
        }
      });
    }

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Gestão Lojas'; wb.created = new Date();
    wb.calcProperties = { fullCalcOnLoad: true };
    for (const emp of emps)
      buildSheet(wb, abasVend.get(emp.id), emp.id);
    if (!emps.length) wb.addWorksheet('Sem vendedores');

    res.setHeader('Content-Disposition', `attachment; filename="fechamento-vendedor-${board}-${pad(m)}-${y}.xlsx"`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ── POST /api/excel/:year/:month/:board — upload fechamento ───────────────
app.post('/api/excel/:year/:month/:board', requireAuth, excelUpload.single('file'), async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const y = parseInt(year), m = parseInt(month);
    const pad = n => String(n).padStart(2, '0');
    const db = await readDB();
    if (!db.vsales) db.vsales = {};

    const emps = vendedoresDoFechamento(db, board, y, m);
    const abas = abasDoFechamento(emps);
    const empByName = {};
    for (const e of emps) empByName[abas.get(e.id).toLowerCase()] = e;

    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellFormula: false, cellNF: false });
    let updated = 0;
    const dateRe = /^(\d{1,2})\/(\d{1,2})/;

    for (const sheetName of wb.SheetNames) {
      if (sheetName.toUpperCase() === 'TOTAL') continue;
      const emp = empByName[sheetName.toLowerCase()];
      if (!emp) continue;
      const ws   = wb.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
      const vsKey = `${y}-${pad(m)}-${board}-${emp.id}`;
      if (!db.vsales[vsKey]) db.vsales[vsKey] = { meta: { mensal: 0 }, entries: {} };

      for (const row of rows) {
        const cell0 = String(row[0] ?? '').trim();
        const match = dateRe.exec(cell0);
        if (!match) continue;
        const dd = match[1].padStart(2, '0');
        const mm = match[2].padStart(2, '0');
        if (mm !== pad(m)) continue;
        const ds = `${y}-${mm}-${dd}`;
        const toNum = v => parseFloat(String(v ?? '').replace(',', '.')) || 0;
        const toInt = v => parseInt(v) || 0;
        const val = toNum(row[6]), pec = toInt(row[8]), atd = toInt(row[9]);
        if (val === 0 && pec === 0 && atd === 0) continue;
        db.vsales[vsKey].entries[ds] = { value: val, pecas: pec, atendimentos: atd };
        updated++;
      }
    }

    await writeDB(db);
    res.json({ ok: true, updated });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/storefluxo/:year/:month/:board ────────────────────────────────
app.get('/api/storefluxo/:year/:month/:board', requireAuth, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const key = `${monthKey(parseInt(year), parseInt(month))}-${board}`;
    const db  = await readDB();
    res.json((db.storeFluxo || {})[key] || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/storefluxo/:year/:month/:board/:date ──────────────────────────
app.put('/api/storefluxo/:year/:month/:board/:date', requireAuth, async (req, res) => {
  try {
    const { year, month, board, date } = req.params;
    const key = `${monthKey(parseInt(year), parseInt(month))}-${board}`;
    const db  = await readDB();
    if (!db.storeFluxo) db.storeFluxo = {};
    if (!db.storeFluxo[key]) db.storeFluxo[key] = {};
    const val = parseInt(req.body.value) || 0;
    if (val === 0) delete db.storeFluxo[key][date];
    else db.storeFluxo[key][date] = val;
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/weekly-metas/:year/:month ────────────────────────────────────
app.get('/api/weekly-metas/:year/:month', requireAuth, async (req, res) => {
  try {
    const key = monthKey(parseInt(req.params.year), parseInt(req.params.month));
    const db  = await readDB();
    res.json((db.weeklyMetas || {})[key] || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/weekly-metas/:year/:month/:weekStart/:empId ──────────────────
app.put('/api/weekly-metas/:year/:month/:weekStart/:empId', requireAuth, async (req, res) => {
  try {
    const key = monthKey(parseInt(req.params.year), parseInt(req.params.month));
    const { weekStart, empId } = req.params;
    const { meta } = req.body;
    const db = await readDB();
    if (!db.weeklyMetas) db.weeklyMetas = {};
    if (!db.weeklyMetas[key]) db.weeklyMetas[key] = {};
    if (!db.weeklyMetas[key][weekStart]) db.weeklyMetas[key][weekStart] = {};
    db.weeklyMetas[key][weekStart][empId] = { meta: parseFloat(meta) || 0 };
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/campaigns ────────────────────────────────────────────────────
// Quem participa: as lojas marcadas na campanha. Campanha de rede sem lojas
// marcadas (antiga ou o padrão de dezembro) vale para todas.
function participaCampanha(camp, board) {
  return (camp.stores || []).length ? camp.stores.includes(board) : camp.scope === 'rede';
}

// Prêmios só valem em campanha de % sobre a meta; sem "ativo" a campanha fica sem prêmios
function premiosDoBody(kpi, p) {
  if (kpi !== 'pct_meta' || !p || !p.ativo) return null;
  const { ativa, nome, ...cfg } = premiacaoMensal.normalizarConfig(p);
  return { ativo: true, ...cfg };
}

app.get('/api/campaigns', requireAuth, async (req, res) => {
  try {
    const db  = await readDB();
    const all = db.campaigns || [];
    const { board } = req.session.user;
    res.json(board ? all.filter(c => c.scope === 'rede' || c.stores.includes(board)) : all);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/campaigns ───────────────────────────────────────────────────
app.post('/api/campaigns', requireAuth, async (req, res) => {
  try {
    const { board } = req.session.user;
    if (board) return res.status(403).json({ error: 'Sem permissão' });
    const { name, kpi, startDate, endDate, stores, scope } = req.body;
    if (!name?.trim() || !kpi || !startDate || !endDate || !Array.isArray(stores) || !stores.length)
      return res.status(400).json({ error: 'Campos obrigatórios: name, kpi, startDate, endDate, stores' });
    const premios = premiosDoBody(kpi, req.body.premios);
    const db = await readDB();
    if (!db.campaigns) db.campaigns = [];
    const campaign = {
      id: nextId(db), name: name.trim(), kpi, startDate, endDate, stores,
      scope: scope === 'rede' ? 'rede' : 'loja',
      ...(premios ? { premios } : {}),
      createdAt: new Date().toISOString(),
    };
    db.campaigns.push(campaign);
    await writeDB(db);
    res.json(campaign);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/campaigns/:id ────────────────────────────────────────────────
app.put('/api/campaigns/:id', requireAuth, async (req, res) => {
  try {
    const { board } = req.session.user;
    if (board) return res.status(403).json({ error: 'Sem permissão' });
    const id = parseInt(req.params.id);
    const { name, kpi, startDate, endDate, stores, scope } = req.body;
    if (!name?.trim() || !kpi || !startDate || !endDate || !Array.isArray(stores) || !stores.length)
      return res.status(400).json({ error: 'Campos obrigatórios ausentes' });
    const db  = await readDB();
    const idx = (db.campaigns || []).findIndex(c => c.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Campanha não encontrada' });
    const { premios: _antigos, ...resto } = db.campaigns[idx];
    const premios = premiosDoBody(kpi, req.body.premios);
    db.campaigns[idx] = {
      ...resto, name: name.trim(), kpi, startDate, endDate, stores,
      scope: scope === 'rede' ? 'rede' : 'loja',
      ...(premios ? { premios } : {}),
    };
    await writeDB(db);
    res.json(db.campaigns[idx]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/campaigns/:id ─────────────────────────────────────────────
app.delete('/api/campaigns/:id', requireAuth, async (req, res) => {
  try {
    const { board } = req.session.user;
    if (board) return res.status(403).json({ error: 'Sem permissão' });
    const id = parseInt(req.params.id);
    const db = await readDB();
    db.campaigns = (db.campaigns || []).filter(c => c.id !== id);
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/campaigns/:id/ranking-lojas ──────────────────────────────────
// Ranking de campanha cujo KPI é da loja (% desconto, CMV+taxa), calculado a
// partir do Microvix no período. Os dados vêm da Conferência, mas aqui o acesso
// é de qualquer usuário autenticado que participe da campanha — por isso a rota
// devolve só os números da campanha, nunca o dashboard inteiro.
// usaTaxa: só nesses o volume de cartão importa — num ranking de desconto puro
// avisar "sem dados de cartão" seria ruído.
const CAMPAIGN_KPIS_LOJA = {
  desconto_pct: { calc: l => l.percDesconto || 0,                            usaTaxa: false },
  cmv_taxa_pct: { calc: l => (l.cmvPerc || 0) + (l.taxaPercLiquido || 0),    usaTaxa: true  },
};
app.get('/api/campaigns/:id/ranking-lojas', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    const camp = (db.campaigns || []).find(c => c.id === id);
    if (!camp) return res.status(404).json({ error: 'Campanha não encontrada' });

    const kpiDef = CAMPAIGN_KPIS_LOJA[camp.kpi];
    if (!kpiDef) return res.status(400).json({ error: 'KPI da campanha não é por loja' });

    // Usuário de loja só vê campanha da qual participa
    const board = req.session.user.board;
    if (board && camp.scope !== 'rede' && !(camp.stores || []).includes(board)) {
      return res.status(403).json({ error: 'Sem permissão' });
    }

    const { porLoja } = await computeConferenciaDashboard(camp.startDate, camp.endDate);
    const participa = b => participaCampanha(camp, b);

    const ranking = porLoja
      .filter(l => !l.erro && participa(l.board) && l.vlrLiquido > 0)
      .map(l => ({
        board:      l.board,
        kpiValue:   kpiDef.calc(l),
        vlrLiquido: l.vlrLiquido,
        // só quando a taxa entra no KPI: sem cartão ela não somou e o valor fica otimista
        semCartao:  kpiDef.usaTaxa && (l.vlrCartao || 0) === 0,
      }));

    // Nestes KPIs menor é melhor
    ranking.sort((a, b) => a.kpiValue - b.kpiValue);
    res.json({ kpi: camp.kpi, menorMelhor: true, ranking });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/campaigns/:id/ranking-crm ────────────────────────────────────
// Ranking de campanha "% de envio do CRM": quantos % dos clientes da agenda
// (campanhas, aniversário e pós-venda) cada vendedor chamou no período — a
// mesma "agenda realizada" da Pauta. Vem do serviço do CRM, por isso é apurada
// aqui e não a partir de S.vsales. Quem não teve agenda no período fica de fora:
// 0 de 0 não é 0%.
app.get('/api/campaigns/:id/ranking-crm', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    const camp = (db.campaigns || []).find(c => c.id === id);
    if (!camp) return res.status(404).json({ error: 'Campanha não encontrada' });
    if (camp.kpi !== 'crm_envio_pct') return res.status(400).json({ error: 'KPI da campanha não é do CRM' });

    const board = req.session.user.board;
    if (board && camp.scope !== 'rede' && !(camp.stores || []).includes(board)) {
      return res.status(403).json({ error: 'Sem permissão' });
    }

    const microvix = Object.keys(JSON.parse(process.env.MICROVIX_LOJAS || '{}')).filter(b => b !== 'site');
    const lojas = microvix.filter(b => participaCampanha(camp, b));
    const hoje = todayBRT();
    if (!lojas.length || camp.startDate > hoje) return res.json({ kpi: camp.kpi, ranking: [] });

    const fimApur = camp.endDate < hoje ? camp.endDate : hoje;
    const d = await crmDashboard(lojas, camp.startDate, fimApur);
    const emps = Object.fromEntries((db.employees || []).map(e => [e.id, e]));
    // O CRM ainda guarda a carteira de quem saiu da loja (desligado, transferido
    // ou que deixou de ser vendedor): só entra quem é vendedor dessa loja no
    // período da campanha, pelo cadastro do gestão.
    const vendedorDaLoja = v => {
      const e = emps[v.empId];
      return e && !e.inativo && e.isVendedor !== false && naLojaNoPeriodo(e, v.board, camp.startDate, fimApur);
    };
    const ranking = (d.vendedores || [])
      .filter(v => v.empId != null && lojas.includes(v.board) && (v.publico || 0) > 0 && vendedorDaLoja(v))
      .map(v => ({
        empId:      v.empId,
        board:      v.board,
        nome:       emps[v.empId]?.apelido || emps[v.empId]?.name || v.nome,
        publico:    v.publico,
        contatados: v.contatados || 0,
        kpiValue:   (v.contatados || 0) / v.publico * 100,
      }))
      .sort((a, b) => b.kpiValue - a.kpiValue || b.publico - a.publico);
    res.json({ kpi: camp.kpi, ranking });
  } catch (e) { res.status(502).json({ error: 'CRM indisponível: ' + e.message }); }
});

// ── GET /api/nf-items ─────────────────────────────────────────────────────
app.get('/api/nf-items', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.nfItems || []);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/nf-items ────────────────────────────────────────────────────
app.post('/api/nf-items', requireAuth, async (req, res) => {
  try {
    const { text, board } = req.body;
    if (!text?.trim()) return res.status(400).json({ error: 'Texto obrigatório' });
    if (!board || !BOARDS.includes(board)) return res.status(400).json({ error: 'Loja inválida' });
    const db = await readDB();
    if (!db.nfItems) db.nfItems = [];
    const item = {
      id: nextId(db), text: text.trim(), board, checked: false,
      addedBy: req.session.user.label || req.session.user.username,
      addedAt: new Date().toISOString(),
      status: 'pendente',
    };
    db.nfItems.push(item);
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/nf-items/:id ───────────────────────────────────────────────
app.patch('/api/nf-items/:id', requireAuth, async (req, res) => {
  try {
    const id   = parseInt(req.params.id);
    const db   = await readDB();
    const item = (db.nfItems || []).find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Item não encontrado' });
    if ('checked' in req.body) {
      item.checked = !!req.body.checked;
      if (item.checked && !item.archived) {
        item.archived = true;
        item.archivedAt = new Date().toISOString();
        item.archivedBy = req.session.user.label || req.session.user.username;
      }
    }
    if ('text' in req.body && req.body.text?.trim()) item.text = req.body.text.trim();
    if ('status' in req.body && ['autorizado','não receber','pendente'].includes(req.body.status)) {
      if (req.session.user.board) return res.status(403).json({ error: 'Apenas admin pode alterar status' });
      item.status = req.body.status;
      item.statusBy = req.session.user.label || req.session.user.username;
      item.statusAt = new Date().toISOString();
    }
    if (req.body.archived === true && !item.archived) {
      const isAdmin = !req.session.user.board || req.session.user.board === 'escritorio';
      const currentUser = req.session.user.label || req.session.user.username;
      if (!isAdmin && item.addedBy !== currentUser)
        return res.status(403).json({ error: 'Apenas quem criou o item pode excluí-lo' });
      item.archived = true;
      item.archivedAt = new Date().toISOString();
      item.archivedBy = currentUser;
    }
    if (req.body.archived === false && item.archived) {
      const isAdmin = !req.session.user.board || req.session.user.board === 'escritorio';
      const currentUser = req.session.user.label || req.session.user.username;
      if (!isAdmin && item.addedBy !== currentUser)
        return res.status(403).json({ error: 'Apenas quem criou o item pode restaurá-lo' });
      item.archived   = false;
      item.archivedAt = null;
      item.archivedBy = null;
      item.checked    = false;
    }
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/nf-items/:id ──────────────────────────────────────────────
app.delete('/api/nf-items/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    db.nfItems = (db.nfItems || []).filter(x => x.id !== id);
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/meeting-items ───────────────────────────────────────────────
app.get('/api/meeting-items', requireAuth, async (req, res) => {
  try {
    const db      = await readDB();
    const { board } = req.session.user;
    const isAdminOrEscritorio = !board || board === 'escritorio';
    const items = (db.meetingItems || []).filter(x =>
      isAdminOrEscritorio || (x.board === board && x.visibility === 'loja')
    );
    res.json(items);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/meeting-items ──────────────────────────────────────────────
app.post('/api/meeting-items', requireAuth, async (req, res) => {
  try {
    const { text, board, year, month, visibility } = req.body;
    if (!text?.trim()) return res.status(400).json({ error: 'Texto obrigatório' });
    const { board: userBoard } = req.session.user;
    const isAdminOrEscritorio = !userBoard || userBoard === 'escritorio';
    const effectiveBoard = isAdminOrEscritorio ? board : userBoard;
    if (!effectiveBoard || !BOARDS.includes(effectiveBoard)) return res.status(400).json({ error: 'Loja inválida' });
    const db = await readDB();
    if (!db.meetingItems) db.meetingItems = [];
    const item = {
      id: nextId(db), text: text.trim(), board: effectiveBoard,
      year: parseInt(year) || new Date().getFullYear(),
      month: parseInt(month) || (new Date().getMonth() + 1),
      visibility: isAdminOrEscritorio ? (visibility === 'loja' ? 'loja' : 'admin') : 'loja',
      origin: isAdminOrEscritorio ? 'admin' : 'loja',
      checked: false,
      addedBy: req.session.user.label || req.session.user.username,
      addedAt: new Date().toISOString(),
    };
    db.meetingItems.push(item);
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/meeting-items/:id ─────────────────────────────────────────
app.patch('/api/meeting-items/:id', requireAuth, async (req, res) => {
  try {
    const id   = parseInt(req.params.id);
    const db   = await readDB();
    const item = (db.meetingItems || []).find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Item não encontrado' });
    const isAdmin = !req.session.user.board;
    if ('visibility' in req.body && isAdmin) item.visibility = req.body.visibility === 'loja' ? 'loja' : 'admin';
    if ('checked' in req.body) {
      item.checked = !!req.body.checked;
      if (item.checked && !item.archived) {
        item.archived = true;
        item.archivedAt = new Date().toISOString();
        item.archivedBy = req.session.user.label || req.session.user.username;
      }
    }
    if (req.body.archived === true && !item.archived) {
      item.archived = true;
      item.archivedAt = new Date().toISOString();
      item.archivedBy = req.session.user.label || req.session.user.username;
    }
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/meeting-items/:id ────────────────────────────────────────
app.delete('/api/meeting-items/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    db.meetingItems = (db.meetingItems || []).filter(x => x.id !== id);
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/pauta-visto ────────────────────────────────────────────────
// Marca que este usuário já olhou a pauta. Guarda a hora, e não um flag por
// item, porque a pergunta que o aviso do painel faz é "chegou coisa nova
// desde que eu olhei?" — item que a loja mandar depois desta marca acende o
// aviso outra vez sozinho, sem precisar reabrir nada.
app.post('/api/pauta-visto', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    if (!db.pautaVistos) db.pautaVistos = {};
    const at = new Date().toISOString();
    db.pautaVistos[req.session.user.username] = at;
    await writeDB(db);
    res.json({ at });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/pendencias ────────────────────────────────────────────────────
app.get('/api/pendencias', requireAuth, async (req, res) => {
  try {
    const { board } = req.session.user;
    const isAdminOrEscritorio = !board || board === 'escritorio';
    if (!isAdminOrEscritorio) return res.status(403).json({ error: 'Acesso restrito' });
    const db = await readDB();
    res.json(db.pendencias || []);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/pendencias ───────────────────────────────────────────────────
app.post('/api/pendencias', requireAuth, async (req, res) => {
  if (req.session.user.board && req.session.user.board !== 'escritorio')
    return res.status(403).json({ error: 'Acesso restrito' });
  try {
    const { text, assignedTo, recorrencia } = req.body;
    if (!text?.trim()) return res.status(400).json({ error: 'Texto obrigatório' });
    const rawAt = assignedTo;
    const assignedToArr = Array.isArray(rawAt) ? rawAt : (rawAt ? [rawAt] : ['leonardo','ingrid','escritorio']);
    const validRec = ['daily','weekly','quinzenal','monthly'];
    const db = await readDB();
    if (!db.pendencias) db.pendencias = [];
    const item = {
      id: nextId(db),
      text: text.trim(),
      assignedTo: assignedToArr,
      createdBy: req.session.user.username,
      createdByLabel: req.session.user.label,
      createdAt: new Date().toISOString(),
      resolved: false,
      resolvedAt: null,
      resolvedBy: null,
      recorrencia: validRec.includes(recorrencia) ? recorrencia : null,
    };
    db.pendencias.push(item);
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/pendencias/:id ──────────────────────────────────────────────
app.patch('/api/pendencias/:id', requireAuth, async (req, res) => {
  if (req.session.user.board && req.session.user.board !== 'escritorio')
    return res.status(403).json({ error: 'Acesso restrito' });
  try {
    const id   = parseInt(req.params.id);
    const db   = await readDB();
    const item = (db.pendencias || []).find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Pendência não encontrada' });
    let nextItem = null;
    if ('resolved' in req.body) {
      item.resolved = !!req.body.resolved;
      item.resolvedAt = item.resolved ? new Date().toISOString() : null;
      item.resolvedBy = item.resolved ? (req.session.user.label || req.session.user.username) : null;
      if (item.resolved && item.recorrencia) {
        nextItem = {
          id: nextId(db),
          text: item.text,
          assignedTo: [...item.assignedTo],
          createdBy: item.createdBy,
          createdByLabel: item.createdByLabel,
          createdAt: new Date().toISOString(),
          resolved: false,
          resolvedAt: null,
          resolvedBy: null,
          recorrencia: item.recorrencia,
        };
        db.pendencias.push(nextItem);
      }
    }
    if ('text' in req.body && req.body.text?.trim()) item.text = req.body.text.trim();
    if ('assignedTo' in req.body) {
      const raw = req.body.assignedTo;
      item.assignedTo = Array.isArray(raw) ? raw : [raw];
    }
    await writeDB(db);
    res.json(nextItem ? { ...item, _next: nextItem } : item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Pendência automática: estoque da empresa 6 (SITE) fora do zero ─────────
// A loja transfere para o SITE e o SITE fatura o pedido, então o saldo da
// empresa 6 tem que voltar a zero assim que a NF de baixa sai. Sobrou peça
// (positivo) ou faltou (negativo) → aparece no card "Estoque do SITE" do painel
// (e numa pílula da faixa de Pendências) para Leonardo e Ingrid. Cada checagem
// regrava db.estoqueSite; quando o estoque zera, o card some sozinho.
const PEND_AUTO_SITE = 'estoque-site';
async function checarEstoqueSite() {
  const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
  const cnpj  = (lojas.site || '').replace(/\D/g, '');
  if (!cnpj) return { skipped: 'board site não está em MICROVIX_LOJAS' };
  const { fetchEstoque, parseBrNum } = require('./services/microvix');
  const chave = process.env.MICROVIX_CHAVE_SITE || process.env.MICROVIX_CHAVE;
  const rows  = await fetchEstoque(cnpj, chave, new Date().toISOString().slice(0, 10));
  const catalog = _catalogCache || {};

  const porCod = {};
  for (const r of rows) {
    const cod = String(r.cod_produto || r.codproduto || '').replace(/\.0+$/, '').trim();
    if (!cod) continue;
    const barra = String(r.cod_barra || r.codbarra || '').replace(/\.0+$/, '').trim();
    porCod[cod] = porCod[cod] || { cod, barra, qtd: 0 };
    porCod[cod].qtd += parseBrNum(r.quantidade || '0');
  }
  const fora = Object.values(porCod).filter(x => Math.abs(x.qtd) > 0.0001)
    .map(x => {
      const p = catalog[x.cod] || catalog[x.barra] || {};
      const nome = [p.nome || p.nomeBase || '', p.desc_tam || ''].filter(Boolean).join(' ').trim();
      return { ...x, nome };
    })
    .sort((a, b) => a.qtd - b.qtd);

  const db = await readDB();
  // Antes isto ia para a lista de Pendências; agora tem card próprio
  // (db.estoqueSite). Limpa a pendência automática que tenha sobrado.
  db.pendencias = (db.pendencias || []).filter(x => x.auto !== PEND_AUTO_SITE);
  const agora  = new Date().toISOString();

  if (!fora.length) {
    db.estoqueSite = { checadoEm: agora, itens: [], contagem: { produtos: 0 } };
    await writeDB(db);
    return { itens: 0 };
  }

  const pos = fora.filter(x => x.qtd > 0), neg = fora.filter(x => x.qtd < 0);

  // Negativo = o SITE vendeu sem a transferência da loja ter entrado. Liga cada
  // peça negativa a uma venda do SITE do mesmo produto (a mais recente primeiro);
  // cada peça vendida só pode ser usada uma vez. Sem venda → verificar boleta.
  let vendas = null;
  if (neg.length) {
    try { vendas = await _vendasSitePorProduto(cnpj, chave, parseBrNum); }
    catch (e) { console.warn('[estoque-site] vendas:', e.message); }
  }
  const comVenda = [], semVenda = [];
  for (const x of neg) {
    const falta = Math.round(-x.qtd);
    const fila  = vendas ? (vendas[x.cod] || []) : [];
    const usadas = [];
    while (usadas.length < falta && fila.length) usadas.push(fila.shift());
    if (usadas.length) comVenda.push({ ...x, vendas: usadas });
    if (usadas.length < falta) semVenda.push({ ...x, qtd: -(falta - usadas.length) });
  }

  // Linhas do card "Estoque do SITE": tipo venda | boleta | sobra
  const limpa = x => ({ cod: x.cod, nome: x.nome, qtd: x.qtd });
  const itens = [
    ...comVenda.map(x => ({ ...limpa(x), qtd: -x.vendas.length, tipo: 'venda',
      vendas: x.vendas.map(v => ({ doc: v.doc, data: v.data, iso: v._o })) })),
    ...semVenda.map(x => ({ ...limpa(x), tipo: 'boleta' })),
    ...pos.map(x => ({ ...limpa(x), tipo: 'sobra' })),
  ];
  // "Feito" marcado na janela continua valendo enquanto a linha for a mesma
  // (mesmo produto, mesmo tipo, mesmas NFs); linha que sumiu leva a marca junto.
  const feitoAntes = {};
  for (const x of (db.estoqueSite?.itens || [])) if (x.feito) feitoAntes[x.chave] = x.feito;
  for (const x of itens) {
    x.chave = _chaveEstoqueSite(x);
    if (feitoAntes[x.chave]) x.feito = feitoAntes[x.chave];
  }
  const contagem = { produtos: fora.length, negativos: neg.length, positivos: pos.length,
    comVenda: comVenda.length, boleta: semVenda.length };
  db.estoqueSite = { checadoEm: agora, itens, contagem, vendasLidas: !neg.length || !!vendas };
  await writeDB(db);
  return { itens: fora.length, positivos: pos.length, negativos: neg.length,
    negativosComVenda: comVenda.length, verificarBoleta: semVenda.length };
}

// Vendas do SITE nos últimos 90 dias, por produto: { cod: [{doc, data}, ...] }
// com uma entrada por peça, da mais recente para a mais antiga. Mesmos filtros
// do faturamento: sem cancelado, sem reserva B2C (documento 0), sem série J/999.
// Devolução (DS) devolve a peça: tira a venda mais antiga daquele produto.
async function _vendasSitePorProduto(cnpj, chave, parseBrNum) {
  const { fetchMovimento } = require('./services/microvix');
  const iso = d => d.toISOString().slice(0, 10);
  const hoje = new Date(Date.now() - 3 * 3600_000);
  const ini  = new Date(hoje.getTime() - 90 * 86400_000);
  const rows = await fetchMovimento(cnpj, iso(ini), iso(hoje), chave);
  const dataBR = s => {
    const t = String(s || '').trim();
    const m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? `${m[3]}/${m[2]}` : t.slice(0, 5);
  };
  const ordem = s => { const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? m[0] : String(s || ''); };
  const vendas = {}, devol = {};
  for (const r of rows) {
    if (r.cancelado === 'S' || r.cancelado === '1') continue;
    const op = String(r.operacao || '').trim().toUpperCase();
    if (op !== 'S' && op !== 'DS') continue;
    const serie = String(r.serie || r.serie_documento || '').trim();
    if (serie === '999' || serie === 'J') continue;
    const doc = parseInt(r.documento || '0');
    if (!doc) continue;
    const cod = String(r.cod_produto || '').replace(/\.0+$/, '').trim();
    if (!cod) continue;
    const q = Math.round(Math.abs(parseBrNum(r.quantidade || '1'))) || 1;
    if (op === 'DS') { devol[cod] = (devol[cod] || 0) + q; continue; }
    const quando = r.data_documento || r.data_lancamento || '';
    for (let i = 0; i < q; i++)
      (vendas[cod] = vendas[cod] || []).push({ doc, data: dataBR(quando), _o: ordem(quando) });
  }
  for (const cod of Object.keys(vendas)) {
    vendas[cod].sort((a, b) => b._o.localeCompare(a._o) || b.doc - a.doc);
    for (let i = 0; i < (devol[cod] || 0) && vendas[cod].length; i++) vendas[cod].pop();
  }
  return vendas;
}

function _chaveEstoqueSite(x) {
  return `${x.tipo}|${x.cod}|${(x.vendas || []).map(v => v.doc).join(',')}|${x.qtd}`;
}

// POST /api/estoque-site/feito { chave, feito } — marca/desmarca uma linha da
// janela Estoque do SITE. Só quem recebe o aviso (Leonardo e Ingrid).
app.post('/api/estoque-site/feito', requireAuth, async (req, res) => {
  const u = req.session.user;
  if (!['leonardo', 'ingrid'].includes(u.username)) return res.status(403).json({ error: 'Acesso restrito' });
  try {
    const db = await readDB();
    const item = (db.estoqueSite?.itens || []).find(x => x.chave === req.body.chave);
    if (!item) return res.status(404).json({ error: 'Linha não está mais na lista — atualize a janela' });
    if (req.body.feito) item.feito = { por: u.label || u.username, em: new Date().toISOString() };
    else delete item.feito;
    await writeDB(db);
    res.json({ ok: true, item });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/pendencias/checar-estoque-site — roda a checagem na hora (admin)
app.post('/api/pendencias/checar-estoque-site', requireAdmin, async (req, res) => {
  try {
    const r = await checarEstoqueSite();
    res.json({ ...r, estoqueSite: (await readDB()).estoqueSite || null });
  }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/pendencias/:id ─────────────────────────────────────────────
app.delete('/api/pendencias/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    db.pendencias = (db.pendencias || []).filter(x => x.id !== id);
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/requisicoes ───────────────────────────────────────────────────
app.get('/api/requisicoes', requireAuth, async (req, res) => {
  try {
    const db      = await readDB();
    const { board } = req.session.user;
    const isAdminOrEscritorio = !board || board === 'escritorio';
    const items   = (db.requisicoes || []).filter(x =>
      isAdminOrEscritorio || x.board === board
    ).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json(items);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/requisicoes ──────────────────────────────────────────────────
app.post('/api/requisicoes', requireAuth, async (req, res) => {
  try {
    const board = req.session.user.board;
    if (!board) return res.status(400).json({ error: 'Apenas lojas podem criar requisições' });
    const { embalagens, materiais, observacao, contagemId } = req.body;
    const db = await readDB();
    if (!db.requisicoes) db.requisicoes = [];
    // Embalagem só entra por contagem. Sem isso ela ficaria invisível para o
    // pedido consolidado, que é montado a partir das contagens.
    if (Object.keys(embalagens || {}).length) {
      const c = (db.contagensEmbalagem || []).find(x => x.id === Number(contagemId) && x.board === board);
      if (!c) return res.status(400).json({ error: 'Requisição de embalagem exige uma contagem — use a aba Contagem Embalagens' });
    }
    // embalagens continua sendo { nome: peças } (formato antigo, usado no histórico).
    // embalagensModulos guarda o pedido em caixa fechada, quando veio de uma contagem.
    const itensLoja = new Map(embalagensDaLoja(db, board).map(i => [i.nome, i]));
    const embalagensModulos = {};
    for (const [nome, pecas] of Object.entries(embalagens || {})) {
      const it = itensLoja.get(nome);
      if (!it || it.modulo <= 1) continue;
      embalagensModulos[nome] = { modulos: Math.ceil(pecas / it.modulo), modulo: it.modulo, cod: it.cod };
    }
    const item = {
      id: nextId(db), board,
      embalagens: embalagens || {},
      embalagensModulos,
      contagemId: Number(contagemId) || null,
      materiais:  materiais  || [],
      observacao: (observacao || '').trim(),
      status:    'pendente',
      createdAt:  new Date().toISOString(),
      createdBy:  req.session.user.label || req.session.user.username,
      updatedAt:  null,
      updatedBy:  null,
    };
    db.requisicoes.push(item);
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/requisicoes/:id ────────────────────────────────────────────
app.patch('/api/requisicoes/:id', requireAdmin, async (req, res) => {
  try {
    const id   = parseInt(req.params.id);
    const db   = await readDB();
    const item = (db.requisicoes || []).find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Requisição não encontrada' });
    if (req.body.status) item.status = req.body.status;
    item.updatedAt = new Date().toISOString();
    item.updatedBy = req.session.user.label || req.session.user.username;
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Soma de tudo que já foi lançado como recebido nesta requisição, por item.
function totalRecebido(item) {
  const t = {};
  for (const rc of (item.recebimentos || []))
    for (const [nome, q] of Object.entries(rc.qtd || {}))
      t[nome] = (t[nome] || 0) + (Number(q) || 0);
  return t;
}

// Já chegou tudo o que foi pedido?
function requisicaoCompleta(item) {
  const total = totalRecebido(item);
  const pedido = Object.entries(item.embalagens || {});
  return pedido.length > 0 && pedido.every(([nome, ped]) => (total[nome] || 0) >= (Number(ped) || 0));
}

// ── POST /api/requisicoes/:id/recebimento ─────────────────────────────────
// A entrega de embalagem vem parcelada e nem sempre bate com o que foi pedido
// (o fornecedor tem 15% de tolerância). Marcar a requisição inteira como
// "recebido" jogaria a quantidade PEDIDA na medição de consumo, na data do
// clique. Aqui o admin lança o que chegou de verdade e quando chegou — é isso
// que medirConsumo() usa para fechar o ciclo.
app.post('/api/requisicoes/:id/recebimento', requireAdmin, async (req, res) => {
  try {
    const id   = parseInt(req.params.id);
    const db   = await readDB();
    const item = (db.requisicoes || []).find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Requisição não encontrada' });

    const data = String(req.body.data || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return res.status(400).json({ error: 'Data inválida' });
    if (data > todayBRT()) return res.status(400).json({ error: 'Data de recebimento não pode ser futura' });
    // Não trava quem lança atrasado — a entrega parcelada às vezes só é
    // registrada dias depois. Barra só o erro de digitação de ano.
    const limite = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
    if (data < limite) return res.status(400).json({ error: 'Recebimento com mais de 180 dias — confira a data' });

    // Só itens da própria requisição — o recebimento confere uma entrega, não
    // inventa item novo. Pode passar do pedido: a tolerância é de 15%.
    const qtd = {};
    for (const [nome, v] of Object.entries(req.body.qtd || {})) {
      if (!(nome in (item.embalagens || {}))) continue;
      const n = Math.round(Number(v) || 0);
      if (n > 0) qtd[nome] = n;
    }
    if (!Object.keys(qtd).length) return res.status(400).json({ error: 'Informe ao menos um item recebido' });

    if (!item.recebimentos) item.recebimentos = [];
    item.recebimentos.push({
      data, qtd,
      por: req.session.user.label || req.session.user.username,
      em:  new Date().toISOString(),
    });

    // Fecha sozinha quando tudo que foi pedido já chegou; faltando parcela, a
    // requisição continua aberta para receber o resto.
    const completa = requisicaoCompleta(item);
    if (completa) item.status = 'recebido';
    item.updatedAt = new Date().toISOString();
    item.updatedBy = req.session.user.label || req.session.user.username;
    await writeDB(db);

    // A medição de consumo roda no instante em que a loja lança a contagem. Se
    // já existe contagem nessa data ou depois, aquele ciclo fechou sem esta
    // entrada e não é refeito — o admin precisa saber, senão o consumo medido
    // fica errado em silêncio.
    const jaContado = (db.contagensEmbalagem || [])
      .some(c => c.board === item.board && (c.data || '') >= data);
    res.json({
      item, completa,
      aviso: jaContado
        ? 'Já existe contagem desta loja nessa data ou depois. O consumo daquele ciclo foi medido sem este recebimento e não será refeito — lance o recebimento antes da contagem.'
        : null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/requisicoes/:id/recebimento/:idx ──────────────────────────
// Lançamento manual erra; sem desfazer, o erro vira consumo medido errado.
app.delete('/api/requisicoes/:id/recebimento/:idx', requireAdmin, async (req, res) => {
  try {
    const id   = parseInt(req.params.id);
    const idx  = parseInt(req.params.idx);
    const db   = await readDB();
    const item = (db.requisicoes || []).find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Requisição não encontrada' });
    if (!Array.isArray(item.recebimentos) || !item.recebimentos[idx])
      return res.status(404).json({ error: 'Recebimento não encontrado' });
    item.recebimentos.splice(idx, 1);
    const completa = requisicaoCompleta(item);
    if (!completa && item.status === 'recebido') item.status = 'enviado';
    item.updatedAt = new Date().toISOString();
    item.updatedBy = req.session.user.label || req.session.user.username;
    await writeDB(db);
    res.json({ item, completa });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/requisicoes/:id ───────────────────────────────────────────
app.delete('/api/requisicoes/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    db.requisicoes = (db.requisicoes || []).filter(x => x.id !== id);
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/embalagens ───────────────────────────────────────────────────
// Loja: só o próprio catálogo + status. Admin/escritório: todas as lojas.
app.get('/api/embalagens', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    const { board } = req.session.user;
    const isAdminOrEscritorio = !board || board === 'escritorio';
    const boards = isAdminOrEscritorio
      ? EMBAL_STORE_BOARDS
      : EMBAL_STORE_BOARDS.filter(b => b === board);
    const itens = {}, status = {}, projecao = {};
    for (const b of boards) {
      itens[b]    = embalagensDaLoja(db, b);
      status[b]   = statusContagem(db, b);
      projecao[b] = projecaoAnual(db, b);
    }
    res.json({ itens, status, projecao, diasContagem: EMBAL_DIAS_CONTAGEM, horizonteMeses: embalHorizonteMeses(db), pisoMeses: embalPisoMeses(db) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/embalagens/config/:board ────────────────────────────────────
// Só o admin define mínimo e peças por módulo de cada item da loja.
app.post('/api/embalagens/config/:board', requireAdmin, async (req, res) => {
  try {
    const board = req.params.board;
    if (!EMBAL_STORE_BOARDS.includes(board))
      return res.status(400).json({ error: 'Loja inválida' });
    const db = await readDB();
    if (!db.embalagemConfig) db.embalagemConfig = {};
    const validKeys = new Set([...EMBALAGENS_BASE, ...(EMBALAGENS_EXTRA[board] || [])].map(i => i.key));
    const cfg = {};
    for (const [key, v] of Object.entries(req.body.config || {})) {
      if (!validKeys.has(key)) continue;
      cfg[key] = {
        // min = trava manual; 0 devolve o item para o cálculo automático
        min:    Math.max(0, Math.round(Number(v?.min)    || 0)),
        modulo: Math.max(1, Math.round(Number(v?.modulo) || 1)),
        porTicket: Math.max(0, Number(v?.porTicket) || 0),
      };
    }
    db.embalagemConfig[board] = cfg;
    // Sacolas por venda da loja: número > 0 trava, 0/vazio volta ao automático
    if (req.body.sacolasPorVenda !== undefined) {
      const v = Number(req.body.sacolasPorVenda);
      if (!db.embalagemSacolasPorVenda) db.embalagemSacolasPorVenda = {};
      if (Number.isFinite(v) && v > 0) {
        if (v < 0.1 || v > 5) return res.status(400).json({ error: 'Sacolas por venda deve ficar entre 0,1 e 5' });
        db.embalagemSacolasPorVenda[board] = v;
      } else {
        delete db.embalagemSacolasPorVenda[board];
      }
    }
    // Lead time é da rede, não da loja — chega junto para não exigir outra tela
    if (req.body.pisoMeses !== undefined) {
      const v = Number(req.body.pisoMeses);
      if (!Number.isFinite(v) || v <= 0 || v > 24)
        return res.status(400).json({ error: 'Piso deve ser de 1 a 24 meses' });
      db.embalagemParams = { ...(db.embalagemParams || {}), pisoMeses: v };
    }
    if (req.body.horizonteMeses !== undefined) {
      const v = Number(req.body.horizonteMeses);
      if (!Number.isFinite(v) || v <= 0 || v > 24)
        return res.status(400).json({ error: 'Cobertura deve ser de 1 a 24 meses' });
      db.embalagemParams = { ...(db.embalagemParams || {}), horizonteMeses: v };
    }
    await writeDB(db);
    res.json({ ok: true, itens: embalagensDaLoja(db, board), cobertura: coberturaLoja(db, board), projecao: projecaoAnual(db, board) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/embalagens/params ───────────────────────────────────────────
// Cobertura e piso são da rede, não da loja: têm endpoint próprio para não
// passar pelo config/:board, que substitui o cadastro inteiro da loja.
// Devolve o mesmo payload do GET /api/embalagens — a tela recarrega tudo.
app.post('/api/embalagens/params', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const params = { ...(db.embalagemParams || {}) };
    for (const [campo, rotulo] of [['horizonteMeses', 'Cobertura'], ['pisoMeses', 'Piso']]) {
      if (req.body[campo] === undefined) continue;
      const v = Number(req.body[campo]);
      if (!Number.isFinite(v) || v <= 0 || v > 24)
        return res.status(400).json({ error: `${rotulo} deve ser de 1 a 24 meses` });
      params[campo] = v;
    }
    db.embalagemParams = params;
    await writeDB(db);
    const itens = {}, status = {}, projecao = {};
    for (const b of EMBAL_STORE_BOARDS) {
      itens[b]    = embalagensDaLoja(db, b);
      status[b]   = statusContagem(db, b);
      projecao[b] = projecaoAnual(db, b);
    }
    res.json({ itens, status, projecao, diasContagem: EMBAL_DIAS_CONTAGEM, horizonteMeses: embalHorizonteMeses(db), pisoMeses: embalPisoMeses(db) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/embalagens/contagem-geral ───────────────────────────────────
// O escritório pede que todas as lojas contem hoje (ex: contagens erradas).
// { cancelar: true } desfaz o pedido. Devolve o status novo de cada loja.
app.post('/api/embalagens/contagem-geral', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();
    if (req.body?.cancelar) delete db.embalagemContagemGeral;
    else db.embalagemContagemGeral = {
      data: todayBRT(),
      em:   new Date().toISOString(),
      por:  req.session.user.label || req.session.user.username,
    };
    await writeDB(db);
    const status = {};
    for (const b of EMBAL_STORE_BOARDS) status[b] = statusContagem(db, b);
    res.json({ status });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/embalagens/medicao/:board/:key ────────────────────────────
// Descarta a medição das contagens de um item — ou do mix inteiro das
// sacolas, que é uma medição só. O fator volta ao cadastrado ou ao padrão, e
// a próxima contagem mede de novo, do zero.
app.delete('/api/embalagens/medicao/:board/:key', requireAdmin, async (req, res) => {
  try {
    const { board, key } = req.params;
    if (!EMBAL_STORE_BOARDS.includes(board))
      return res.status(400).json({ error: 'Loja inválida' });
    const db = await readDB();
    if (key === 'sacolas' || EMBAL_MIX_SACOLAS.includes(key)) {
      if (db.embalagemMixSacolas) delete db.embalagemMixSacolas[board];
    } else {
      if (db.embalagemMix?.[board])      delete db.embalagemMix[board][key];
      if (db.embalagemMedidoEm?.[board]) delete db.embalagemMedidoEm[board][key];
    }
    await writeDB(db);
    res.json({ ok: true, itens: embalagensDaLoja(db, board), projecao: projecaoAnual(db, board) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/embalagens/contagem ─────────────────────────────────────────
// A loja lança o que tem em peças; devolve a sugestão de pedido em módulos.
// Não cria requisição — a loja revisa a sugestão e envia pelo fluxo normal.
app.post('/api/embalagens/contagem', requireAuth, async (req, res) => {
  try {
    const board = req.session.user.board;
    if (!board || !EMBAL_STORE_BOARDS.includes(board))
      return res.status(400).json({ error: 'Apenas lojas podem lançar contagem' });
    const db = await readDB();
    if (!db.contagensEmbalagem) db.contagensEmbalagem = [];
    const itens = embalagensDaLoja(db, board);
    const contagem = {};
    for (const it of itens) {
      const v = req.body.contagem?.[it.key];
      contagem[it.key] = Math.max(0, Math.round(Number(v) || 0));
    }
    const hoje = todayBRT();
    // Estoque subiu sem entrega lançada: salva mesmo assim. Quem lança entrega
    // de sacola é o escritório, não a loja. O aumento fica anotado na contagem
    // e o consumo desses itens não é medido neste ciclo (medirConsumo pula
    // valor negativo).
    const anteriorDia = ultimaContagem(db, board, hoje);
    const aumentos = aumentosSemEntrega(db, board, contagem, anteriorDia, hoje);
    // Contar de novo no mesmo dia é corrigir a contagem, não fazer outra: a
    // anterior sai do histórico e a medição que ela gerou é desfeita, senão o
    // consumo seria suavizado duas vezes a partir do mesmo ciclo.
    const doDia = db.contagensEmbalagem.filter(c => c.board === board && c.data === hoje);
    if (doDia.length) {
      const snap = doDia[0].mixAntes;
      if (snap) {
        if (!db.embalagemMix)        db.embalagemMix = {};
        if (!db.embalagemMixSacolas) db.embalagemMixSacolas = {};
        if (!db.embalagemMedidoEm)   db.embalagemMedidoEm = {};
        db.embalagemMix[board]      = snap.itens    || {};
        db.embalagemMedidoEm[board] = snap.medidoEm || {};
        if (snap.sacolas) db.embalagemMixSacolas[board] = snap.sacolas;
        else delete db.embalagemMixSacolas[board];
      }
      db.contagensEmbalagem = db.contagensEmbalagem.filter(c => !(c.board === board && c.data === hoje));
    }
    const anterior = ultimaContagem(db, board, hoje);
    const clone = (v) => v == null ? null : JSON.parse(JSON.stringify(v));
    const item = {
      id: nextId(db), board,
      data:      hoje,
      contagem,
      createdAt: new Date().toISOString(),
      createdBy: req.session.user.label || req.session.user.username,
      // estoque que subiu sem entrega lançada (o escritório ainda não lançou)
      ...(aumentos.length ? { aumentoConfirmado: aumentos } : {}),
      // o que estava em uso antes desta contagem medir — para desfazer
      mixAntes: {
        itens:    clone((db.embalagemMix || {})[board]),
        sacolas:  clone((db.embalagemMixSacolas || {})[board]),
        medidoEm: clone((db.embalagemMedidoEm || {})[board]),
      },
    };
    db.contagensEmbalagem.push(item);
    // Fecha o ciclo: com duas contagens dá para medir o consumo real e parar
    // de depender do padrão do catálogo.
    gravarConsumoMedido(db, board, medirConsumo(db, board, item, anterior), hoje);
    await writeDB(db);
    res.json({
      contagem: item,
      status:   statusContagem(db, board),
      sugestao: itens.map(it => ({ ...it, contado: contagem[it.key], ...sugestaoEmbalagem(it, contagem[it.key]) })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Divide o pedido já fechado entre as lojas, em módulos inteiros. Não dá para
// entregar 97 peças de um item que vem em pacote de 100: a coluna da loja tem
// de ser múltiplo do módulo, e as colunas precisam somar EXATAMENTE o total
// comprado — senão o pedido não bate na hora de conferir a entrega.
//
// Método do maior resto: cada loja leva os módulos inteiros da sua necessidade
// e os que sobram vão para quem ficou com a maior fração. Como o total foi
// arredondado uma vez só, sobre a soma do grupo, pode não haver módulo para
// todo mundo receber a necessidade cheia — é o preço de não inflar o pedido
// arredondando loja a loja. Quem fica curto aparece na sugestão de
// remanejamento, logo abaixo no mesmo relatório.
function distribuirModulos(faltaPorLoja, modulo, totalModulos) {
  const boards = Object.keys(faltaPorLoja);
  const base = {}, restos = [];
  let usados = 0;
  for (const b of boards) {
    const falta   = Math.max(0, faltaPorLoja[b] || 0);
    const exato   = falta / modulo;
    const inteiro = Math.floor(exato);
    base[b] = inteiro;
    usados += inteiro;
    restos.push({ b, resto: exato - inteiro, falta });
  }
  restos.sort((x, y) => y.resto - x.resto || y.falta - x.falta);
  let sobrando = totalModulos - usados;
  for (const r of restos) {
    if (sobrando <= 0) break;
    if (r.falta <= 0) continue;  // loja que não precisa de nada não recebe caixa
    base[r.b]++; sobrando--;
  }
  // Rede de segurança: se ainda sobrar módulo, vai inteiro para a maior
  // necessidade. Pela conta do maior resto isso não acontece, mas o total não
  // pode ficar diferente da soma das colunas em nenhuma hipótese.
  if (sobrando > 0) {
    const maior = restos.slice().sort((x, y) => y.falta - x.falta)[0];
    if (maior) base[maior.b] += sobrando;
  }
  return Object.fromEntries(boards.map(b => [b, base[b] * modulo]));
}

// ── Quando acaba ────────────────────────────────────────────────────────────
// Consumo de UM dia de um item numa loja: ritmo de vendas (tickets/dia sem a
// sazonalidade) × peso do mês daquele dia × quanto do item sai por venda. É a
// mesma conta da cobertura, só que dia a dia, para achar a data em que o
// estoque zera. null = loja sem histórico para projetar.
function ritmoEmbalagem(db, board, ref) {
  const nv = nivelTickets(db, board, ref);
  if (!nv) return null;
  const { fator } = fatorConsumo(db, board, nv.pa);
  const idx = indiceSazonal(board);
  return (key, ds) => nv.nivel * idx[parseInt(ds.slice(5, 7), 10) - 1] * (fator[key] || 0);
}

const EMBAL_ACABA_MAX_DIAS = 400;
// Primeiro dia em que `qtd` não dá mais conta, gastando `porDia(ds)` a partir
// do dia seguinte a `desde`. Já sem estoque = `desde`. null = passa de ~1 ano.
function diaQueAcaba(qtd, desde, porDia) {
  if (!(qtd > 0)) return desde;
  let resta = qtd, ds = desde;
  for (let i = 0; i < EMBAL_ACABA_MAX_DIAS; i++) {
    ds = addDias(ds, 1);
    resta -= porDia(ds) || 0;
    if (resta < 0) return ds;
  }
  return null;
}

// Gasto previsto entre a contagem e hoje (dias depois da contagem, até hoje).
function gastoDesde(dataContagem, hoje, porDia) {
  let total = 0;
  for (let ds = addDias(dataContagem, 1); ds <= hoje; ds = addDias(ds, 1)) total += porDia(ds) || 0;
  return total;
}

// O que ainda falta o fornecedor entregar, por grupo de compra. Sem isso a
// sugestão compraria de novo o que já está vindo (01/12/2026: das Surfers
// faltavam 1.000 P, 2.000 M e 1.000 G do pedido de outubro e a tela pedia 7.050).
function aCaminhoDoGrupo(db, grupo) {
  const r = (db.embalagemACaminho || {})[grupo] || {};
  return { itens: r.itens || {}, em: r.em || null, por: r.por || null };
}

// Quando cada item acaba: no grupo (estoque das lojas somado, como se desse
// para remanejar) só com o que está nas lojas e somando o que está a caminho,
// e em cada loja só com o estoque dela. O estoque de hoje desconta o gasto
// previsto desde a contagem.
function quandoAcaba(db, g, linhas, ultimaPorLoja, caminho, hoje) {
  const ritmos = Object.fromEntries(g.boards.map(b => [b, ritmoEmbalagem(db, b, hoje)]));
  const out = {};
  for (const l of Object.values(linhas)) {
    const ativos = g.boards.filter(b => ritmos[b] && ultimaPorLoja[b] && l.porLoja[b]?.estoque != null);
    const porDiaGrupo = ds => ativos.reduce((s, b) => s + ritmos[b](l.key, ds), 0);
    if (!ativos.length || !(porDiaGrupo(hoje) > 0)) continue;   // item que não sai (ou sem histórico)
    const porLoja = {};
    let hojeGrupo = 0;
    for (const b of ativos) {
      const porDia = ds => ritmos[b](l.key, ds);
      const est = Math.max(0, l.porLoja[b].estoque - gastoDesde(ultimaPorLoja[b].data, hoje, porDia));
      hojeGrupo += est;
      porLoja[b] = { estoqueHoje: Math.round(est), acaba: diaQueAcaba(est, hoje, porDia), porDia: porDia(hoje) };
    }
    const vem = Math.max(0, Number(caminho.itens[l.key]) || 0);
    out[l.key] = {
      nome: l.nome, estoqueHoje: Math.round(hojeGrupo), aCaminho: vem,
      porDia: porDiaGrupo(hoje),
      acaba: diaQueAcaba(hojeGrupo, hoje, porDiaGrupo),
      acabaComCaminho: vem > 0 ? diaQueAcaba(hojeGrupo + vem, hoje, porDiaGrupo) : null,
      porLoja,
    };
  }
  return out;
}

// Monta o pedido consolidado a partir da última contagem de cada loja.
// Usada pela tela e pelo Excel — o arquivo nunca diverge do que está em tela.
function montarPedido(db) {
  const hoje = todayBRT();
  const ultimaPorLoja = {};
      for (const b of EMBAL_STORE_BOARDS) {
        const c = ultimaContagem(db, b);
        if (c) ultimaPorLoja[b] = c;
      }
      return EMBAL_GRUPOS.map(g => {
        const linhas = {};
        for (const board of g.boards) {
          const cont = ultimaPorLoja[board];
          const entregue = cont ? entreguesDesde(db, board, cont.data) : {};
          for (const it of embalagensDaLoja(db, board)) {
            const contado = cont?.contagem?.[it.key] ?? null;
            const ent     = entregue[it.key] || 0;
            // O que a loja tem HOJE: o que contou mais o que chegou depois.
            const estoque = contado != null ? contado + ent : null;
            const s = cont ? sugestaoEmbalagem(it, estoque) : { falta: 0, modulos: 0, pecas: 0 };
            if (!linhas[it.key]) linhas[it.key] = { key: it.key, nome: it.nome, cod: it.cod, modulo: it.modulo, porLoja: {}, pecas: 0 };
            linhas[it.key].porLoja[board] = { contado, entregue: ent, estoque, min: it.min, ...s };
            // Soma a falta CRUA, em peças. Somar a quantidade já arredondada de
            // cada loja arredondaria uma vez por loja e inflaria o pedido.
            linhas[it.key].pecas += s.falta;
          }
        }
        // Fecha o módulo UMA vez, sobre a necessidade somada do grupo.
        // pecas = necessidade crua · pedido = o que efetivamente será comprado.
        const caminho = aCaminhoDoGrupo(db, g.key);
        const acaba   = quandoAcaba(db, g, linhas, ultimaPorLoja, caminho, hoje);
        const todos = Object.values(linhas).map(l0 => {
          // O que está a caminho do fornecedor sai da necessidade do grupo
          // (o rateio entre lojas acompanha, proporcional à falta de cada uma)
          const aCaminho = Math.max(0, Number(caminho.itens[l0.key]) || 0);
          const l = { ...l0, pecasBruta: l0.pecas, aCaminho, pecas: Math.max(0, l0.pecas - aCaminho) };
          const modulos = l.modulo > 1 ? Math.ceil(l.pecas / l.modulo) : l.pecas;
          const pedido  = l.modulo > 1 ? modulos * l.modulo : l.pecas;
          const mod     = l.modulo > 1 ? l.modulo : 1;
          const escala  = l.pecasBruta > 0 ? l.pecas / l.pecasBruta : 0;
          const falta   = Object.fromEntries(g.boards.map(b => [b, (l.porLoja[b]?.falta || 0) * escala]));
          return { ...l, modulos, pedido, sobra: pedido - l.pecas,
                   entrega: distribuirModulos(falta, mod, pedido / mod) };
        });
  
        // Antes de comprar, olhar o que já está na rede: loja com sobra acima do
        // próprio alvo pode abastecer a que está faltando. Não guardamos estoque
        // no escritório, então a transferência é sempre de loja para loja.
        const transferencias = [];
        for (const l of todos) {
          const sobra = [], falta = [];
          for (const b of g.boards) {
            const p = l.porLoja[b];
            if (!p || p.estoque == null) continue;
            const dif = p.estoque - p.alvo;
            if (dif > 0) sobra.push({ board: b, qtd: dif });
            else if (p.falta > 0) falta.push({ board: b, qtd: p.falta });
          }
          sobra.sort((a, b) => b.qtd - a.qtd);
          falta.sort((a, b) => b.qtd - a.qtd);
          let i = 0, j = 0;
          while (i < sobra.length && j < falta.length) {
            const qtd = Math.min(sobra[i].qtd, falta[j].qtd);
            if (qtd > 0) {
              transferencias.push({ key: l.key, nome: l.nome, de: sobra[i].board, para: falta[j].board, qtd });
              sobra[i].qtd -= qtd; falta[j].qtd -= qtd;
            }
            if (sobra[i].qtd <= 0) i++;
            if (falta[j].qtd <= 0) j++;
          }
        }
  
        // Entregas já lançadas, agrupadas pelo lote em que foram registradas —
        // um lote é uma chegada só, rateada entre as lojas do grupo.
        const lotes = {};
        for (const e of (db.entregasEmbalagem || [])) {
          if (!g.boards.includes(e.board)) continue;
          const k = e.lote || `av-${e.id}`;
          if (!lotes[k]) lotes[k] = { lote: k, data: e.data, obs: e.obs || '', por: e.createdBy || '', origem: e.origem || 'admin', porLoja: {} };
          if (e.data < lotes[k].data) lotes[k].data = e.data;
          lotes[k].porLoja[e.board] = e.itens || {};
        }
        const entregas = Object.values(lotes)
          .sort((a, b) => b.data.localeCompare(a.data))
          .slice(0, 12);

        return {
          key: g.key, label: g.label, boards: g.boards,
          // A tabela é a lista de compras, então item em dia sai da frente. Mas
          // o que acabou de ser entregue FICA, mesmo zerando a falta: quem
          // lançou a entrega precisa ver o efeito dela, e some sozinho na
          // próxima contagem — quando `entregue` volta a zero porque a contagem
          // nova já inclui a mercadoria.
          itens: todos.filter(l => l.pecas > 0 || g.boards.some(b => l.porLoja[b]?.entregue > 0)),
          // `itens` é a lista de compras — só o que falta. `todos` é o catálogo
          // cheio com o estoque de cada loja: alimenta o painel de estoque e o
          // formulário de entrega, que pode trazer item sem falta nenhuma.
          todos,
          entregas,
          aCaminho: caminho,
          acaba,
          hoje,
          // O "mínimo do centro" é só a soma do que as lojas precisam ter.
          centro: Object.fromEntries(Object.values(linhas).map(l => [l.key, {
            nome: l.nome,
            piso:  g.boards.reduce((s, b) => s + (l.porLoja[b]?.min  || 0), 0),
            alvo:  g.boards.reduce((s, b) => s + (l.porLoja[b]?.alvo || 0), 0),
          }])),
          transferencias,
          semContagem: g.boards.filter(b => !ultimaPorLoja[b]),
          contagens: Object.fromEntries(g.boards.map(b => [b, ultimaPorLoja[b]?.data || null])),
        };
      });
}

// ── POST /api/embalagens/entrega ──────────────────────────────────────────
// A entrega das Surfers não nasce de requisição: é o pedido anual chegando
// parcelado na sala 505 e sendo rateado entre as lojas. Lançar aqui é o que
// fecha a conta de medirConsumo() — sem isso a contagem seguinte dá consumo
// negativo e o ciclo é descartado.
app.post('/api/embalagens/entrega', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();

    const data = String(req.body.data || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return res.status(400).json({ error: 'Data inválida' });
    if (data > todayBRT()) return res.status(400).json({ error: 'Data de entrega não pode ser futura' });
    const limite = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
    if (data < limite) return res.status(400).json({ error: 'Entrega com mais de 180 dias — confira a data' });

    // Um lote = uma chegada. Guarda um registro por loja para a medição de
    // consumo ser por loja, mas dá para desfazer a chegada inteira de uma vez.
    const lote = `L${Date.now()}`;
    const criados = [];
    if (!db.entregasEmbalagem) db.entregasEmbalagem = [];
    for (const [board, itens] of Object.entries(req.body.porLoja || {})) {
      if (!EMBAL_STORE_BOARDS.includes(board)) continue;
      const validas = new Set(embalagensDaLoja(db, board, data).map(i => i.key));
      const limpo = {};
      for (const [k, v] of Object.entries(itens || {})) {
        if (!validas.has(k)) continue;
        const n = Math.round(Number(v) || 0);
        if (n > 0) limpo[k] = n;
      }
      if (!Object.keys(limpo).length) continue;
      const item = {
        id: nextId(db), lote, board, data, itens: limpo,
        obs: String(req.body.obs || '').trim().slice(0, 300),
        createdAt: new Date().toISOString(),
        createdBy: req.session.user.label || req.session.user.username,
      };
      const baixou = baixarACaminho(db, board, limpo);
      if (baixou) item.baixouCaminho = baixou;
      db.entregasEmbalagem.push(item);
      criados.push(item);
    }
    if (!criados.length) return res.status(400).json({ error: 'Informe o que chegou em ao menos uma loja' });
    await writeDB(db);

    // A medição roda no instante da contagem e não é refeita: se a loja já
    // contou nessa data ou depois, aquele ciclo fechou sem esta entrega.
    const tarde = criados
      .filter(c => (db.contagensEmbalagem || []).some(x => x.board === c.board && (x.data || '') >= data))
      .map(c => c.board);
    // A loja pode ter lançado a mesma chegada na hora de contar: aí ela
    // entraria duas vezes e o consumo medido sairia inflado.
    const dias = (a, b) => Math.abs(new Date(`${a}T12:00:00`) - new Date(`${b}T12:00:00`)) / 86400000;
    const dupl = criados
      .filter(c => db.entregasEmbalagem.some(x => x.origem === 'loja' && x.board === c.board && dias(x.data, data) <= 15))
      .map(c => c.board);
    const avisos = [];
    if (tarde.length) avisos.push(`Estas lojas já contaram nessa data ou depois: ${tarde.join(', ')}. O consumo daquele ciclo foi medido sem esta entrega e não será refeito — lance a entrega antes da contagem.`);
    if (dupl.length) avisos.push(`Estas lojas já lançaram uma entrega própria perto dessa data: ${dupl.join(', ')}. Confira em "Entregas lançadas" se não é a mesma chegada — se for, desfaça uma das duas.`);
    res.json({ lote, criados, grupos: montarPedido(db), aviso: avisos.join('\n\n') || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Entrega lançada baixa o que estava a caminho no grupo da loja. Guarda no
// registro quanto baixou, para o desfazer devolver exatamente isso.
function baixarACaminho(db, board, itens) {
  const g = EMBAL_GRUPOS.find(x => x.boards.includes(board));
  const reg = g && db.embalagemACaminho?.[g.key];
  if (!reg || !reg.itens) return null;
  const baixou = {};
  for (const [k, n] of Object.entries(itens || {})) {
    const tem = Math.max(0, Number(reg.itens[k]) || 0);
    const b = Math.min(tem, n);
    if (b > 0) { reg.itens[k] = tem - b; baixou[k] = b; }
  }
  return Object.keys(baixou).length ? baixou : null;
}
function devolverACaminho(db, entrega) {
  if (!entrega.baixouCaminho) return;
  const g = EMBAL_GRUPOS.find(x => x.boards.includes(entrega.board));
  if (!g) return;
  if (!db.embalagemACaminho) db.embalagemACaminho = {};
  const reg = db.embalagemACaminho[g.key] || (db.embalagemACaminho[g.key] = { itens: {} });
  if (!reg.itens) reg.itens = {};
  for (const [k, n] of Object.entries(entrega.baixouCaminho)) reg.itens[k] = (Number(reg.itens[k]) || 0) + n;
}

// ── PUT /api/embalagens/a-caminho ─────────────────────────────────────────
// O que ainda falta o fornecedor entregar de um pedido já feito, por grupo.
// Desconta da sugestão de compra e entra na data de "quando acaba".
app.put('/api/embalagens/a-caminho', requireAdmin, async (req, res) => {
  try {
    const grupo = String(req.body.grupo || '');
    const g = EMBAL_GRUPOS.find(x => x.key === grupo);
    if (!g) return res.status(400).json({ error: 'Grupo inválido' });
    const db = await readDB();
    const validas = new Set(g.boards.flatMap(b => embalagensDaLoja(db, b).map(i => i.key)));
    const itens = {};
    for (const [k, v] of Object.entries(req.body.itens || {})) {
      if (!validas.has(k)) continue;
      const n = Math.round(Number(v) || 0);
      if (n < 0 || n > 1e6) return res.status(400).json({ error: 'Quantidade inválida' });
      if (n > 0) itens[k] = n;
    }
    if (!db.embalagemACaminho) db.embalagemACaminho = {};
    db.embalagemACaminho[grupo] = { itens, em: new Date().toISOString(), por: req.session.user.label || req.session.user.username };
    await writeDB(db);
    res.json({ ok: true, grupos: montarPedido(db) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/embalagens/entrega/loja ─────────────────────────────────────
// A própria loja lança o que recebeu, na hora da contagem, quando o estoque
// subiu e não há entrega lançada. Mesmo registro da entrega do admin (um lote
// com uma loja só), marcado como origem 'loja' para o admin não lançar de novo.
app.post('/api/embalagens/entrega/loja', requireAuth, async (req, res) => {
  try {
    const board = req.session.user.board;
    if (!board || !EMBAL_STORE_BOARDS.includes(board))
      return res.status(400).json({ error: 'Apenas lojas podem lançar entrega por aqui' });
    const db = await readDB();
    const hoje = todayBRT();
    const data = String(req.body.data || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return res.status(400).json({ error: 'Data inválida' });
    if (data > hoje) return res.status(400).json({ error: 'Data de entrega não pode ser futura' });
    // Entrega de antes da última contagem já está naquela contagem.
    const anterior = ultimaContagem(db, board, hoje);
    if (anterior && data <= anterior.data)
      return res.status(400).json({ error: `A última contagem foi em ${anterior.data.split('-').reverse().join('/')} — o que chegou até essa data já está nela` });

    const validas = new Set(embalagensDaLoja(db, board, data).map(i => i.key));
    const itens = {};
    for (const [k, v] of Object.entries(req.body.itens || {})) {
      if (!validas.has(k)) continue;
      const n = Math.round(Number(v) || 0);
      if (n > 0) itens[k] = n;
    }
    if (!Object.keys(itens).length) return res.status(400).json({ error: 'Informe o que chegou' });

    if (!db.entregasEmbalagem) db.entregasEmbalagem = [];
    const item = {
      id: nextId(db), lote: `L${Date.now()}`, board, data, itens, origem: 'loja',
      obs: String(req.body.obs || '').trim().slice(0, 300),
      createdAt: new Date().toISOString(),
      createdBy: req.session.user.label || req.session.user.username,
    };
    const baixou = baixarACaminho(db, board, itens);
    if (baixou) item.baixouCaminho = baixou;
    db.entregasEmbalagem.push(item);
    await writeDB(db);
    res.json({ entrega: item });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/embalagens/entrega/:lote ──────────────────────────────────
// Desfaz a chegada inteira: o lançamento é manual e o erro de digitação vira
// consumo medido errado.
app.delete('/api/embalagens/entrega/:lote', requireAdmin, async (req, res) => {
  try {
    const lote = String(req.params.lote);
    const db = await readDB();
    const antes = (db.entregasEmbalagem || []).length;
    for (const e of (db.entregasEmbalagem || [])) if ((e.lote || `av-${e.id}`) === lote) devolverACaminho(db, e);
    db.entregasEmbalagem = (db.entregasEmbalagem || []).filter(e => (e.lote || `av-${e.id}`) !== lote);
    if (db.entregasEmbalagem.length === antes) return res.status(404).json({ error: 'Entrega não encontrada' });
    await writeDB(db);
    res.json({ ok: true, grupos: montarPedido(db) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/embalagens/pedido ────────────────────────────────────────────
// Pedido consolidado por grupo de compra. Só admin — é quem fecha com o fornecedor.
app.get('/api/embalagens/pedido', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();
    res.json({ grupos: montarPedido(db) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/embalagens/pedido/export ─────────────────────────────────────
// Excel do pedido: uma aba por grupo de compra. A parte de cima é o que vai
// para o fornecedor (código, item, módulos); as colunas de loja à direita são
// a distribuição interna quando a mercadoria chegar.
app.get('/api/embalagens/pedido/export', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();
    // A tela mantém à vista o item que acabou de ser entregue mesmo com falta
    // zero; o arquivo do fornecedor, não — linha de 0 módulo não se pede.
    const grupos = montarPedido(db)
      .map(g => ({ ...g, itens: g.itens.filter(i => i.pecas > 0) }))
      .filter(g => g.itens.length);
    if (!grupos.length) return res.status(400).json({ error: 'Nenhum item a pedir — faça as contagens primeiro.' });

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Gestão Lojas';
    wb.created = new Date();
    const hoje = new Date().toLocaleDateString('pt-BR');

    const C_TITULO   = 'FF111827';
    const C_HEADER   = 'FF1F2937';
    const C_BRANCO   = 'FFFFFFFF';
    const C_ZEBRA    = 'FFF3F4F6';
    const C_BORDA    = 'FFD1D5DB';
    const C_PEDIR    = 'FF1D4ED8';
    const C_ALERTA   = 'FFB45309';
    const C_SOBRA_BG = 'FFFEF3C7';

    for (const g of grupos) {
      const lojas = g.boards;
      const defs = [
        { header: 'Cód. Forn.', width: 12 },
        { header: 'Item',       width: 34 },
        { header: 'Pç/Módulo',  width: 11 },
        { header: 'Módulos',    width:  9 },
        { header: 'Total pç',   width: 10 },
        ...lojas.map(b => ({ header: (BOARDS_LABEL[b] || b).toUpperCase(), width: 12 })),
        { header: 'Sobra',      width:  9 },
      ];
      const nCols = defs.length;

      const ws = wb.addWorksheet(g.label.slice(0, 31), {
        pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
                     margins: { left: .4, right: .4, top: .5, bottom: .5, header: .2, footer: .2 } },
        headerFooter: { oddHeader: `&L&BPEDIDO DE EMBALAGEM — ${g.label.toUpperCase()}&R&BData: ${hoje}` },
      });
      ws.columns = defs.map(d => ({ width: d.width }));

      // Linha 1 — título
      const t = ws.getRow(1);
      t.getCell(1).value = `PEDIDO DE EMBALAGEM — ${g.label.toUpperCase()}   |   Data: ${hoje}`;
      t.getCell(1).font = { bold: true, size: 13, color: { argb: C_BRANCO } };
      t.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C_TITULO } };
      t.getCell(1).alignment = { vertical: 'middle' };
      t.height = 24;
      ws.mergeCells(1, 1, 1, nCols);

      // Linha 2 — procedência dos números
      const datas = lojas.map(b => `${BOARDS_LABEL[b] || b} ${g.contagens[b] ? g.contagens[b].split('-').reverse().join('/') : 'sem contagem'}`).join('  ·  ');
      const s2 = ws.getRow(2);
      s2.getCell(1).value = `Baseado na última contagem de cada loja: ${datas}`;
      s2.getCell(1).font = { size: 9, italic: true, color: { argb: 'FF6B7280' } };
      s2.height = 15;
      ws.mergeCells(2, 1, 2, nCols);

      let linha = 3;
      if (g.semContagem.length) {
        const av = ws.getRow(linha);
        av.getCell(1).value = `ATENÇÃO: ${g.semContagem.map(b => BOARDS_LABEL[b] || b).join(', ')} ainda não contou — o pedido pode estar subdimensionado.`;
        av.getCell(1).font = { bold: true, size: 9, color: { argb: C_ALERTA } };
        av.getCell(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: C_SOBRA_BG } };
        av.height = 15;
        ws.mergeCells(linha, 1, linha, nCols);
        linha++;
      }
      linha++; // respiro

      // Cabeçalho
      const hdrNum = linha;
      const hdr = ws.getRow(hdrNum);
      defs.forEach((d, i) => {
        const c = hdr.getCell(i + 1);
        c.value = d.header;
        c.font  = { bold: true, size: 10, color: { argb: C_BRANCO } };
        c.fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: C_HEADER } };
        c.alignment = { vertical: 'middle', horizontal: i === 1 ? 'left' : 'center', wrapText: true };
        c.border = { bottom: { style: 'medium', color: { argb: C_BORDA } } };
      });
      hdr.height = 20;
      ws.views = [{ state: 'frozen', ySplit: hdrNum }];

      // Itens
      const somaLoja = Object.fromEntries(lojas.map(b => [b, 0]));
      let totModulos = 0, totPecas = 0, totSobra = 0;

      g.itens.forEach((it, idx) => {
        const r = ws.getRow(hdrNum + 1 + idx);
        // A coluna da loja é o que ENTREGAR nela, em caixa fechada — por isso
        // as colunas somam o Total pç. A necessidade crua de cada uma fica no
        // comentário da célula, para conferir de onde saiu o número.
        const qtdLoja = lojas.map(b => it.entrega?.[b] ?? (it.porLoja[b]?.falta || 0));
        const necessidade = it.pecas;      // soma crua das lojas
        const pedido = it.pedido;          // já fechado em caixa fechada
        const sobra  = it.sobra;
        qtdLoja.forEach((q, i) => { somaLoja[lojas[i]] += q; });
        totModulos += it.modulos; totPecas += pedido; totSobra += sobra;

        const vals = [
          it.cod || '—', it.nome, it.modulo > 1 ? it.modulo : '—',
          it.modulo > 1 ? it.modulos : '—', pedido, ...qtdLoja, sobra || '',
        ];
        vals.forEach((v, i) => {
          const c = r.getCell(i + 1);
          c.value = v;
          c.font  = { size: 9 };
          c.fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: idx % 2 ? C_ZEBRA : C_BRANCO } };
          c.alignment = { vertical: 'middle', horizontal: i === 1 ? 'left' : 'center' };
          c.border = {
            top:    { style: 'thin', color: { argb: C_BORDA } },
            bottom: { style: 'thin', color: { argb: C_BORDA } },
            left:   { style: 'thin', color: { argb: C_BORDA } },
            right:  { style: 'thin', color: { argb: C_BORDA } },
          };
          if (i === 3 || i === 4) c.font = { bold: true, size: 9, color: { argb: C_PEDIR } };
          if (i >= 5 && i < 5 + lojas.length) {
            if (v > 0) c.font = { bold: true, size: 9 };
            const bl  = lojas[i - 5];
            const cru = it.porLoja[bl]?.falta || 0;
            c.note = `${BOARDS_LABEL[bl] || bl} · necessidade ${cru} pç · entregar ${v} pç`;
          }
          if (i === vals.length - 1 && v) c.font = { size: 9, color: { argb: C_ALERTA } };
        });
        r.height = 15;
      });

      // Total
      const totR = ws.getRow(hdrNum + 1 + g.itens.length);
      const totVals = ['', 'TOTAL', '', totModulos, totPecas,
                       ...lojas.map(b => somaLoja[b]), totSobra || ''];
      totVals.forEach((v, i) => {
        const c = totR.getCell(i + 1);
        c.value = v;
        c.font  = { bold: true, size: 10, color: { argb: C_BRANCO } };
        c.fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: C_HEADER } };
        c.alignment = { vertical: 'middle', horizontal: i === 1 ? 'left' : 'center' };
        c.border = { top: { style: 'medium', color: { argb: 'FF000000' } } };
      });
      totR.height = 18;

      // Rodapé explicando a sobra e o remanejamento
      let pe = hdrNum + g.itens.length + 3;
      const nota = ws.getRow(pe);
      nota.getCell(1).value = 'As colunas de loja são o que entregar em cada uma, já em caixa fechada — elas somam exatamente o Total pç. "Sobra" é o quanto o pedido inteiro passa da necessidade do grupo por causa desse fechamento. Passe o mouse na célula da loja para ver a necessidade crua dela.';
      nota.getCell(1).font = { size: 9, italic: true, color: { argb: 'FF6B7280' } };
      ws.mergeCells(pe, 1, pe, nCols);
      pe++;

      if (g.transferencias.length) {
        pe++;
        const th = ws.getRow(pe);
        th.getCell(1).value = 'ANTES DE COMPRAR — dá para remanejar entre lojas:';
        th.getCell(1).font = { bold: true, size: 10, color: { argb: C_PEDIR } };
        ws.mergeCells(pe, 1, pe, nCols);
        pe++;
        for (const tr of g.transferencias) {
          const r = ws.getRow(pe);
          r.getCell(1).value = `${tr.qtd} pç`;
          r.getCell(2).value = `${tr.nome}:  ${BOARDS_LABEL[tr.de] || tr.de}  →  ${BOARDS_LABEL[tr.para] || tr.para}`;
          r.getCell(1).font = { bold: true, size: 9 };
          r.getCell(2).font = { size: 9 };
          r.getCell(1).alignment = { horizontal: 'center' };
          pe++;
        }
      }
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="pedido-embalagem-${hoje.replace(/\//g, '-')}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error('[export/embalagens]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/embalagens/contagens ─────────────────────────────────────────
app.get('/api/embalagens/contagens', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    const { board } = req.session.user;
    const isAdminOrEscritorio = !board || board === 'escritorio';
    const items = (db.contagensEmbalagem || [])
      .filter(x => isAdminOrEscritorio || x.board === board)
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
      .slice(0, 200);
    res.json(items);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/retiradas ────────────────────────────────────────────────────
app.get('/api/retiradas', requireAuth, async (req, res) => {
  try {
    const db  = await readDB();
    const { board } = req.session.user;
    const isAdm = !board || board === 'escritorio';
    const items = (db.retiradas || [])
      .filter(x => isAdm || x.board === board)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json(items);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/retiradas ───────────────────────────────────────────────────
app.post('/api/retiradas', requireAuth, async (req, res) => {
  try {
    const board = req.session.user.board;
    if (!board) return res.status(400).json({ error: 'Apenas lojas podem criar solicitações' });
    const { colaborador, grupo, marca, referencia, cor, tamanho, quantidade, precoCheio, observacao } = req.body;
    if (!colaborador || !colaborador.trim()) return res.status(400).json({ error: 'Colaborador obrigatório' });
    const pc = parseFloat(precoCheio);
    if (!pc || pc <= 0) return res.status(400).json({ error: 'Preço cheio inválido' });
    const qt  = parseInt(quantidade, 10) || 1;
    const valorComDesconto = parseFloat((pc * 0.70 * qt).toFixed(2));
    const db = await readDB();
    if (!db.retiradas) db.retiradas = [];
    const item = {
      id:          nextId(db),
      board,
      colaborador: colaborador.trim(),
      grupo:       (grupo || '').trim(),
      marca:       (marca || '').trim(),
      referencia:  (referencia || '').trim(),
      cor:         (cor || '').trim(),
      tamanho:     (tamanho || '').trim(),
      quantidade:  qt,
      precoCheio:  pc,
      valor:       valorComDesconto,
      observacao:  (observacao || '').trim(),
      status:      'pendente',
      createdAt:   new Date().toISOString(),
      createdBy:   req.session.user.label || req.session.user.username,
      updatedAt:   null,
      updatedBy:   null,
    };
    db.retiradas.push(item);
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/retiradas/:id/status ──────────────────────────────────────
app.patch('/api/retiradas/:id/status', requireAdmin, async (req, res) => {
  try {
    const id   = parseInt(req.params.id);
    const db   = await readDB();
    const item = (db.retiradas || []).find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Solicitação não encontrada' });
    const VALID = ['aprovada','recusada','retirada'];
    if (!VALID.includes(req.body.status)) return res.status(400).json({ error: 'Status inválido' });
    item.status    = req.body.status;
    item.updatedAt = new Date().toISOString();
    item.updatedBy = req.session.user.label || req.session.user.username;
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Adiantamentos × folha ─────────────────────────────────────────────────
// Solicitações antigas foram gravadas só com o nome do colaborador. Para não
// perder o vínculo, compara nome normalizado contra apelido e nome completo.
function _adiNorm(s) {
  return String(s || '').trim().toUpperCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');
}
function _adiNomeIgual(emp, nome) {
  const n = _adiNorm(nome);
  return !!n && (_adiNorm(emp.apelido) === n || _adiNorm(emp.name) === n);
}

// Adiantamentos de um mês agrupados por colaborador.
// Entram os aprovados e os já pagos, pela data da solicitação (mês cheio).
function adiantamentosDoMes(db, year, month) {
  const mk       = `${year}-${String(month).padStart(2, '0')}`;
  const CONTAM   = ['aprovado', 'pago'];
  const porEmp   = {};
  const semVinculo = [];
  for (const a of (db.adiantamentos || [])) {
    if (!CONTAM.includes(a.status)) continue;
    if (!String(a.createdAt || '').startsWith(mk)) continue;
    const emp = a.empId
      ? (db.employees || []).find(e => e.id === a.empId)
      : (db.employees || []).find(e => passouPelaLoja(e, a.board) && _adiNomeIgual(e, a.colaborador));
    if (!emp) { semVinculo.push({ id: a.id, board: a.board, colaborador: a.colaborador, valor: a.valor }); continue; }
    if (!porEmp[emp.id]) porEmp[emp.id] = { total: 0, itens: [] };
    porEmp[emp.id].total = Math.round((porEmp[emp.id].total + (a.valor || 0)) * 100) / 100;
    porEmp[emp.id].itens.push({
      id: a.id, valor: a.valor, status: a.status,
      data: String(a.createdAt).slice(0, 10), observacao: a.observacao || '',
    });
  }
  return { porEmp, semVinculo };
}

// Atestado/férias de um colaborador: pelo id; o registro antigo, sem id, pelo nome.
const _ausDoEmp = (a, emp, mesmoNome) => a.empId ? a.empId === emp.id : mesmoNome();

// Premiação semanal: atestado não tira o prêmio; férias e falta sem justificativa
// tiram (Leonardo, 06/11/2026). O calendário só tem atestado e férias, e a loja
// lança falta como atestado com "falta" na observação (Luciana da Lez, 10/10):
// esse registro continua valendo como falta.
const _ausenciaTiraPremio = a => a.tipo === 'ferias' ||
  (a.tipo === 'atestado' && /\bfalta\b/i.test(a.observacao || ''));

// Faltas de Dados p/ Folha entre duas datas, por colaborador. A semana pode
// começar no mês anterior, então lê cada mês tocado pelo período.
function _faltasNoPeriodo(db, inicio, fim) {
  const porEmp = {};
  const d = new Date(`${inicio.slice(0, 7)}-01T12:00:00`);
  while (d.toISOString().slice(0, 7) <= fim.slice(0, 7)) {
    const doMes = faltasDoMes(db, d.getFullYear(), d.getMonth() + 1).porEmp;
    for (const [id, { dias }] of Object.entries(doMes))
      (porEmp[id] ||= []).push(...dias.filter(ds => ds >= inicio && ds <= fim));
    d.setMonth(d.getMonth() + 1);
  }
  return porEmp;
}

// Dias que tiram a premiação semanal de cada colaborador. Folha e telas de meta
// leem daqui, para mostrarem o mesmo prêmio. Registro antigo casa pelo nome: dia
// fora do vínculo é de outro cadastro com o mesmo apelido.
function _diasSemPremio(db, employees, inicio, fim) {
  const norm = t => (t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const faltas = _faltasNoPeriodo(db, inicio, fim);
  const out = {};
  for (const emp of employees) {
    const nome = norm(emp.apelido || emp.name);
    const dias = new Set(faltas[emp.id] || []);
    for (const a of db.ausencias || []) {
      if (!_ausenciaTiraPremio(a) || a.dataFim < inicio || a.dataInicio > fim) continue;
      if (!_ausDoEmp(a, emp, () => norm(a.colaborador) === nome)) continue;
      const cur = new Date(a.dataInicio + 'T12:00:00');
      const ate = new Date(a.dataFim + 'T12:00:00');
      for (; cur <= ate; cur.setDate(cur.getDate() + 1)) {
        const ds = cur.toISOString().slice(0, 10);
        if (ds >= inicio && ds <= fim) dias.add(ds);
      }
    }
    for (const ds of dias)
      if (!vinculoNoDia(emp, ds)) dias.delete(ds);
    if (dias.size) out[emp.id] = dias;
  }
  return out;
}

// Colaborador de um lançamento do Dados p/ Folha. Quem manda é o id; lançamento
// antigo só tem o nome, e aí vale quem estava na loja no mês: dois cadastros com
// o mesmo apelido não podem cair no desligado (Luciana da Lez, out/2026).
function _empDoLancamento(db, board, mk, id, nome) {
  const emps = db.employees || [];
  if (id) { const e = emps.find(x => x.id === id); if (e) return e; }
  const iguais = emps.filter(e => passouPelaLoja(e, board) && _adiNomeIgual(e, nome));
  const noMes = e => !(e.inativo && !e.desligamento) && naLojaNoPeriodo(e, board, `${mk}-01`, `${mk}-31`);
  return iguais.find(noMes) || iguais[0];
}

// Faltas que o gerente lançou em Loja em Ação → Dados p/ Folha, agrupadas por
// colaborador.
function faltasDoMes(db, year, month) {
  const mk         = `${year}-${String(month).padStart(2, '0')}`;
  const porEmp     = {};
  const semVinculo = [];
  for (const [key, dados] of Object.entries(db.dadosFolha || {})) {
    if (!key.startsWith(`${mk}-`)) continue;
    const board = key.slice(mk.length + 1);
    for (const f of (dados.faltas || [])) {
      if (!f.date || !f.colaborador) continue;
      const emp = _empDoLancamento(db, board, mk, f.empId, f.colaborador);
      if (!emp) { semVinculo.push({ board, colaborador: f.colaborador, date: f.date }); continue; }
      if (!porEmp[emp.id]) porEmp[emp.id] = { dias: [] };
      if (!porEmp[emp.id].dias.includes(f.date)) porEmp[emp.id].dias.push(f.date);
    }
  }
  for (const v of Object.values(porEmp)) v.dias.sort();
  return { porEmp, semVinculo };
}

// Folha do mês com as faltas da loja nas entries já gravadas: o gerente pode
// lançar depois do Gerar. Só acrescenta a data que falta no texto, não grava
// no banco e não toca em folha encerrada. Tela e planilhas leem por aqui.
function folhaDoMesComFaltas(db, year, month) {
  const mk    = `${year}-${String(month).padStart(2, '0')}`;
  const folha = { ...((db.folhas || {})[mk] || {}) };
  const { porEmp } = faltasDoMes(db, year, month);
  for (const [board, dadosBoard] of Object.entries(folha)) {
    if (dadosBoard.encerrada || !dadosBoard.entries) continue;
    for (const [id, { dias }] of Object.entries(porEmp)) {
      const entry = dadosBoard.entries[id];
      if (!entry || entry.encerrada) continue;
      const texto = String(entry.faltas || '').trim();
      const novas = dias.map(d => `${d.slice(8, 10)}/${d.slice(5, 7)}`).filter(d => !texto.includes(d));
      if (!novas.length) continue;
      if (folha[board] === dadosBoard) folha[board] = { ...dadosBoard, entries: { ...dadosBoard.entries } };
      folha[board].entries[id] = { ...entry, faltas: [texto, ...novas].filter(Boolean).join(' · ') };
    }
  }
  return folha;
}

// Feriados, extensões de horário e responsáveis da loja (VR, abertura,
// Instagram) lançados em Loja em Ação → Dados p/ Folha, por colaborador. Na
// folha viram o campo Feriado e linhas de extras, com os valores do quadro
// "Valores do Loja em Ação" (db.folhaValoresLoja). Vínculo pelo nome, como
// nas faltas. `lojas` = lojas que preencheram o mês: nelas as linhas de
// Instagram/abertura/VR/extensão do mês anterior deixam de ser sugeridas.
const DADOS_LOJA_RESP = ['vr', 'abertura', 'instagram'];
function dadosLojaDoMes(db, year, month) {
  const mk         = `${year}-${String(month).padStart(2, '0')}`;
  const porEmp     = {};
  const semVinculo = [];
  const lojas      = [];
  const slot  = id => (porEmp[id] ||= { feriados: [], extensoes: [], resp: [] });
  for (const [key, dados] of Object.entries(db.dadosFolha || {})) {
    if (!key.startsWith(`${mk}-`)) continue;
    const board = key.slice(mk.length + 1);
    lojas.push(board);
    for (const [lista, campo] of [['feriados', 'feriados'], ['extensoes', 'extensoes']]) {
      for (const f of (dados[lista] || [])) {
        if (!f.date) continue;
        for (const [i, nome] of (f.colaboradores || []).entries()) {
          const emp = _empDoLancamento(db, board, mk, f.empIds?.[i], nome);
          if (!emp) { semVinculo.push({ board, colaborador: nome, tipo: campo, date: f.date }); continue; }
          if (!slot(emp.id)[campo].includes(f.date)) slot(emp.id)[campo].push(f.date);
        }
      }
    }
    for (const r of DADOS_LOJA_RESP) {
      if (!dados[r]) continue;
      const emp = _empDoLancamento(db, board, mk, dados[r + 'Id'], dados[r]);
      if (!emp) { semVinculo.push({ board, colaborador: dados[r], tipo: r }); continue; }
      if (!slot(emp.id).resp.includes(r)) slot(emp.id).resp.push(r);
    }
  }
  for (const v of Object.values(porEmp)) { v.feriados.sort(); v.extensoes.sort(); }
  return { porEmp, semVinculo, lojas };
}

// ── GET /api/adiantamentos ────────────────────────────────────────────────
app.get('/api/adiantamentos', requireAuth, async (req, res) => {
  try {
    const db  = await readDB();
    const { board } = req.session.user;
    const isAdm = !board || board === 'escritorio';
    const items = (db.adiantamentos || [])
      .filter(x => isAdm || x.board === board)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json(items);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/adiantamentos ───────────────────────────────────────────────
app.post('/api/adiantamentos', requireAuth, async (req, res) => {
  try {
    const sessionBoard = req.session.user.board;
    const isAdm = !sessionBoard || sessionBoard === 'escritorio';
    const board = isAdm ? (req.body.board || '') : sessionBoard;
    if (!board) return res.status(400).json({ error: 'Informe a loja' });
    const { colaborador, valor, observacao } = req.body;
    if (!colaborador || !colaborador.trim()) return res.status(400).json({ error: 'Colaborador obrigatório' });
    const v = parseFloat(valor);
    if (!v || v <= 0) return res.status(400).json({ error: 'Valor inválido' });
    const db = await readDB();
    if (!db.adiantamentos) db.adiantamentos = [];
    // Vínculo com o colaborador: a folha usa o empId; o nome fica só como rótulo
    const empId = parseInt(req.body.empId) ||
      (db.employees || []).find(e => e.board === board && !e.inativo &&
        _adiNomeIgual(e, colaborador))?.id || null;
    const item = {
      id:          nextId(db),
      board, empId,
      colaborador: colaborador.trim(),
      valor:       parseFloat(v.toFixed(2)),
      observacao:  (observacao || '').trim(),
      status:      'pendente',
      createdAt:   new Date().toISOString(),
      createdBy:   req.session.user.label || req.session.user.username,
      updatedAt:   null,
      updatedBy:   null,
    };
    db.adiantamentos.push(item);
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/adiantamentos/:id/status ──────────────────────────────────
app.patch('/api/adiantamentos/:id/status', requireAdmin, async (req, res) => {
  try {
    const id   = parseInt(req.params.id);
    const db   = await readDB();
    const item = (db.adiantamentos || []).find(x => x.id === id);
    if (!item) return res.status(404).json({ error: 'Adiantamento não encontrado' });
    const VALID = ['aprovado', 'recusado', 'pago'];
    if (!VALID.includes(req.body.status)) return res.status(400).json({ error: 'Status inválido' });
    item.status    = req.body.status;
    item.updatedAt = new Date().toISOString();
    item.updatedBy = req.session.user.label || req.session.user.username;
    await writeDB(db);
    res.json(item);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/caixa/:year/:month/:board ───────────────────────────────────
app.get('/api/caixa/:year/:month/:board', requireAuth, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const user    = req.session.user;
    const isAdminOrEscritorio = !user.board || user.board === 'escritorio';
    if (!isAdminOrEscritorio && user.board !== board) return res.status(403).json({ error: 'Sem acesso' });
    const db  = await readDB();
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    res.json((db.caixa || {})[key] || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/caixa-saldos/:year/:month?boards=a,b — saldo de cada loja ─────
// Resumo do card de Fechamento de Caixa do adm. O saldo segue a mesma conta
// do card da loja (public/app.js, renderCaixaCard): soma o mês pedido e volta
// mês a mês até o primeiro mês sem dado, que é tratado como início do
// histórico. Feito aqui para o resumo não disparar dezenas de GETs por loja.
app.get('/api/caixa-saldos/:year/:month', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    if (user.board && user.board !== 'escritorio') return res.status(403).json({ error: 'Sem acesso' });
    const year = parseInt(req.params.year), month = parseInt(req.params.month);
    const boards = String(req.query.boards || '').split(',').filter(Boolean);
    const caixa = (await readDB()).caixa || {};
    const out = {};
    for (const board of boards) {
      let saldo = 0, ultimoDeposito = null;
      let y = year, m = month;
      for (let i = 0; i < 37; i++) {
        const mes = caixa[`${y}-${String(m).padStart(2,'0')}-${board}`];
        if (i > 0 && (!mes || !Object.keys(mes).length)) break;
        for (const [d, e] of Object.entries(mes || {})) {
          saldo += (e.caixa ?? 0) - (e.sangria ?? 0) - (e.deposito ?? 0);
          const data = `${y}-${String(m).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
          if ((e.deposito ?? 0) > 0 && (!ultimoDeposito || data > ultimoDeposito)) ultimoDeposito = data;
        }
        m -= 1;
        if (m < 1) { m = 12; y -= 1; }
      }
      out[board] = { saldo: Math.round(saldo * 100) / 100, ultimoDeposito };
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/caixa-sangrias/:year/:month — todas as sangrias do mês (admin) ─
app.get('/api/caixa-sangrias/:year/:month', requireAdmin, async (req, res) => {
  try {
    const { year, month } = req.params;
    const y = parseInt(year), m = parseInt(month);
    const dtIni   = `${y}-${String(m).padStart(2,'0')}-01`;
    const lastDay = new Date(y, m, 0).getDate();
    const dtFin   = `${y}-${String(m).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}`;

    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const { fetchSangrias, parseBrNum } = require('./services/microvix');

    const BOARD_LABELS = { delrey:'Del Rey', minas:'Minas', contagem:'Contagem', estacao:'Estação', tommy:'Tommy', lez:'Lez' };

    function extractDay(s) {
      const str = String(s || '').trim();
      const m1 = str.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
      if (m1) return { day: parseInt(m1[1]), fmt: `${m1[1]}/${m1[2]}/${m1[3]}` };
      const m2 = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m2) return { day: parseInt(m2[3]), fmt: `${m2[3]}/${m2[2]}/${m2[1]}` };
      return { day: 0, fmt: s };
    }

    const all = [];
    for (const [board, cnpj] of Object.entries(lojas)) {
      const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
      const cnpjClean = cnpj.replace(/\D/g, '');
      try {
        const rows = await fetchSangrias(cnpj, dtIni, dtFin, chave);
        for (const r of rows) {
          if (r.cancelado === 'S' || r.cancelado === '1') continue;
          const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
          if (rowCnpj && rowCnpj !== cnpjClean) continue;
          const { day, fmt } = extractDay(r.data || '');
          if (!day) continue;
          all.push({
            board,
            loja:  BOARD_LABELS[board] || board,
            data:  fmt,
            day,
            desc:  r.desc_historico || r.obs || '',
            valor: Math.abs(parseBrNum(r.valor || '0')),
          });
        }
      } catch (e) {
        console.warn(`[caixa-sangrias/${board}] ${e.message}`);
      }
    }

    all.sort((a, b) => a.day - b.day || a.loja.localeCompare(b.loja));
    res.json(all);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/caixa/:year/:month/:board — zera todos os dados do mês ────
app.delete('/api/caixa/:year/:month/:board', requireAdmin, async (req, res) => {
  try {
    const { year, month, board } = req.params;
    const db  = await readDB();
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    if (db.caixa) delete db.caixa[key];
    await writeDB(db);
    res.json({ ok: true, deleted: key });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/caixa-microvix-boards — lojas com dinheiro/sangria do Microvix ─
// Nessas, a loja só lança depósito. Nas outras, lança tudo.
// Estar em MICROVIX_LOJAS não basta: a Lez a Lez está lá (as vendas vêm do
// Microvix), mas o dinheiro e a sangria dela não. Por isso a lista das lojas
// de caixa manual é explícita — CAIXA_MANUAL_LOJAS="lez,outra", padrão "lez".
const caixaManualBoards = () => (process.env.CAIXA_MANUAL_LOJAS ?? 'lez')
  .split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const caixaMicrovixBoards = () => Object.keys(JSON.parse(process.env.MICROVIX_LOJAS || '{}'))
  .filter(b => !caixaManualBoards().includes(b));
app.get('/api/caixa-microvix-boards', requireAuth, (req, res) => {
  try { res.json(caixaMicrovixBoards()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/caixa/:year/:month/:board/:day ───────────────────────────────
app.put('/api/caixa/:year/:month/:board/:day', requireAuth, async (req, res) => {
  try {
    const { year, month, board, day } = req.params;
    const user    = req.session.user;
    const isAdminOrEscritorio = !user.board || user.board === 'escritorio';
    if (!isAdminOrEscritorio && user.board !== board) return res.status(403).json({ error: 'Sem acesso' });
    const { caixa, sangria, deposito } = req.body;
    if (!isAdminOrEscritorio && (caixa !== undefined || sangria !== undefined) && caixaMicrovixBoards().includes(board))
      return res.status(403).json({ error: 'Dinheiro e sangria desta loja vêm do Microvix' });
    const db  = await readDB();
    if (!db.caixa) db.caixa = {};
    const key = `${year}-${String(month).padStart(2,'0')}-${board}`;
    if (!db.caixa[key]) db.caixa[key] = {};
    const d = parseInt(day);
    db.caixa[key][d] = {
      caixa:    caixa    !== undefined ? Number(caixa)    : (db.caixa[key][d]?.caixa    ?? 0),
      sangria:  sangria  !== undefined ? Number(sangria)  : (db.caixa[key][d]?.sangria  ?? 0),
      deposito: deposito !== undefined ? Number(deposito) : (db.caixa[key][d]?.deposito ?? 0),
      updatedAt: new Date().toISOString(),
      updatedBy: user.label || user.username,
    };
    await writeDB(db);
    res.json(db.caixa[key][d]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── formasPorDia — dinheiro, PIX e cartão por dia a partir do LinxMovimento ──
// Mesmas regras do fechamento de caixa: só venda (S) e devolução (DS, negativa),
// sem cancelados, série 999, remessa (CFOP 5910/6910) e linhas fora do relatório.
// total_* repete o total do documento em cada item, por isso conta 1× por documento.
const r2c = v => Math.round((v || 0) * 100) / 100;
function formasPorDia(movRows, cnpjClean) {
  const { parseBrNum } = require('./services/microvix');
  const out = {}, seenDocs = new Set();
  const dataDe = s => {
    const t = String(s || '').trim();
    const a = t.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
    if (a) return `${a[3]}-${a[2]}-${a[1]}`;
    const b = t.match(/^(\d{4}-\d{2}-\d{2})/);
    return b ? b[1] : null;
  };
  for (const r of movRows) {
    const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
    if (rowCnpj && rowCnpj !== cnpjClean) continue;
    if (r.cancelado === 'S' || r.cancelado === '1') continue;
    if (r.operacao !== 'S' && r.operacao !== 'DS') continue;
    if ((r.soma_relatorio || 'S').toUpperCase() === 'N') continue;
    const serie = String(r.serie || r.serie_documento || r.num_serie || '').trim();
    if (serie === '999') continue;
    if (serie === '4' && r.operacao !== 'DS') continue;
    if (CFOP_SEM_RECEITA.has(String(r.id_cfop || '').trim())) continue;
    const doc = String(r.documento || '').trim();
    if (!doc || seenDocs.has(doc)) continue;
    seenDocs.add(doc);
    const data = dataDe(r.data_documento || r.data_emissao || '');
    if (!data) continue;
    const sign = r.operacao === 'DS' ? -1 : 1;
    const f = (out[data] ||= { dinheiro: 0, pix: 0, cartao: 0 });
    f.dinheiro += sign * parseBrNum(r.total_dinheiro || '0');
    f.pix      += sign * parseBrNum(r.total_pix || '0');
    f.cartao   += sign * parseBrNum(r.total_cartao || '0');
  }
  for (const f of Object.values(out)) for (const k of Object.keys(f)) f[k] = r2c(f[k]);
  return out;
}

// Formas de pagamento por dia para a Agenda bancária. Usa o que o fechamento de
// caixa já gravou (db.caixa, sincronizado todo dia às 08:00); o dia que não tem
// PIX/cartão gravado (hoje, ou antes desta versão) vem ao vivo do Microvix, com
// cache: 10 min para hoje, 12 h para dias passados.
const _formasCache = new Map();
async function formasPagamentoDias(board, dias, db) {
  const out = {}, faltam = [];
  const hoje = fluxoCaixa.hojeBRT();
  for (const d of dias) {
    const e = db.caixa?.[`${d.slice(0, 7)}-${board}`]?.[parseInt(d.slice(8, 10))];
    if (e && e.pix != null && e.cartao != null && d < hoje)
      out[d] = { dinheiro: r2c(e.caixa), pix: r2c(e.pix), cartao: r2c(e.cartao), fonte: 'caixa' };
    else if (d <= hoje) faltam.push(d);
  }
  if (!faltam.length) return out;
  const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
  const cnpj = lojas[board];
  if (!cnpj) return out;
  faltam.sort();
  const ini = faltam[0], fim = faltam[faltam.length - 1];
  const chaveCache = `${board}:${ini}:${fim}`;
  const ttl = fim >= hoje ? 10 * 60e3 : 12 * 3600e3;
  let c = _formasCache.get(chaveCache);
  if (!c || Date.now() - c.em > ttl) {
    const { fetchMovimento } = require('./services/microvix');
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const rows = await fetchMovimento(cnpj, ini, fim, chave);
    c = { em: Date.now(), porDia: formasPorDia(rows, cnpj.replace(/\D/g, '')) };
    _formasCache.set(chaveCache, c);
    if (_formasCache.size > 200) _formasCache.delete(_formasCache.keys().next().value);
  }
  for (const d of faltam) out[d] = { ...(c.porDia[d] || { dinheiro: 0, pix: 0, cartao: 0 }), fonte: 'microvix', parcial: d >= hoje };
  return out;
}

// ── syncCaixaBoard — lógica compartilhada entre endpoint e cron ────────────
// Sincroniza dinheiro + sangria de um board para year/month.
// Nunca inclui o dia de hoje — cap em d-1.
// dayOnly: se fornecido, restringe busca e persistência a esse dia específico.
async function syncCaixaBoard(board, year, month, dayOnly = null) {
  // Caixa manual: o Microvix não tem esse dinheiro, e sincronizar gravaria
  // zero por cima do que a loja lançou.
  if (caixaManualBoards().includes(board))
    return { skipped: 'dinheiro e sangria desta loja são lançados à mão', caixaByDay: {}, sangriaByDay: {} };
  const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
  const cnpj  = lojas[board];
  if (!cnpj) throw new Error(`Board "${board}" não mapeado em MICROVIX_LOJAS`);
  const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;

  const y = parseInt(year), m = parseInt(month);
  const lastDay = new Date(y, m, 0).getDate();

  const today  = new Date();
  const todayY = today.getFullYear(), todayM = today.getMonth() + 1, todayD = today.getDate();
  if (y > todayY || (y === todayY && m > todayM)) return { skipped: 'mês futuro', caixaByDay: {}, sangriaByDay: {} };
  let capDay = lastDay;
  if (y === todayY && m === todayM) {
    capDay = Math.min(lastDay, todayD - 1);
    if (capDay < 1) return { skipped: 'sem dias anteriores', caixaByDay: {}, sangriaByDay: {} };
  }

  // dayOnly: sincroniza apenas esse dia; deve estar dentro do intervalo válido
  const startDay = dayOnly ?? 1;
  const endDay   = dayOnly ?? capDay;
  if (dayOnly && (dayOnly < 1 || dayOnly > capDay)) {
    return { skipped: `dia ${dayOnly} fora do intervalo válido (1–${capDay})`, caixaByDay: {}, sangriaByDay: {} };
  }

  const pad2 = n => String(n).padStart(2, '0');
  const dtIni = `${y}-${pad2(m)}-${pad2(startDay)}`;
  const dtFin = `${y}-${pad2(m)}-${pad2(endDay)}`;

  const { fetchMovimento, fetchSangrias, parseBrNum } = require('./services/microvix');

  function extractDay(s) {
    const str = String(s || '').trim();
    const m1 = str.match(/^(\d{2})\/\d{2}\/\d{4}/);
    if (m1) return parseInt(m1[1]);
    const m2 = str.match(/^\d{4}-\d{2}-(\d{2})/);
    if (m2) return parseInt(m2[1]);
    return null;
  }

  const caixaByDay   = {};
  const sangriaByDay = {};
  const errors       = {};
  const cnpjClean    = cnpj.replace(/\D/g, '');

  // Dinheiro, PIX e cartão do dia via LinxMovimento (deduplicado por documento).
  // PIX e cartão vão para a Agenda bancária: PIX cai no dia, cartão em D+1.
  const pixByDay = {}, cartaoByDay = {};
  try {
    const movRows = await fetchMovimento(cnpj, dtIni, dtFin, chave);
    for (const [data, f] of Object.entries(formasPorDia(movRows, cnpjClean))) {
      const day = parseInt(data.slice(8, 10));
      if (f.dinheiro) caixaByDay[day] = f.dinheiro;
      if (f.pix) pixByDay[day] = f.pix;
      if (f.cartao) cartaoByDay[day] = f.cartao;
    }
  } catch (e) {
    errors.movimento = e.message;
    console.warn(`[caixa-microvix/${board}] Movimento: ${e.message}`);
  }

  // Sangrias via LinxSangriaSuprimentos
  try {
    const sgRows = await fetchSangrias(cnpj, dtIni, dtFin, chave);
    for (const r of sgRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      if (rowCnpj && rowCnpj !== cnpjClean) continue;
      if (r.cancelado === 'S' || r.cancelado === '1') continue;
      const day = extractDay(r.data || '');
      if (!day) continue;
      const val = Math.abs(parseBrNum(r.valor || '0'));
      if (val <= 0) continue;
      sangriaByDay[day] = (sangriaByDay[day] || 0) + val;
    }
  } catch (e) {
    errors.sangrias = e.message;
    console.warn(`[caixa-microvix/${board}] Sangrias: ${e.message}`);
  }

  // Persist — preserva depósito existente; toca apenas dias no intervalo sincronizado
  const db = await readDB();
  if (!db.caixa) db.caixa = {};
  const key = `${year}-${pad2(m)}-${board}`;
  if (!db.caixa[key]) db.caixa[key] = {};
  for (let d = startDay; d <= endDay; d++) {
    const prev = db.caixa[key][d] || {};
    db.caixa[key][d] = {
      ...prev,
      caixa:    caixaByDay[d]   ?? 0,
      sangria:  sangriaByDay[d] ?? 0,
      // Só grava PIX/cartão se o movimento veio: sem eles a Agenda busca ao vivo
      ...(errors.movimento ? {} : { pix: r2c(pixByDay[d] ?? 0), cartao: r2c(cartaoByDay[d] ?? 0) }),
      syncedAt: new Date().toISOString(),
    };
  }
  await writeDB(db);

  return { synced: true, caixaByDay, sangriaByDay, errors: Object.keys(errors).length ? errors : undefined };
}

// ── POST /api/caixa-microvix/:board/:year/:month ──────────────────────────
// Admin: sincroniza o mês inteiro (útil para reprocessamento).
// Loja: sincroniza apenas d-1 — não toca em dados já persistidos.
app.post('/api/caixa-microvix/:board/:year/:month', requireAuth, async (req, res) => {
  try {
    const { board, year, month } = req.params;
    const userBoard   = req.session.user.board;
    const isAdminUser = !userBoard;
    if (!isAdminUser && userBoard !== board) {
      return res.status(403).json({ error: 'Acesso restrito ao seu próprio painel' });
    }
    // Lojas só sincronizam d-1 para não sobrescrever dados já corretos
    let dayOnly = null;
    if (!isAdminUser) {
      const todayD = new Date().getDate();
      if (todayD <= 1) return res.json({ skipped: 'primeiro dia do mês, sem d-1 disponível', caixaByDay: {}, sangriaByDay: {} });
      dayOnly = todayD - 1;
    }
    const result = await syncCaixaBoard(board, year, month, dayOnly);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/conferencia-caixa?board=delrey&date=2026-06-03 ──────────────
// Retorna formas de pagamento, total por vendedor e sangrias do dia
app.get('/api/conferencia-caixa', requireAuth, async (req, res) => {
  try {
    const user  = req.session.user;
    const board = req.query.board || user.board;
    if (!board) return res.status(400).json({ error: 'board obrigatório' });
    if (user.board && user.board !== 'escritorio' && user.board !== board)
      return res.status(403).json({ error: 'Sem acesso' });

    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Loja "${board}" não configurada` });
    const chave    = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const cnpjClean = cnpj.replace(/\D/g, '');

    const today = new Date().toISOString().slice(0, 10);
    const date  = req.query.date || today;

    const { fetchMovimento, fetchMovimentoPlanos, fetchMovimentoCartoes, fetchLinxPlanos, fetchLinxPlanosBandeiras, fetchSangrias, fetchVendedores, parseBrNum } = require('./services/microvix');

    const [movRows, sangriaRows, planosCatalog, bandeirasCatalog, cartoesRows, vendedoresRows] = await Promise.all([
      fetchMovimento(cnpj, date, date, chave),
      fetchSangrias(cnpj, date, date, chave),
      fetchLinxPlanos(cnpj, chave).catch(() => []),
      fetchLinxPlanosBandeiras(cnpj, chave).catch(() => []),
      fetchMovimentoCartoes(cnpj, date, date, chave).catch(() => []),
      fetchVendedores(cnpj, chave).catch(() => []),
    ]);

    // Catálogo cod_vendedor → nome
    const vendNomeCache = {};
    for (const v of vendedoresRows) {
      const cod  = String(v.cod_vendedor || v.codigo || '').trim();
      const nome = (v.nome_vendedor || v.nome || '').trim();
      if (cod && nome) vendNomeCache[cod] = nome;
    }

    // Catálogo cod_plano → nome
    const planoNomeMap = {};
    for (const p of planosCatalog) {
      const cod  = String(p.cod_plano || p.codigo || p.id || '').trim();
      const nome = (p.descricao || p.desc_plano || p.nome || '').trim();
      if (cod && nome) planoNomeMap[cod] = nome;
    }
    // Catálogo cod_bandeira → nome
    const bandeiraNomeMap = {};
    for (const b of bandeirasCatalog) {
      const codB  = String(b.cod_bandeira || b.id_bandeira || b.cod || b.codigo || '').trim();
      const nomeB = (b.desc_bandeira || b.nome_bandeira || b.bandeira || b.nome || b.descricao || '').trim();
      if (codB && nomeB) bandeiraNomeMap[codB] = nomeB;
    }

    // Helper: extrai bandeira do desc_plano (ex: "MASTER 2X" → "Mastercard")
    function extractBandeira(descPlano) {
      const d = (descPlano || '').toUpperCase();
      if (/MAESTRO/.test(d))             return 'Maestro';
      if (/MASTER/.test(d))              return 'Mastercard';
      if (/VISA/.test(d))                return 'Visa';
      if (/\bELO\b/.test(d))             return 'Elo';
      if (/AMEX|AMERICAN EXPRESS/.test(d)) return 'Amex';
      if (/HIPERCARD|HIPER/.test(d))     return 'Hipercard';
      if (/DINERS/.test(d))              return 'Diners';
      if (/SOROCRED/.test(d))            return 'Sorocred';
      if (/CABAL/.test(d))               return 'Cabal';
      if (/BANESCARD/.test(d))           return 'Banescard';
      if (/AURA/.test(d))                return 'Aura';
      if (/TICKET/.test(d))              return 'Ticket';
      if (/ALELO/.test(d))               return 'Alelo';
      if (/SODEXO/.test(d))              return 'Sodexo';
      if (/VR\b|VALE REFEIC/.test(d))    return 'VR';
      return '';
    }

    // Helper: forma de pagamento normalizada a partir de forma_pgto + tipo_transacao
    function buildForma(formaPgto, tipoTransacao, descPlano) {
      const f = (formaPgto || '').trim();
      const t = (tipoTransacao || '').trim().toUpperCase();
      const d = (descPlano  || '').toUpperCase();
      // PIX deve ser checado antes de tipo_transacao (Microvix marca PIX como tipo "D")
      if (/pix/i.test(f) || /\bpix\b/.test(d)) return 'PIX';
      if (t === 'C') return 'Cartão Crédito';
      if (t === 'D') return 'Cartão Débito';
      if (/cart[aã]o/i.test(f)) return 'Cartão Crédito';
      if (/d[eé]bito/i.test(f))  return 'Cartão Débito';
      if (/cr[eé]dito/i.test(f)) return 'Cartão Crédito';
      return f || 'Outros';
    }

    // -- Processar LinxMovimento: deduplicar por documento, acumular totais --
    const seenDocs = new Set();
    const docMap   = {};    // doc → { doc, valor, vendedorCod, vendedorNome, hora, codPlano }
    const identMap = {};    // identificador (UUID) → doc  (para linkar com LinxMovimentoPlanos)
    const vendMap  = {};    // cod → { cod, nome, total, qtd, vendas[] }
    let totalVendas = 0;

    const parseBrDate = s => {
      const str = String(s || '').trim();
      const m1  = str.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
      if (m1) return `${m1[3]}-${m1[2]}-${m1[1]}`;
      const m2  = str.match(/^(\d{4}-\d{2}-\d{2})/);
      return m2 ? m2[1] : null;
    };

    for (const r of movRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      if (rowCnpj && rowCnpj !== cnpjClean) continue;
      if (r.cancelado === 'S' || r.cancelado === '1') continue;
      const operacao = (r.operacao || '').trim().toUpperCase();
      if (operacao !== 'S' && operacao !== 'DS') continue;
      if ((r.soma_relatorio || 'S').toUpperCase() === 'N') continue;
      // Ajuste de balanço/estoque: documento 0, com 'J' no tipo_transacao (Tommy: FALTA BALANÇO)
      // ou na serie (Del Rey) — nunca é venda
      if (isAjusteEstoque(r)) continue;
      const serie = String(r.serie || r.serie_documento || r.num_serie || '').trim();
      if (serie === '999') continue;
      if (serie === '4' && operacao !== 'DS') continue;
      // CFOPs de saída sem venda real (bonificação/doação) — não conta como venda
      if (CFOP_SEM_RECEITA.has(String(r.id_cfop || '').trim())) continue;
      const doc = String(r.documento || '').trim();
      if (!doc || seenDocs.has(doc)) continue;
      seenDocs.add(doc);

      const sign  = operacao === 'DS' ? -1 : 1;
      // total_* campos repetem o valor TOTAL do documento em cada linha de item
      // valor_total é por-item e subestima documentos com múltiplos itens
      const valor = ['total_cartao','total_dinheiro','total_pix','total_cheque',
                     'total_crediario','total_convenio','total_cheque_prazo','total_deposito_bancario']
        .reduce((s, k) => s + parseBrNum(r[k] || '0'), 0)
        || parseBrNum(r.valor_total || r.total_liquido || '0');
      const hora  = String(r.hora || r.hora_documento || r.hora_emissao || '').trim().slice(0, 5) || '';
      const cod   = String(r.cod_vendedor || '').trim();
      const obsNome = (r.obs || '').match(/Nome do Vendedor:\s*(.+?)(?:\s*\|.*)?$/i);
      const nome  = (vendNomeCache[cod] || r.nome_vendedor || (obsNome && obsNome[1]) || '').trim();
      const codP  = String(r.cod_plano || r.plano || '').trim();
      const ident = String(r.identificador || '').trim();
      const desconto = parseBrNum(r.valor_desconto || r.desconto || r.vl_desconto || '0');

      totalVendas += sign * valor;
      docMap[doc] = { doc, valor: sign * valor, vendedorCod: cod, vendedorNome: nome, hora, codPlano: codP, desconto };
      if (ident) identMap[ident] = doc;

      if (cod) {
        if (!vendMap[cod]) vendMap[cod] = { cod, nome, total: 0, qtd: 0, vendas: [] };
        vendMap[cod].total += sign * valor;
        vendMap[cod].qtd   += sign > 0 ? 1 : -1;
        if (!vendMap[cod].nome && nome) vendMap[cod].nome = nome;
      }
    }

    // -- Formas de pagamento com drill-down --
    // docFormaMap[doc] = [{ forma, bandeira, valor }]
    const docFormaMap = {};

    // Estratégia 1: LinxMovimentoPlanos
    // Campos: identificador (UUID), plano (cod_plano), desc_plano, forma_pgto, tipo_transacao, total
    try {
      const planoRows = await fetchMovimentoPlanos(cnpj, date, date, chave);
      for (const r of planoRows) {
        const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
        if (rowCnpj && rowCnpj !== cnpjClean) continue;

        // Linkar via identificador (UUID) → doc, com fallback para documento numérico
        const ident = String(r.identificador || '').trim();
        const doc   = (ident && identMap[ident]) || String(r.documento || r.num_pedido || '').trim();
        if (!doc || !docMap[doc]) continue;

        const sign     = docMap[doc].valor < 0 ? -1 : 1;
        const descP    = (r.desc_plano || '').trim();
        const formaPgto = (r.forma_pgto || '').trim();
        const tipoTrans = (r.tipo_transacao || '').trim().toUpperCase();

        // Deriva forma normalizada (Cartão Crédito / Cartão Débito / Dinheiro / PIX...)
        const forma = buildForma(formaPgto, tipoTrans, descP) || descP || 'Outros';

        // Bandeira: extrai do desc_plano (ex: "MASTER 2X" → "Mastercard")
        const isPix  = forma === 'PIX';
        const isCard = !isPix && (tipoTrans === 'C' || tipoTrans === 'D'
          || /cart[aã]o|d[eé]bito|cr[eé]dito/i.test(formaPgto));
        const bandeira = isCard ? extractBandeira(descP) : '';

        const valor = parseBrNum(r.total || r.valor || r.valor_plano || '0');
        if (valor === 0) continue;

        if (!docFormaMap[doc]) docFormaMap[doc] = [];
        docFormaMap[doc].push({ forma, bandeira, valor: sign * valor });

        // Detecta parcelamento pelo desc_plano (ex: "MASTER 2X", "VISA 3X")
        const parcelaMatch = descP.match(/\b(\d+)\s*[Xx]\b/);
        if (parcelaMatch && parseInt(parcelaMatch[1]) > 1 && docMap[doc]) {
          docMap[doc].parcelado = true;
          docMap[doc].descParcela = descP;
          docMap[doc].numParcelas = parseInt(parcelaMatch[1]);
        }
      }
      const hasData = Object.keys(docFormaMap).length > 0;
      if (hasData) console.log(`[conferencia-caixa] docFormaMap via LinxMovimentoPlanos: ${Object.keys(docFormaMap).length} docs`);
    } catch (e) {
      console.warn('[conferencia-caixa] LinxMovimentoPlanos falhou:', e.message);
    }

    // Estratégia 2: cod_plano do LinxMovimento + LinxPlanos
    if (!Object.keys(docFormaMap).length && Object.keys(planoNomeMap).length) {
      for (const [doc, d] of Object.entries(docMap)) {
        if (!d.codPlano) continue;
        const forma = planoNomeMap[d.codPlano] || d.codPlano;
        docFormaMap[doc] = [{ forma, bandeira: '', valor: d.valor }];
      }
      if (Object.keys(docFormaMap).length) console.log(`[conferencia-caixa] docFormaMap via cod_plano+LinxPlanos`);
    }

    // Estratégia 3: campos total_* do LinxMovimento
    if (!Object.keys(docFormaMap).length) {
      const CAMPOS = [
        { field: 'total_dinheiro',  label: 'Dinheiro' },
        { field: 'total_cheque',    label: 'Cheque' },
        { field: 'total_cartao',    label: 'Cartão' },
        { field: 'total_credito',   label: 'Crédito' },
        { field: 'total_debito',    label: 'Débito' },
        { field: 'total_crediario', label: 'Crediário' },
        { field: 'total_pix',       label: 'PIX' },
        { field: 'total_vale',      label: 'Vale' },
        { field: 'total_boleto',    label: 'Boleto' },
        { field: 'total_outros',    label: 'Outros' },
      ];
      for (const r of movRows) {
        const doc = String(r.documento || '').trim();
        if (!doc || !docMap[doc]) continue;
        const sign = docMap[doc].valor < 0 ? -1 : 1;
        const formas = [];
        for (const { field, label } of CAMPOS) {
          const val = parseBrNum(r[field] || '0');
          if (val !== 0) formas.push({ forma: label, bandeira: '', valor: sign * val });
        }
        if (formas.length) docFormaMap[doc] = formas;
      }
      if (Object.keys(docFormaMap).length) console.log(`[conferencia-caixa] docFormaMap via campos total_*`);
    }

    // -- Estratégia 4: LinxMovimentoCartoes (fonte autoritativa de bandeiras de cartão) --
    // Sobrescreve entradas "Cartão" de estratégias anteriores com dados reais de bandeira
    if (cartoesRows.length) {
      // cartoesByDoc[doc] = [{ forma, bandeira, valor }]
      const cartoesByDoc = {};
      for (const r of cartoesRows) {
        const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
        if (rowCnpj && rowCnpj !== cnpjClean) continue;
        const doc = String(r.cupomfiscal || r.documento || '').trim();
        if (!doc || !docMap[doc]) continue;
        const cd       = String(r.credito_debito || '').trim().toUpperCase();
        const forma    = cd === 'D' ? 'Cartão Débito' : 'Cartão Crédito';
        // Normaliza a bandeira para o nome canônico (ex.: portal Tommy manda
        // "VISA ELECTRON"/"MAESTRO" → "Visa"/"Maestro") para casar com o extrato Rede.
        const bandeiraRaw = (r.descricao_bandeira || r.bandeira || '').trim();
        const bandeira    = extractBandeira(bandeiraRaw) || bandeiraRaw;
        const valor    = parseBrNum(r.valor || '0');
        if (valor === 0) continue;
        const sign     = docMap[doc].valor < 0 ? -1 : 1;
        if (!cartoesByDoc[doc]) cartoesByDoc[doc] = [];
        cartoesByDoc[doc].push({ forma, bandeira, valor: sign * valor });
      }
      if (Object.keys(cartoesByDoc).length) {
        console.log(`[conferencia-caixa] LinxMovimentoCartoes: ${Object.keys(cartoesByDoc).length} docs com cartão`);
        for (const [doc, cartoesEntries] of Object.entries(cartoesByDoc)) {
          const existing = docFormaMap[doc] || [];
          // Remove entradas "cartão" genéricas das estratégias anteriores; mantém não-cartão (Dinheiro, PIX etc.)
          const nonCard = existing.filter(f => !/cart[aã]o/i.test(f.forma));
          docFormaMap[doc] = [...nonCard, ...cartoesEntries];
        }
      }
    }

    // -- Estratégia 5: Fallback per-doc para docs sem forma após Estratégias 1-4 --
    // Garante que nenhum documento fique fora do formasPagamento (zerando a diferença "vs líquido")
    {
      let filled = 0;
      for (const r of movRows) {
        const doc = String(r.documento || '').trim();
        if (!doc || !docMap[doc] || docFormaMap[doc]) continue;
        const sign = docMap[doc].valor < 0 ? -1 : 1;
        const FAL = [
          { field: 'total_dinheiro',          label: 'Dinheiro' },
          { field: 'total_cartao',             label: 'Cartão' },
          { field: 'total_pix',                label: 'PIX' },
          { field: 'total_cheque',             label: 'Cheque' },
          { field: 'total_crediario',          label: 'Crediário' },
          { field: 'total_convenio',           label: 'Convênio' },
          { field: 'total_cheque_prazo',       label: 'Cheque Prazo' },
          { field: 'total_deposito_bancario',  label: 'Depósito Bancário' },
        ];
        const formas = [];
        for (const { field, label } of FAL) {
          const val = parseBrNum(r[field] || '0');
          if (val !== 0) formas.push({ forma: label, bandeira: '', valor: sign * val });
        }
        if (!formas.length) formas.push({ forma: 'Outros', bandeira: '', valor: docMap[doc].valor });
        docFormaMap[doc] = formas;
        filled++;
      }
      if (filled) console.log(`[conferencia-caixa] Estrategia5 fallback: ${filled} doc(s) sem forma preenchidos via total_*`);
    }

    // -- Agregar formasPagamento: forma → bandeiras → docs --
    const formasAgg = {}; // forma → { forma, total, bandeiras: { bKey → { bandeira, total, vendas[] } } }
    for (const [doc, formas] of Object.entries(docFormaMap)) {
      const d       = docMap[doc] || {};
      const vendNome = d.vendedorCod ? (vendNomeCache[d.vendedorCod] || vendMap[d.vendedorCod]?.nome || d.vendedorNome || d.vendedorCod) : '—';
      for (const { forma, bandeira, valor } of formas) {
        if (!formasAgg[forma]) formasAgg[forma] = { forma, total: 0, bandeiras: {} };
        formasAgg[forma].total += valor;
        const bKey = bandeira || '';
        if (!formasAgg[forma].bandeiras[bKey])
          formasAgg[forma].bandeiras[bKey] = { bandeira: bandeira || '', total: 0, vendas: [] };
        formasAgg[forma].bandeiras[bKey].total += valor;
        formasAgg[forma].bandeiras[bKey].vendas.push({ doc, valor, vendedor: vendNome, hora: d.hora || '' });
      }
    }
    const formasPagamento = Object.values(formasAgg)
      .filter(f => f.total > 0)
      .sort((a, b) => b.total - a.total)
      .map(f => ({
        forma: f.forma,
        total: f.total,
        bandeiras: Object.values(f.bandeiras)
          .filter(b => b.total > 0)
          .sort((a, b) => b.total - a.total)
          .map(b => ({ ...b, vendas: b.vendas.sort((x, y) => (x.hora || '').localeCompare(y.hora || '')) })),
      }));

    // -- Agregar vendedores com drill-down --
    for (const [doc, d] of Object.entries(docMap)) {
      const cod = d.vendedorCod;
      if (!cod || !vendMap[cod]) continue;
      const formasDoc = (docFormaMap[doc] || []).map(f => f.bandeira ? `${f.forma} / ${f.bandeira}` : f.forma).join(', ') || '—';
      vendMap[cod].vendas.push({ doc, valor: d.valor, forma: formasDoc, hora: d.hora || '' });
    }
    const vendedores = Object.values(vendMap)
      .filter(v => v.total > 0)
      .sort((a, b) => b.total - a.total)
      .map(v => ({ ...v, vendas: v.vendas.sort((a, b) => (a.hora || '').localeCompare(b.hora || '')) }));

    // -- Sangrias --
    let totalSangria = 0;
    for (const r of sangriaRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      if (rowCnpj && rowCnpj !== cnpjClean) continue;
      if (r.cancelado === 'S' || r.cancelado === '1') continue;
      totalSangria += Math.abs(parseBrNum(r.valor || '0'));
    }

    // -- Vendas com alerta (desconto ou parcelamento) --
    const vendasAlerta = Object.values(docMap)
      .filter(d => d.valor > 0 && (d.desconto > 0 || d.parcelado))
      .map(d => ({
        doc: d.doc,
        hora: d.hora,
        valor: d.valor,
        desconto: d.desconto || 0,
        parcelado: d.parcelado || false,
        numParcelas: d.numParcelas || null,
        descParcela: d.descParcela || null,
        vendedorCod: d.vendedorCod,
        vendedorNome: d.vendedorNome,
      }))
      .sort((a, b) => (a.hora || '').localeCompare(b.hora || ''));

    res.json({ board, date, totalVendas, vendedores, formasPagamento, totalSangria, vendasAlerta });
  } catch (e) {
    console.error('[conferencia-caixa]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/caixa-status?board=X&date=Y ─────────────────────────────────
app.get('/api/caixa-status', requireAuth, async (req, res) => {
  const { board, date } = req.query;
  if (!board || !date) return res.status(400).json({ error: 'board e date obrigatórios' });
  const db = await readDB();
  const key = `${board}:${date}`;
  res.json((db.caixaStatus || {})[key] || { alertasTicked: [], vendasOk: false, cartoesOk: false, vendedoresOk: false, fechado: false });
});

// ── POST /api/caixa-status ────────────────────────────────────────────────
// body: { board, date, action, doc?, ok? }
app.post('/api/caixa-status', requireAuth, async (req, res) => {
  const user = req.session.user;
  const isAdmin = !user.board || user.board === 'escritorio';
  if (!isAdmin) return res.status(403).json({ error: 'Sem permissão' });
  const { board, date, action, doc, ok } = req.body;
  if (!board || !date || !action) return res.status(400).json({ error: 'Parâmetros inválidos' });
  const db = await readDB();
  if (!db.caixaStatus) db.caixaStatus = {};
  const key = `${board}:${date}`;
  if (!db.caixaStatus[key]) db.caixaStatus[key] = { alertasTicked: [], vendasOk: false, cartoesOk: false, vendedoresOk: false, fechado: false };
  const entry = db.caixaStatus[key];
  if (!Array.isArray(entry.alertasTicked)) entry.alertasTicked = [];

  if (action === 'tickAlerta' && doc) {
    if (!entry.alertasTicked.includes(doc)) entry.alertasTicked.push(doc);
  } else if (action === 'untickAlerta' && doc) {
    entry.alertasTicked = entry.alertasTicked.filter(d => d !== doc);
  } else if (action === 'setVendasOk') {
    entry.vendasOk = !!ok;
    if (entry.vendasOk) { entry.vendasOkBy = user.name || user.login; entry.vendasOkTs = new Date().toISOString(); }
    else { delete entry.vendasOkBy; delete entry.vendasOkTs; if (entry.fechado) { entry.fechado = false; delete entry.fechadoBy; delete entry.fechadoTs; } }
  } else if (action === 'setCartoesOk') {
    entry.cartoesOk = !!ok;
    if (entry.cartoesOk) { entry.cartoesOkBy = user.name || user.login; entry.cartoesOkTs = new Date().toISOString(); }
    else { delete entry.cartoesOkBy; delete entry.cartoesOkTs; if (entry.fechado) { entry.fechado = false; delete entry.fechadoBy; delete entry.fechadoTs; } }
  } else if (action === 'setVendedoresOk') {
    entry.vendedoresOk = !!ok;
    if (entry.vendedoresOk) { entry.vendedoresOkBy = user.name || user.login; entry.vendedoresOkTs = new Date().toISOString(); }
    else { delete entry.vendedoresOkBy; delete entry.vendedoresOkTs; if (entry.fechado) { entry.fechado = false; delete entry.fechadoBy; delete entry.fechadoTs; } }
  } else if (action === 'setFormasOk') {
    // legado — mantém compatibilidade
    entry.formasOk = !!ok;
  }
  await writeDB(db);
  res.json({ ok: true, status: entry });
});

// ── POST /api/caixa-fechar ────────────────────────────────────────────────
app.post('/api/caixa-fechar', requireAuth, async (req, res) => {
  const user = req.session.user;
  const isAdmin = !user.board || user.board === 'escritorio';
  if (!isAdmin) return res.status(403).json({ error: 'Sem permissão' });
  const { board, date, totalAlertas } = req.body;
  if (!board || !date) return res.status(400).json({ error: 'Parâmetros inválidos' });
  const db = await readDB();
  if (!db.caixaStatus) db.caixaStatus = {};
  const key = `${board}:${date}`;
  if (!db.caixaStatus[key]) db.caixaStatus[key] = { alertasTicked: [], vendasOk: false, cartoesOk: false, vendedoresOk: false, fechado: false };
  const entry = db.caixaStatus[key];
  const semVendas = req.body.qtdVendas === 0;
  if (!entry.vendasOk || (!entry.cartoesOk && !semVendas))
    return res.status(400).json({ error: 'Conclua os passos da rotina (Vendas, Cartões) antes de fechar.' });
  entry.fechado = true;
  entry.fechadoBy = user.name || user.login;
  entry.fechadoTs = new Date().toISOString();
  await writeDB(db);
  res.json({ ok: true, status: entry });
});

// ── GET /api/caixa-mes?board=X&month=YYYY-MM ─────────────────────────────
// Retorna status de cada dia do mês para uma loja
app.get('/api/caixa-mes', requireAuth, async (req, res) => {
  const { board, month } = req.query;
  if (!board || !month) return res.status(400).json({ error: 'board e month obrigatórios' });
  const db = await readDB();
  const allStatus = db.caixaStatus || {};
  const days = {};
  for (const [key, entry] of Object.entries(allStatus)) {
    if (!key.startsWith(board + ':')) continue;
    const date = key.split(':')[1];
    if (!date || !date.startsWith(month)) continue;
    days[date] = {
      fechado:            entry.fechado       || false,
      vendasOk:           entry.vendasOk      || false,
      cartoesOk:          entry.cartoesOk     || false,
      vendedoresOk:       entry.vendedoresOk  || false,
      alertasTickedCount: (entry.alertasTicked || []).length,
    };
  }
  res.json({ board, month, days });
});

// ── GET /api/caixa-resumo?month=YYYY-MM ──────────────────────────────────
// Retorna por loja: quantos dias do mês têm caixa fechado vs abertos
app.get('/api/caixa-resumo', requireAuth, async (req, res) => {
  const month = req.query.month || new Date().toISOString().slice(0, 7);
  const db = await readDB();
  const allStatus = db.caixaStatus || {};
  const storeKeys = ['delrey','minas','contagem','estacao','tommy','lez'];

  // Calcula quantos dias já se passaram no mês (até hoje, horário BRT)
  const nowBRT = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const todayStr = nowBRT.toISOString().slice(0, 10); // YYYY-MM-DD
  const [yr, mo] = month.split('-').map(Number);
  const daysInMonth = new Date(yr, mo, 0).getDate();
  const currentMonth = `${nowBRT.getUTCFullYear()}-${String(nowBRT.getUTCMonth()+1).padStart(2,'0')}`;
  // d-1: só conta até ontem — hoje ainda não pode ter caixa fechado
  const daysSoFar = month === currentMonth
    ? Math.max(0, Math.min(nowBRT.getUTCDate() - 1, daysInMonth))
    : (month < currentMonth ? daysInMonth : 0);

  const result = {};
  for (const board of storeKeys) {
    let fechados = 0;
    for (const [key, entry] of Object.entries(allStatus)) {
      if (!key.startsWith(board + ':')) continue;
      const date = key.split(':')[1];
      if (!date || !date.startsWith(month)) continue;
      if (entry.fechado) fechados++;
    }
    const abertos = Math.max(0, daysSoFar - fechados);
    result[board] = { fechados, abertos };
  }
  res.json({ month, stores: result });
});

// ── GET /api/microvix/cartoes-debug?board=delrey&date=2026-06-03 ──────────
// Retorna amostra bruta do LinxMovimentoCartoes para diagnóstico
app.get('/api/microvix/cartoes-debug', requireAdmin, async (req, res) => {
  try {
    const board = req.query.board || 'delrey';
    const date  = req.query.date || new Date().toISOString().slice(0, 10);
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado` });
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;

    const { fetchMovimento, fetchMovimentoPlanos, parseBrNum } = require('./services/microvix');

    const [movRows, planoRows] = await Promise.all([
      fetchMovimento(cnpj, date, date, chave).catch(() => []),
      fetchMovimentoPlanos(cnpj, date, date, chave).catch(() => []),
    ]);

    // Constrói identMap com MESMO filtro do endpoint principal
    const cnpjClean2 = cnpj.replace(/\D/g, '');
    const identMap2 = {};
    const docMap2 = {};
    const droppedDocs = [];
    for (const r of movRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      if (rowCnpj && rowCnpj !== cnpjClean2) continue;
      if (r.cancelado === 'S' || r.cancelado === '1') continue;
      const op = (r.operacao || '').trim().toUpperCase();
      if (op !== 'S' && op !== 'DS') continue;
      const serie = String(r.serie || r.serie_documento || r.num_serie || '').trim();
      const doc   = String(r.documento || '').trim();
      const ident = String(r.identificador || '').trim();
      if (serie === '999' || (serie === '4' && op !== 'DS')) {
        droppedDocs.push({ doc, serie, op, ident: ident.slice(0, 8) + '...', razao: serie === '999' ? 'serie999' : 'serie4' });
        continue;
      }
      if (doc) {
        docMap2[doc] = { serie, op };
        if (ident) identMap2[ident] = doc;
      }
    }

    // Verifica cada linha de plano: linka ou não
    const linkReport = planoRows.map(r => {
      const ident  = String(r.identificador || '').trim();
      const doc    = (ident && identMap2[ident]) || '';
      const linked = !!(doc && docMap2[doc]);
      return {
        desc_plano: r.desc_plano,
        forma_pgto: r.forma_pgto,
        tipo_transacao: r.tipo_transacao,
        identificador: ident.slice(0, 8) + '...',
        doc_encontrado: doc || '—',
        linked,
      };
    });

    res.json({
      movRows: movRows.length,
      identMapSize: Object.keys(identMap2).length,
      planoRows: planoRows.length,
      droppedBySerie: droppedDocs,
      linkReport,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/microvix/caixa-debug?board=contagem&date=2026-05-02 ─────────
// Mostra exatamente o que seria somado para dinheiro e sangria em um dia específico
app.get('/api/microvix/caixa-debug', requireAdmin, async (req, res) => {
  try {
    const board = req.query.board || 'delrey';
    const date  = req.query.date || new Date().toISOString().slice(0, 10);
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado` });
    const chave    = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const cnpjClean = cnpj.replace(/\D/g, '');
    const { fetchMovimento, fetchSangrias, parseBrNum } = require('./services/microvix');

    function extractDay(s) {
      const str = String(s || '').trim();
      const m1 = str.match(/^(\d{2})\/\d{2}\/\d{4}/);
      if (m1) return parseInt(m1[1]);
      const m2 = str.match(/^\d{4}-\d{2}-(\d{2})/);
      if (m2) return parseInt(m2[1]);
      return null;
    }
    const targetDay = parseInt(date.slice(8, 10));
    const dtIni = date.slice(0, 8) + '01';
    const dtFin = date;

    // --- Dinheiro ---
    const movRows   = await fetchMovimento(cnpj, dtIni, dtFin, chave);
    const seenDocs  = new Set();
    const dinheiroRows = [];
    let totalDinheiro = 0;
    for (const r of movRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      const day     = extractDay(r.data_documento || r.data_emissao || '');
      if (day !== targetDay) continue;
      const doc     = String(r.documento || '').trim();
      const serie   = String(r.serie || r.serie_documento || r.num_serie || '').trim();
      const isCancelled = r.cancelado === 'S' || r.cancelado === '1';
      const isDev   = r.operacao === 'DS';
      const isWrongOp  = r.operacao !== 'S' && r.operacao !== 'DS';
      const isSerie999 = serie === '999';
      const isSerie4S  = serie === '4' && !isDev;
      const isNotSummed = (r.soma_relatorio || 'S').toUpperCase() === 'N';
      const isDup   = seenDocs.has(doc);
      const val     = parseBrNum(r.total_dinheiro || '0');
      const sign    = isDev ? -1 : 1;
      const cnpjMatch = !rowCnpj || rowCnpj === cnpjClean;
      const counted = cnpjMatch && !isCancelled && !isWrongOp && !isSerie999 && !isSerie4S && !isNotSummed && !isDup && val !== 0;
      dinheiroRows.push({ doc, serie, data_documento: r.data_documento, cnpj_emp: r.cnpj_emp, cancelado: r.cancelado, operacao: r.operacao, total_dinheiro: r.total_dinheiro, soma_relatorio: r.soma_relatorio, _cnpjMatch: cnpjMatch, _isDup: isDup, _isCancelled: isCancelled, _isDev: isDev, _isSerie999: isSerie999, _isSerie4S: isSerie4S, _isNotSummed: isNotSummed, _counted: counted });
      if (counted) { seenDocs.add(doc); totalDinheiro += sign * val; }
      else if (!isDup) seenDocs.add(doc);
    }

    // --- Sangrias ---
    const sgRows = await fetchSangrias(cnpj, dtIni, dtFin, chave);
    const sangriaRows = [];
    let totalSangria = 0;
    for (const r of sgRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      const day     = extractDay(r.data || '');
      if (day !== targetDay) continue;
      const isCancelled = r.cancelado === 'S' || r.cancelado === '1';
      const val     = parseBrNum(r.valor || '0');
      const cnpjMatch = !rowCnpj || rowCnpj === cnpjClean;
      sangriaRows.push({ data: r.data, cnpj_emp: r.cnpj_emp, valor: r.valor, cancelado: r.cancelado, desc_historico: r.desc_historico, _cnpjMatch: cnpjMatch, _isCancelled: isCancelled, _counted: cnpjMatch && !isCancelled && val > 0 });
      if (cnpjMatch && !isCancelled && val > 0) totalSangria += val;
    }

    res.json({ board, cnpjClean, date, targetDay, totalDinheiro, totalSangria, dinheiroRows: dinheiroRows.filter(r => r.data_documento), sangriaRows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/microvix/caixa-probe?board=delrey&ini=YYYY-MM-DD&fin=YYYY-MM-DD ──
// Testa múltiplos nomes de comando para descobrir os corretos de pagamentos/sangrias
app.get('/api/microvix/caixa-probe', requireAdmin, async (req, res) => {
  try {
    const board = req.query.board || 'delrey';
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado` });
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const today = new Date().toISOString().slice(0, 10);
    const ini   = req.query.ini || new Date(Date.now() - 3 * 86400_000).toISOString().slice(0, 10);
    const fin   = req.query.fin || today;

    const { buildRequest, postRequest, parseCsv } = require('./services/microvix');
    const extraParams = [{ id: 'data_inicial', valor: ini }, { id: 'data_fim', valor: fin }];

    async function tryCmd(cmd) {
      const raw = await postRequest(buildRequest(cmd, cnpj, extraParams, chave), 15_000);
      if (raw.includes('<ResponseSuccess>False</ResponseSuccess>')) {
        const msg = (raw.match(/<Message>([^<]+)<\/Message>/) || [])[1] || 'erro';
        return { ok: false, msg };
      }
      const rows = parseCsv(raw);
      return { ok: true, rows: rows.length, fields: rows[0] ? Object.keys(rows[0]) : [], sample: rows.slice(0, 3) };
    }

    const pagCandidates = [
      'LinxMovimentoPlanos', 'LinxFormasPagamentos', 'LinxFormaPagamento',
      'LinxMovimentoFormasPagamentos', 'LinxPagamentos', 'LinxMovimentoPagto',
    ];
    const sangriaCandidates = [
      'LinxSangriaSuprimentos', 'LinxSangrias', 'LinxSangria',
      'LinxMovimentoSangria', 'LinxSangriasCaixa',
    ];
    const cartoesCandidates = [
      'LinxMovimentoCartoes', 'LinxMovimentoCartao', 'LinxCartoes', 'LinxCartao',
      'LinxMovimentoBandeiras', 'LinxBandeiras', 'LinxMovimentoCartoesBandeiras',
      'LinxPagamentosCartoes', 'LinxNFCartoes',
    ];

    const result = { pagamentos: {}, sangrias: {}, cartoes: {} };
    for (const cmd of pagCandidates) {
      result.pagamentos[cmd] = await tryCmd(cmd).catch(e => ({ ok: false, msg: e.message }));
    }
    for (const cmd of sangriaCandidates) {
      result.sangrias[cmd] = await tryCmd(cmd).catch(e => ({ ok: false, msg: e.message }));
    }
    for (const cmd of cartoesCandidates) {
      result.cartoes[cmd] = await tryCmd(cmd).catch(e => ({ ok: false, msg: e.message }));
    }

    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/boletas ─────────────────────────────────────────────────────
app.get('/api/boletas', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.boletas || []);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/boletas ─────────────────────────────────────────────────────
app.post('/api/boletas', requireAuth, async (req, res) => {
  try {
    const { board } = req.body;
    if (!board || !BOARDS.includes(board)) return res.status(400).json({ error: 'Loja inválida' });
    const origemVal = req.body.origem === 'loja' ? 'loja' : 'cliente';
    if (origemVal === 'cliente' && !req.body.nome?.trim()) return res.status(400).json({ error: 'Nome obrigatório' });
    const db = await readDB();
    if (!db.boletas)   db.boletas   = [];
    if (!db.boletaSeq) db.boletaSeq = {};
    if (!db.boletaSeq[board]) db.boletaSeq[board] = 0;
    db.boletaSeq[board]++;
    const fields = ['origem','nome','cpf','endereco','numeroEnd','compl','bairro','cep','cidade','tel','email',
                    'produto','tamanho','ref','codigo','cor','fabricante','doc','dataCompra','defeito','dataEntregue'];
    const boleta = { id: nextId(db), numero: db.boletaSeq[board], board, status: 'pendente',
                     createdAt: new Date().toISOString(),
                     createdBy: req.session.user.label || req.session.user.username };
    fields.forEach(f => { boleta[f] = (req.body[f] || '').toString().trim() || null; });
    db.boletas.push(boleta);
    await writeDB(db);
    res.json(boleta);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PATCH /api/boletas/:id ────────────────────────────────────────────────
app.patch('/api/boletas/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    const b  = (db.boletas || []).find(x => x.id === id);
    if (!b) return res.status(404).json({ error: 'Boleta não encontrada' });
    const fields = ['origem','nome','cpf','endereco','numeroEnd','compl','bairro','cep','cidade','tel','email',
                    'produto','tamanho','ref','codigo','cor','fabricante','doc','dataCompra','defeito','dataEntregue'];
    fields.forEach(f => { if (f in req.body) b[f] = req.body[f] || null; });
    if (req.body.status) {
      b.status = req.body.status;
      if (req.body.status === 'resolvido' && !b.resolvedAt) {
        b.resolvedAt = new Date().toISOString();
        b.resolvedBy = req.session.user.label || req.session.user.username;
      } else if (req.body.status === 'perdido') {
        b.perdidoAt     = new Date().toISOString();
        b.perdidoBy     = req.session.user.label || req.session.user.username;
        b.perdidoMotivo = req.body.perdidoMotivo || null;
      } else if (req.body.status === 'pendente') {
        b.resolvedAt = null;
        b.resolvedBy = null;
        b.perdidoAt = null;
        b.perdidoBy = null;
        b.perdidoMotivo = null;
      }
    }
    // Pipeline de devolução
    const by = req.session.user.label || req.session.user.username;
    if (req.body.etapa === 'ressarcimento') {
      if (!req.body.data) return res.status(400).json({ error: 'Data obrigatória' });
      b.ressarcimento = { data: req.body.data, tipo: req.body.tipo || '', obs: req.body.obs || '', by, at: new Date().toISOString() };
    } else if (req.body.etapa === 'envioFabrica') {
      if (!req.body.data) return res.status(400).json({ error: 'Data obrigatória' });
      b.envioFabrica = { data: req.body.data, obs: req.body.obs || '', by, at: new Date().toISOString() };
    } else if (req.body.etapa === 'creditoFornecedor') {
      if (!req.body.data) return res.status(400).json({ error: 'Data obrigatória' });
      b.creditoFornecedor = { data: req.body.data, valor: parseFloat(req.body.valor) || 0, obs: req.body.obs || '', by, at: new Date().toISOString() };
    }
    await writeDB(db);
    res.json(b);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/boletas/:id ───────────────────────────────────────────────
app.delete('/api/boletas/:id', requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id);
    const db = await readDB();
    db.boletas = (db.boletas || []).filter(x => x.id !== id);
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/layout ───────────────────────────────────────────────────────
app.get('/api/layout', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    const { username } = req.session.user;
    res.json((db.layouts || {})[username] || null);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/layout ────────────────────────────────────────────────────────
app.put('/api/layout', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    const { username } = req.session.user;
    if (!db.layouts) db.layouts = {};
    db.layouts[username] = req.body.layout;
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/historico ─────────────────────────────────────────────────────
app.get('/api/historico', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.historico || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Microvix sync routes ───────────────────────────────────────────────────
const MX_INTERVAL_MS    = parseInt(process.env.MICROVIX_INTERVAL_MIN    || '5')  * 60 * 1000;
// O sync de d-1 não precisa da mesma cadência do dia corrente: o dia anterior
// já fechou e a conferência de 30 dias roda 1× por dia por cima dele.
const MX_INTERVAL_D1_MS = parseInt(process.env.MICROVIX_INTERVAL_D1_MIN || '60') * 60 * 1000;
const MX_INTERVAL_30D_MS = 24 * 60 * 60 * 1000; // conferência 30d: 1× por dia

// GET  /api/microvix/status  → last sync info
app.get('/api/microvix/status', requireAuth, async (req, res) => {
  const db = await readDB();
  res.json(getStatus(db));
});

// ── Consumo da WebAPI: contador que sobrevive a restart ────────────────────
// A instância reinicia várias vezes ao dia, então o contador em memória sozinho
// nunca fecharia o total do dia. O serviço acumula deltas; aqui eles viram $inc
// numa doc por dia — vários restarts somam em vez de sobrescrever.
const MX_USO_COL = 'microvixUso';
const _mxCampoOk = s => String(s).replace(/[^A-Za-z0-9_]/g, '_');

async function _flushUsoMicrovix() {
  if (!mongoDb) return;
  const deltas = require('./services/microvix').coletarDeltas();
  for (const d of deltas) {
    const inc = {
      requisicoes: d.requisicoes, cacheHits: d.cacheHits,
      dedupe: d.dedupe, erros: d.erros,
    };
    for (const [cmd, v] of Object.entries(d.porComando)) {
      const c = _mxCampoOk(cmd);
      inc[`porComando.${c}.req`]    = v.req;
      inc[`porComando.${c}.cache`]  = v.cache;
      inc[`porComando.${c}.dedupe`] = v.dedupe;
    }
    for (const [h, n] of Object.entries(d.porHora)) inc[`porHora.${h}`] = n;
    await mongoDb.collection(MX_USO_COL).updateOne(
      { _id: d.dia },
      { $inc: inc, $set: { at: new Date() } },
      { upsert: true },
    );
  }
}

// GET /api/microvix/uso → consumo do dia na WebAPI (plano tem limite diário)
app.get('/api/microvix/uso', requireAdmin, async (req, res) => {
  const { getUso } = require('./services/microvix');
  const memoria = getUso();
  const limite  = parseInt(process.env.MICROVIX_LIMITE_DIA || '15000');
  const intervalos = { hojeMin: MX_INTERVAL_MS / 60000, d1Min: MX_INTERVAL_D1_MS / 60000 };

  // Sem MongoDB não há como somar os restarts — devolve só o processo atual
  if (!mongoDb) {
    return res.json({ ...memoria, persistido: false, limite,
      usoPct: limite ? Math.round(memoria.requisicoes / limite * 100) : null, intervalos });
  }

  try {
    await _flushUsoMicrovix();   // grava o que ainda está em memória antes de ler
    const dia  = memoria.dia;
    const col  = mongoDb.collection(MX_USO_COL);
    const doc  = await col.findOne({ _id: dia }) || {};
    const hist = await col.find({}, { projection: { requisicoes: 1, cacheHits: 1, dedupe: 1 } })
      .sort({ _id: -1 }).limit(8).toArray();

    const req_ = doc.requisicoes || 0, ch = doc.cacheHits || 0, dd = doc.dedupe || 0;
    const economizadas = ch + dd;
    const brutas       = req_ + economizadas;
    const porComando = Object.entries(doc.porComando || {})
      .map(([comando, v]) => ({ comando, req: v.req || 0, cache: v.cache || 0, dedupe: v.dedupe || 0 }))
      .sort((a, b) => b.req - a.req);

    res.json({
      dia, persistido: true,
      requisicoes: req_,               // total do dia, somando todos os restarts
      cacheHits: ch, dedupe: dd, erros: doc.erros || 0,
      economizadas, semOtimizacao: brutas,
      reducaoPct: brutas ? Math.round(economizadas / brutas * 100) : 0,
      limite, usoPct: limite ? Math.round(req_ / limite * 100) : null,
      porComando, porHora: doc.porHora || {},
      cacheEntradas: memoria.cacheEntradas, cacheMB: memoria.cacheMB,
      desdeUltimoRestart: memoria.requisicoes,
      historico: hist.map(h => ({ dia: h._id, requisicoes: h.requisicoes || 0,
                                  economizadas: (h.cacheHits || 0) + (h.dedupe || 0) })),
      intervalos,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/microvix/cache/limpar → descarta o cache de respostas
app.post('/api/microvix/cache/limpar', requireAdmin, (req, res) => {
  const { limparCache } = require('./services/microvix');
  res.json(limparCache());
});

// POST /api/microvix/sync    → manual trigger
app.post('/api/microvix/sync', requireAuth, async (req, res) => {
  try {
    // Sync manual é "quero ver agora": descarta o cache de respostas antes
    require('./services/microvix').limparCache();
    const result = await runSync(readDB, writeDB);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// POST /api/microvix/sync-retroativo  { de, ate, boards? }
app.post('/api/microvix/sync-retroativo', requireAuth, async (req, res) => {
  try {
    const { de, ate, boards } = req.body || {};
    if (!de || !ate) return res.status(400).json({ error: 'Informe de e ate (YYYY-MM-DD)' });
    // Retroativo costuma ser "corrigi algo no Microvix, roda de novo" — sem
    // limpar o cache o período fechado voltaria da resposta guardada
    require('./services/microvix').limparCache();
    const result = await runSyncRetroativo(readDB, writeDB, de, ate, boards);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

// GET /api/microvix/wsdl     → fetch raw WSDL from Microvix (debug)
app.get('/api/microvix/wsdl', requireAuth, async (req, res) => {
  const https = require('https');
  https.get('https://webapi.microvix.com.br/1.0/api/integracao?wsdl', r => {
    let data = '';
    r.on('data', c => data += c);
    r.on('end', () => res.type('text/plain').send(data.slice(0, 5000)));
  }).on('error', e => res.status(500).send(e.message));
});

// helper: first CNPJ from MICROVIX_LOJAS
function firstCnpj() {
  try { return Object.values(JSON.parse(process.env.MICROVIX_LOJAS || '{}'))[0] || ''; }
  catch { return ''; }
}

// GET /api/microvix/funcionarios-raw → diagnóstico: campos e primeiras linhas do LinxFuncionarios
app.get('/api/microvix/funcionarios-raw', requireAdmin, async (req, res) => {
  try {
    const { fetchFuncionarios } = require('./services/microvix');
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const result = {};
    for (const [board, cnpj] of Object.entries(lojas)) {
      const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
      try {
        const rows = await fetchFuncionarios(cnpj.replace(/\D/g, ''), chave);
        result[board] = { count: rows.length, fields: rows[0] ? Object.keys(rows[0]) : [], sample: rows.slice(0, 3) };
      } catch (e) {
        result[board] = { error: e.message };
      }
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/microvix/raw     → returns raw rows for debugging field names
app.post('/api/microvix/raw', requireAuth, async (req, res) => {
  try {
    const { fetchMovimento } = require('./services/microvix');
    const cnpj = req.body?.cnpj || firstCnpj();
    if (!cnpj) return res.status(400).json({ error: 'MICROVIX_LOJAS não configurado' });
    const today = new Date().toISOString().slice(0, 10);
    const rows  = await fetchMovimento(cnpj, today, today);
    res.json({ date: today, count: rows.length, sample: rows.slice(0, 3) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/microvix/raw      → TEMP debug (sem auth, remove depois)
app.get('/api/microvix/raw', requireAdmin, async (req, res) => {
  try {
    const { fetchMovimento } = require('./services/microvix');
    const cnpj = req.query.cnpj || firstCnpj();
    if (!cnpj) return res.status(400).json({ error: 'MICROVIX_LOJAS não configurado' });
    const today = new Date().toISOString().slice(0, 10);
    const ini = req.query.ini || today;
    const fin = req.query.fin || today;
    const vend = req.query.vend || null;
    let rows = await fetchMovimento(cnpj, ini, fin);
    if (vend) rows = rows.filter(r => String(r.cod_vendedor || '').trim() === vend);
    res.json({ ini, fin, count: rows.length, sample: rows.slice(0, 10), fields: rows[0] ? Object.keys(rows[0]) : [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/microvix/lojas    → TEMP: testa LinxLojas (só chave, sem CNPJ)
app.get('/api/microvix/lojas', requireAdmin, async (req, res) => {
  const https = require('https');
  const chave = process.env.MICROVIX_CHAVE;
  const cnpj  = (process.env.MICROVIX_CNPJ || '').replace(/\D/g, '');
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<LinxMicrovix>
  <Authentication user="linx_export" password="linx_export" />
  <ResponseFormat>csv</ResponseFormat>
  <Command>
    <Name>LinxLojas</Name>
    <Parameters>
      <Parameter id="chave">${chave}</Parameter>
      <Parameter id="cnpjEmp">${cnpj}</Parameter>
    </Parameters>
  </Command>
</LinxMicrovix>`;
  console.log('[Microvix/lojas] XML:\n', xml);
  const buf = Buffer.from(xml, 'utf-8');
  const req2 = https.request({ hostname: 'webapi.microvix.com.br', path: '/1.0/api/integracao', method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', 'Content-Length': buf.length } }, r => {
    const chunks = [];
    r.on('data', c => chunks.push(c));
    r.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf-8');
      console.log('[Microvix/lojas] Resposta:\n', body.slice(0, 2000));
      res.type('text/plain').send(body);
    });
  });
  req2.on('error', e => res.status(500).send(e.message));
  req2.write(buf);
  req2.end();
});

// GET /api/microvix/teste → TEMP: envia XML customizável via query string
// ?cmd=LinxMovimento&params=chave,cnpjEmp,dt_ini,dt_fin&ini=01/05/2026&fin=20/05/2026
app.get('/api/microvix/teste', requireAdmin, async (req, res) => {
  const https = require('https');
  const chave  = process.env.MICROVIX_CHAVE;
  const cnpj   = (req.query.cnpj || firstCnpj() || '').replace(/\D/g, '');
  const cmd    = req.query.cmd  || 'LinxMovimento';
  const ini    = req.query.ini  || '01/05/2026';
  const fin    = req.query.fin  || '20/05/2026';
  const portal = req.query.portal || '9425';

  // Build params based on ?p= list e.g. ?p=chave,cnpjEmp,dt_ini,dt_fin
  const pList  = (req.query.p || 'chave,cnpjEmp,dt_ini,dt_fin').split(',');
  const pMap   = { chave, cnpjEmp: cnpj, portal, dt_ini: ini, dt_fin: fin, data_inicial: ini, data_fim: fin, empresa: '1' };
  const pXml   = pList.map(k => `      <Parameter id="${k}">${pMap[k] ?? ''}</Parameter>`).join('\n');

  const xml = `<?xml version="1.0" encoding="utf-8"?>
<LinxMicrovix>
  <Authentication user="linx_export" password="linx_export" />
  <ResponseFormat>csv</ResponseFormat>
  <Command>
    <Name>${cmd}</Name>
    <Parameters>
${pXml}
    </Parameters>
  </Command>
</LinxMicrovix>`;
  console.log('[Microvix/teste] XML:\n', xml);
  const buf = Buffer.from(xml, 'utf-8');
  const req2 = https.request({ hostname: 'webapi.microvix.com.br', path: '/1.0/api/integracao', method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', 'Content-Length': buf.length } }, r => {
    const chunks = [];
    r.on('data', c => chunks.push(c));
    r.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf-8');
      console.log('[Microvix/teste] Resposta:\n', body.slice(0, 3000));
      res.type('text/plain').send(body);
    });
  });
  req2.on('error', e => res.status(500).send(e.message));
  req2.write(buf);
  req2.end();
});

// GET /api/microvix/lojas-emp → TEMP: analisa empresa/deposito nos movimentos
app.get('/api/microvix/lojas-emp', requireAdmin, async (req, res) => {
  try {
    const { fetchMovimento } = require('./services/microvix');
    const cnpj = process.env.MICROVIX_CNPJ;
    const rows = await fetchMovimento(cnpj, '2026-05-01', '2026-05-19');
    const combos = {};
    for (const r of rows) {
      const k = `empresa=${r.empresa} deposito=${r.deposito}`;
      if (!combos[k]) combos[k] = { empresa: r.empresa, deposito: r.deposito, count: 0 };
      combos[k].count++;
    }
    res.json({ total: rows.length, groups: Object.values(combos).sort((a,b) => b.count - a.count) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/microvix/conferencia?de=2026-05-01&ate=2026-05-20&board=delrey
app.get('/api/microvix/conferencia', requireAdmin, async (req, res) => {
  try {
    const { fetchMovimento, fetchVendedores, parseBrNum } = require('./services/microvix');
    const board  = req.query.board || 'delrey';
    const dtIni  = req.query.de    || '2026-05-01';
    const dtFin  = req.query.ate   || new Date().toISOString().slice(0, 10);

    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado em MICROVIX_LOJAS` });

    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;

    // 1. Vendor map from Microvix
    const vendRows = await fetchVendedores(cnpj, chave);
    const vendMap  = {}; // cod → nome
    for (const v of vendRows) vendMap[String(v.cod_vendedor).trim()] = v.nome_vendedor;

    // 2. Movements from Microvix
    const rows = await fetchMovimento(cnpj, dtIni, dtFin, chave);
    const mxAgg = {}; // "date|cod" → { date, cod, nome, value, pecas, docs }
    for (const row of rows) {
      if (row.cancelado === 'S' || row.cancelado === '1') continue;
      const cod  = String(row.cod_vendedor || '').trim();
      const date = (() => { const p=(row.data_documento||'').slice(0,10); const [d,m,y]=p.split('/'); return y?`${y}-${m}-${d}`:null; })();
      if (!date || !cod) continue;
      const key = `${date}|${cod}`;
      if (!mxAgg[key]) mxAgg[key] = { date, cod, nome: vendMap[cod]||cod, value: 0, pecas: 0, docs: new Set() };
      mxAgg[key].value += parseBrNum(row.valor_total);
      mxAgg[key].pecas += parseInt(row.quantidade||0)||0;
      mxAgg[key].docs.add(row.documento);
    }

    // 3. System data (vsales)
    const db = await readDB();
    const employees = (db.employees||[]).filter(e => e.board === board && !e.inativo);
    const vsales = db.vsales || {};
    // Build sys map: "date|microvixCod" → { value, pecas }
    const sysAgg = {};
    for (const emp of employees) {
      if (!emp.microvixCod) continue;
      // find all vsales keys for this employee in the date range
      const prefix = `2026-05-${board}-${emp.id}`;
      for (const [vsKey, vsd] of Object.entries(vsales)) {
        if (!vsKey.includes(`-${board}-${emp.id}`)) continue;
        for (const [date, entry] of Object.entries(vsd.entries || {})) {
          if (date < dtIni || date > dtFin) continue;
          const key = `${date}|${emp.microvixCod}`;
          sysAgg[key] = { date, cod: emp.microvixCod, nome: emp.name, value: entry.value||0, pecas: entry.pecas||0 };
        }
      }
    }

    // 4. Build comparison
    const allKeys = new Set([...Object.keys(mxAgg), ...Object.keys(sysAgg)]);
    const rows2 = [];
    for (const key of [...allKeys].sort()) {
      const mx  = mxAgg[key];
      const sys = sysAgg[key];
      const mxVal  = mx  ? parseFloat(mx.value.toFixed(2))  : 0;
      const sysVal = sys ? parseFloat(sys.value||0)          : 0;
      const diff   = parseFloat((sysVal - mxVal).toFixed(2));
      rows2.push({
        date:    mx?.date || sys?.date,
        cod:     mx?.cod  || sys?.cod,
        nome:    mx?.nome || sys?.nome,
        mx_valor:  mxVal,
        mx_pecas:  mx?.pecas || 0,
        sys_valor: sysVal,
        sys_pecas: sys?.pecas || 0,
        diff,
        ok: Math.abs(diff) < 0.1,
      });
    }

    res.json({ de: dtIni, ate: dtFin, board, total: rows2.length, rows: rows2 });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/microvix/import-vendedores ──────────────────────────────────
// Cria funcionários no sistema para vendedores ativos do Microvix que ainda não existem.
app.post('/api/microvix/import-vendedores', requireAdmin, async (req, res) => {
  const { fetchVendedores } = require('./services/microvix');

  function toTitleCase(str) {
    const preps = new Set(['de','da','do','dos','das','e','a','o','os','as','em','no','na','nos','nas','por','para','com','sem']);
    return str.toLowerCase().split(' ').map((w, i) =>
      (i > 0 && preps.has(w)) ? w : w.charAt(0).toUpperCase() + w.slice(1)
    ).join(' ');
  }
  function normName(s) {
    return (s || '').toLowerCase().trim().normalize('NFD').replace(/[̀-ͯ]/g, '');
  }

  try {
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const { board: boardFilter } = req.body || {};
    const targets = boardFilter
      ? (lojas[boardFilter] ? { [boardFilter]: lojas[boardFilter] } : {})
      : lojas;
    if (!Object.keys(targets).length)
      return res.status(400).json({ error: 'Board não encontrado em MICROVIX_LOJAS' });

    const db = await readDB();
    if (!db.employees) db.employees = [];
    const result = { created: [], updated: [], skipped: [], errors: [] };

    for (const [board, cnpj] of Object.entries(targets)) {
      const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
      let rows;
      try { rows = await fetchVendedores(cnpj.replace(/\D/g, ''), chave); }
      catch (e) { result.errors.push(`[${board}] ${e.message}`); continue; }

      for (const v of rows) {
        const ativoRaw = String(v.ativo ?? '1').trim().toLowerCase();
        if (['0','n','false','inativo'].includes(ativoRaw)) continue;

        const cod  = String(v.cod_vendedor || '').trim();
        const nome = (v.nome_vendedor || '').trim();
        if (!cod || !nome) continue;

        const byCod  = db.employees.find(e => e.board === board && e.microvixCod && String(e.microvixCod) === cod);
        const byName = db.employees.find(e => e.board === board && normName(e.name) === normName(nome));
        const existing = byCod || byName;

        if (existing) {
          if (!existing.microvixCod) {
            existing.microvixCod = cod;
            result.updated.push({ board, cod, nome: existing.name });
          } else {
            result.skipped.push({ board, cod, nome: existing.name });
          }
          continue;
        }

        const emp = {
          id: nextId(db),
          name: nome.toUpperCase(),
          apelido: '',
          board,
          microvixCod: cod,
          cpf: '', admissao: '', cargo: 'Vendedor',
          salario: 0, comissaoSemMeta: 0, comissao: 0, comissaoMeta2: 0, comissaoSuper: 0,
          isVendedor: true, inativo: false, desligamento: '',
        };
        db.employees.push(emp);
        result.created.push({ board, cod, nome: emp.name, id: emp.id });
      }
    }

    await writeDB(db);
    res.json({ ok: true, ...result });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// ── POST /api/microvix/sync-photos ────────────────────────────────────────
// Downloads vendor photos from Microvix (LinxFuncionarios) and saves them locally.
app.post('/api/microvix/sync-photos', requireAdmin, async (req, res) => {
  const { fetchFuncionarios } = require('./services/microvix');
  const https2 = require('https');
  const http2  = require('http');

  function normName(s) {
    return (s || '').toLowerCase().trim().normalize('NFD').replace(/[̀-ͯ]/g, '');
  }

  // Download a URL to a local file path, following up to 5 redirects
  function downloadUrl(url, dest, redirects = 0) {
    return new Promise((resolve, reject) => {
      if (redirects > 5) return reject(new Error('Too many redirects'));
      const getter = url.startsWith('https') ? https2 : http2;
      getter.get(url, { timeout: 20000 }, res2 => {
        if (res2.statusCode === 301 || res2.statusCode === 302 || res2.statusCode === 307) {
          res2.resume();
          const loc = res2.headers.location;
          if (!loc) return reject(new Error('Redirect sem Location'));
          const next = loc.startsWith('http') ? loc : new URL(loc, url).href;
          return downloadUrl(next, dest, redirects + 1).then(resolve).catch(reject);
        }
        if (res2.statusCode !== 200) {
          res2.resume();
          return reject(new Error(`HTTP ${res2.statusCode} ao baixar foto`));
        }
        const file = fs.createWriteStream(dest);
        res2.pipe(file);
        file.on('finish', () => file.close(resolve));
        file.on('error', err => { try { fs.unlinkSync(dest); } catch {} reject(err); });
      }).on('error', err => { try { fs.unlinkSync(dest); } catch {} reject(err); });
    });
  }

  try {
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    if (!Object.keys(lojas).length) return res.status(400).json({ error: 'MICROVIX_LOJAS não configurado' });

    const { boards: boardFilter } = req.body || {};
    const db        = await readDB();
    const employees = db.employees || [];
    const result    = { updated: 0, skipped: 0, errors: [], fields: null };

    for (const [board, cnpj] of Object.entries(lojas)) {
      if (boardFilter?.length && !boardFilter.includes(board)) continue;
      const cnpjClean = cnpj.replace(/\D/g, '');
      const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;

      let rows;
      try {
        rows = await fetchFuncionarios(cnpjClean, chave);
      } catch (e) {
        result.errors.push(`[${board}] ${e.message}`);
        continue;
      }

      if (!rows.length) continue;
      if (!result.fields) result.fields = Object.keys(rows[0]);
      console.log(`[Microvix/${board}] LinxFuncionarios: ${rows.length} linhas, campos:`, Object.keys(rows[0]).join(', '));

      for (const row of rows) {
        // Detect field names dynamically — Microvix uses different names per version
        const cod      = String(row.cod_vendedor || row.cod_funcionario || row.CodVendedor || row.CodFuncionario || '').trim();
        const nomeRaw  = row.nome_vendedor || row.nome_funcionario || row.NomeVendedor || row.NomeFuncionario || '';
        const fotoUrl  = (row.foto || row.url_foto || row.foto_url || row.FotoUrl || row.Foto || '').trim();

        if (!fotoUrl) { result.skipped++; continue; }
        // Only handle HTTP(S) URLs — skip empty paths or file system paths
        if (!fotoUrl.startsWith('http')) { result.skipped++; continue; }

        // Match employee: prefer microvixCod, fall back to normalized name
        const emp = employees.find(e => e.board === board && !e.inativo && e.microvixCod && String(e.microvixCod) === cod)
          || employees.find(e => e.board === board && !e.inativo && normName(e.name) === normName(nomeRaw));

        if (!emp) {
          console.log(`[Microvix/${board}] Funcionário sem match: cod=${cod} nome="${nomeRaw}"`);
          result.skipped++;
          continue;
        }

        const tmpFile  = path.join(UPLOADS_DIR, `emp-mx-${emp.id}-tmp.jpg`);

        try {
          await downloadUrl(fotoUrl, tmpFile);
          const fileData = fs.readFileSync(tmpFile);
          try { fs.unlinkSync(tmpFile); } catch {}
          const dataUrl = `data:image/jpeg;base64,${fileData.toString('base64')}`;
          await writePhoto(emp.id, dataUrl);
          result.updated++;
          console.log(`[Microvix/${board}] Foto salva: ${emp.name}`);
        } catch (e) {
          result.errors.push(`${emp.name}: ${e.message}`);
          console.error(`[Microvix/${board}] Erro ao baixar foto de ${emp.name}:`, e.message);
        }
      }
    }

    if (result.updated > 0) await writeDB(db);
    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── GET /api/admin/export-data ────────────────────────────────────────────
app.get('/api/admin/export-data', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();
    res.setHeader('Content-Disposition', 'attachment; filename="gestao-data.json"');
    res.json(db);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/admin/import-data ───────────────────────────────────────────
// Mescla vsales (meta.mensal) e months do payload sem sobrescrever employees/users
app.post('/api/admin/import-data', requireAdmin, async (req, res) => {
  try {
    const incoming = req.body;
    if (!incoming || typeof incoming !== 'object')
      return res.status(400).json({ error: 'Payload inválido' });

    const db = await readDB();

    // Mescla vsales: preserva entries locais, importa meta.mensal
    if (incoming.vsales) {
      if (!db.vsales) db.vsales = {};
      for (const [empId, vs] of Object.entries(incoming.vsales)) {
        if (!db.vsales[empId]) db.vsales[empId] = {};
        if (vs.meta) db.vsales[empId].meta = vs.meta;
        if (vs.entries) {
          if (!db.vsales[empId].entries) db.vsales[empId].entries = {};
          Object.assign(db.vsales[empId].entries, vs.entries);
        }
      }
    }

    // Mescla months (pesos diários, metas semanais, etc.)
    if (incoming.months) {
      if (!db.months) db.months = {};
      for (const [mk, mv] of Object.entries(incoming.months)) {
        if (!db.months[mk]) db.months[mk] = mv;
        else db.months[mk] = { ...mv, ...db.months[mk] };
      }
    }

    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Transferências entre lojas ─────────────────────────────────────────────

// GET /api/microvix/estoque-probe?board=delrey → descobre empresa e testa comandos de estoque
app.get('/api/microvix/estoque-probe', requireAdmin, async (req, res) => {
  try {
    const { buildRequest, postRequest, fetchMovimento, parseCsv } = require('./services/microvix');
    const board = req.query.board || 'delrey';
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado` });
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;

    // 1. Descobre o código de empresa a partir de um movimento recente
    const today = new Date().toISOString().slice(0, 10);
    const dtIni = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
    let empresa = null, deposito = null;
    try {
      const movRows = await fetchMovimento(cnpj, dtIni, today, chave);
      if (movRows.length) {
        empresa  = movRows[0].empresa  || null;
        deposito = movRows[0].deposito || null;
      }
    } catch {}

    // 2. Testa cada candidato — sem parâmetros extras e com empresa/deposito
    const stockCmds = [
      'LinxEstoque', 'LinxSaldoEstoque', 'LinxEstoqueDepositos',
      'LinxEstoqueProdutos', 'LinxProdutosEstoque', 'LinxEstoqueAtual',
      'LinxMovimentoEstoque', 'LinxSaldoEstoqueProduto', 'LinxProdutos',
    ];

    async function tryCmd(cmd, extraParams) {
      const raw = await postRequest(buildRequest(cmd, cnpj, extraParams, chave));
      if (raw.includes('<ResponseSuccess>False</ResponseSuccess>')) {
        const msg = (raw.match(/<Message>([^<]+)<\/Message>/) || [])[1] || 'erro';
        return { ok: false, msg };
      }
      const lines = raw.trim().split(/\r?\n/).filter(l => l && !l.startsWith('sep='));
      return { ok: true, rows: lines.length - 1, fields: lines[0] || '' };
    }

    const results = { empresa, deposito, commands: {} };
    for (const cmd of stockCmds) {
      // Tenta sem parâmetros extras
      const r0 = await tryCmd(cmd, []).catch(e => ({ ok: false, msg: e.message }));
      results.commands[cmd] = { noParams: r0 };

      // Tenta com empresa (se descoberta)
      if (empresa) {
        const params = [{ id: 'empresa', valor: empresa }];
        if (deposito) params.push({ id: 'deposito', valor: deposito });
        const r1 = await tryCmd(cmd, params).catch(e => ({ ok: false, msg: e.message }));
        results.commands[cmd].withEmpresa = r1;
      }
    }

    res.json(results);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/microvix/estoque-raw?board=delrey  → debug: campos e primeiras linhas
app.get('/api/microvix/estoque-raw', requireAdmin, async (req, res) => {
  try {
    const { fetchEstoque } = require('./services/microvix');
    const board = req.query.board || 'delrey';
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado em MICROVIX_LOJAS` });
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const today = new Date().toISOString().slice(0, 10);
    const rows  = await fetchEstoque(cnpj, chave, today);
    res.json({ total: rows.length, fields: rows[0] ? Object.keys(rows[0]) : [], sample: rows.slice(0, 5) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/microvix/promocoes-raw?board=delrey  → debug: campos e amostra do LinxProdutosPromocoes
app.get('/api/microvix/promocoes-raw', requireAdmin, async (req, res) => {
  try {
    const { fetchProdutosPromocoes } = require('./services/microvix');
    const board = req.query.board || 'delrey';
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = (lojas[board] || '').replace(/\D/g, '');
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado` });
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const hoje  = new Date().toISOString().slice(0, 10);
    const rows  = await fetchProdutosPromocoes(cnpj, hoje, hoje, chave);
    res.json({ total: rows.length, fields: rows[0] ? Object.keys(rows[0]) : [], sample: rows.slice(0, 5) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/microvix/produtos-raw?board=delrey  → debug: campos do catálogo LinxProdutos
app.get('/api/microvix/produtos-raw', requireAdmin, async (req, res) => {
  try {
    const { fetchProdutos } = require('./services/microvix');
    const board = req.query.board || 'delrey';
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado em MICROVIX_LOJAS` });
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const rows  = await fetchProdutos(cnpj, chave, 0);
    res.json({ total: rows.length, fields: rows[0] ? Object.keys(rows[0]) : [], sample: rows.slice(0, 3) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/debug/tommy-catalog → diagnóstico completo do catálogo Tommy
app.get('/api/debug/tommy-catalog', requireAdmin, async (req, res) => {
  try {
    const lojas  = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpjRaw = lojas['tommy'];
    const cnpj    = (cnpjRaw || '').replace(/\D/g, '');
    const chave   = process.env.MICROVIX_CHAVE_TOMMY || process.env.MICROVIX_CHAVE || '';
    const chaveSource = process.env.MICROVIX_CHAVE_TOMMY ? 'MICROVIX_CHAVE_TOMMY' : 'MICROVIX_CHAVE (fallback)';

    const result = {
      env: {
        MICROVIX_LOJAS_tommy: cnpjRaw || '(não mapeado)',
        cnpj_limpo: cnpj || '(vazio)',
        chave_usada: chave ? chave.slice(0, 8) + '...' : '(não definida)',
        chave_source: chaveSource,
        MICROVIX_CHAVE_TOMMY_definida: !!process.env.MICROVIX_CHAVE_TOMMY,
      },
    };

    if (!cnpj) {
      return res.json({ ...result, status: 'ERRO', erro: 'Tommy não mapeado em MICROVIX_LOJAS' });
    }
    if (!chave) {
      return res.json({ ...result, status: 'ERRO', erro: 'Nenhuma chave Microvix disponível' });
    }

    const { fetchProdutos } = require('./services/microvix');
    const rows = await fetchProdutos(cnpj, chave, 0);

    result.status = rows.length > 0 ? 'OK' : 'VAZIO';
    result.total_rows = rows.length;
    result.fields = rows[0] ? Object.keys(rows[0]) : [];
    result.sample = rows.slice(0, 3);

    // Verifica se setor/marca estão presentes
    const comSetor = rows.filter(r => r.desc_setor).length;
    const comMarca = rows.filter(r => r.desc_marca).length;
    result.stats = { com_setor: comSetor, com_marca: comMarca, sem_setor: rows.length - comSetor };

    // Verifica se o catálogo em memória tem dados Tommy
    const catalogSize = _catalogCache ? Object.keys(_catalogCache).length : 0;
    result.catalog_cache = { total_entradas: catalogSize, cache_ativo: !!_catalogCache };

    res.json(result);
  } catch (e) {
    res.status(500).json({ status: 'ERRO', erro: e.message, stack: e.stack?.split('\n').slice(0,5) });
  }
});

// GET /api/debug/cmv-campos?board=delrey&dtIni=2026-06-01&dtFin=2026-06-01
// Mostra todos os campos de custo disponíveis no LinxMovimento e LinxMovimentoItens
app.get('/api/debug/cmv-campos', requireAdmin, async (req, res) => {
  try {
    const board  = req.query.board  || 'delrey';
    const dtIni  = req.query.dtIni  || new Date().toISOString().slice(0,10);
    const dtFin  = req.query.dtFin  || dtIni;
    const lojas  = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj   = (lojas[board] || '').replace(/\D/g,'');
    const chave  = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado` });

    const { fetchMovimento, fetchMovimentoItens } = require('./services/microvix');
    const [mov, itens] = await Promise.all([
      fetchMovimento(cnpj, dtIni, dtFin, chave).catch(e => ({ error: e.message })),
      fetchMovimentoItens(cnpj, dtIni, dtFin, chave).catch(e => ({ error: e.message })),
    ]);

    const custoCampos = /custo|preco_custo|preco_tabela|preco_unit|valor_unit/i;

    const movSample   = Array.isArray(mov)   ? mov.find(r => r.operacao === 'S') || mov[0] : mov;
    const itensSample = Array.isArray(itens) ? itens[0] : itens;

    const movCustoFields   = movSample   && !movSample.error   ? Object.entries(movSample).filter(([k]) => custoCampos.test(k))   : [];
    const itensCustoFields = itensSample && !itensSample.error ? Object.entries(itensSample).filter(([k]) => custoCampos.test(k)) : [];

    res.json({
      board, dtIni, dtFin,
      LinxMovimento: {
        total_rows: Array.isArray(mov) ? mov.length : 0,
        todos_campos: Array.isArray(mov) && mov[0] ? Object.keys(mov[0]) : [],
        campos_custo: Object.fromEntries(movCustoFields),
        sample_s: movSample && !movSample.error ? movSample : null,
      },
      LinxMovimentoItens: {
        total_rows: Array.isArray(itens) ? itens.length : 0,
        todos_campos: Array.isArray(itens) && itens[0] ? Object.keys(itens[0]) : [],
        campos_custo: Object.fromEntries(itensCustoFields),
        sample: itensSample && !itensSample.error ? itensSample : null,
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/debug/desconto-vendedor?board=contagem&dtIni=2026-06-01&dtFin=2026-06-11&cod=88
// Mostra o cálculo de desconto item a item para um vendedor específico
app.get('/api/debug/desconto-vendedor', requireAdmin, async (req, res) => {
  try {
    const { board = 'contagem', dtIni, dtFin, cod } = req.query;
    if (!dtIni || !dtFin || !cod) return res.status(400).json({ error: 'board, dtIni, dtFin, cod obrigatórios' });
    const lojas     = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj      = (lojas[board] || '').replace(/\D/g,'');
    const chave     = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const parseBR   = s => { const t = String(s||'').trim(); return t.includes(',') ? parseFloat(t.replace(/\./g,'').replace(',','.')) || 0 : parseFloat(t) || 0; };
    const { fetchMovimento } = require('./services/microvix');
    const rows = await fetchMovimento(cnpj, dtIni, dtFin, chave);

    let totalBruto = 0, totalDesc = 0, docsSeen = new Set();
    const itens = [];
    for (const r of rows) {
      if (r.cancelado === 'S' || r.cancelado === '1') continue;
      if ((r.operacao||'').trim().toUpperCase() !== 'S') continue;
      if (String(r.cod_vendedor||'').trim() !== String(cod).trim()) continue;
      const qty       = parseBR(r.quantidade||'1');
      const vlrUnit   = parseBR(r.preco_tabela_epoca||r.preco_unitario||'0');
      const descItem  = parseBR(r.desconto_item||'0');
      const descTotal = parseBR(r.desconto_total_item||'0');
      const vlrDesc   = parseBR(r.desconto_item||r.desconto_total_item||'0');
      totalBruto += vlrUnit * qty;
      totalDesc  += vlrDesc * qty;
      itens.push({
        doc: r.documento, qty, vlrUnit,
        desconto_item: descItem, desconto_total_item: descTotal,
        vlrDesc_usado: vlrDesc,
        bruto_linha: vlrUnit * qty,
        desc_linha: vlrDesc * qty,
        isNewDoc: !docsSeen.has(r.documento),
      });
      docsSeen.add(r.documento);
    }
    res.json({
      board, cod, dtIni, dtFin,
      totalBruto: totalBruto.toFixed(2),
      totalDesc: totalDesc.toFixed(2),
      pctDesc: totalBruto > 0 ? (totalDesc/totalBruto*100).toFixed(1)+'%' : '0%',
      totalDocs: docsSeen.size,
      totalItens: itens.length,
      itens: itens.slice(0, 30),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/microvix/produtos-xml?board=delrey  → retorna resposta RAW do Microvix para diagnóstico
app.get('/api/microvix/produtos-xml', requireAdmin, async (req, res) => {
  try {
    const { buildRequest, postRequest } = require('./services/microvix');
    const board = req.query.board || 'delrey';
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = (lojas[board] || '').replace(/\D/g, '');
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado` });
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const today = new Date().toISOString().slice(0, 10);

    // Testa variações de params para descobrir o formato aceito
    const variant = req.query.v || '1';
    let params;
    if (variant === '1') params = [{ id: 'timestamp', valor: '0' }, { id: 'dt_update_fim', valor: today }];
    else if (variant === '2') params = [{ id: 'timestamp', valor: '1' }, { id: 'dt_update_fim', valor: today }];
    else if (variant === '3') params = [{ id: 'dt_update_fim', valor: today }];
    else if (variant === '4') params = [{ id: 'timestamp', valor: '0' }, { id: 'dt_update_fim', valor: `${today}T23:59:59` }];
    else if (variant === '5') params = [{ id: 'timestamp', valor: '0' }];

    const body = buildRequest('LinxProdutos', cnpj, params, chave);
    const raw  = await postRequest(body, 30_000);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(raw.slice(0, 2000)); // primeiros 2000 chars
  } catch (e) { res.status(500).send(e.message); }
});

// GET /api/microvix/movimento-raw?board=delrey  → debug: campos de LinxMovimento
app.get('/api/microvix/movimento-raw', requireAdmin, async (req, res) => {
  try {
    const { fetchMovimento } = require('./services/microvix');
    const board = req.query.board || 'delrey';
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado em MICROVIX_LOJAS` });
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const today = new Date().toISOString().slice(0, 10);
    const dtIni = new Date(Date.now() - 7 * 86400_000).toISOString().slice(0, 10);
    const rows  = await fetchMovimento(cnpj, dtIni, today, chave);
    res.json({ total: rows.length, fields: rows[0] ? Object.keys(rows[0]) : [], sample: rows.slice(0, 3) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/mx-probe — descobre colunas de qualquer comando Microvix ────────
// ?command=LinxMovimentoItens&board=delrey&dtIni=2026-05-01&dtFin=2026-05-26
app.get('/api/mx-probe', requireAdmin, async (req, res) => {
  try {
    const { command, board, dtIni, dtFin } = req.query;
    if (!command) return res.status(400).json({ error: 'Parâmetro "command" obrigatório' });
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const targetBoard = board || Object.keys(lojas)[0];
    const cnpj = (lojas[targetBoard] || '').replace(/\D/g, '');
    if (!cnpj) return res.status(400).json({ error: `Board "${targetBoard}" não mapeado em MICROVIX_LOJAS` });
    const chave = process.env[`MICROVIX_CHAVE_${targetBoard.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const { buildRequest, postRequest, parseCsv } = require('./services/microvix');
    const extra = [];
    if (dtIni) extra.push({ id: 'data_inicial', valor: dtIni });
    extra.push({ id: 'data_fim', valor: dtFin || dtIni || new Date().toISOString().slice(0,10) });
    const body = buildRequest(command, cnpj, extra, chave);
    const raw  = await postRequest(body, 120_000);
    if (raw.includes('<ResponseSuccess>False</ResponseSuccess>')) {
      const msg = (raw.match(/<Message>([^<]+)<\/Message>/) || [])[1] || 'Erro';
      return res.status(400).json({ error: msg, rawHead: raw.slice(0, 500) });
    }
    const rows = parseCsv(raw);
    const headers = rows.length > 0 ? Object.keys(rows[0]) : [];
    res.json({ command, board: targetBoard, headers, sample: rows.slice(0, 5), total: rows.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/catalog-status — diagnóstico do cache de catálogo ───────────
app.get('/api/catalog-status', requireAdmin, async (req, res) => {
  const size   = _catalogCache ? Object.keys(_catalogCache).length : 0;
  const ageMin = _catalogCacheAt ? Math.round((Date.now() - _catalogCacheAt) / 60000) : null;
  const entries = _catalogCache ? Object.entries(_catalogCache) : [];
  const withMarca    = entries.filter(([,v]) => v.marca).length;
  const withSetor    = entries.filter(([,v]) => v.setor).length;
  const sampleWith   = entries.filter(([,v]) => v.marca).slice(0, 2).map(([k,v]) => ({ key: k, ...v }));
  const sampleWithout= entries.filter(([,v]) => !v.marca).slice(0, 2).map(([k,v]) => ({ key: k, ...v }));
  // Amostras de keys para verificar formato (curtas vs longas)
  const allKeys = entries.map(([k]) => k);
  const keysSample = {
    short: allKeys.filter(k => k.length <= 3).slice(0, 5),
    mid:   allKeys.filter(k => k.length >= 4 && k.length <= 7).slice(0, 5),
    long:  allKeys.filter(k => k.length >= 8).slice(0, 5),
  };
  const portais = [...new Set(entries.map(([,v]) => v.portal).filter(Boolean))];
  const buildingFor = _catalogWarmPromise ? Math.round((Date.now() - _catalogWarmStartAt) / 1000) : null;
  res.json({ cached: !!_catalogCache, size, ageMin, withMarca, withSetor,
             pctMarca: size ? ((withMarca/size)*100).toFixed(1)+'%' : '0%',
             portais_no_cache: portais,
             building: !!_catalogWarmPromise, buildingForSec: buildingFor,
             rawFields: _catalogRawFields, rawSample: _catalogRawSample,
             keysSample, sampleWith, sampleWithout });
});

// ── GET /api/microvix/promo-lookup?board=delrey&cod=727526 — checa se produto está em promoção ──
app.get('/api/microvix/promo-lookup', requireAdmin, async (req, res) => {
  try {
    const { fetchProdutosPromocoes } = require('./services/microvix');
    const board = req.query.board || 'delrey';
    const cod   = String(req.query.cod || '').trim();
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = (lojas[board] || '').replace(/\D/g, '');
    if (!cnpj) return res.status(400).json({ error: `Board "${board}" não mapeado` });
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const hoje  = new Date().toISOString().slice(0, 10);
    const rows  = await fetchProdutosPromocoes(cnpj, hoje, hoje, chave);
    const parseBRDt = s => { const m = String(s||'').match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? new Date(+m[3], +m[2]-1, +m[1]) : null; };
    const agora = new Date();
    const vigentes = rows.filter(p => {
      const ini = parseBRDt(p.data_inicio_promocao);
      const fim = parseBRDt(p.data_termino_promocao);
      return !ini || !fim || (agora >= ini && agora <= fim);
    });
    const hit = cod ? vigentes.filter(p => String(p.cod_produto||'').trim() === cod) : [];
    res.json({ total_promo: rows.length, vigentes: vigentes.length, cod_buscado: cod, encontrado: hit.length > 0, registros: hit });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/catalog-lookup?codes=880204,884901 — checa códigos no catálogo ──
app.get('/api/catalog-lookup', requireAdmin, (req, res) => {
  const codes = String(req.query.codes || '').split(',').map(c => c.replace(/\.0+$/, '').trim()).filter(Boolean);
  const result = {};
  for (const code of codes) {
    result[code] = _catalogCache ? (_catalogCache[code] || null) : 'cache_vazio';
  }
  res.json({ cacheSize: _catalogCache ? Object.keys(_catalogCache).length : 0, result });
});

// ── GET /api/catalog-warm — dispara rebuild em background e responde imediatamente ────
// Acesse /api/catalog-status para checar quando terminar
// Aceita também ?token=CATALOG_WARM_SECRET para uso em tarefas agendadas (sem sessão)
app.get('/api/catalog-warm', (req, res, next) => {
  const secret = process.env.CATALOG_WARM_SECRET;
  if (secret && req.query.token === secret) return next();
  return requireAdmin(req, res, next);
}, async (req, res) => {
  _catalogCache = null; _catalogCacheAt = 0; _catalogWarmPromise = null;
  const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
  // Dispara build em background (sem await — o build leva 60-120s)
  _catalogWarmStartAt = Date.now();
  _catalogWarmPromise = _buildCatalog(lojas)
    .then(cat => { console.log(`[Catalog] rebuild manual concluído: ${Object.keys(cat).length} entradas`); })
    .catch(e  => { console.warn('[Catalog] rebuild manual erro:', e.message); })
    .finally(() => { _catalogWarmPromise = null; });
  res.json({
    ok: true,
    message: 'Rebuild iniciado em background. Acesse /api/catalog-status em ~2 minutos para verificar.',
    dica: 'portais_incluidos aparecerá em /api/catalog-status quando concluir',
  });
});

// ── GET /api/promo-cache-clear — limpa cache de promoções para forçar rebusca ──
app.get('/api/promo-cache-clear', (req, res, next) => {
  const secret = process.env.CATALOG_WARM_SECRET;
  if (secret && req.query.token === secret) return next();
  return requireAdmin(req, res, next);
}, (req, res) => {
  const keys = Object.keys(_promoCache);
  keys.forEach(k => delete _promoCache[k]);
  res.json({ ok: true, cleared: keys.length, msg: 'Cache de promoções limpo — próxima conferência rebusca tudo.' });
});

// ── Cache de resultados de marcas (vendas + estoque) ─────────────────────────
// Key: "boards|dtIni|dtFin"  — TTL: 5 min se inclui hoje, 60 min se período passado
const _marcasCache        = {};
const _estoqueMarcasCache = {};
function _marcasCacheKey(targetBoards, dtIni, dtFin) {
  return [...targetBoards].sort().join(',') + '|' + dtIni + '|' + dtFin;
}
function _marcasTTL(dtFin) {
  const today = new Date().toISOString().slice(0, 10);
  return dtFin >= today ? 5 * 60 * 1000 : 60 * 60 * 1000;
}

// ── GET /api/relatorio-marcas ─────────────────────────────────────────────
// ?dtIni=2026-05-01&dtFin=2026-05-26&board=delrey  ou  &boards=delrey,minas,contagem,estacao
// Grupo especial: &boards=surfers → delrey,minas,contagem,estacao
app.get('/api/relatorio-marcas', requireAuth, async (req, res) => {
  try {
    const { dtIni, dtFin, board, boards } = req.query;
    if (!dtIni || !dtFin) return res.status(400).json({ error: 'dtIni e dtFin obrigatórios (YYYY-MM-DD)' });
    const { board: userBoard } = req.session.user;
    const isAdm = !userBoard || userBoard === 'escritorio';

    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const SURFERS = ['delrey', 'minas', 'contagem', 'estacao'];
    const targetBoards = !isAdm ? [userBoard]
      : boards === 'surfers'         ? SURFERS.filter(b => lojas[b])
      : boards                       ? boards.split(',').map(b => b.trim()).filter(b => lojas[b])
      : board                        ? [board]
      : Object.keys(lojas);

    // Cache hit
    const cKey = _marcasCacheKey(targetBoards, dtIni, dtFin);
    const cached = _marcasCache[cKey];
    if (cached && Date.now() - cached.at < _marcasTTL(dtFin)) {
      console.log(`[relatorioMarcas] cache HIT (${cKey})`);
      return res.json(cached.data);
    }

    const { fetchMovimento, parseBrNum } = require('./services/microvix');

    // Aguarda catálogo — se já em cache retorna imediato; se não, constrói agora
    const catalog = await _getCatalog(lojas).catch(() => ({}));

    const byMarca = {};

    const boardResults = await Promise.all(
      targetBoards.map(async b => {
        const cnpj = (lojas[b] || '').replace(/\D/g, '');
        if (!cnpj) return [];
        const chave = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
        try {
          const rows = await fetchMovimento(cnpj, dtIni, dtFin, chave);
          console.log(`[relatorioMarcas/${b}] ${rows.length} linhas`);
          return rows;
        } catch (e) {
          console.error(`[relatorioMarcas/${b}] ${e.message}`);
          return [];
        }
      })
    );

    let _diagTotal = 0, _diagMiss = 0, _diagLogged = false;
    for (const rows of boardResults) {
      for (const row of rows) {
        if (row.cancelado === 'S' || row.cancelado === '1') continue;
        if (row.excluido  === 'S') continue;
        if (row.soma_relatorio === 'N') continue;
        const op    = (row.operacao || '').toUpperCase();
        const serie = String(row.serie || row.serie_documento || row.num_serie || '').trim();
        if (op !== 'S' && op !== 'DS') continue;
        if (serie === '999') continue;
        if (serie === '4' && op !== 'DS') continue;
        if (serie === 'J') continue;
        const sign = op === 'DS' ? -1 : 1;

        const cod      = String(row.cod_produto || '').replace(/\.0+$/, '').trim();
        const barra    = String(row.cod_barra   || '').replace(/\.0+$/, '').trim();
        if (!cod) continue;
        const prodInfo = catalog[cod] || catalog[barra] || {};
        _diagTotal++;
        if (!prodInfo.marca) {
          _diagMiss++;
          if (!_diagLogged) { console.log(`[relatorioMarcas] miss sample — cod:${cod} barra:${barra} row_marca:${row.desc_marca||''}`); _diagLogged = true; }
        }

        const marca = ((prodInfo.marca || row.desc_marca || row.marca || '').trim()) || '(sem marca)';
        const setor = ((prodInfo.setor || row.desc_setor || row.setor || '').trim()) || '(sem setor)';
        const nome  = (prodInfo.nomeBase || row.nome_produto || row.nome || row.descricao || cod).trim();
        const qtd   = sign * parseBrNum(row.quantidade  || '0');
        const valor = sign * parseBrNum(row.valor_total || '0');

        const mKey = marca.toUpperCase();
        if (!byMarca[mKey]) byMarca[mKey] = { marca, qtd: 0, valor: 0, setores: {} };
        byMarca[mKey].qtd   += qtd;
        byMarca[mKey].valor += valor;

        const sKey = setor.toUpperCase();
        if (!byMarca[mKey].setores[sKey]) byMarca[mKey].setores[sKey] = { setor, qtd: 0, valor: 0, produtos: {} };
        byMarca[mKey].setores[sKey].qtd   += qtd;
        byMarca[mKey].setores[sKey].valor += valor;

        const rKey = (prodInfo.referencia || cod).toUpperCase();
        const cor  = prodInfo.desc_cor || '';
        const produtos = byMarca[mKey].setores[sKey].produtos;
        if (!produtos[rKey])
          produtos[rKey] = { ref: prodInfo.referencia || cod, nome: prodInfo.nomeBase || nome, qtd: 0, valor: 0, cores: {} };
        produtos[rKey].qtd   += qtd;
        produtos[rKey].valor += valor;
        const cKey = cor.toUpperCase() || '__SEM_COR__';
        if (!produtos[rKey].cores[cKey])
          produtos[rKey].cores[cKey] = { cor: cor || '—', qtd: 0, valor: 0 };
        produtos[rKey].cores[cKey].qtd   += qtd;
        produtos[rKey].cores[cKey].valor += valor;
      }
    }

    const result = Object.values(byMarca)
      .map(m => ({
        marca:  m.marca,
        qtd:    m.qtd,
        valor:  parseFloat(m.valor.toFixed(2)),
        setores: Object.values(m.setores)
          .map(s => ({
            setor:   s.setor,
            qtd:     s.qtd,
            valor:   parseFloat(s.valor.toFixed(2)),
            produtos: Object.values(s.produtos)
              .sort((a, b) => b.valor - a.valor)
              .map(p => ({
                ref: p.ref, nome: p.nome, qtd: p.qtd, valor: parseFloat(p.valor.toFixed(2)),
                cores: Object.values(p.cores).sort((a, b) => b.valor - a.valor)
                  .map(c => ({ ...c, valor: parseFloat(c.valor.toFixed(2)) })),
              })),
          }))
          .sort((a, b) => b.valor - a.valor),
      }))
      .sort((a, b) => b.valor - a.valor);

    console.log(`[relatorioMarcas] linhas:${_diagTotal} sem_marca:${_diagMiss} (${_diagTotal ? ((_diagMiss/_diagTotal)*100).toFixed(1) : 0}%) catalogSize:${Object.keys(catalog).length}`);
    const payload = { dtIni, dtFin, boards: targetBoards, total: result.length, marcas: result };
    _marcasCache[cKey] = { data: payload, at: Date.now() };
    res.json(payload);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/estoque-marcas ───────────────────────────────────────────────
// Estoque atual por marca/setor/loja com valor em preço de venda.
// Usa LinxProdutosInventario + catálogo (preco_venda).
// Aceita os mesmos parâmetros de board que /api/relatorio-marcas.
app.get('/api/estoque-marcas', requireAuth, async (req, res) => {
  try {
    const { board, boards } = req.query;
    const { board: userBoard } = req.session.user;
    const isAdm = !userBoard || userBoard === 'escritorio';
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const SURFERS = ['delrey', 'minas', 'contagem', 'estacao'];

    const targetBoards = !isAdm ? [userBoard]
      : boards === 'surfers'   ? SURFERS.filter(b => lojas[b])
      : boards                 ? boards.split(',').map(b => b.trim()).filter(b => lojas[b])
      : board                  ? [board]
      : Object.keys(lojas);

    const today = new Date().toISOString().slice(0, 10);

    // Cache hit (estoque tem TTL de 5 min — sempre "hoje")
    const eCacheKey = _marcasCacheKey(targetBoards, today, today);
    const eCached = _estoqueMarcasCache[eCacheKey];
    if (eCached && Date.now() - eCached.at < 5 * 60 * 1000) {
      console.log(`[estoqueMarcas] cache HIT`);
      return res.json(eCached.data);
    }

    const { fetchEstoque, parseBrNum } = require('./services/microvix');
    const catalog = await _getCatalog(lojas).catch(() => ({}));

    const stockByBoard = {};
    await Promise.all(targetBoards.map(async b => {
      const cnpj  = (lojas[b] || '').replace(/\D/g, '');
      if (!cnpj) return;
      const chave = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
      try {
        stockByBoard[b] = await fetchEstoque(cnpj, chave, today);
      } catch (e) {
        console.warn(`[estoqueMarcas/${b}] ${e.message}`);
        stockByBoard[b] = [];
      }
    }));

    const STORE_LABELS = { delrey: 'DEL REY', minas: 'MINAS', contagem: 'CONTAGEM', estacao: 'ESTAÇÃO', tommy: 'TOMMY', lez: 'LEZ A LEZ' };
    const STORE_COLORS = { delrey: '#58A6FF', minas: '#3FB950', contagem: '#D29922', estacao: '#F85149', tommy: '#22D3EE', lez: '#F472B6' };

    const byMarca = {};

    for (const b of targetBoards) {
      for (const r of (stockByBoard[b] || [])) {
        const cod   = String(r.cod_produto || r.codproduto || '').replace(/\.0+$/, '').trim();
        const barra = String(r.cod_barra   || r.codbarra   || '').replace(/\.0+$/, '').trim();
        if (!cod) continue;

        const qty = parseBrNum(r.quantidade || '0');
        if (qty <= 0) continue;

        const prodInfo  = catalog[cod] || catalog[barra] || {};
        const marca     = (prodInfo.marca || '(sem marca)').trim();
        const setor     = (prodInfo.setor || '(sem setor)').trim();
        const preco     = parseBrNum(r.preco_venda || r.preco || '0') || (prodInfo.preco_venda || 0);
        const valor     = qty * preco;

        const mKey = marca.toUpperCase();
        if (!byMarca[mKey]) byMarca[mKey] = { marca, totalQtd: 0, totalValor: 0, lojas: {}, setores: {} };
        byMarca[mKey].totalQtd   += qty;
        byMarca[mKey].totalValor += valor;
        if (!byMarca[mKey].lojas[b]) byMarca[mKey].lojas[b] = { qtd: 0, valor: 0 };
        byMarca[mKey].lojas[b].qtd   += qty;
        byMarca[mKey].lojas[b].valor += valor;

        const sKey = setor.toUpperCase();
        if (!byMarca[mKey].setores[sKey]) byMarca[mKey].setores[sKey] = { setor, lojas: {}, refs: {} };
        if (!byMarca[mKey].setores[sKey].lojas[b]) byMarca[mKey].setores[sKey].lojas[b] = { qtd: 0, valor: 0 };
        byMarca[mKey].setores[sKey].lojas[b].qtd   += qty;
        byMarca[mKey].setores[sKey].lojas[b].valor += valor;

        const rKey = (prodInfo.referencia || cod).toUpperCase();
        const ref  = prodInfo.referencia || cod;
        const nome = prodInfo.nomeBase || '';
        if (!byMarca[mKey].setores[sKey].refs[rKey])
          byMarca[mKey].setores[sKey].refs[rKey] = { ref, nome, lojas: {} };
        if (!byMarca[mKey].setores[sKey].refs[rKey].lojas[b])
          byMarca[mKey].setores[sKey].refs[rKey].lojas[b] = { qtd: 0 };
        byMarca[mKey].setores[sKey].refs[rKey].lojas[b].qtd += qty;
      }
    }

    function lojasList(lojasMap) {
      return targetBoards
        .filter(b => lojasMap[b])
        .map(b => ({
          board: b,
          label: STORE_LABELS[b] || b.toUpperCase(),
          color: STORE_COLORS[b] || '#8b949e',
          qtd:   lojasMap[b].qtd,
          valor: parseFloat(lojasMap[b].valor.toFixed(2)),
        }));
    }
    function lojasQtd(lojasMap) {
      return targetBoards.filter(b => lojasMap[b]).map(b => ({ board: b, qtd: lojasMap[b].qtd }));
    }

    const result = Object.values(byMarca)
      .map(m => ({
        marca:      m.marca,
        totalQtd:   m.totalQtd,
        totalValor: parseFloat(m.totalValor.toFixed(2)),
        lojas:      lojasList(m.lojas),
        setores:    Object.values(m.setores)
          .map(s => ({
            setor:      s.setor,
            totalQtd:   targetBoards.reduce((sum, b) => sum + (s.lojas[b]?.qtd   || 0), 0),
            totalValor: parseFloat(targetBoards.reduce((sum, b) => sum + (s.lojas[b]?.valor || 0), 0).toFixed(2)),
            lojas:      lojasList(s.lojas),
            refs:       Object.values(s.refs)
              .map(r => ({
                ref:      r.ref,
                nome:     r.nome,
                totalQtd: targetBoards.reduce((sum, b) => sum + (r.lojas[b]?.qtd || 0), 0),
                lojas:    lojasQtd(r.lojas),
              }))
              .sort((a, b) => b.totalQtd - a.totalQtd)
              .slice(0, 60),
          }))
          .sort((a, b) => b.totalValor - a.totalValor),
      }))
      .sort((a, b) => b.totalValor - a.totalValor);

    const ePayload = { boards: targetBoards, estoque: result };
    _estoqueMarcasCache[eCacheKey] = { data: ePayload, at: Date.now() };
    res.json(ePayload);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Transferências: cache de resultado (TTL 30min) ─────────────────────────
let _transResultCache = {};
let _transWarmRunning = {};
const TRANS_RESULT_TTL = 30 * 60 * 1000;

// Cache do catálogo de produtos (LinxProdutos) — válido por 6 horas
let _catalogCache = null;
let _catalogCacheAt = 0;
let _catalogWarmPromise = null;  // Promise compartilhada — callers concorrentes aguardam a mesma
let _catalogWarmStartAt = 0;    // Timestamp de início do build atual
let _catalogRawFields = [];      // campos brutos do LinxProdutos (para diagnóstico)
let _catalogRawSample = null;    // amostra bruta (1 produto)
const CATALOG_TTL = 24 * 60 * 60 * 1000; // 24h — rebuild automático às 9h pelo cron

// Cache de promoções — válido até meia-noite do dia atual
const _promoCache = {};  // key: cnpj → { rows, date }
function _promoCacheKey(cnpj) { return String(cnpj).replace(/\D/g, ''); }
function _promoIsValid(cnpj) {
  const c = _promoCache[_promoCacheKey(cnpj)];
  return c && c.date === new Date().toISOString().slice(0, 10);
}
function _promoGet(cnpj) { return _promoCache[_promoCacheKey(cnpj)]?.rows || []; }
function _promoSet(cnpj, rows) {
  _promoCache[_promoCacheKey(cnpj)] = { rows, date: new Date().toISOString().slice(0, 10) };
}

// Cache de planos/bandeiras/vendedores — dados estáticos, TTL 1h por CNPJ
const _staticMicrovixCache = {}; // key: `${tipo}:${cnpj}` → { rows, at }
const _STATIC_TTL = 60 * 60 * 1000; // 1h
function _staticGet(tipo, cnpj) {
  const k = `${tipo}:${String(cnpj).replace(/\D/g,'')}`;
  const c = _staticMicrovixCache[k];
  return (c && Date.now() - c.at < _STATIC_TTL) ? c.rows : null;
}
function _staticSet(tipo, cnpj, rows) {
  _staticMicrovixCache[`${tipo}:${String(cnpj).replace(/\D/g,'')}`] = { rows, at: Date.now() };
}
async function _cachedFetch(tipo, cnpj, fn) {
  const cached = _staticGet(tipo, cnpj);
  if (cached) return cached;
  const rows = await fn();
  _staticSet(tipo, cnpj, rows);
  return rows;
}

// ── Índice compacto ref→cores (para /api/cadastro-produto/check) ────────────
// Persiste no MongoDB → sobrevive a restarts; muito menor que o catálogo completo
let _refColorIndex    = null;   // { "REF123": ["AZUL","PRETO"], ... }
let _refColorIdxAt    = 0;
let _refColorIdxPromise = null;
const REFCOLOR_TTL = 6 * 60 * 60 * 1000;

async function _getRefColorIndex() {
  if (_refColorIndex && Date.now() - _refColorIdxAt < REFCOLOR_TTL) return _refColorIndex;

  // Cold start: o MongoDB vem ANTES de disparar o rebuild — reiniciar o serviço
  // não pode custar uma varredura do catálogo na WebAPI quando já existe cópia
  // recente gravada (o plano da Microvix é limitado por requisições/dia).
  if (!_refColorIndex && mongoDb) {
    try {
      const doc = await mongoDb.collection('catalog').findOne({ _id: 'refColor' });
      if (doc?.data && Object.keys(doc.data).length > 0) {
        _refColorIndex = doc.data;
        _refColorIdxAt = doc.updatedAt ? new Date(doc.updatedAt).getTime() : 0;
        console.log(`[RefColor] Carregado do MongoDB: ${Object.keys(_refColorIndex).length} refs`);
        if (Date.now() - _refColorIdxAt < REFCOLOR_TTL) return _refColorIndex;
      }
    } catch(e) { console.warn('[RefColor] MongoDB load:', e.message); }
  }

  if (!_refColorIdxPromise)
    _refColorIdxPromise = _buildRefColorIndex().finally(() => { _refColorIdxPromise = null; });

  // Cópia velha serve enquanto o rebuild roda em background
  if (_refColorIndex) return _refColorIndex;

  return _refColorIdxPromise;
}

async function _buildRefColorIndex() {
  const { buildRequest, postRequest, parseCsv } = require('./services/microvix');
  const lojas  = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
  const boards = Object.keys(lojas).filter(b => b !== 'site' && b !== 'tommy');
  if (!boards.length) return {};

  const board = boards[0]; // catálogo é único para todas as lojas Surfers
  const cnpj  = (lojas[board] || '').replace(/\D/g, '');
  const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
  if (!cnpj) return {};

  const normStr   = s => (s || '').toString().replace(/\.0+$/, '').trim().toUpperCase();
  const refColMap = {};  // ref → Set<cor>
  const today     = new Date().toISOString().slice(0, 10);
  const dtIni     = new Date(Date.now() - 1095 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  let ts = 0, total = 0;
  console.log(`[RefColor] Build iniciado via ${board}…`);
  for (let page = 0; page < 40; page++) {
    const body = buildRequest('LinxProdutos', cnpj, [
      { id: 'timestamp',        valor: String(ts) },
      { id: 'dt_update_inicio', valor: dtIni },
      { id: 'dt_update_fim',    valor: today },
    ], chave);
    let raw;
    try { raw = await postRequest(body, 60_000); } catch(e) { console.warn(`[RefColor] pág ${page}:`, e.message); break; }
    if (raw.includes('<ResponseSuccess>False</ResponseSuccess>')) break;
    const rows = parseCsv(raw);
    for (const r of rows) {
      const ref = normStr(r.referencia || r.cod_produto || '');
      if (!ref) continue;
      const cor = normStr(r.desc_cor || '');
      if (!refColMap[ref]) refColMap[ref] = new Set();
      if (cor) refColMap[ref].add(cor);
    }
    total += rows.length;
    if (rows.length < 5000) break;
    const maxTs = Math.max(...rows.map(r => parseInt(r.timestamp) || 0));
    if (maxTs <= ts) break;
    ts = maxTs;
  }

  const data = {};
  for (const [ref, cors] of Object.entries(refColMap)) data[ref] = [...cors].sort();
  console.log(`[RefColor] ${total} SKUs → ${Object.keys(data).length} refs únicas`);

  if (mongoDb && Object.keys(data).length > 0) {
    try {
      await mongoDb.collection('catalog').replaceOne(
        { _id: 'refColor' },
        { _id: 'refColor', data, updatedAt: new Date() },
        { upsert: true }
      );
      console.log('[RefColor] Índice salvo no MongoDB');
    } catch(e) { console.warn('[RefColor] Erro ao salvar:', e.message); }
  }

  _refColorIndex = data;
  _refColorIdxAt = Date.now();
  return data;
}

const CATALOG_CHUNK_SIZE = 20000; // ~3-4 MB por chunk, bem abaixo do limite de 16 MB

async function _saveCatalogMongo(map) {
  const entries  = Object.entries(map);
  const total    = entries.length;
  const updatedAt = new Date();
  const numChunks = Math.ceil(total / CATALOG_CHUNK_SIZE);
  const col = mongoDb.collection('catalog');

  // Salva os chunks com concorrência limitada — disparar tudo de uma vez (32+ writes de
  // 3-4MB em paralelo) monopolizava o pool de conexões do Mongo e deixava outras operações
  // do app (ex: conferência de caixa) na fila por dezenas de segundos.
  const CONCURRENCY = 4;
  for (let i = 0; i < numChunks; i += CONCURRENCY) {
    const batch = [];
    for (let j = i; j < Math.min(i + CONCURRENCY, numChunks); j++) {
      const chunk = Object.fromEntries(entries.slice(j * CATALOG_CHUNK_SIZE, (j + 1) * CATALOG_CHUNK_SIZE));
      batch.push(col.replaceOne(
        { _id: `fullCatalog_${j}` },
        { _id: `fullCatalog_${j}`, data: chunk, updatedAt },
        { upsert: true }
      ));
    }
    await Promise.all(batch);
  }
  // Remove chunks antigos que não existem mais (se o catálogo encolheu). Pela
  // lista dos válidos, não por $gt: em texto "fullCatalog_3" > "fullCatalog_29",
  // e o $gt apagava os chunks 3–9 recém-gravados — o catálogo do Mongo nunca
  // fechava e todo restart reconstruía tudo pela Microvix.
  const validos = Array.from({ length: numChunks }, (_, i) => `fullCatalog_${i}`);
  await col.deleteMany({ _id: { $regex: /^fullCatalog_\d+$/, $nin: validos } });
  // Salva metadado com número de chunks
  await col.replaceOne(
    { _id: 'fullCatalog_meta' },
    { _id: 'fullCatalog_meta', numChunks, total, updatedAt },
    { upsert: true }
  );
  console.log(`[Catalog] Salvo no MongoDB: ${total} entradas em ${numChunks} chunks`);
}

// Quem pede o catálogo enquanto ele está sendo lido do Mongo espera a mesma
// leitura: são ~100 MB, e no boot e durante o rebuild várias telas pedem juntas
let _catalogLoadPromise = null;
function _loadCatalogMongo() {
  if (!_catalogLoadPromise) {
    _catalogLoadPromise = _lerCatalogMongo().finally(() => { _catalogLoadPromise = null; });
  }
  return _catalogLoadPromise;
}

async function _lerCatalogMongo() {
  const col  = mongoDb.collection('catalog');
  const meta = await col.findOne({ _id: 'fullCatalog_meta' });
  if (!meta || !meta.numChunks) return null;

  const chunks = await Promise.all(
    Array.from({ length: meta.numChunks }, (_, i) => col.findOne({ _id: `fullCatalog_${i}` }))
  );
  if (chunks.some(c => !c?.data)) return null; // algum chunk sumiu

  const map = Object.assign({}, ...chunks.map(c => c.data));
  console.log(`[Catalog] Carregado do MongoDB: ${Object.keys(map).length} entradas (${meta.numChunks} chunks)`);
  return { map, updatedAt: meta.updatedAt };
}

async function _getCatalog(lojas) {
  if (_catalogCache && Date.now() - _catalogCacheAt < CATALOG_TTL) return _catalogCache;

  // Cold start: o MongoDB vem ANTES de disparar o rebuild. Um catálogo inteiro
  // custa dezenas de requisições por loja na WebAPI (plano limitado por dia);
  // se a cópia gravada ainda está dentro do TTL, reiniciar não custa nada.
  let doMongo = null;
  if (!_catalogCache && mongoDb) {
    try {
      const loaded = await _loadCatalogMongo();
      if (loaded && Object.keys(loaded.map).length > 0) {
        doMongo         = loaded.map;
        _catalogCache   = doMongo;
        _catalogCacheAt = loaded.updatedAt ? new Date(loaded.updatedAt).getTime() : 0;
        if (Date.now() - _catalogCacheAt < CATALOG_TTL) return doMongo;
      }
    } catch (e) { console.warn('[Catalog] MongoDB load:', e.message); }
  }

  // Inicia rebuild em background se ainda não está rodando (ou se travou há mais de 10min)
  const warmStuck = _catalogWarmPromise && (Date.now() - _catalogWarmStartAt > 600_000);
  if (warmStuck) {
    console.warn('[Catalog] build travado há >10min — descartando e retornando cache vazio');
    _catalogWarmPromise = null;
  }
  if (!_catalogWarmPromise) {
    _catalogWarmStartAt = Date.now();
    _catalogWarmPromise = _buildCatalog(lojas).finally(() => { _catalogWarmPromise = null; });
  }
  // Snapshot local: _catalogWarmPromise pode ser zerado pelo .finally() acima durante os
  // awaits abaixo (ex: build termina rápido enquanto aguardamos o Mongo). Sem isso, o
  // Promise.race no final racearia contra `null` e resolveria para null em vez do catálogo.
  const buildPromise = _catalogWarmPromise;

  // Cópia expirada (memória ou Mongo) serve enquanto o rebuild roda em background
  if (_catalogCache) return _catalogCache;
  if (doMongo)       return doMongo;

  // Sem MongoDB e sem cache: aguarda o build com timeout de 10min para não bloquear
  const result = await Promise.race([
    buildPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('catalog build timeout')), 600_000)),
  ]).catch(() => ({}));
  return result || {};
}

async function _buildCatalog(lojas) {
  const { fetchServicos, buildRequest, postRequest, parseCsv, parseBrNum } = require('./services/microvix');
  // Inclui Tommy — tem CNPJ próprio, então seenSources vai buscá-lo como catálogo separado
  const boards = Object.keys(lojas).filter(b => b !== 'site');
  if (!boards.length) return {};
  const mainBoard = boards[0];  // todas as lojas compartilham o mesmo catálogo
  // Descarta cache antigo ANTES de construir — sem referência _prevCache para não manter o objeto
  // vivo durante o build (evita pico duplo de ~254 MB → só ~127 MB durante a construção)
  _catalogCache = null;
  try {
    const map = {};
    const today = new Date().toISOString().slice(0, 10);
    // 3 anos: cobre produtos com cadastro estável (sem modificação recente) mas ainda ativos.
    // Não usar '2000-01-01': traz 150k+ por loja em ordem ASC truncando os recentes no limite de 20 páginas.
    const dtIniCatalog = new Date(Date.now() - 1095 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

    const portaisBaixados = new Set();
    async function fetchBoard(board) {
      const cnpj  = (lojas[board] || '').replace(/\D/g, '');
      const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
      if (!cnpj) return 0;
      let ts = 0, boardCount = 0;
      for (let page = 0; page < 40; page++) {
        const body = buildRequest('LinxProdutos', cnpj, [
          { id: 'timestamp',        valor: String(ts) },
          { id: 'dt_update_inicio', valor: dtIniCatalog },
          { id: 'dt_update_fim',    valor: today },
        ], chave);
        let raw;
        try { raw = await postRequest(body, 30_000); } catch (e) { console.warn(`[Catalog/${board}] pág`, page, e.message); break; }
        if (raw.includes('<ResponseSuccess>False</ResponseSuccess>')) break;
        const rows = parseCsv(raw);
        // As Surfers têm CNPJs diferentes mas o mesmo portal (o mesmo catálogo):
        // a 1ª página já diz o portal, e o que outra loja já baixou não se baixa
        // de novo — eram 4 cópias de ~150 mil produtos a cada rebuild
        if (page === 0) {
          const portal = String(rows[0]?.portal || '').trim();
          if (portal && portaisBaixados.has(portal)) {
            console.log(`[Catalog/${board}] portal ${portal} já baixado por outra loja — pulando`);
            return 0;
          }
          if (portal) portaisBaixados.add(portal);
        }
        if (!_catalogRawFields.length && rows.length) {
          _catalogRawFields = Object.keys(rows[0]);
          _catalogRawSample = rows[0];
        }
        for (const r of rows) {
          const cod   = String(r.cod_produto || '').replace(/\.0+$/, '').trim();
          const ref   = String(r.referencia  || '').replace(/\.0+$/, '').trim();
          const barra = String(r.cod_barra   || '').replace(/\.0+$/, '').trim();
          if (!cod && !ref) continue;
          const nomeBase = (r.descricao_basica || r.nome || '').trim();
          const entry = {
            nomeBase,
            referencia:  ref,
            setor:       (r.desc_setor    || '').trim(),
            marca:       (r.desc_marca    || '').trim(),
            linha:       (r.desc_colecao  || '').trim(),
            desc_cor:    (r.desc_cor      || '').trim(),
            ncm:         (r.cod_ncm || r.ncm || '').toString().replace(/\.0+$/, '').trim(),
            preco_venda: parseBrNum(r.preco_venda || r.preco || r.preco_cheio || '0'),
            portal:      (r.portal        || '').toString().trim(),
          };
          const mergeEntry = (key) => {
            if (!map[key]) { map[key] = entry; return; }
            if (!map[key].marca       && entry.marca)       map[key].marca       = entry.marca;
            if (!map[key].setor       && entry.setor)       map[key].setor       = entry.setor;
            if (!map[key].linha       && entry.linha)       map[key].linha       = entry.linha;
            if (!map[key].nomeBase    && entry.nomeBase)    map[key].nomeBase    = entry.nomeBase;
            if (!map[key].ncm         && entry.ncm)         map[key].ncm         = entry.ncm;
            if (!map[key].preco_venda && entry.preco_venda) map[key].preco_venda = entry.preco_venda;
          };
          if (cod)                                      mergeEntry(cod);
          if (ref   && ref   !== cod)                   mergeEntry(ref);
          if (barra && barra !== cod && barra !== ref)  mergeEntry(barra);
        }
        boardCount += rows.length;
        if (rows.length < 5000) break;
        const maxTs = Math.max(...rows.map(r => parseInt(r.timestamp) || 0));
        if (maxTs <= ts) break;
        ts = maxTs;
      }
      const svcRows = await fetchServicos(cnpj, chave, 0).catch(e => { console.warn(`[Catalog/${board}] servicos:`, e.message); return []; });
      for (const r of svcRows) {
        const cod = String(r.cod_servico || '').replace(/\.0+$/, '').trim();
        if (!cod || map[cod]) continue;
        map[cod] = { tipo: 'servico', nome: (r.nome || '').trim(), setor: (r.desc_setor || '').trim(), marca: (r.desc_marca || '').trim(), linha: (r.desc_linha || '').trim(), desc_cor: '', desc_tam: '', preco_cheio: 0, preco_promo: 0 };
      }
      console.log(`[Catalog/${board}] ${boardCount} produtos`);
      return boardCount;
    }

    // Agrupa boards por (chave + CNPJ) — busca um representante por catálogo distinto.
    // O catálogo Microvix (LinxProdutos) é por empresa/CNPJ sob uma chave; lojas que
    // compartilham os dois compartilham o mesmo catálogo. Tommy é outra empresa (CNPJ
    // próprio) mesmo usando a chave padrão, então precisa ser buscado à parte — não basta
    // distinguir pela chave.
    const defaultChave = process.env.MICROVIX_CHAVE || '';
    const seenSources = new Set();
    const representantes = [];
    for (const b of boards) {
      const chave = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || defaultChave;
      const cnpj  = (lojas[b] || '').replace(/\D/g, '');
      if (!cnpj) continue;
      const source = `${chave}|${cnpj}`;
      if (!seenSources.has(source)) { seenSources.add(source); representantes.push(b); }
    }
    // Chaves diferentes em paralelo; lojas da mesma chave em sequência, para a
    // 2ª em diante já saber se o portal dela foi baixado
    const porChave = {};
    for (const b of representantes) {
      const ch = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || defaultChave;
      (porChave[ch] ||= []).push(b);
    }
    const counts = (await Promise.all(Object.values(porChave).map(async grupo => {
      const n = [];
      for (const b of grupo) n.push(await fetchBoard(b).catch(e => { console.warn(`[Catalog/${b}] erro:`, e.message); return 0; }));
      return n;
    }))).flat();
    const totalProd = counts.reduce((s, n) => s + n, 0);

    console.log(`[Catalog] ${totalProd} produtos → ${Object.keys(map).length} entradas (via ${representantes.join(',')})`);
    _catalogCache   = map;
    _catalogCacheAt = Date.now();

    if (mongoDb && Object.keys(map).length > 0) {
      _saveCatalogMongo(map).catch(e => console.warn('[Catalog] Erro ao salvar:', e.message));
    }

    return map;
  } catch (e) {
    console.warn('[Catalog] Erro:', e.message);
    return {};
  }
}

// Calcula transferências proporcionais ao giro de cada loja.
// Retorna { transfers, workStocks, ideal } ou null se não há movimento.
//   - ideal[b]: estoque ideal calculado pelo giro
//   - donors: lojas com excesso (stock > ideal), ordenadas por maior excesso
//   - receivers: lojas com déficit (stock < ideal), ordenadas por maior déficit
//   - A doadora cede apenas seu excesso → seu giro é respeitado
// periodDays: duração do período do giro (ex: 90 dias para Microvix, ~510 para Excel de 17 meses)
function _parseDateBR(d) {
  if (!d) return NaN;
  const m = String(d).match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  return m ? Date.UTC(+m[3], +m[2] - 1, +m[1]) : Date.parse(d);
}

function _calcTransfersProporcional(boards, stocks, giro, periodDays = 90, lastCompra = {}) {
  const totalGiro  = boards.reduce((s, b) => s + (giro[b] || 0), 0);
  const totalStock = boards.reduce((s, b) => s + (stocks[b] || 0), 0);
  if (totalGiro === 0 || totalStock === 0) return null;

  // Estoque ideal proporcional ao giro (floor + distribuição de resto)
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

  // Regra 1: doadora só envia se tiver estoque > 1 (mantém ao menos 1 peça)
  const donors = boards
    .filter(b => (stocks[b] || 0) > 1 && delta[b] > 0)
    .sort((a, b) => delta[b] - delta[a]);

  // Regra 2: receptora recebe se tem déficit em relação ao ideal, tem histórico de vendas
  // E cobertura atual < MIN_COB_RECEIVER meses (evita transferir para loja já bem abastecida)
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

  const workStocks = { ...stocks };
  const workDelta  = { ...delta };
  const transfers  = [];

  // Proteção por tempo de exposição: loja que recebeu o produto há menos de 45 dias
  // só pode ceder uma fração do seu excesso (rampa linear com ceil)
  const PROTECTION_DAYS = 90;
  const todayMs = Date.now();
  const maxDonation = {};
  for (const don of donors) {
    const compraDate = lastCompra[don];
    let maxCanDonate = delta[don];
    if (compraDate) {
      const diasDesdeCompra = Math.floor((todayMs - _parseDateBR(compraDate)) / 86400_000);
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
    const giroMensal = ((giro[rec] || 0) / periodDays) * 30;
    const maxStock   = Math.ceil(giroMensal * MAX_COB_AFTER);
    maxReceive[rec]  = Math.max(0, maxStock - (stocks[rec] || 0));
  }
  const received = {};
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
      workStocks[don] -= qty;
      workStocks[rec] += qty;
      workDelta[don]  -= qty;
      workDelta[rec]  += qty;
      donated[don]    += qty;
      received[rec]   += qty;
      needed          -= qty;
      if (needed <= 0) break;
    }
  }

  if (!transfers.length) return null;
  return { transfers, workStocks, ideal };
}

// Computa sugestões: estoque + movimento (N dias) por loja — sem fetches extras
async function _buildTransResult(boards, lojas, dias) {
  const { fetchEstoque, fetchMovimento } = require('./services/microvix');
  const todayUTC = new Date();
  const today = todayUTC.toISOString().slice(0, 10);
  const dtIni = new Date(todayUTC - dias * 86400_000).toISOString().slice(0, 10);

  const estoqueByBoard    = {};
  const giroByBoard       = {};
  const catalogMov        = {};   // fallback info vinda dos movRows (campos limitados)
  const ultVendaMap       = {};   // última venda por cod_produto (cross-board)
  const ultCompraMap      = {};   // última entrada por cod_produto (cross-board)
  const ultCompraPerBoard = {};   // última entrada por cod_produto por loja { board: { cod: iso } }

  // Busca catálogo (setor, marca) em paralelo com estoque/movimento
  const [catalog] = await Promise.all([
    Promise.race([_getCatalog(lojas), new Promise(r => setTimeout(() => r({}), 20_000))]).catch(() => ({})),
    Promise.all(boards.map(async board => {
    const cnpj  = lojas[board].replace(/\D/g, '');
    const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    // Busca estoque e movimentos do período em paralelo
    // Entradas são extraídas do próprio movRows filtrando tipo_movimentacao='E' em código
    const [estRows, movRows] = await Promise.all([
      fetchEstoque(cnpj, chave, today),
      fetchMovimento(cnpj, dtIni, today, chave),
    ]);

    estoqueByBoard[board] = {};
    for (const r of estRows) {
      const cod = String(r.cod_produto || r.codproduto || '').trim();
      const qty = parseFloat((r.quantidade || '0').replace(',', '.')) || 0;
      if (!cod || qty <= 0) continue;
      if (!estoqueByBoard[board][cod])
        estoqueByBoard[board][cod] = { qty: 0, cod_barra: (r.cod_barra || r.codbarra || '').trim() };
      estoqueByBoard[board][cod].qty += qty;
    }

    giroByBoard[board] = {};
    for (const r of movRows) {
      if (r.cancelado === 'S' || r.cancelado === '1') continue;
      const cod = String(r.cod_produto || r.codproduto || '').trim();
      if (!cod) continue;

      const tipoMov = (r.tipo_movimentacao || '').trim().toUpperCase();
      const operacao = (r.operacao || '').trim().toUpperCase();
      const isEntrada = tipoMov === 'E' || ['EC','ET','EE','EN','ENT','NF','NFS'].includes(operacao);

      // Captura data de última entrada a partir dos próprios movRows
      if (isEntrada) {
        const raw = (r.data_documento || r.data_lancamento || '').slice(0, 10);
        const iso = raw && raw.includes('/')
          ? (() => { const [d,m,y] = raw.split('/'); return `${y}-${m}-${d}`; })()
          : raw;
        if (iso) {
          if (!ultCompraMap[cod] || iso > ultCompraMap[cod]) ultCompraMap[cod] = iso;
          if (!ultCompraPerBoard[board]) ultCompraPerBoard[board] = {};
          if (!ultCompraPerBoard[board][cod] || iso > ultCompraPerBoard[board][cod])
            ultCompraPerBoard[board][cod] = iso;
        }
        continue; // entradas não contam para o giro de saídas
      }

      // Pula devoluções
      if (operacao === 'DS') continue;

      const raw = (r.data_documento || r.data_lancamento || '').slice(0, 10);
      const iso = raw && raw.includes('/')
        ? (() => { const [d,m,y] = raw.split('/'); return `${y}-${m}-${d}`; })()
        : raw;

      giroByBoard[board][cod] = (giroByBoard[board][cod] || 0) + (parseInt(r.quantidade || 0) || 1);
      if (iso && (!ultVendaMap[cod] || iso > ultVendaMap[cod])) ultVendaMap[cod] = iso;
      if (!catalogMov[cod]) catalogMov[cod] = {
        descricao:    (r.descricao    || r.des_produto || '').trim(),
        desc_cor:     (r.desc_cor     || '').trim(),
        desc_tamanho: (r.desc_tamanho || '').trim(),
        setor:        (r.setor        || r.grupo       || '').trim(),
      };
    }
  })),
  ]);

  const allCods = new Set();
  for (const board of boards)
    for (const cod of Object.keys(estoqueByBoard[board])) allCods.add(cod);

  const sugestoes = [];

  for (const cod of allCods) {
    const stocks = {};
    let cod_barra = '';
    for (const board of boards) {
      const e = estoqueByBoard[board][cod];
      stocks[board] = e ? Math.floor(e.qty) : 0;
      if (e?.cod_barra && !cod_barra) cod_barra = e.cod_barra;
    }
    const giro = {};
    for (const board of boards) giro[board] = giroByBoard[board][cod] || 0;

    const lastCompraByBoard = {};
    for (const board of boards)
      lastCompraByBoard[board] = (ultCompraPerBoard[board] || {})[cod] || null;

    const calc = _calcTransfersProporcional(boards, stocks, giro, dias, lastCompraByBoard);
    if (!calc) continue;
    const { transfers, workStocks, ideal } = calc;

    const cat = catalog[cod] || {};
    const mov = catalogMov[cod] || {};
    sugestoes.push({
      cod_produto:  cod,
      cod_barra,
      referencia:   cat.referencia || '—',
      descricao:    cat.nomeBase  || mov.descricao    || '—',
      desc_cor:     cat.desc_cor  || mov.desc_cor     || '—',
      desc_tamanho: mov.desc_tamanho || '—',
      setor:        cat.setor     || mov.setor        || '—',
      marca:        cat.marca     || '—',
      linha:        '—',
      stocks,
      ideal,
      giro,
      transfers,
      stocksAfter:  workStocks,
      ultimaVenda:  ultVendaMap[cod]  || null,
      ultimaCompra: ultCompraMap[cod] || null,
    });
  }

  sugestoes.sort((a, b) => {
    const ss = (a.setor || '').localeCompare(b.setor || '', 'pt-BR');
    if (ss !== 0) return ss;
    const sm = (a.marca || '').localeCompare(b.marca || '', 'pt-BR');
    if (sm !== 0) return sm;
    return String(a.cod_produto).localeCompare(String(b.cod_produto), 'pt-BR', { numeric: true });
  });

  return { boards, dias, total: sugestoes.length, sugestoes };
}

// Aquece cache em background
async function _warmAllTrans(boards, lojas, dias) {
  const key = String(dias);
  if (_transWarmRunning[key]) return;
  const cached = _transResultCache[key];
  if (cached && Date.now() - cached.at < TRANS_RESULT_TTL) return;
  _transWarmRunning[key] = true;
  try {
    const result = await _buildTransResult(boards, lojas, dias);
    _transResultCache[key] = { result, at: Date.now() };
    console.log(`[Trans] Cacheado (${dias}d): ${result.total} sugestões`);
  } catch (e) {
    console.warn(`[Trans] warmAllTrans(${dias}d) falhou:`, e.message);
  } finally {
    _transWarmRunning[key] = false;
  }
}

// Helper para extrair firstBoard/firstCnpj/firstChave e boards válidos
function _transBoards(reqLojas) {
  const lojas  = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
  const boards = (reqLojas
    ? reqLojas.split(',')
    : Object.keys(lojas)
  ).filter(b => lojas[b]);
  const firstBoard = boards[0];
  const firstCnpj  = firstBoard ? lojas[firstBoard].replace(/\D/g, '') : null;
  const firstChave = firstBoard
    ? (process.env[`MICROVIX_CHAVE_${firstBoard.toUpperCase()}`] || process.env.MICROVIX_CHAVE)
    : null;
  return { boards, lojas, firstCnpj, firstChave };
}

// GET /api/catalog — retorna apenas status; NÃO serializa o catálogo completo (OOM).
// Para buscar entradas específicas use POST /api/catalog-codes.
// ?debug=1 → amostra bruta de LinxProdutos para diagnosticar campos de preço.
app.get('/api/catalog', requireAdmin, async (req, res) => {
  try {
    const lojas = (() => { try { return JSON.parse(process.env.MICROVIX_LOJAS || '{}'); } catch { return {}; } })();
    if (req.query.debug === '1') {
      const { fetchProdutos } = require('./services/microvix');
      const firstBoard = Object.keys(lojas)[0];
      if (!firstBoard) return res.json({ error: 'Nenhuma loja configurada' });
      const cnpj  = lojas[firstBoard].replace(/\D/g, '');
      const chave = process.env[`MICROVIX_CHAVE_${firstBoard.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
      const rows  = await fetchProdutos(cnpj, chave, 0);
      const sample = rows.slice(0, 3);
      return res.json({ total: rows.length, fields: sample[0] ? Object.keys(sample[0]) : [], sample });
    }
    const catalog = await _getCatalog(lojas).catch(() => ({}));
    const size = Object.keys(catalog).length;
    // Nunca serializar o catálogo completo — pode ter 600k+ entradas e causa OOM.
    res.json({ _info: 'Use POST /api/catalog-codes com array de códigos', size });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/catalog-codes — lookup pontual: aceita array de códigos, devolve só essas entradas
app.post('/api/catalog-codes', requireAdmin, async (req, res) => {
  try {
    const codes = req.body?.codes;
    if (!Array.isArray(codes) || !codes.length) return res.json({});
    const lojas = (() => { try { return JSON.parse(process.env.MICROVIX_LOJAS || '{}'); } catch { return {}; } })();
    const catalog = await _getCatalog(lojas).catch(() => ({}));
    const result = {};
    for (const c of codes) {
      const k = String(c).replace(/\.0+$/, '').trim();
      if (k && catalog[k]) result[k] = catalog[k];
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/equalizacao-dados — equalização com dados pré-extraídos pelo browser (JSON)
app.post('/api/equalizacao-dados', requireAdmin, async (req, res) => {
  try {
    const { boards, products } = req.body || {};
    if (!Array.isArray(boards) || !Array.isArray(products) || !products.length)
      return res.status(400).json({ error: 'Dados inválidos' });

    const lojas = (() => { try { return JSON.parse(process.env.MICROVIX_LOJAS || '{}'); } catch { return {}; } })();
    const catalog = await _getCatalog(lojas).catch(() => ({}));

    const sugestoes = [];
    for (const p of products) {
      const calc = _calcTransfersProporcional(boards, p.stocks || {}, p.giro || {});
      if (!calc) continue;
      const { transfers, workStocks, ideal } = calc;
      const cat = catalog[String(p.cod)] || {};
      sugestoes.push({
        cod_produto:  p.cod,
        descricao:    cat.nomeBase || p.descricao || '—',
        desc_cor:     cat.desc_cor || '—',
        desc_tamanho: cat.desc_tam || '—',
        setor:        cat.setor    || p.setor || '—',
        marca:        cat.marca    || '—',
        linha:        cat.linha    || '—',
        stocks:       p.stocks,
        ideal,
        giro:         p.giro,
        transfers,
        stocksAfter:  workStocks,
        ultimaVenda:  null,
        ultimaCompra: p.ultimaCompra || null,
      });
    }

    sugestoes.sort((a, b) => {
      const ss = (a.setor || '').localeCompare(b.setor || '', 'pt-BR');
      if (ss !== 0) return ss;
      const sm = (a.marca || '').localeCompare(b.marca || '', 'pt-BR');
      if (sm !== 0) return sm;
      return String(a.cod_produto).localeCompare(String(b.cod_produto), 'pt-BR', { numeric: true });
    });

    res.json({ boards, dias: null, total: sugestoes.length, sugestoes, source: 'excel' });
  } catch (e) {
    console.error('[Equalizacao Dados]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/equalizacao-excel — equalização via Excel importado
const _equalizacaoUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });
app.post('/api/equalizacao-excel', requireAdmin, _equalizacaoUpload.single('file'), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado' });

    const XLSX = require('xlsx');
    const wb = XLSX.read(req.file.buffer, { type: 'buffer' });

    // Mapeamento de nome de empresa no Excel → board key
    function detectBoard(name) {
      const n = name.toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
      if (n.includes('CONTAGEM'))           return 'contagem';
      if (n.includes('MINAS'))              return 'minas';
      if (n.includes('ESTAC') || n.includes('ESTAÇÃO') || n.match(/LJ\s*4\b/)) return 'estacao';
      if (n.includes('TOMMY'))              return 'tommy';
      if (n.includes('LEZ'))               return 'lez';
      if (n.includes('CONCEPT') || n.includes('DEL') || n.match(/LJ\s*1\b/)) return 'delrey';
      return null;
    }

    // Localiza aba com header das colunas (tem "Código" e "Descrição")
    let companies   = [];   // [{ board, vendaCol, saldoCol }]
    let headerSheetIdx = -1;
    let headerRowIdx   = -1;  // linha do header dentro da aba
    let allSheetRows   = {};  // cache das rows por aba

    console.log('[Excel] Abas encontradas:', wb.SheetNames);

    for (let i = 0; i < wb.SheetNames.length; i++) {
      const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[i]], { header: 1 });
      allSheetRows[i] = rows;
      // Aceita 'Código' com ou sem acento, e 'Codigo'
      const colRowIdx = rows.findIndex(r => Array.isArray(r) &&
        r.some(c => typeof c === 'string' && c.normalize('NFD').replace(/[̀-ͯ]/g,'').toLowerCase() === 'codigo'));
      console.log(`[Excel] Aba ${i} "${wb.SheetNames[i]}": colRowIdx=${colRowIdx}, totalRows=${rows.length}`);
      if (colRowIdx === -1) continue;
      headerSheetIdx = i;
      headerRowIdx   = colRowIdx;
      const headerRow  = rows[colRowIdx];
      const companyRow = colRowIdx > 0 ? rows[colRowIdx - 1] : [];
      console.log('[Excel] headerRow[0..15]:', headerRow.slice(0, 15));
      console.log('[Excel] companyRow[0..15]:', companyRow.slice(0, 15));
      // Detecta índice real onde começam os pares de colunas das lojas
      const startCol = headerRow.findIndex((h, idx) =>
        idx >= 2 && typeof companyRow[idx] === 'string' && detectBoard(companyRow[idx])
      );
      const colStep = 2; // cada empresa tem 2 colunas: Vendas e Saldo
      const loopStart = startCol !== -1 ? startCol : 9;
      for (let c = loopStart; c < headerRow.length; c += colStep) {
        const raw = String(companyRow[c] || '').trim();
        if (!raw) continue;
        const board = detectBoard(raw);
        if (board) companies.push({ board, vendaCol: c, saldoCol: c + 1, label: raw });
      }
      console.log('[Excel] Lojas detectadas:', companies.map(c => `${c.label}→${c.board}(col ${c.vendaCol},${c.saldoCol})`));
      break;
    }

    if (!companies.length || headerSheetIdx === -1)
      return res.status(400).json({ error: 'Formato de Excel não reconhecido — não encontrei colunas de lojas. Veja o log do servidor.' });

    const boards = companies.map(c => c.board);

    // Lê dados: começa na mesma aba do header (logo após a linha de header),
    // e continua nas abas seguintes se houver mais de uma.
    const stocksMap  = {};  // cod → { board: qty }
    const giroMap    = {};  // cod → { board: qty }
    const catalogMap = {};  // cod → { descricao, setor, ultimaCompra }

    // Monta lista de abas e linha inicial de cada uma
    const sheetsToRead = [
      { idx: headerSheetIdx, startRow: headerRowIdx + 1 },
      ...Array.from({ length: wb.SheetNames.length - headerSheetIdx - 1 }, (_, k) => ({
        idx: headerSheetIdx + 1 + k, startRow: 0,
      })),
    ];

    let currentSetor = '';
    for (const { idx, startRow } of sheetsToRead) {
      const rows = allSheetRows[idx] ||
        XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[idx]], { header: 1 });
      for (let ri = startRow; ri < rows.length; ri++) {
        const r = rows[ri];
        if (!r || !r.length) continue;
        if (typeof r[0] === 'string' && r[0].includes('Setor')) {
          // "SetorSetor: BERMUDAS (9)" → "BERMUDAS"
          currentSetor = r[0].replace(/^SetorSetor:\s*/i, '').replace(/\s*\(\d+\)\s*$/, '').trim();
          continue;
        }
        // Ignora linha de totalização (espaços no primeiro campo)
        if (typeof r[0] !== 'number') continue;

        const cod = String(r[0]);
        if (!stocksMap[cod]) { stocksMap[cod] = {}; giroMap[cod] = {}; }

        for (const c of companies) {
          const venda = parseInt(r[c.vendaCol]) || 0;
          const saldo = parseInt(r[c.saldoCol]) || 0;
          stocksMap[cod][c.board] = (stocksMap[cod][c.board] || 0) + saldo;
          giroMap[cod][c.board]   = (giroMap[cod][c.board]   || 0) + venda;
        }

        if (!catalogMap[cod]) {
          // Col 8 = "Data Última compra" — pode vir como serial numérico do Excel,
          // string DD/MM/YYYY, ou string YYYY-MM-DD
          const rawDate = r[8];
          let ultimaCompra = null;
          if (typeof rawDate === 'number' && rawDate > 1000) {
            // Serial numérico do Excel → converte para ISO (sistema de datas 1900)
            const jsDate = new Date(Math.round((rawDate - 25569) * 86400 * 1000));
            if (!isNaN(jsDate)) {
              ultimaCompra = jsDate.toISOString().slice(0, 10);
            }
          } else if (rawDate instanceof Date) {
            ultimaCompra = rawDate.toISOString().slice(0, 10);
          } else {
            const s = String(rawDate || '').trim();
            if (s && s !== '-') {
              // DD/MM/YYYY
              const mBR = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
              if (mBR) ultimaCompra = `${mBR[3]}-${mBR[2]}-${mBR[1]}`;
              // YYYY-MM-DD
              else if (/^\d{4}-\d{2}-\d{2}$/.test(s)) ultimaCompra = s;
            }
          }
          catalogMap[cod] = { descricao: String(r[1] || '').trim(), setor: currentSetor, ultimaCompra };
        }
      }
    }

    console.log(`[Excel] Produtos lidos da planilha: ${Object.keys(stocksMap).length}`);

    // Enriquece com catálogo Microvix (setor, marca) e aplica lógica proporcional
    const lojas = (() => { try { return JSON.parse(process.env.MICROVIX_LOJAS || '{}'); } catch { return {}; } })();
    const catalog = await _getCatalog(lojas).catch(() => ({}));

    const sugestoes = [];

    for (const [cod, stocks] of Object.entries(stocksMap)) {
      const giro = giroMap[cod] || {};
      const info = catalogMap[cod] || {};
      // Monta lastCompra por loja: usa a mesma data para todas as lojas,
      // pois a planilha só tem uma data de última compra por produto (cross-loja)
      const lastCompra = {};
      if (info.ultimaCompra) boards.forEach(b => { lastCompra[b] = info.ultimaCompra; });
      const calc = _calcTransfersProporcional(boards, stocks, giro, 90, lastCompra);
      if (!calc) continue;
      const { transfers, workStocks, ideal } = calc;

      const cat = catalog[cod] || {};
      sugestoes.push({
        cod_produto:  cod,
        descricao:    cat.nomeBase || info.descricao || '—',
        desc_cor:     cat.desc_cor || '—',
        desc_tamanho: cat.desc_tam || '—',
        setor:        cat.setor    || info.setor || '—',
        marca:        cat.marca    || '—',
        linha:        cat.linha    || '—',
        stocks,
        ideal,
        giro,
        transfers,
        stocksAfter:  workStocks,
        ultimaVenda:  null,
        ultimaCompra: info.ultimaCompra || null,
      });
    }

    sugestoes.sort((a, b) => {
      const ss = (a.setor || '').localeCompare(b.setor || '', 'pt-BR');
      if (ss !== 0) return ss;
      const sm = (a.marca || '').localeCompare(b.marca || '', 'pt-BR');
      if (sm !== 0) return sm;
      return String(a.cod_produto).localeCompare(String(b.cod_produto), 'pt-BR', { numeric: true });
    });

    const totalAnalisados = Object.keys(stocksMap).length;
    console.log(`[Excel] ${totalAnalisados} produtos analisados → ${sugestoes.length} com sugestão`);
    res.json({ boards, dias: null, total: sugestoes.length, totalAnalisados, sugestoes, source: 'excel' });
  } catch (e) {
    console.error('[Equalizacao Excel]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/transferencias/filtros — setores e marcas dos produtos com saldo no estoque atual
// Busca fetchEstoque de todas as lojas, cruza com catálogo para obter setor/marca
app.get('/api/transferencias/filtros', requireAdmin, async (req, res) => {
  try {
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const boards = Object.keys(lojas).filter(b => b !== 'site');
    if (!boards.length) return res.json({ setores: [], marcas: [] });

    const { fetchEstoque } = require('./services/microvix');
    const today = new Date().toISOString().slice(0, 10);

    // Busca saldo de todas as lojas em paralelo
    const stockRows = await Promise.all(boards.map(async b => {
      const cnpj  = (lojas[b] || '').replace(/\D/g, '');
      const chave = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
      if (!cnpj) return [];
      return fetchEstoque(cnpj, chave, today).catch(() => []);
    }));

    // Coleta cod_produtos com saldo > 0
    const codsComSaldo = new Set();
    for (const rows of stockRows) {
      for (const r of rows) {
        const cod = String(r.cod_produto || r.codproduto || '').replace(/\.0+$/, '').trim();
        const qty = parseFloat((r.quantidade || '0').replace(',', '.')) || 0;
        if (cod && qty > 0) codsComSaldo.add(cod);
      }
    }

    // Cruza com catálogo para obter setor e marca
    const catalog = await _getCatalog(lojas).catch(() => ({}));
    const setores = new Set();
    const marcas  = new Set();
    for (const cod of codsComSaldo) {
      const entry = catalog[cod] || {};
      const s = (entry.setor || '').trim();
      const m = (entry.marca || '').trim();
      if (s && s !== '—') setores.add(s);
      if (m && m !== '—') marcas.add(m);
    }

    console.log(`[Trans/filtros] ${codsComSaldo.size} produtos com saldo → ${setores.size} setores, ${marcas.size} marcas`);
    res.json({
      setores: [...setores].sort((a, b) => a.localeCompare(b, 'pt-BR')),
      marcas:  [...marcas ].sort((a, b) => a.localeCompare(b, 'pt-BR')),
    });
  } catch (e) {
    console.warn('[Trans/filtros]', e.message);
    res.json({ setores: [], marcas: [] });
  }
});

// GET /api/transferencias/preload — dispara aquecimento, responde imediatamente
app.get('/api/transferencias/preload', requireAdmin, (req, res) => {
  const { boards, lojas, firstCnpj, firstChave } = _transBoards(null);
  if (!boards.length) return res.json({ ok: false, error: 'Sem lojas configuradas' });
  _warmAllTrans(boards, lojas, 30, firstCnpj, firstChave);
  res.json({ ok: true, msg: 'Aquecimento iniciado em background' });
});

// GET /api/transferencias?dias=30&lojas=delrey,minas,contagem,estacao&setor=SURF
// Nunca faz chamadas Microvix — apenas lê cache ou retorna cacheLoading:true
app.get('/api/transferencias', requireAdmin, (req, res) => {
  try {
    const dias  = Math.max(1, parseInt(req.query.dias || '30'));
    const setor = (req.query.setor || '').trim();
    const marca = (req.query.marca || '').trim();
    const { boards, lojas, firstCnpj, firstChave } = _transBoards(req.query.lojas || null);
    if (!boards.length) return res.status(400).json({ error: 'Nenhuma loja configurada em MICROVIX_LOJAS' });
    _warmAllTrans(boards, lojas, dias, firstCnpj, firstChave).catch(e =>
      console.warn('[Trans] warm bg error:', e.message)
    );
    const cached = _transResultCache[String(dias)];
    if (cached && Date.now() - cached.at < TRANS_RESULT_TTL) {
      if (!setor && !marca) return res.json(cached.result);
      const setorLow = setor.toLowerCase();
      const marcaLow = marca.toLowerCase();
      const filtered = cached.result.sugestoes.filter(s => {
        const setorOk = !setor || (s.setor || '').toLowerCase().includes(setorLow);
        const marcaOk = !marca || (s.marca || '').toLowerCase().includes(marcaLow);
        return setorOk && marcaOk;
      });
      return res.json({ ...cached.result, sugestoes: filtered, total: filtered.length });
    }
    return res.json({ cacheLoading: true, msg: 'Preparando dados… tente novamente em alguns segundos.' });
  } catch (e) {
    console.error('[Trans] endpoint error:', e.message);
    return res.status(500).json({ error: e.message });
  }
});

// POST /api/transferencias/export — gera Excel formatado para impressão (ExcelJS)
app.post('/api/transferencias/export', requireAdmin, async (req, res) => {
  try {
    const { sugestoes = [], boards = [] } = req.body || {};
    if (!sugestoes.length) return res.status(400).json({ error: 'Sem sugestões' });

    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Gestão Lojas';
    wb.created = new Date();

    const today = new Date().toLocaleDateString('pt-BR');
    const BOARDS_LABEL = (() => { try { const l = JSON.parse(process.env.MICROVIX_LOJAS || '{}'); return Object.fromEntries(Object.keys(l).map(k => [k, k.charAt(0).toUpperCase() + k.slice(1)])); } catch { return {}; } })();
    const boardLabel = k => BOARDS_LABEL[k] || k;

    // cores
    const COR_HEADER_BG  = 'FF1F2937'; // cinza escuro
    const COR_HEADER_FG  = 'FFFFFFFF';
    const COR_TITLE_BG   = 'FF111827';
    const COR_ZEBRA      = 'FFF3F4F6'; // cinza claro para linhas pares
    const COR_BORDER     = 'FFD1D5DB';

    const donors = [...new Set(sugestoes.flatMap(s => s.transfers.map(t => t.de)))].sort();

    for (const donor of donors) {
      const donorLabel = boardLabel(donor);
      const destinos = [...new Set(
        sugestoes.flatMap(s => s.transfers.filter(t => t.de === donor).map(t => t.para))
      )].sort();

      const itens = sugestoes
        .map(s => { const ts = s.transfers.filter(t => t.de === donor); return ts.length ? { ...s, transfers: ts } : null; })
        .filter(Boolean);

      const ws = wb.addWorksheet(donorLabel.slice(0, 31), {
        pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
                     margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } },
        headerFooter: { oddHeader: `&L&B${donorLabel.toUpperCase()}&R&BData: ${today}` },
      });

      const fixedDefs = [
        { header: 'Código',  key: 'cod',   width: 10 },
        { header: 'Marca',   key: 'marca',  width: 14 },
        { header: 'Ref.',    key: 'ref',    width: 12 },
        { header: 'Produto', key: 'prod',   width: 32 },
        { header: 'Cor',     key: 'cor',    width:  7 },
        { header: 'Tam.',    key: 'tam',    width:  6 },
      ];
      const destDefs = destinos.map(d => ({ header: `→ ${boardLabel(d)}`, key: d, width: 10 }));
      const totalDef = { header: 'Total', key: 'total', width: 7 };
      const allDefs  = [...fixedDefs, ...destDefs, totalDef];

      ws.columns = allDefs;

      // Linha 1: título mesclado
      ws.spliceRows(1, 0, []);
      const titleRow = ws.getRow(1);
      titleRow.getCell(1).value = `SEPARAÇÃO: ${donorLabel.toUpperCase()}  |  Data: ${today}`;
      titleRow.getCell(1).font  = { bold: true, size: 13, color: { argb: COR_HEADER_FG } };
      titleRow.getCell(1).fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: COR_TITLE_BG } };
      titleRow.getCell(1).alignment = { vertical: 'middle', horizontal: 'left' };
      titleRow.height = 24;
      ws.mergeCells(1, 1, 1, allDefs.length);

      // Linha 2: cabeçalho
      const hdrRow = ws.getRow(2);
      allDefs.forEach((d, i) => {
        const cell = hdrRow.getCell(i + 1);
        cell.value = d.header;
        cell.font  = { bold: true, color: { argb: COR_HEADER_FG }, size: 10 };
        cell.fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: COR_HEADER_BG } };
        cell.alignment = { vertical: 'middle', horizontal: i >= fixedDefs.length ? 'center' : 'left' };
        cell.border = { bottom: { style: 'medium', color: { argb: COR_BORDER } } };
      });
      hdrRow.height = 18;

      // Congela até linha 2
      ws.views = [{ state: 'frozen', xSplit: 0, ySplit: 2 }];

      // Dados
      itens.forEach((s, idx) => {
        const rowNum = idx + 3;
        const isEven = idx % 2 === 1;
        const bgColor = isEven ? COR_ZEBRA : 'FFFFFFFF';
        let total = 0;
        const qtds = destinos.map(d => { const t = s.transfers.find(t => t.para === d); return t ? t.qty : 0; });
        qtds.forEach(q => { total += q; });

        const values = [
          s.cod_produto,
          s.marca        !== '—' ? s.marca        : '',
          s.referencia   !== '—' ? s.referencia   : '',
          s.descricao    !== '—' ? s.descricao    : '',
          s.desc_cor     !== '—' ? s.desc_cor     : '',
          s.desc_tamanho !== '—' ? s.desc_tamanho : '',
          ...qtds,
          total,
        ];

        const row = ws.getRow(rowNum);
        values.forEach((v, i) => {
          const cell = row.getCell(i + 1);
          cell.value = v;
          cell.fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: bgColor } };
          cell.font  = { size: 9 };
          cell.alignment = { vertical: 'middle', horizontal: i >= fixedDefs.length ? 'center' : 'left' };
          cell.border = {
            top:    { style: 'thin', color: { argb: COR_BORDER } },
            bottom: { style: 'thin', color: { argb: COR_BORDER } },
            left:   { style: 'thin', color: { argb: COR_BORDER } },
            right:  { style: 'thin', color: { argb: COR_BORDER } },
          };
          // destaca qtd > 0 nas colunas de destino
          if (i >= fixedDefs.length && i < fixedDefs.length + destinos.length && v > 0) {
            cell.font = { bold: true, size: 9, color: { argb: 'FF1D4ED8' } };
          }
          // destaca total
          if (i === values.length - 1) {
            cell.font = { bold: true, size: 9 };
          }
        });
        row.height = 15;
      });

      // Linha de totais
      const totalRowNum = itens.length + 3;
      const totRow = ws.getRow(totalRowNum);
      const COR_TOTAL_BG = 'FF1F2937';

      // Soma por destino e grand total
      const destTotals = destinos.map(d =>
        itens.reduce((sum, s) => { const t = s.transfers.find(t => t.para === d); return sum + (t ? t.qty : 0); }, 0)
      );
      const grandTotal = destTotals.reduce((a, b) => a + b, 0);

      const totalValues = ['', '', '', 'TOTAL', '', '', ...destTotals, grandTotal];
      totalValues.forEach((v, i) => {
        const cell = totRow.getCell(i + 1);
        cell.value = v;
        cell.font  = { bold: true, size: 10, color: { argb: 'FFFFFFFF' } };
        cell.fill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: COR_TOTAL_BG } };
        cell.alignment = { vertical: 'middle', horizontal: i >= fixedDefs.length ? 'center' : (i === 3 ? 'right' : 'left') };
        cell.border = { top: { style: 'medium', color: { argb: 'FF000000' } } };
      });
      totRow.height = 18;
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="transferencias-${today.replace(/\//g,'-')}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error('[export/trans]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// POST /api/perf/export — gera Excel de Performance Mensal (uma aba por loja) (ExcelJS)
app.post('/api/perf/export', requireAdmin, async (req, res) => {
  try {
    const { stores = [] } = req.body || {};
    if (!stores.length) return res.status(400).json({ error: 'Sem dados' });

    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Gestão Lojas';
    wb.created = new Date();

    const today = new Date().toLocaleDateString('pt-BR');
    const hex2argb = hex => 'FF' + (hex || '#8B949E').replace('#', '').toUpperCase();

    const COR_HEADER_BG = 'FF1F2937';
    const COR_HEADER_FG = 'FFFFFFFF';
    const COR_TITLE_BG  = 'FF111827';
    const COR_ZEBRA     = 'FFF3F4F6';
    const COR_TOTAL_BG  = 'FFE5E7EB';
    const COR_BORDER    = 'FFD1D5DB';
    const COR_KPI_BG    = 'FFF9FAFB';
    const COR_POS       = 'FF15803D'; // verde
    const COR_NEG       = 'FFB91C1C'; // vermelho
    const COR_NEUTRAL   = 'FF9CA3AF';
    const COR_PROJ      = 'FFB45309'; // âmbar

    const histYears = [2022, 2023, 2024, 2025];
    const headers = ['Mês', '2022', 'Δ', '2023', 'Δ', '2024', 'Δ', '2025 (ref)', 'Δ', '2026', 'Δ 26/25', 'Δ 26/24', 'Δ 26/23', 'Δ 26/22', '2027 (proj)', 'Δ 27/26'];
    const colWidths = [13, 11, 8, 11, 8, 11, 8, 12, 8, 12, 10, 10, 10, 10, 12, 10];

    const pctCell = (cell, v, bold = false) => {
      cell.value = v == null ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`;
      cell.font = { size: bold ? 9 : 8, bold, color: { argb: v == null ? COR_NEUTRAL : (v >= 0 ? COR_POS : COR_NEG) } };
      cell.alignment = { horizontal: 'center', vertical: 'middle' };
    };

    for (const store of stores) {
      const sheetName = (store.label || store.key).slice(0, 31);
      const ws = wb.addWorksheet(sheetName, {
        pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0,
                     margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 } },
        headerFooter: { oddHeader: `&L&B${sheetName.toUpperCase()}&R&BData: ${today}` },
      });
      ws.properties.tabColor = { argb: hex2argb(store.color) };
      ws.columns = colWidths.map(w => ({ width: w }));

      let r = 1;

      // Título
      ws.mergeCells(r, 1, r, headers.length);
      const titleCell = ws.getCell(r, 1);
      titleCell.value = `PERFORMANCE MENSAL — ${sheetName.toUpperCase()}  |  Data: ${today}`;
      titleCell.font = { bold: true, size: 13, color: { argb: COR_HEADER_FG } };
      titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COR_TITLE_BG } };
      titleCell.alignment = { vertical: 'middle', horizontal: 'left' };
      ws.getRow(r).height = 24;
      r++;

      // KPIs
      const kpis = store.kpis || {};
      const fmtBRLs = n => n == null ? '—' : 'R$ ' + Math.round(n).toLocaleString('pt-BR');
      const fmtPcts = n => n == null ? '—' : `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
      const kpiRows = [
        ['Total 2025 (referência)', fmtBRLs(kpis.total25)],
        [`Acumulado ${kpis.acumuladoLabel || ''}`, fmtBRLs(kpis.acumulado)],
        ['Média últimos 3 meses', `${fmtPcts(kpis.mediaUltimos3)}${kpis.mediaDetalhe ? `  (${kpis.mediaDetalhe})` : ''}`],
        ['Projeção 2026 (ano)', `${fmtBRLs(kpis.projecaoAno)}  (${fmtPcts(kpis.pProj)} vs 2025)`],
        ['Projeção 2027 (ano)', `${fmtBRLs(kpis.projecao2027)}  (${fmtPcts(kpis.p2726)} vs 2026)`],
      ];
      kpiRows.forEach(([label, value]) => {
        ws.mergeCells(r, 1, r, 4);
        ws.mergeCells(r, 5, r, headers.length);
        const lc = ws.getCell(r, 1);
        lc.value = label;
        lc.font = { bold: true, size: 9, color: { argb: 'FF374151' } };
        lc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COR_KPI_BG } };
        lc.alignment = { vertical: 'middle' };
        const vc = ws.getCell(r, 5);
        vc.value = value;
        vc.font = { size: 9 };
        vc.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COR_KPI_BG } };
        vc.alignment = { vertical: 'middle' };
        ws.getRow(r).height = 16;
        r++;
      });
      r++; // linha em branco

      // Cabeçalho da tabela
      const headerRowNum = r;
      headers.forEach((h, i) => {
        const cell = ws.getCell(headerRowNum, i + 1);
        cell.value = h;
        cell.font = { bold: true, size: 9, color: { argb: COR_HEADER_FG } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COR_HEADER_BG } };
        cell.alignment = { vertical: 'middle', horizontal: i === 0 ? 'left' : 'center' };
        cell.border = { bottom: { style: 'medium', color: { argb: COR_BORDER } } };
      });
      ws.getRow(headerRowNum).height = 18;
      ws.views = [{ state: 'frozen', xSplit: 0, ySplit: headerRowNum }];
      r++;

      // Linhas mensais
      (store.rows || []).forEach((row, idx) => {
        const rowNum = r;
        const bg = idx % 2 === 1 ? COR_ZEBRA : 'FFFFFFFF';
        let c = 1;

        const mesCell = ws.getCell(rowNum, c++);
        mesCell.value = row.isProj ? `${row.mes} (proj)` : row.mes;
        mesCell.font = { size: 9, italic: !!row.isProj, color: { argb: row.isProj ? COR_PROJ : 'FF111827' } };
        mesCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        mesCell.alignment = { vertical: 'middle' };

        histYears.forEach((y, j) => {
          const vCell = ws.getCell(rowNum, c++);
          vCell.value = row.h[j] == null ? '—' : Math.round(row.h[j]);
          if (row.h[j] != null) vCell.numFmt = '#,##0';
          vCell.font = { size: 9 };
          vCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
          vCell.alignment = { horizontal: 'right', vertical: 'middle' };
          const dCell = ws.getCell(rowNum, c++);
          pctCell(dCell, row.deltas[j]);
          dCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        });

        const v26Cell = ws.getCell(rowNum, c++);
        v26Cell.value = row.v26 == null ? '—' : Math.round(row.v26);
        if (row.v26 != null) v26Cell.numFmt = '#,##0';
        v26Cell.font = { size: 9, bold: true, color: { argb: row.isProj ? COR_PROJ : 'FF111827' } };
        v26Cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        v26Cell.alignment = { horizontal: 'right', vertical: 'middle' };

        [row.d2625, row.d2624, row.d2623, row.d2622].forEach(d => {
          const dCell = ws.getCell(rowNum, c++);
          pctCell(dCell, d);
          dCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        });

        const v27Cell = ws.getCell(rowNum, c++);
        v27Cell.value = row.v27 == null ? '—' : Math.round(row.v27);
        if (row.v27 != null) v27Cell.numFmt = '#,##0';
        v27Cell.font = { size: 9, bold: true, color: { argb: COR_PROJ } };
        v27Cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        v27Cell.alignment = { horizontal: 'right', vertical: 'middle' };
        const d27Cell = ws.getCell(rowNum, c++);
        pctCell(d27Cell, row.d2726);
        d27Cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };

        ws.getRow(rowNum).height = 15;
        ws.getRow(rowNum).eachCell(cell => {
          cell.border = { left: { style: 'thin', color: { argb: COR_BORDER } }, right: { style: 'thin', color: { argb: COR_BORDER } } };
        });
        r++;
      });

      // Linha de totais
      const totRowNum = r;
      const tot = store.totals || {};
      let c = 1;
      const totMesCell = ws.getCell(totRowNum, c++);
      totMesCell.value = 'TOTAL';
      histYears.forEach((y, j) => {
        const vCell = ws.getCell(totRowNum, c++);
        vCell.value = Math.round(tot[y] || 0);
        vCell.numFmt = '#,##0';
        vCell.alignment = { horizontal: 'right', vertical: 'middle' };
        const dCell = ws.getCell(totRowNum, c++);
        pctCell(dCell, (tot.totDeltas || [])[j], true);
      });
      const v26TotCell = ws.getCell(totRowNum, c++);
      v26TotCell.value = Math.round(tot.v26 || 0);
      v26TotCell.numFmt = '#,##0';
      v26TotCell.alignment = { horizontal: 'right', vertical: 'middle' };
      [tot.tot2625, tot.tot2624, tot.tot2623, tot.tot2622].forEach(d => {
        const dCell = ws.getCell(totRowNum, c++);
        pctCell(dCell, d, true);
      });
      const v27TotCell = ws.getCell(totRowNum, c++);
      v27TotCell.value = Math.round(tot.v27 || 0);
      v27TotCell.numFmt = '#,##0';
      v27TotCell.alignment = { horizontal: 'right', vertical: 'middle' };
      pctCell(ws.getCell(totRowNum, c++), tot.tot2726, true);
      ws.getRow(totRowNum).eachCell(cell => {
        cell.font = cell.font ? { ...cell.font, bold: true } : { bold: true, size: 9 };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COR_TOTAL_BG } };
        cell.border = { top: { style: 'medium', color: { argb: 'FF000000' } } };
      });
      ws.getRow(totRowNum).getCell(1).font = { bold: true, size: 9, color: { argb: 'FF111827' } };
      ws.getRow(totRowNum).height = 18;
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="performance-surfers-${today.replace(/\//g,'-')}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error('[export/perf]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── CADASTRO DE PRODUTO ─────────────────────────────────────────────────

// Marcas extraídas do catálogo de produtos (LinxProdutos, já funciona)
app.get('/api/cadastro-produto/marcas-microvix', requireAdmin, async (req, res) => {
  try {
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const catalog = await _getCatalog(lojas).catch(() => ({}));
    const seen = new Set();
    const list = [];
    for (const entry of Object.values(catalog)) {
      const m = (entry.marca || '').trim();
      if (m && !seen.has(m)) { seen.add(m); list.push({ cod: m, nome: m }); }
    }
    list.sort((a, b) => a.nome.localeCompare(b.nome));
    res.json(list);
  } catch (e) {
    console.warn('[CadastroProduto/marcas-microvix]', e.message);
    res.json([]);
  }
});

// Fornecedores: tenta LinxFornecedor → LinxFornecedores → fallback MongoDB
app.get('/api/cadastro-produto/fornecedores-microvix', requireAdmin, async (req, res) => {
  try {
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = Object.values(lojas)[0] || '';
    const chave = process.env.MICROVIX_CHAVE;
    if (cnpj) {
      const { buildRequest, postRequest, parseCsv } = require('./services/microvix');
      const isBadResponse = raw => raw.includes('<ResponseSuccess>False') || raw.includes('Ocorreu um erro') || raw.trim().startsWith('<');
      for (const cmd of ['LinxFornecedor', 'LinxFornecedores']) {
        try {
          const raw = await postRequest(buildRequest(cmd, cnpj, [], chave), 20_000);
          if (isBadResponse(raw)) continue;
          const rows = parseCsv(raw);
          if (!rows.length) continue;
          console.log(`[CadastroProduto/fornecedores] cmd=${cmd} campos:`, Object.keys(rows[0]));
          const vals = Object.values(rows[0]);
          const list = rows.map(r => {
            const keys = Object.keys(r);
            const cod  = ['cod_fornecedor','id_fornecedor','codigo','cod','id'].map(k => (r[k]||'').trim()).find(v=>v) || (vals[0]||'').trim();
            const nome = ['razao_social','nome_fornecedor','fantasia','nome','descricao'].map(k => (r[k]||'').trim()).find(v=>v) || (Object.values(r)[1]||'').trim();
            return { cod, nome };
          }).filter(f => f.cod && f.nome);
          if (list.length) return res.json(list);
        } catch { continue; }
      }
    }
    // Fallback: perfis de fornecedor cadastrados no MongoDB
    const docs = await mongoDb.collection('supplier_profiles').find({}).sort({ name: 1 }).toArray();
    res.json(docs.map(d => ({ cod: String(d._id), nome: d.name })));
  } catch (e) {
    console.warn('[CadastroProduto/fornecedores-microvix]', e.message);
    res.json([]);
  }
});

// Coleções: não há comando confiável no Microvix — retorna [] e o front usa texto livre
app.get('/api/cadastro-produto/colecoes-microvix', requireAdmin, async (req, res) => {
  res.json([]);
});

app.get('/api/cadastro-produto/debug-mx', requireAdmin, async (req, res) => {
  try {
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = Object.values(lojas)[0] || '';
    const chave = process.env.MICROVIX_CHAVE;
    if (!cnpj) return res.json({ error: 'MICROVIX_LOJAS não configurado' });
    const { buildRequest, postRequest, parseCsv } = require('./services/microvix');
    const cmd = req.query.cmd || 'LinxFornecedores';
    const body = buildRequest(cmd, cnpj, [], chave);
    const raw  = await postRequest(body, 30_000);
    const rows = parseCsv(raw);
    res.json({ cmd, rawHead: raw.slice(0, 500), fields: rows[0] ? Object.keys(rows[0]) : [], sample: rows.slice(0, 5) });
  } catch (e) { res.json({ error: e.message }); }
});

app.get('/api/cadastro-produto/fornecedores', requireAdmin, async (req, res) => {
  try { res.json(await mongoDb.collection('supplier_profiles').find({}).sort({ name: 1 }).toArray()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/cadastro-produto/fornecedores', requireAdmin, async (req, res) => {
  try {
    const { _id, name, mapping, defaults } = req.body;
    if (!name) return res.status(400).json({ error: 'Nome obrigatório' });
    const col = mongoDb.collection('supplier_profiles');
    if (_id) {
      const { ObjectId } = require('mongodb');
      const oid = new ObjectId(_id);
      await col.updateOne({ _id: oid }, { $set: { name, mapping: mapping || {}, defaults: defaults || {}, updatedAt: new Date() } });
      res.json(await col.findOne({ _id: oid }));
    } else {
      const doc = { name, mapping: mapping || {}, defaults: defaults || {}, createdAt: new Date() };
      const r = await col.insertOne(doc);
      res.json({ ...doc, _id: r.insertedId });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/cadastro-produto/fornecedores/:id', requireAdmin, async (req, res) => {
  try {
    const { ObjectId } = require('mongodb');
    await mongoDb.collection('supplier_profiles').deleteOne({ _id: new ObjectId(req.params.id) });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

const _cadPdfUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
app.post('/api/cadastro-produto/parse-pdf', requireAdmin, _cadPdfUpload.single('file'), async (req, res) => {
  try {
    let pdfParse;
    try { pdfParse = require('pdf-parse'); }
    catch { return res.status(500).json({ error: 'Módulo pdf-parse não instalado. Use planilha Excel por enquanto.' }); }
    if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado' });
    const data  = await pdfParse(req.file.buffer);
    const lines = data.text.split('\n').map(l => l.trim()).filter(l => l.length > 3 && l.length < 300);
    res.json({ headers: ['texto_original'], rows: lines.map(l => [l]), pages: data.numpages });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Lista de setores e cores únicos do catálogo Microvix (para popular dropdowns no frontend)
app.get('/api/cadastro-produto/catalogo-opts', requireAdmin, async (req, res) => {
  try {
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const [catalog, idx] = await Promise.all([
      Promise.race([_getCatalog(lojas), new Promise(r => setTimeout(() => r({}), 10_000))]).catch(() => ({})),
      Promise.race([_getRefColorIndex(), new Promise(r => setTimeout(() => r(null), 10_000))]).catch(() => null),
    ]);
    const setores = [...new Set(Object.values(catalog).map(e => e.setor).filter(Boolean))].sort();
    const cores   = idx ? [...new Set(Object.values(idx).flat())].sort() : [];
    res.json({ setores, cores });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/cadastro-produto/check', requireAdmin, async (req, res) => {
  try {
    const { rows } = req.body;
    if (!Array.isArray(rows)) return res.status(400).json({ error: 'rows deve ser array' });

    // Carrega índice ref→cores e catálogo completo (para fallback de cores por ref)
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const [idx, catalog] = await Promise.all([
      Promise.race([_getRefColorIndex(), new Promise(r => setTimeout(() => r(null), 15_000))]).catch(() => null),
      Promise.race([_getCatalog(lojas),  new Promise(r => setTimeout(() => r({}),  15_000))]).catch(() => ({})),
    ]);

    if (!idx || !Object.keys(idx).length) {
      return res.json({
        result: rows.map(r => ({ ...r, _status: 'new' })),
        newCount: rows.length, existingCount: 0, needsMappingCount: 0,
        _catalogNotReady: true,
      });
    }

    const norm = s => (s || '').toString().replace(/\.0+$/, '').trim().toUpperCase();

    // Fallback: coleta cores registradas no catálogo completo para uma dada ref
    const coresDosCatalogo = (refNorm) => {
      const cors = new Set();
      for (const e of Object.values(catalog)) {
        if (norm(e.referencia || '') === refNorm && e.desc_cor) cors.add(norm(e.desc_cor));
      }
      return [...cors].sort();
    };

    // Retorna a cor conhecida mais longa que seja prefixo do candidato.
    // Strip de separadores iniciais: "-014" → "014"; "28CASA" → match "28".
    const matchColor = (candidate, corsDisponiveis) => {
      if (!candidate || !corsDisponiveis.length) return null;
      const c = candidate.replace(/^[-_\s\.\/]+/, '');
      if (!c) return null;
      if (corsDisponiveis.includes(c)) return c;
      const byLen = [...corsDisponiveis].sort((a, b) => b.length - a.length);
      for (const col of byLen) {
        if (col.length >= 2 && c.startsWith(col)) return col;
      }
      return null;
    };

    // Encontra ref+cor num código combinado.
    // 1. Tenta corte no separador explícito: "911545-014" → ref="911545", cor="014"
    // 2. Prefixo sem separador: "VN00066XY28CASA" → ref="VN00066XY", cor="28CASA"
    const parseCombined = (fullStr) => {
      const sepPositions = [...fullStr.matchAll(/[-_\/\s]/g)].map(m => m.index);
      for (const pos of sepPositions) {
        const refPart = fullStr.slice(0, pos);
        if (refPart.length >= 3 && idx[refPart])
          return { ref: refPart, extractedCor: fullStr.slice(pos + 1) };
      }
      for (let len = fullStr.length - 1; len >= 3; len--) {
        const candidate = fullStr.slice(0, len);
        if (idx[candidate]) return { ref: candidate, extractedCor: fullStr.slice(len) };
      }
      return null;
    };

    const result = rows.map(r => {
      const ref = norm(r.referencia || '');
      const cor = norm(r.desc_cor   || '');

      // Lookup direto de ref
      if (ref && idx[ref]) {
        let corsDisponiveis = idx[ref];
        // Fallback: se o índice tem a ref mas sem cores, busca no catálogo completo
        if (!corsDisponiveis.length) corsDisponiveis = coresDosCatalogo(ref);
        if (!cor) return { ...r, _status: 'existing', _corsDisponiveis: corsDisponiveis, _corMatch: null };
        const corMatch = matchColor(cor, corsDisponiveis);
        return { ...r, _status: corMatch ? 'existing' : 'needs_cor', _corsDisponiveis: corsDisponiveis, _corMatch: corMatch };
      }

      // Ref não encontrada diretamente → tenta split por prefixo
      // (ex: "VN00066XY28CASA" → ref="VN00066XY", cor candidata="28CASA")
      // (ex: "911545-014" com cor="014" → ref="911545", usa cor da coluna separada)
      if (ref) {
        const parsed = parseCombined(ref);
        if (parsed) {
          const corsDisponiveis = idx[parsed.ref];
          const corToMatch = cor || parsed.extractedCor;
          const corMatch = matchColor(corToMatch, corsDisponiveis);
          return {
            ...r,
            _status:          corMatch ? 'existing' : 'needs_cor',
            _corsDisponiveis: corsDisponiveis,
            _corMatch:        corMatch,
            _parsedRef:       parsed.ref,
            _parsedCor:       parsed.extractedCor,
          };
        }
      }

      return { ...r, _status: 'new' };
    });

    res.json({
      result,
      newCount:          result.filter(r => r._status === 'new').length,
      existingCount:     result.filter(r => r._status === 'existing').length,
      needsMappingCount: result.filter(r => r._status === 'needs_cor').length,
      _idxRefs:          Object.keys(idx).length,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── AI fuzzy match de referências do fornecedor contra catálogo Microvix ──────
app.post('/api/cadastro-produto/ai-match', requireAdmin, async (req, res) => {
  try {
    const { refs } = req.body;
    if (!Array.isArray(refs) || !refs.length) return res.status(400).json({ error: 'refs deve ser array não vazio' });
    // Aceita tanto strings simples quanto objetos { ref, desc }
    const refItems = refs.map(r => typeof r === 'string' ? { ref: r, desc: '' } : r);

    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic.default({ apiKey: process.env.ANTHROPIC_API_KEY });

    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');

    const [idx, catalog] = await Promise.all([
      Promise.race([_getRefColorIndex(), new Promise(r => setTimeout(() => r(null), 15_000))]).catch(() => null),
      Promise.race([_getCatalog(lojas),  new Promise(r => setTimeout(() => r({}),  15_000))]).catch(() => ({})),
    ]);

    if (!idx || !Object.keys(idx).length) {
      return res.json({ matches: refItems.map(r => ({ supplierRef: r.ref, suggestedRef: null, error: 'catálogo não disponível' })) });
    }

    const catalogRefs = Object.keys(idx);
    const norm = s => (s || '').toString().replace(/\.0+$/, '').trim().toUpperCase();

    // String similarity: Jaro-Winkler simplificado + bonus de prefixo
    function similarity(a, b) {
      a = norm(a); b = norm(b);
      if (!a || !b) return 0;
      if (a === b) return 1;
      const maxDist = Math.floor(Math.max(a.length, b.length) / 2) - 1;
      if (maxDist < 0) return 0;
      const aMatches = new Array(a.length).fill(false);
      const bMatches = new Array(b.length).fill(false);
      let matches = 0, transpositions = 0;
      for (let i = 0; i < a.length; i++) {
        const start = Math.max(0, i - maxDist);
        const end   = Math.min(i + maxDist + 1, b.length);
        for (let j = start; j < end; j++) {
          if (bMatches[j] || a[i] !== b[j]) continue;
          aMatches[i] = bMatches[j] = true;
          matches++;
          break;
        }
      }
      if (!matches) return 0;
      let k = 0;
      for (let i = 0; i < a.length; i++) {
        if (!aMatches[i]) continue;
        while (!bMatches[k]) k++;
        if (a[i] !== b[k]) transpositions++;
        k++;
      }
      const jaro = (matches/a.length + matches/b.length + (matches - transpositions/2)/matches) / 3;
      // Winkler prefix bonus
      let prefix = 0;
      for (let i = 0; i < Math.min(4, a.length, b.length); i++) { if (a[i] === b[i]) prefix++; else break; }
      return jaro + prefix * 0.1 * (1 - jaro);
    }

    // Para cada ref do fornecedor, seleciona os top 15 candidatos do catálogo
    function topCandidates(supplierRef, n = 15) {
      const sn = norm(supplierRef);
      return catalogRefs
        .map(r => ({ r, s: similarity(sn, r) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, n)
        .filter(x => x.s > 0.3)
        .map(x => x.r);
    }

    // Processa em batches de 20 refs por chamada Claude
    const BATCH = 20;
    const results = [];

    for (let i = 0; i < refItems.length; i += BATCH) {
      const batch = refItems.slice(i, i + BATCH);
      const batchData = batch.map(item => {
        const refNorm  = norm(item.ref);
        const descNorm = norm(item.desc || '');
        // Candidatos da ref + candidatos da descrição (para casos como Converse onde a ref vem na desc)
        const candFromRef  = topCandidates(refNorm);
        const candFromDesc = descNorm ? topCandidates(descNorm) : [];
        const candidates   = [...new Set([...candFromRef, ...candFromDesc])].slice(0, 20);
        return { ref: refNorm, desc: descNorm || undefined, candidates };
      });

      // Log para debug
      console.log('[AI Match] batchData:', JSON.stringify(batchData.map(b => ({ ref: b.ref, desc: b.desc, nCandidates: b.candidates.length, topCand: b.candidates.slice(0,3) })), null, 2));

      // Numera os itens para matching por índice (robusto contra variações de string)
      const numberedData = batchData.map((item, idx) => ({ idx, ...item }));

      // Setores disponíveis para sugestão
      const setoresDisp = [...new Set(Object.values(catalog).map(e => e.setor).filter(Boolean))].sort();

      const prompt = `Você recebe uma lista numerada de produtos de fornecedor, cada um com campo "ref" e/ou "desc", e uma lista de candidatos do catálogo Microvix.
A referência pode estar em "ref" ou embutida em "desc" (ex: pedidos Converse onde a ref fica na descrição).
A referência pode também estar combinada com a cor no mesmo campo (ex: "VN0A5KQZBA2" onde "VN0A5KQZ" é a ref e "BA2" é a cor).
Identifique o candidato que melhor corresponde a cada produto.

Além do match de referência, sugira o SETOR baseado na descrição do produto.
Setores disponíveis no catálogo: ${setoresDisp.join(', ') || 'Calçados, Vestuário, Acessórios'}

Responda SOMENTE com um array JSON, um objeto por produto, NA MESMA ORDEM da entrada, sem texto adicional:
[{"idx":0,"match":"REF_CATALOGO_OU_NULL","source":"ref","setor":"Calçados"},{"idx":1,"match":null,"source":"ref","setor":"Vestuário"},...]

Regras:
- "match": código exato do catálogo que melhor corresponde, ou null se nenhum serve
- "source": "ref" se achou pela ref, "desc" se achou pela descrição
- "setor": setor mais adequado para o produto baseado na descrição; use um dos setores da lista acima ou null se não conseguir determinar
- Mantenha a ordem e quantidade exata dos itens de entrada

Dados:
${JSON.stringify(numberedData, null, 2)}`;

      const msg = await client.messages.create({
        model: 'claude-haiku-4-5-20251001',
        max_tokens: 1024,
        messages: [{ role: 'user', content: prompt }],
      });
      const text = msg.content.find(b => b.type === 'text')?.text || '';
      console.log('[AI Match] resposta Claude completa:', text);

      try {
        const jsonMatch = text.match(/\[[\s\S]*\]/);
        if (!jsonMatch) throw new Error('sem JSON array na resposta: ' + text.slice(0, 200));
        const parsed = JSON.parse(jsonMatch[0]);
        for (const m of parsed) {
          const bd = batchData[m.idx ?? parsed.indexOf(m)];
          results.push({ supplierRef: bd?.ref ?? '', suggestedRef: m.match || null, source: m.source || 'ref', aiSetor: m.setor || null });
        }
      } catch (parseErr) {
        console.warn('[AI Match] parse error:', parseErr.message, '| texto:', text.slice(0, 300));
        for (const bd of batchData) {
          results.push({ supplierRef: bd.ref, suggestedRef: null, error: 'parse error' });
        }
      }
    }

    // Enriquece com setor e cores do catálogo para a ref sugerida
    const normCat = s => (s || '').toString().replace(/\.0+$/, '').trim().toUpperCase();

    // Índice case-insensitive ref → {setor, ncm} para cobrir diferenças de casing entre
    // _buildCatalog (sem toUpperCase) e _buildRefColorIndex (com toUpperCase)
    const refMeta = {};
    for (const [key, entry] of Object.entries(catalog)) {
      const k = normCat(key);
      if (!refMeta[k]) refMeta[k] = { setor: entry.setor || '', ncm: entry.ncm || '' };
      // também indexa pelo campo referencia dentro do entry (para entries keyed by cod)
      if (entry.referencia) {
        const kr = normCat(entry.referencia);
        if (!refMeta[kr]) refMeta[kr] = { setor: entry.setor || '', ncm: entry.ncm || '' };
        else {
          if (!refMeta[kr].setor && entry.setor) refMeta[kr].setor = entry.setor;
          if (!refMeta[kr].ncm   && entry.ncm)   refMeta[kr].ncm   = entry.ncm;
        }
      }
    }

    const ordered = refItems.map((item, i) => {
      const r = results[i] || { supplierRef: item.ref, suggestedRef: null };
      if (r.suggestedRef) {
        const meta = refMeta[normCat(r.suggestedRef)] || {};
        r.catalogSetor = meta.setor || r.aiSetor || null;
        r.catalogNcm   = meta.ncm   || null;
        r.catalogCores = idx[r.suggestedRef] || idx[normCat(r.suggestedRef)] || [];
      } else if (r.aiSetor) {
        r.catalogSetor = r.aiSetor;
      }
      return r;
    });

    res.json({ matches: ordered });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Força rebuild do índice ref→cores
app.post('/api/catalog/rebuild-refcolor', requireAdmin, async (req, res) => {
  _refColorIndex = null; _refColorIdxAt = 0; _refColorIdxPromise = null;
  _buildRefColorIndex().catch(e => console.warn('[RefColor rebuild]', e.message));
  res.json({ ok: true, message: 'Rebuild iniciado em background' });
});

app.post('/api/cadastro-produto/ai-suggest', requireAdmin, (req, res, next) => {
  _cadPdfUpload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: `Upload error: ${err.message}` });
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Nenhum arquivo enviado' });
    const { default: Anthropic } = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

    const ext = (req.file.originalname.split('.').pop() || '').toLowerCase();
    let rawContent = '';

    if (ext === 'pdf') {
      const pdfParse = require('pdf-parse');
      const data = await pdfParse(req.file.buffer);
      rawContent = data.text;
    } else {
      const XLSX = require('xlsx');
      const wb = XLSX.read(req.file.buffer, { type: 'buffer' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
      rawContent = rows.slice(0, 200).map(r => r.join('\t')).join('\n');
    }

    if (rawContent.length > 24000) rawContent = rawContent.slice(0, 24000) + '\n[... truncado ...]';

    const systemPrompt = `Você é um assistente especializado em cadastro de produtos para o sistema Microvix de uma loja de surf/streetwear.
Analise o arquivo do fornecedor e extraia TODOS os produtos/SKUs.

REGRAS DE SETOR (aplicar sempre):
- Camiseta, T-Shirt, Tshirt, Camiseta Regular, Camiseta Oversized → "TS Basica"
- Regata → "Regata"
- Calçados, Tênis, Tenis, Sandália, Bota, Sneaker → "Calçados"
- Boné, Bone, Cap → "Acessórios"
- Short, Shorts → "Shorts"
- Calça, Jeans, Denim → "Calças"
- Moletom, Agasalho → "Moletom"
- Cinto → "Acessórios"
- Outros → "Moda"

REGRAS POR FORNECEDOR:

VANS (Excel - colunas: Categoria, Descrição do modelo, Codigo Global/Sku, CodProduto, PDV, CUSTO, Grade):
- Referência: campo CodProduto
- O campo "Codigo Global/Sku" contém ref+cor+sufixo concatenados: ex "VN00066XY28CASA" → ref=VN00066X, cor=Y28, CASA=descartar (sempre 4 letras maiúsculas no fim)
- Nome: Descrição do modelo
- Tamanho: Grade — "AA03" vira "U"; "1/39;2/40;2/41;1/42" = gerar 1 SKU por tamanho (separados por ;, formato qtd/tam)
- Custo: coluna CUSTO (número direto, ex: 90.9)
- Preço venda: coluna PDV

OAKLEY (Excel - colunas: MATERIAL, PRODUTO, COR, TAM BR, DESC COR, PDV, CUSTO NF, CATEGORIA, NCM, EAN):
- Referência: MATERIAL
- Nome: PRODUTO
- Cor código: COR; Cor nome: DESC COR
- Tamanho: TAM BR (número BR)
- Custo: CUSTO NF (já com impostos)
- Preço venda: PDV (remover "R$" se necessário)
- Setor: CATEGORIA
- NCM: NCM; EAN: EAN

NEW ERA (Excel - colunas: Produto, Cor, Nome Cor, Descrição, Tamanho, custo, Preço de Varejo, Classif. Fiscal (NCM), Código de Barra):
- Referência: Produto
- Nome: Descrição
- Cor código: Cor; Cor nome: Nome Cor
- Tamanho: Tamanho (U, 7 1/4, 7 3/8...)
- Custo: custo (arredondar para 2 casas — pode vir como float sujo tipo 107.66000000000001)
- Preço venda: Preço de Varejo
- NCM: Classif. Fiscal (NCM); EAN: Código de Barra

MCD / OUTSIDE CO (PDF - Proposta de Venda da Outside Co):
- Produto: linha com formato "CÓDIGO - NOME" (ex: "12722844X - CAMISETA OVERSIZED MCD DOURADO")
- Cor: linha seguinte "Cor: BBB - BRANCO" (código - nome)
- Grade: colunas G1/G2/G3 (oversized), P/M/G/GG (regular), 38/40/42... (calças) — gerar 1 SKU por tamanho
- Custo: coluna Unitário *** APLICAR DESCONTO 13%: custo_real = unitario × 0.87 ***
- Preço venda: não disponível — retornar null

CONVERSE (PDF - Pedido de Venda Converse/Cooper Shoes):
- Linha de produto: "CÓDIGO NOME_COM_COR" (ex: "CT00010002 CHUCK TAYLOR ALL STAR PRETO/CRU/PRETO")
- A cor está embutida no nome (última parte após o modelo base)
- Grade de tamanhos: linha "33|34|35|36|37|38" com quantidades na linha seguinte — gerar 1 SKU por tamanho
- Custo: campo GRADE PREÇO ou PREÇO (ex: R$ 126,80)
- Preço venda: campo PREÇO SUGERIDO
- Setor: Calçados

FORMATO DE SAÍDA — retorne APENAS JSON válido, sem texto extra:
{
  "fornecedor": "nome do fornecedor detectado",
  "produtos": [
    {
      "referencia": "código",
      "nome": "descrição sem cor",
      "cor": "nome da cor em PT (ex: PRETO, MARINHO)",
      "cod_cor": "código se houver (ex: 01K)",
      "tamanho": "tamanho (ex: 38, M, U, 7 1/4)",
      "setor": "setor normalizado",
      "custo": 0.00,
      "preco_venda": 0.00,
      "ncm": "NCM ou null",
      "ean": "EAN ou null"
    }
  ]
}`;

    // Envia apenas cabeçalhos + 5 amostras para a IA mapear colunas (rápido)
    const headers = rawContent.split('\n')[0].split('\t');
    const sampleRows = rawContent.split('\n').slice(1, 6);
    const tablePreview = [headers.join(' | '), ...sampleRows.map(r => r.split('\t').join(' | '))].join('\n');

    const mapPrompt = `Você recebe os cabeçalhos e amostras de uma planilha de pedido de fornecedor.
Mapeie cada coluna para o campo Microvix correto.

Cabeçalhos: ${JSON.stringify(headers)}

Amostra:
${tablePreview}

Campos Microvix:
- "referencia": código de referência/SKU do produto
- "nome": nome ou descrição do produto
- "cod_barra": código de barras EAN
- "desc_marca": marca
- "desc_setor": setor/departamento/categoria
- "desc_cor": cor (nome)
- "cod_cor": código da cor
- "desc_tamanho": tamanho/grade
- "preco_custo": preço de custo
- "preco_venda": preço de venda

Responda SOMENTE com JSON, sem texto extra. Use null se não houver coluna correspondente:
{"referencia":"nome_exato_coluna","nome":"nome_exato_coluna","cod_barra":null,...}`;

    const response = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 512,
      messages: [{ role: 'user', content: mapPrompt }],
    });

    let txt = response.content[0]?.text || '';
    const m = txt.match(/\{[\s\S]*\}/);
    if (m) txt = m[0];

    let rawMap;
    try { rawMap = JSON.parse(txt.trim()); }
    catch (e) { return res.status(500).json({ error: `IA retornou JSON inválido: ${e.message}` }); }

    // Filtra apenas colunas que existem de fato na planilha
    const mapping = {};
    for (const [key, col] of Object.entries(rawMap)) {
      if (col && headers.includes(col)) mapping[key] = col;
    }

    res.json({ mapping, headers, totalRows: rawContent.split('\n').length - 1 });
  } catch (e) {
    console.error('[AI Suggest]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/cadastro-produto/export', requireAdmin, async (req, res) => {
  try {
    const { rows } = req.body;
    if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ error: 'Nenhum produto para exportar' });
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Produtos');

    // Colunas na ordem exata do template de importação do Microvix
    const COLS = [
      { header: 'Código',                                   key: 'codigo',         width: 12 },
      { header: 'Descrição',                                key: 'descricao',      width: 50 },
      { header: 'Referência',                               key: 'referencia',     width: 22 },
      { header: 'Cód. Auxiliar',                            key: 'cod_auxiliar',   width: 18 },
      { header: 'Fornecedor',                               key: 'fornecedor',     width: 22 },
      { header: 'Fornecedor exclusivo',                     key: 'forn_excl',      width: 20 },
      { header: 'Comprador',                                key: 'comprador',      width: 16 },
      { header: 'Empresa',                                  key: 'empresa',        width: 16 },
      { header: 'Contabiliza saldo em estoque',             key: 'contabiliza',    width: 28 },
      { header: 'Indisponível para venda',                  key: 'indisponivel',   width: 24 },
      { header: 'Setor',                                    key: 'setor',          width: 22 },
      { header: 'Linha',                                    key: 'linha',          width: 14 },
      { header: 'Marca',                                    key: 'marca',          width: 18 },
      { header: 'Coleção',                                  key: 'colecao',        width: 14 },
      { header: 'Espessura',                                key: 'espessura',      width: 12 },
      { header: 'Classificação',                            key: 'classificacao',  width: 16 },
      { header: 'Tamanho',                                  key: 'tamanho',        width: 14 },
      { header: 'Cores',                                    key: 'cores',          width: 18 },
      { header: 'Unidade de venda',                         key: 'unidade',        width: 16 },
      { header: 'Múltiplo de venda',                        key: 'multiplo',       width: 16 },
      { header: 'Moeda',                                    key: 'moeda',          width: 10 },
      { header: 'Custo com ICMS (R$)',                      key: 'custo_icms',     width: 18 },
      { header: 'Desconto (%)',                             key: 'desconto',       width: 14 },
      { header: 'Acréscimo (%)',                            key: 'acrescimo',      width: 14 },
      { header: 'IPI (%)',                                  key: 'ipi',            width: 10 },
      { header: 'Frete (R$)',                               key: 'frete',          width: 12 },
      { header: 'Despesas acessórias (R$)',                 key: 'desp_acess',     width: 22 },
      { header: 'Substituição tributária (R$)',             key: 'subst_trib',     width: 24 },
      { header: 'Diferencial ICMS (R$)',                    key: 'dif_icms',       width: 20 },
      { header: 'Mark-up (%)',                              key: 'markup',         width: 12 },
      { header: 'Preço de venda R$',                        key: 'preco_venda',    width: 16 },
      { header: 'Permite desconto',                         key: 'perm_desc',      width: 16 },
      { header: 'Comissão %',                               key: 'comissao',       width: 12 },
      { header: 'Configuração tributária',                  key: 'conf_trib',      width: 22 },
      { header: 'NCM',                                      key: 'ncm',            width: 14 },
      { header: 'CEST',                                     key: 'cest',           width: 10 },
      { header: 'Produto supérfluo',                        key: 'superfluo',      width: 18 },
      { header: 'Tipo de item',                             key: 'tipo_item',      width: 26 },
      { header: 'Origem da mercadoria',                     key: 'origem',         width: 20 },
      { header: 'Regime de Incidência PIS e COFINS',        key: 'pis_cofins',     width: 32 },
      { header: 'Produto é brinde',                         key: 'brinde',         width: 16 },
      { header: 'Produto de catálogo',                      key: 'catalogo',       width: 18 },
      { header: 'Descrição de catálogo',                    key: 'desc_catalogo',  width: 22 },
      { header: 'Disponível na loja virtual',               key: 'loja_virtual',   width: 24 },
      { header: 'Exige controle',                           key: 'exige_ctrl',     width: 16 },
      { header: 'Tipo de controle',                         key: 'tipo_ctrl',      width: 22 },
      { header: 'Tamanho controle',                         key: 'tam_ctrl',       width: 18 },
      { header: 'Peso bruto (kg)',                          key: 'peso_bruto',     width: 14 },
      { header: 'Peso líquido (kg)',                        key: 'peso_liq',       width: 14 },
      { header: 'Descrição complementar?',                  key: 'desc_compl',     width: 22 },
      { header: 'Altura (frete)',                           key: 'alt_frete',      width: 14 },
      { header: 'Largura (frete)',                          key: 'larg_frete',     width: 14 },
      { header: 'Comprimento (frete)',                      key: 'comp_frete',     width: 18 },
      { header: 'Altura',                                   key: 'altura',         width: 10 },
      { header: 'Largura',                                  key: 'largura',        width: 10 },
      { header: 'Comprimento',                              key: 'comprimento',    width: 14 },
      { header: 'Importado por balança',                    key: 'balanca_imp',    width: 20 },
      { header: 'Produto vendido por (balança)',            key: 'balanca_vnd',    width: 26 },
      { header: 'Quantidade mínima',                        key: 'qtd_min',        width: 16 },
      { header: 'Quantidade máxima',                        key: 'qtd_max',        width: 16 },
      { header: 'Quantidade compra',                        key: 'qtd_compra',     width: 16 },
      { header: 'Localização',                              key: 'localizacao',    width: 14 },
      { header: 'Observação',                               key: 'observacao',     width: 16 },
      { header: 'Código de barras',                         key: 'cod_barra',      width: 22 },
      { header: 'Características',                          key: 'caracterist',    width: 18 },
      { header: 'Status',                                   key: 'status',         width: 10 },
      { header: 'Descricao Completa (B2C)',                 key: 'b2c_desc',       width: 22 },
      { header: 'Descricao Garantia (B2C)',                 key: 'b2c_garantia',   width: 22 },
      { header: 'Tags (B2C)',                               key: 'b2c_tags',       width: 14 },
      { header: 'Flags (B2C)',                              key: 'b2c_flags',      width: 14 },
      { header: 'Palavras Chave (B2C)',                     key: 'b2c_kw',         width: 18 },
      { header: 'Canais (B2C)',                             key: 'b2c_canais',     width: 14 },
      { header: 'Url Vídeo (B2C)',                          key: 'b2c_video',      width: 16 },
      { header: 'Código Integracao OMS',                    key: 'oms',            width: 22 },
      { header: 'Produto Desativado',                       key: 'desativado',     width: 18 },
      { header: 'Bloqueia atualização de preço franqueadora', key: 'bloqueia_preco', width: 36 },
    ];

    ws.columns = COLS;
    ws.getRow(1).eachCell(cell => {
      cell.fill      = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1D4ED8' } };
      cell.font      = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
    });
    ws.getRow(1).height = 30;

    rows.forEach(r => {
      ws.addRow({
        codigo:        '',
        descricao:     r.nome        || '',
        referencia:    r.referencia  || '',
        cod_auxiliar:  '',
        fornecedor:    r.fornecedor  || '',
        forn_excl:     '',
        comprador:     '',
        empresa:       '',
        contabiliza:   'Não',
        indisponivel:  'Não',
        setor:         r.desc_setor  || '',
        linha:         r.linha       || '',
        marca:         '',
        colecao:       r.colecao     || '',
        espessura:     '',
        classificacao: '',
        tamanho:       r.desc_tamanho || '',
        cores:         r.desc_cor    || '',
        unidade:       'UN',
        multiplo:      '1',
        moeda:         '',
        custo_icms:    (() => { const s = String(r.preco_custo||'').trim(); const v = parseFloat(s.includes(',') ? s.replace(/\./g,'').replace(',','.') : s); return isNaN(v) || v === 0 ? '' : v.toFixed(2).replace('.',','); })(),
        desconto:      '',
        acrescimo:     '',
        ipi:           '',
        frete:         '',
        desp_acess:    '',
        subst_trib:    '',
        dif_icms:      '',
        markup:        r.markup      || '',
        preco_venda:   (() => { const s = String(r.preco_venda||'').trim(); const v = parseFloat(s.includes(',') ? s.replace(/\./g,'').replace(',','.') : s); return isNaN(v) || v === 0 ? '' : v.toFixed(2).replace('.',','); })(),
        perm_desc:     'Sim',
        comissao:      '',
        conf_trib:     '',
        ncm:           r.ncm         || '',
        cest:          '',
        superfluo:     'Não',
        tipo_item:     'Mercadoria para Revenda',
        origem:        '',
        pis_cofins:    '',
        brinde:        'Não',
        catalogo:      '',
        desc_catalogo: '',
        loja_virtual:  '',
        exige_ctrl:    '',
        tipo_ctrl:     '',
        tam_ctrl:      '',
        peso_bruto:    '',
        peso_liq:      '',
        desc_compl:    '',
        alt_frete:     '',
        larg_frete:    '',
        comp_frete:    '',
        altura:        '',
        largura:       '',
        comprimento:   '',
        balanca_imp:   '',
        balanca_vnd:   '',
        qtd_min:       '',
        qtd_max:       '',
        qtd_compra:    '',
        localizacao:   '',
        observacao:    '',
        cod_barra:     '',
        caracterist:   '',
        status:        0,
        b2c_desc:      '',
        b2c_garantia:  '',
        b2c_tags:      '',
        b2c_flags:     '',
        b2c_kw:        '',
        b2c_canais:    '',
        b2c_video:     '',
        oms:           '',
        desativado:    '',
        bloqueia_preco: '',
      });
    });

    const date = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename=cadastro_microvix_${date}.xlsx`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) {
    console.error('[CadastroProduto/export]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Diferencial de alíquota de ICMS (compras interestaduais) ──────────────
// Duas entradas: o "Relatório de Notas de Compra" do Microvix, que diz o que
// deu entrada no sistema, e os XMLs da tela ENTRADA NF-E, que trazem a base de
// cálculo por alíquota. Só o que consta no relatório vira imposto.
// Folgado de propósito: dá para subir o ano inteiro de uma vez e depois só
// trocar a competência, já que o corte é pela data de lançamento.
const _icmsUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 60 * 1024 * 1024, files: 40 },
});

app.get('/api/icms/empresas', requireEscritorioOrAdmin, (req, res) => {
  const { EMPRESAS, formatarCnpj } = require('./services/empresas');
  res.json(EMPRESAS.map(e => ({
    cnpj: e.cnpj,
    cnpjFormatado: formatarCnpj(e.cnpj),
    apelido: e.apelido,
    razaoSocial: e.razaoSocial,
    aba: e.aba,
    ativa: e.ativa,
  })));
});

app.post('/api/icms/apurar', requireEscritorioOrAdmin,
  _icmsUpload.fields([
    { name: 'relatorio', maxCount: 12 },
    { name: 'xmls', maxCount: 28 },
    { name: 'contabilidade', maxCount: 4 },
  ]),
  async (req, res) => {
    try {
      const { parseRelatorio } = require('./services/notasCompraReport');
      const { calcularPorEmpresa } = require('./services/difal');
      const { cnpjsDoGrupo } = require('./services/empresas');
      const { lerXmlsDoZip } = require('./services/zipReader');

      const relatorios = (req.files && req.files.relatorio) || [];
      const pacotes = (req.files && req.files.xmls) || [];
      if (!relatorios.length) return res.status(400).json({ error: 'Envie o Relatório de Notas de Compra' });
      if (!pacotes.length) return res.status(400).json({ error: 'Envie o zip com os XMLs' });

      const lancamentos = [];
      const periodos = [];
      for (const f of relatorios) {
        const r = parseRelatorio(f.buffer.toString('utf8'));
        lancamentos.push(...r.notas);
        if (r.periodo) periodos.push(r.periodo);
      }

      const notas = [];
      for (const f of pacotes) {
        if (/\.xml$/i.test(f.originalname)) notas.push({ xml: f.buffer.toString('utf8') });
        else notas.push(...lerXmlsDoZip(f.buffer));
      }

      // Notas de competências anteriores que tinham XML mas ainda não tinham
      // lançamento. O XML delas não pode mais ser baixado (a extração do
      // Microvix só vai a 30 dias), então elas voltam daqui já calculadas.
      const transitoSvc = require('./services/icmsTransito');
      const transito = await transitoSvc.buscar(mongoDb, { cnpjs: cnpjsDoGrupo() });
      // Notas já conferidas e marcadas como recusadas: não voltam para a fila
      // nem cobram conferência de novo, mesmo com o XML ainda no lote.
      const recusadas = await transitoSvc.chavesRecusadas(mongoDb);
      // Notas empurradas à mão para outra competência: chave → mês de destino.
      const adiadas = await transitoSvc.adiamentos(mongoDb);

      const resultado = calcularPorEmpresa(notas, {
        lancamentos,
        transito,
        recusadas,
        adiadas,
        cnpjsProprios: cnpjsDoGrupo(),
        competencia: req.body.competencia || null,
      });

      // Nota já apurada antes não pode entrar de novo — senão o imposto é pago
      // duas vezes. Vem desmarcada e sinalizada com a competência anterior.
      const { buscarApuradas } = require('./services/icmsHistorico');
      const chaves = resultado.empresas.flatMap(e => e.linhas.map(l => l.chave)).filter(Boolean);
      const apuradas = await buscarApuradas(mongoDb, chaves);

      const competencia = req.body.competencia || null;

      // Ajustes manuais entram antes da marcação de duplicidade, para que uma
      // nota incluída à mão também seja travada contra reapuração.
      if (competencia) {
        const ajustesSvc = require('./services/icmsAjustes');
        const { recalcularLinha, recalcularTotais } = require('./services/difal');
        const ajustes = await ajustesSvc.listar(mongoDb, { competencia });
        if (ajustes.length) {
          ajustesSvc.aplicar(resultado, ajustes, l => recalcularLinha(l));
          recalcularTotais(resultado);
        }
      }

      let duplicadas = 0;
      for (const emp of resultado.empresas) {
        for (const l of emp.linhas) {
          const anterior = l.chave && apuradas[l.chave];
          if (!anterior) { l.selecionada = l.incluida; continue; }

          // Reapurar o mesmo mês depois de finalizar não é duplicidade: é a
          // mesma apuração sendo revista. A nota continua marcada, para o
          // resultado poder ser conferido e exportado de novo.
          const mesmaCompetencia = !!competencia && anterior.competencia === competencia;
          l.jaApurada = {
            competencia: anterior.competencia,
            em: anterior.apuradaEm,
            mesmaCompetencia,
          };
          l.selecionada = mesmaCompetencia ? l.incluida : false;
          if (l.incluida && !mesmaCompetencia) duplicadas++;
        }
      }

      // Confronto com a planilha da contabilidade, se ela veio no upload.
      let conferencia = null;
      const arqContabilidade = (req.files && req.files.contabilidade) || [];
      if (arqContabilidade.length) {
        const { parseRecomposicao, conferir } = require('./services/recomposicaoContabilidade');
        const notasContabilidade = { competencias: [], notas: [] };
        for (const f of arqContabilidade) {
          const lido = parseRecomposicao(f.buffer);
          notasContabilidade.competencias.push(...lido.competencias);
          notasContabilidade.notas.push(...lido.notas);
        }
        conferencia = conferir(resultado, notasContabilidade, { competencia });
        conferencia.competenciasNoArquivo = [...new Set(notasContabilidade.competencias)];
      }

      // Guarda as notas que apareceram no XML mas ainda não têm entrada. É o
      // que permite baixar cada XML uma vez só, no mês da emissão: quando o
      // lançamento chegar na competência seguinte, a nota volta calculada.
      const { linhasEmTransito } = require('./services/difal');
      const emTransito = linhasEmTransito(resultado);
      let guardadas = 0;
      if (emTransito.length) {
        try {
          const r = await transitoSvc.guardar(mongoDb, {
            competencia,
            linhas: emTransito,
            usuario: req.session.user?.name || req.session.user?.login || null,
          });
          guardadas = r.guardadas;
        } catch (e) {
          // Não guardar o trânsito não invalida a apuração que está na tela.
          console.error('[icms/apurar] falha ao guardar trânsito:', e.message);
        }
      }

      // As pendências são montadas depois da marcação de duplicidade, para o
      // "já computada em" entrar junto.
      const { montarPendencias } = require('./services/difal');

      res.json({
        conferencia,
        transito: {
          guardadas,
          emTransito: emTransito.length,
          recuperadas: resultado.empresas
            .reduce((s, e) => s + e.linhas.filter(l => l.doTransito).length, 0),
        },
        competencia: req.body.competencia || null,
        periodos,
        duplicadas,
        pendencias: montarPendencias(resultado),
        lidos: { relatorios: relatorios.length, xmls: notas.length, lancamentos: lancamentos.length },
        ...resultado,
      });
    } catch (e) {
      console.error('[icms/apurar]', e.message);
      res.status(500).json({ error: e.message });
    }
  });

app.post('/api/icms/exportar', requireEscritorioOrAdmin, express.json({ limit: '20mb' }), async (req, res) => {
  try {
    const { gerarXlsx } = require('./services/difalExport');
    const { resultado, competencia } = req.body || {};
    if (!resultado || !resultado.empresas) return res.status(400).json({ error: 'Nada para exportar' });

    const buf = await gerarXlsx(resultado, { competencia });
    const nome = `ICMS-diferencial-${(competencia || '').replace('/', '-') || 'apuracao'}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${nome}"`);
    res.send(Buffer.from(buf));
  } catch (e) {
    console.error('[icms/exportar]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Refaz a planilha de uma competência já finalizada, a partir do que ficou
// gravado. É a conferência tardia: meses depois, sem os arquivos de origem.
// O que o histórico não guarda — itens com ST, notas que ficaram de fora, as
// marcações de conferir — não volta, e a planilha diz isso em vez de sair com
// as seções vazias como se não tivesse havido nenhuma.
app.get('/api/icms/exportar-historico', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { notasDaCompetencia } = require('./services/icmsHistorico');
    const { recalcularLinha, recalcularTotais } = require('./services/difal');
    const { gerarXlsx } = require('./services/difalExport');
    const { buscarEmpresa } = require('./services/empresas');

    const { cnpj, competencia } = req.query;
    const docs = await notasDaCompetencia(mongoDb, { cnpj, competencia });
    if (!docs.length) return res.status(404).json({ error: 'Nenhuma nota gravada nessa competência' });

    const cadastro = buscarEmpresa(cnpj);
    const empresa = cadastro ? cadastro.razaoSocial : cnpj;

    const linhas = docs.map(d => recalcularLinha({
      chave: d._id,
      doc: d.doc,
      nNF: d.nNF,
      serie: d.serie,
      dhEmi: d.dhEmi,
      dtLancamento: d.dtLancamento,
      natOp: d.natOp || '',
      fornecedor: d.fornecedor,
      ufOrigem: d.ufOrigem,
      cnpjEmpresa: d.cnpj,
      empresa,
      vlrTotal: d.vlrTotal || 0,
      base4: d.base4 || 0,
      base12: d.base12 || 0,
      incluida: true,
      motivo: '',
      itensST: [],
      itensFora: [],
      revisar: [],
      atencao: [],
    }));

    const resultado = recalcularTotais({
      empresas: [{ cnpj, empresa, linhas, itensST: [] }],
      totalGeral: 0,
    });

    const buf = await gerarXlsx(resultado, {
      competencia: `${competencia.slice(5)}/${competencia.slice(0, 4)}`,
      origem: 'historico',
    });
    const nome = `ICMS-diferencial-${competencia}-${cadastro ? cadastro.apelido : cnpj}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${nome.replace(/[^\w.-]/g, '_')}"`);
    res.send(Buffer.from(buf));
  } catch (e) {
    console.error('[icms/exportar-historico]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Finaliza a competência: grava as notas selecionadas no histórico. A partir
// daí elas ficam travadas contra reapuração em qualquer outro período.
app.post('/api/icms/finalizar', requireEscritorioOrAdmin, express.json({ limit: '20mb' }), async (req, res) => {
  try {
    const { finalizar } = require('./services/icmsHistorico');
    const { competencia, cnpj, empresa, linhas } = req.body || {};
    if (!competencia || !cnpj) return res.status(400).json({ error: 'Informe a competência e o CNPJ' });
    if (!Array.isArray(linhas) || !linhas.length) return res.status(400).json({ error: 'Nenhuma nota selecionada' });

    const semChave = linhas.filter(l => !l.chave);
    if (semChave.length) {
      return res.status(400).json({
        error: `${semChave.length} nota(s) sem chave de NF-e. Sem a chave não dá para travar contra duplicidade.`,
      });
    }

    const r = await finalizar(mongoDb, {
      competencia, cnpj, empresa, linhas,
      usuario: req.session.user?.name || req.session.user?.login || null,
    });

    // Nota que entrou numa apuração não está mais em trânsito.
    try {
      await require('./services/icmsTransito').consumir(mongoDb, linhas.map(l => l.chave));
    } catch (e) {
      console.error('[icms/finalizar] falha ao limpar trânsito:', e.message);
    }

    res.json(r);
  } catch (e) {
    console.error('[icms/finalizar]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Trânsito entre competências ───────────────────────────────────────────
// Nota recusada e devolvida ao fornecedor nunca vai ter lançamento. Marcar
// isso a tira da fila sem apagar o registro — apagar faria ela voltar na
// próxima vez que o mês da emissão fosse reapurado.
app.post('/api/icms/transito/recusar', requireEscritorioOrAdmin, express.json({ limit: '2mb' }), async (req, res) => {
  try {
    const { recusar } = require('./services/icmsTransito');
    const { chave, linha, motivo } = req.body || {};
    const r = await recusar(mongoDb, {
      chave,
      linha,
      motivo,
      usuario: req.session.user?.name || req.session.user?.login || null,
    });
    res.json(r);
  } catch (e) {
    console.error('[icms/transito/recusar]', e.message);
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/icms/transito/reativar', requireEscritorioOrAdmin, express.json(), async (req, res) => {
  try {
    const { reativar } = require('./services/icmsTransito');
    const r = await reativar(mongoDb, (req.body || {}).chave);
    res.json(r);
  } catch (e) {
    console.error('[icms/transito/reativar]', e.message);
    res.status(400).json({ error: e.message });
  }
});

// Empurra uma nota já lançada para a competência seguinte. Existe para quando a
// contabilidade lançou em outro mês e não vai corrigir — desmarcar a nota na
// tela não guardaria nada, e o imposto dela sumiria dos dois meses.
app.post('/api/icms/transito/adiar', requireEscritorioOrAdmin, express.json({ limit: '2mb' }), async (req, res) => {
  try {
    const { adiar } = require('./services/icmsTransito');
    const { chave, linha, competencia, motivo } = req.body || {};
    if (!linha || linha.incluida === false) {
      return res.status(400).json({ error: 'Só dá para adiar nota que está entrando na conta desta competência' });
    }
    const r = await adiar(mongoDb, {
      chave, linha, competencia, motivo,
      usuario: req.session.user?.name || req.session.user?.login || null,
    });
    res.json(r);
  } catch (e) {
    console.error('[icms/transito/adiar]', e.message);
    res.status(400).json({ error: e.message });
  }
});

app.post('/api/icms/transito/cancelar-adiamento', requireEscritorioOrAdmin, express.json(), async (req, res) => {
  try {
    const { cancelarAdiamento } = require('./services/icmsTransito');
    res.json(await cancelarAdiamento(mongoDb, (req.body || {}).chave));
  } catch (e) {
    console.error('[icms/transito/cancelar-adiamento]', e.message);
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/icms/transito', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { listar } = require('./services/icmsTransito');
    res.json(await listar(mongoDb, { cnpj: req.query.cnpj || null }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Ajustes manuais ───────────────────────────────────────────────────────
// Editar a base de uma nota, incluir nota sem XML, ou tirar nota da conta.
// Cada ajuste guarda o valor anterior e quem fez.
app.get('/api/icms/ajustes', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { listar } = require('./services/icmsAjustes');
    res.json(await listar(mongoDb, { cnpj: req.query.cnpj || null, competencia: req.query.competencia || null }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/icms/ajustes', requireEscritorioOrAdmin, express.json(), async (req, res) => {
  try {
    const { salvar } = require('./services/icmsAjustes');
    const r = await salvar(mongoDb, {
      ...req.body,
      por: req.session.user?.name || req.session.user?.login || null,
    });
    res.json(r);
  } catch (e) {
    console.error('[icms/ajustes]', e.message);
    res.status(400).json({ error: e.message });
  }
});

app.delete('/api/icms/ajustes/:id', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { remover } = require('./services/icmsAjustes');
    res.json(await remover(mongoDb, req.params.id));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Estorno: libera as notas de uma competência para reapuração.
app.post('/api/icms/estornar', requireEscritorioOrAdmin, express.json(), async (req, res) => {
  try {
    const { estornar } = require('./services/icmsHistorico');
    const { competencia, cnpj } = req.body || {};
    if (!competencia || !cnpj) return res.status(400).json({ error: 'Informe a competência e o CNPJ' });
    res.json(await estornar(mongoDb, { competencia, cnpj }));
  } catch (e) {
    console.error('[icms/estornar]', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Resumo consolidado por CNPJ num intervalo de datas livre, com participação
// por alíquota e alíquota efetiva sobre a base comprada.
app.get('/api/icms/resumo', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { resumo } = require('./services/icmsHistorico');
    const { buscarEmpresa, formatarCnpj } = require('./services/empresas');
    const r = await resumo(mongoDb, {
      de: req.query.de || null,
      ate: req.query.ate || null,
      cnpj: req.query.cnpj || null,
    });
    r.empresas = r.empresas.map(e => {
      const cad = buscarEmpresa(e.cnpj);
      return { ...e, apelido: cad ? cad.apelido : e.cnpj, cnpjFormatado: formatarCnpj(e.cnpj) };
    });
    res.json(r);
  } catch (e) {
    console.error('[icms/resumo]', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/icms/apuracoes', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { listarApuracoes } = require('./services/icmsHistorico');
    res.json(await listarApuracoes(mongoDb, { cnpj: req.query.cnpj || null }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Global error handler (captura erros de multer e outros middlewares) ────
app.use((err, req, res, next) => {
  const msg = err?.message || String(err) || 'Erro interno';
  console.error('[Express Error]', req.method, req.path, err?.code || '', msg);
  if (res.headersSent) return next(err);
  res.status(err?.status || err?.statusCode || 500).json({ error: msg });
});

// ── Lista da Vez (Indeva) ─────────────────────────────────────────────────
const INDEVA_STORES = ['delrey','minas','contagem','estacao','tommy'];

function todayBRT() {
  return new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })
    .split('/').reverse().join('-');
}

// O dia da loja (fila, atendimentos…) mora em db.indeva[board]. Cada clique grava
// só esses campos ($set no Mongo) — regravar o documento principal inteiro (vários MB)
// a cada clique era o que deixava a Lista da Vez lenta e travando.
const INDEVA_CAMPOS_DIA = ['fila', 'atendendo', 'atendimentos', 'multiAtend', 'eventos', 'date'];

function indevaCaminhosDia(board) {
  return new Set(INDEVA_CAMPOS_DIA.map(c => `indeva.${board}.${c}`));
}

// caminhos (opcional): recebe o que mudou ao criar a loja ou virar o dia
function getIndevaStore(db, board, caminhos) {
  if (!db.indeva) db.indeva = {};
  const today = todayBRT();
  const marcar = c => caminhos && caminhos.add(c);
  if (!db.indeva[board]) {
    db.indeva[board] = { fila: [], atendendo: [], atendimentos: [], multiAtend: {}, date: today, historico: {} };
    marcar(`indeva.${board}`);
  } else if (db.indeva[board].date !== today) {
    const s = db.indeva[board];
    if (!s.historico) { s.historico = {}; marcar(`indeva.${board}.historico`); }
    if (s.atendimentos?.length > 0 && s.date) {
      s.historico[s.date] = { date: s.date, atendimentos: s.atendimentos, ...(s.eventos?.length ? { eventos: s.eventos } : {}) };
      marcar(`indeva.${board}.historico.${s.date}`);
    }
    s.fila = [];
    s.atendendo = [];
    s.atendimentos = [];
    s.multiAtend = {};
    s.eventos = [];
    s.date = today;
    for (const c of INDEVA_CAMPOS_DIA) marcar(`indeva.${board}.${c}`);
  }
  const s = db.indeva[board];
  if (!Array.isArray(s.atendendo)) { s.atendendo = s.atendendo != null ? [s.atendendo] : []; marcar(`indeva.${board}.atendendo`); }
  if (!s.historico) { s.historico = {}; marcar(`indeva.${board}.historico`); }
  if (!s.multiAtend) { s.multiAtend = {}; marcar(`indeva.${board}.multiAtend`); }
  if (!s.eventos) { s.eventos = []; marcar(`indeva.${board}.eventos`); }
  return s;
}

// A tela só precisa do dia; o histórico (que cresce todo dia) vai em rota própria
// Hora em que o vendedor entrou/saiu da fila ou começou a atender: mostra quem
// estava na loja em cada horário (a escala de folgas só diz o dia)
function indevaEvento(store, empId, tipo) {
  const h = new Date().toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  store.eventos.push({ h, empId, tipo });
}

// Vendas do Microvix (NFs de venda, sem descontar devolução) da loja num dia,
// por vendedor e por hora. Dado antigo sem "vendas" usa o líquido de atendimentos.
function indevaMxDia(db, board, date) {
  const mk = date.slice(0, 7);
  const porEmp = {}, horas = {};
  let total = 0;
  for (const e of (db.employees || [])) {
    if (e.board !== board) continue;
    const en = db.vsales?.[`${mk}-${board}-${e.id}`]?.entries?.[date];
    if (!en) continue;
    const n = en.vendas ?? en.atendimentos ?? 0;
    porEmp[e.id] = n;
    total += n;
    for (const [h, q] of Object.entries(en.horas || {})) horas[h] = (horas[h] || 0) + q;
  }
  return { porEmp, horas, total };
}

function indevaResposta(store) {
  const { historico, eventos, ...dia } = store;
  return dia;
}

function indevaAcesso(req, res) {
  const { board } = req.params;
  if (!INDEVA_STORES.includes(board)) { res.status(400).json({ error: 'Loja inválida' }); return null; }
  const user = req.session.user;
  if (user.board && user.board !== 'escritorio' && user.board !== board) {
    res.status(403).json({ error: 'Sem acesso' }); return null;
  }
  return board;
}

// Altera o dia da loja e grava só os campos do dia (+ extras, ex. nextId)
async function indevaAlterar(req, res, alterar, extras = []) {
  try {
    const board = indevaAcesso(req, res);
    if (!board) return;
    const db = await readDB();
    const virada = new Set();
    const store = getIndevaStore(db, board, virada);
    const erro = alterar(store, db);
    if (erro) {
      if (virada.size) await writeDB(db, { caminhos: virada });   // não perde a virada do dia
      return res.status(erro.status || 400).json({ error: erro.error });
    }
    const caminhos = new Set([...virada, ...indevaCaminhosDia(board), ...extras]);
    await writeDB(db, { caminhos });
    res.json(indevaResposta(store));
  } catch (e) { res.status(500).json({ error: e.message }); }
}

app.get('/api/indeva/:board', requireAuth, async (req, res) => {
  try {
    const board = indevaAcesso(req, res);
    if (!board) return;
    const db = await readDB();
    const caminhos = new Set();
    const store = getIndevaStore(db, board, caminhos);
    if (caminhos.size) await writeDB(db, { caminhos });   // só grava se virou o dia
    res.json(indevaResposta(store));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Tudo o que a tela da Lista da Vez precisa numa chamada só (antes eram ~40:
// funcionários com foto + uma por vendedor). Fotos vêm depois, em segundo plano.
app.get('/api/indeva-boot/:year/:month', requireAuth, async (req, res) => {
  try {
    const year = parseInt(req.params.year), month = parseInt(req.params.month);
    const mk = monthKey(year, month);
    const db = await readDB();
    const { board } = req.session.user;
    const isAdminOrEscritorio = !board || board === 'escritorio';
    const employees = (db.employees || [])
      .filter(e => isAdminOrEscritorio || e.board === board)
      .map(e => { const { foto, ...rest } = e; return rest; });
    const vsalesAll = db.vsales || {};
    const vsales = {};
    for (const e of employees) {
      if (!INDEVA_STORES.includes(e.board)) continue;
      vsales[e.id] = vsalesAll[`${mk}-${e.board}-${e.id}`] || { meta: { mensal: 0 }, entries: {} };
    }
    const camps = db.campaigns || [];
    res.json({
      employees,
      vsales,
      weeklyMetas: (db.weeklyMetas || {})[mk] || {},
      weights:     (db.globalWeights || {})[mk] || {},
      campaigns:   board ? camps.filter(c => c.scope === 'rede' || (c.stores || []).includes(board)) : camps,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/indeva/:board/entrar', requireAuth, (req, res) => indevaAlterar(req, res, store => {
  const id = parseInt(req.body.empId);
  if (!store.fila.includes(id)) { store.fila.push(id); indevaEvento(store, id, 'entrou'); }
}));

app.post('/api/indeva/:board/sair', requireAuth, (req, res) => indevaAlterar(req, res, store => {
  const rid = parseInt(req.body.empId);
  indevaEvento(store, rid, 'saiu');
  store.fila = store.fila.filter(x => x !== rid);
  store.atendendo = store.atendendo.filter(x => x !== rid);
}));

app.get('/api/indeva/:board/historico', requireAuth, async (req, res) => {
  try {
    const board = indevaAcesso(req, res);
    if (!board) return;
    const db = await readDB();
    const caminhos = new Set();
    const store = getIndevaStore(db, board, caminhos);
    if (caminhos.size) await writeDB(db, { caminhos });
    // Período escolhido na tela (?de=&ate=, AAAA-MM-DD); sem ele, os últimos 60
    // dias com movimento. Cada dia leva as vendas do Microvix por vendedor (o
    // front só tem o mês atual). Teto de 400 dias para a resposta não explodir.
    const iso = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) ? String(s) : null;
    const de = iso(req.query.de), ate = iso(req.query.ate);
    let datas = Object.keys(store.historico || {}).sort();
    datas = de || ate
      ? datas.filter(d => (!de || d >= de) && (!ate || d <= ate)).slice(-400)
      : datas.slice(-60);
    res.json(Object.fromEntries(datas.map(d => {
      const { eventos, ...dia } = store.historico[d];
      return [d, { ...dia, date: d, mx: indevaMxDia(db, board, d).porEmp }];
    })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Análise de conversão por horário e escala: dia a dia, por hora, com
// atendimentos/vendas da lista, vendas do Microvix, vendedores na loja e escalados
app.get('/api/indeva/:board/horarios', requireAuth, async (req, res) => {
  try {
    const board = indevaAcesso(req, res);
    if (!board) return;
    const dias = Math.min(Math.max(parseInt(req.query.dias) || 30, 7), 90);
    const db = await readDB();
    const store = getIndevaStore(db, board);
    const hoje = todayBRT();
    const ini = new Date(hoje + 'T12:00:00Z'); ini.setUTCDate(ini.getUTCDate() - (dias - 1));
    const corte = ini.toISOString().slice(0, 10);

    const fontes = { ...(store.historico || {}) };
    fontes[store.date] = { atendimentos: store.atendimentos, eventos: store.eventos };
    const vendedores = (db.employees || []).filter(e => passouPelaLoja(e, board) && e.isVendedor !== false);
    const folgas = new Set((db.folgas || []).map(f => `${f.employeeId}|${f.date}`));

    const out = [];
    for (let d = new Date(corte + 'T12:00:00Z'); d.toISOString().slice(0, 10) <= hoje; d.setUTCDate(d.getUTCDate() + 1)) {
      const date = d.toISOString().slice(0, 10);
      const dia  = fontes[date] || {};
      const ats  = dia.atendimentos || [];
      const evs  = dia.eventos || [];
      const mx   = indevaMxDia(db, board, date);
      const horas = {};
      const H = h => (horas[h] ||= { at: 0, vl: 0, mx: 0, pres: 0 });
      // Hora do atendimento = momento em que foi registrado (fim do atendimento)
      for (const a of ats) {
        const h = String(a.hora || '').slice(0, 2);
        if (!/^\d\d$/.test(h)) continue;
        H(h).at++;
        if (a.vendeu) H(h).vl++;
      }
      for (const [h, n] of Object.entries(mx.horas)) H(h).mx += n;
      // Vendedor "na loja" numa hora: entre a primeira e a última atividade dele na lista
      const ativ = {};
      for (const x of [...ats.map(a => ({ empId: a.empId, h: a.hora })), ...evs]) {
        const hh = parseInt(String(x.h || '').slice(0, 2));
        if (Number.isNaN(hh)) continue;
        const r = (ativ[x.empId] ||= { min: hh, max: hh });
        r.min = Math.min(r.min, hh); r.max = Math.max(r.max, hh);
      }
      for (const r of Object.values(ativ))
        for (let h = r.min; h <= r.max; h++) H(String(h).padStart(2, '0')).pres++;
      // Escalados = vendedores com vínculo ativo no dia e sem folga lançada
      const escalados = vendedores.filter(e =>
        naLojaNoDia(e, board, date) &&
        !(e.inativo && !e.desligamento) && !folgas.has(`${e.id}|${date}`)
      ).length;
      out.push({
        date, dow: new Date(date + 'T12:00:00Z').getUTCDay(), escalados,
        at: ats.length, vl: ats.filter(a => a.vendeu).length, mx: mx.total,
        mxComHora: Object.keys(mx.horas).length > 0, comEventos: evs.length > 0, horas,
      });
    }
    res.json({ board, dias: out });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/indeva/:board/atender', requireAuth, (req, res) => indevaAlterar(req, res, store => {
  const id = parseInt(req.body.empId);
  if (!store.atendendo.includes(id)) { store.atendendo.push(id); indevaEvento(store, id, 'atendendo'); }
  store.fila = store.fila.filter(x => x !== id);
}));

app.post('/api/indeva/:board/mais-um', requireAuth, (req, res) => indevaAlterar(req, res, store => {
  const id = parseInt(req.body.empId);
  if (!store.atendendo.includes(id)) return { error: 'Vendedor não está em atendimento' };
  store.multiAtend[id] = (store.multiAtend[id] || 1) + 1;
}));

app.post('/api/indeva/:board/atendimento', requireAuth, (req, res) => indevaAlterar(req, res, (store, db) => {
  const { empId, vendeu, motivo } = req.body;
  const id = parseInt(empId);
  const emp = (db.employees || []).find(e => e.id === id);
  const hora = new Date().toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' });
  store.atendimentos.push({
    id: nextId(db),
    empId: id,
    nome: emp?.apelido || emp?.name || '—',
    hora,
    vendeu: !!vendeu,
    motivo: vendeu ? null : (motivo || null)
  });
  const multiCur = store.multiAtend[id] || 1;
  if (multiCur > 1) {
    store.multiAtend[id] = multiCur - 1;
  } else {
    delete store.multiAtend[id];
    store.atendendo = store.atendendo.filter(x => x !== id);
    store.fila = store.fila.filter(x => x !== id);
    store.fila.push(id);
  }
}, ['nextId']));

app.get('/api/indeva-stats/:year/:month', requireAuth, async (req, res) => {
  try {
    const { year, month } = req.params;
    const prefix = `${year}-${String(month).padStart(2,'0')}-`;
    const db = await readDB();
    const result = {};
    const today = todayBRT();

    for (const board of INDEVA_STORES) {
      const store = db.indeva?.[board];
      if (!store) continue;
      const daily = {};

      // Historical days in this month
      for (const [date, dayData] of Object.entries(store.historico || {})) {
        if (!date.startsWith(prefix)) continue;
        if (!daily[date]) daily[date] = {};
        for (const a of (dayData.atendimentos || [])) {
          const key = String(a.empId);
          if (!daily[date][key]) daily[date][key] = { total: 0, conv: 0 };
          daily[date][key].total++;
          if (a.vendeu) daily[date][key].conv++;
        }
      }

      // Today (if in this month)
      if (store.date?.startsWith(prefix)) {
        if (!daily[store.date]) daily[store.date] = {};
        for (const a of (store.atendimentos || [])) {
          const key = String(a.empId);
          if (!daily[store.date][key]) daily[store.date][key] = { total: 0, conv: 0 };
          daily[store.date][key].total++;
          if (a.vendeu) daily[store.date][key].conv++;
        }
      }

      // Aggregate monthly
      const monthly = {};
      for (const dayStats of Object.values(daily)) {
        for (const [key, s] of Object.entries(dayStats)) {
          if (!monthly[key]) monthly[key] = { total: 0, conv: 0 };
          monthly[key].total += s.total;
          monthly[key].conv  += s.conv;
        }
      }

      result[board] = { daily, monthly };
    }
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/indeva/:board/atendimento/:id', requireAuth, (req, res) => indevaAlterar(req, res, store => {
  const atId = parseInt(req.params.id);
  const before = store.atendimentos.length;
  store.atendimentos = store.atendimentos.filter(a => a.id !== atId);
  if (store.atendimentos.length === before) return { status: 404, error: 'Atendimento não encontrado' };
}));

app.get('/indeva', (req, res) => res.sendFile(path.join(__dirname, 'public/indeva.html')));

// ── Contas a Pagar — LinxFaturas ──────────────────────────────────────────

// Busca todas as faturas de uma loja via LinxFaturas com paginação por timestamp
// Busca faturas do LinxFaturas normalizando página a página para não acumular linhas brutas.
// onRow(rawRow) é chamado por cada linha — permite filtrar antes de acumular.
async function _fetchFaturas(cnpj, chave, dtIni, dtFin, onRow) {
  const { buildRequest, postRequest, parseCsv } = require('./services/microvix');
  const useCallback = typeof onRow === 'function';
  const all = useCallback ? null : [];
  let ts = 0;
  // A Del Rey passa de 100 mil linhas desde 2020 (recebimentos de cartão contam junto):
  // com o teto antigo de 20 páginas as faturas depois de abr/2025 nunca chegavam.
  const MAX_PAGINAS = 200;
  for (let page = 0; page < MAX_PAGINAS; page++) {
    if (page === MAX_PAGINAS - 1) throw new Error(`LinxFaturas passou de ${MAX_PAGINAS} páginas — leitura incompleta`);
    const params = [
      { id: 'data_inicial', valor: dtIni },
      { id: 'data_fim',     valor: dtFin },
      { id: 'timestamp',    valor: String(ts) },
    ];
    const body = buildRequest('LinxFaturas', cnpj, params, chave);
    const raw  = await postRequest(body, 60_000);
    if (raw.includes('<ResponseSuccess>False</ResponseSuccess>')) {
      const msg = (raw.match(/<Message>([^<]+)<\/Message>/) || [])[1] || 'Erro Microvix';
      throw new Error(msg);
    }
    if (raw.trim().startsWith('<')) throw new Error('Resposta XML inesperada: ' + raw.slice(0, 200));
    const rows = parseCsv(raw);
    if (!rows.length) break;
    let maxTs = 0;
    for (const r of rows) {
      const rts = parseInt(r.timestamp) || 0;
      if (rts > maxTs) maxTs = rts;
      if (useCallback) onRow(r);
      else all.push(r);
    }
    if (rows.length < 5000) break;
    if (maxTs <= ts) break;
    ts = maxTs;
    // rows sai de escopo aqui — GC pode coletar as linhas brutas desta página
  }
  return all; // null quando useCallback=true
}

// Normaliza linha do LinxFaturas para formato interno
function _normalizeFatura(r, loja, board, hoje) {
  const get = k => String(r[k] ?? '').trim();

  // O LinxFaturas marca com "S"/"N" (não "1"): fatura excluída ou cancelada no
  // Microvix entrava como conta a pagar (cópias de folha, aluguel, condomínio…)
  const sim = v => v === 'S' || v === '1';
  if (sim(get('excluido')) || sim(get('cancelado'))) return null;

  const receber_pagar = get('receber_pagar').toUpperCase();
  const isPagar       = receber_pagar === 'P';

  const vencimento = _parseMxDate(get('data_vencimento'));
  const emissao    = _parseMxDate(get('data_emissao'));
  const baixa      = _parseMxDate(get('data_baixa'));

  const parseBRL = s => parseFloat(String(s).replace(/\./g, '').replace(',', '.')) || 0;
  const valorFatura    = parseBRL(get('valor_fatura'));
  const valorPago      = parseBRL(get('valor_pago'));
  const valorDesconto  = parseBRL(get('valor_desconto'));
  const valorJuros     = parseBRL(get('valor_juros'));
  const valorAbatimento= parseBRL(get('valor_abatimento'));
  const valorMulta     = parseBRL(get('valor_multa'));
  const valorLiquido   = Math.max(0, valorFatura - valorDesconto - valorAbatimento + valorJuros + valorMulta);

  let status = 'aberto';
  if (baixa) status = 'pago';
  else if (valorPago > 0 && valorPago >= valorFatura) status = 'pago';
  else if (vencimento && vencimento < hoje) status = 'vencido';

  const ordemParcela = get('ordem_parcela');
  const qtdeParcelas = get('qtde_parcelas');
  const parcela      = ordemParcela && qtdeParcelas ? `${ordemParcela}/${qtdeParcelas}` : (ordemParcela || '');

  return {
    board, loja,
    fornecedor:    get('nome_cliente'),
    codigo_fatura: get('codigo_fatura'),
    documento:     get('documento'),
    serie:         get('serie'),
    nosso_numero:  get('nsu_host') || get('banco_autorizacao_garantidora') || get('NSU'),
    parcela,
    historico:     get('observacao'),
    emissao,
    vencimento,
    baixa,
    valor:         valorFatura,
    valorLiquido,
    valorPago,
    valorDesconto,
    valorJuros,
    valorAbatimento,
    valorMulta,
    status,
    isPagar,
    forma_pgto:    get('forma_pgto'),
    // previsao = conta lançada como previsão (não é fatura de verdade); o relatório
    // "Faturas a Pagar por Período" do Microvix não soma essas
    previsao:      get('previsao'),
    empresa:       get('empresa'),
    data_lanc:     get('data_lanc'),
    centrocusto:   get('centrocusto'),
  };
}

function _parseMxDate(s) {
  if (!s) return '';
  const str = String(s).trim();
  // DD/MM/YYYY (com ou sem horário: "28/05/2026 00:00:00")
  let m = str.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  // YYYY-MM-DD (com ou sem horário ISO)
  m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return '';
}

// ── GET /api/contas-pagar — serve dados do cache ──────────────────────────
app.get('/api/contas-pagar', requireAdmin, async (req, res) => {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const dtIni = req.query.de  || today;
    const dtFin = req.query.ate || today;
    const cp    = await readContasPagar(dtIni, dtFin);
    const items = (cp.rows || []).sort((a, b) => (a.vencimento || '').localeCompare(b.vencimento || ''));
    // Setor de cada fornecedor: o mesmo do Fechamento de Caixa da DRE (mapa padrão +
    // Mapa de fornecedores dos Cadastros + funcionário vira Salário).
    const dreCaixa = require('./services/dreCaixa');
    const [cfg, db] = await Promise.all([mongoDb ? mongoDb.collection('dreConfig').findOne({ _id: 'main' }) : null, readDB()]);
    const escolhidos = require('./services/dreCadastros').escolhidosDe(cfg);
    const funcionarios = dreCaixa.nomesFuncionarios(db.employees);
    for (const f of items) f.setor = dreCaixa.linhaCaixa(f.fornecedor, escolhidos, funcionarios);
    res.json({ items, errors: [], dtIni, dtFin, syncedAt: cp.syncedAt || null, setores: dreCaixa.LINHAS });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/contas-pagar/raw — diagnóstico LinxFaturas (mostra campos retornados)
app.get('/api/contas-pagar/raw', requireAdmin, async (req, res) => {
  try {
    const { board, de, ate } = req.query;
    const today = new Date().toISOString().slice(0, 10);
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board] || Object.values(lojas)[0];
    const chave = process.env[`MICROVIX_CHAVE_${(board||'').toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const dtIni = de  || today.slice(0, 7) + '-01';
    const dtFin = ate || today;

    try {
      const rows = await _fetchFaturas(cnpj, chave, dtIni, dtFin);
      const pagar   = rows.filter(r => String(r.receber_pagar || '').toUpperCase() === 'P');
      const receber = rows.filter(r => String(r.receber_pagar || '').toUpperCase() === 'R');
      const fields  = rows[0] ? Object.keys(rows[0]) : [];
      const sample  = rows.slice(0, 2);
      res.json({
        board: board || Object.keys(lojas)[0],
        cnpj: cnpj?.replace(/\d(?=\d{3})/g, '*'),
        dtIni, dtFin,
        results: [{
          label: 'LinxFaturas',
          rowCount: rows.length,
          pagarCount: pagar.length,
          receberCount: receber.length,
          fields,
          sample,
          isErr: false,
        }],
      });
    } catch (e) {
      res.json({
        board: board || Object.keys(lojas)[0],
        cnpj: cnpj?.replace(/\d(?=\d{3})/g, '*'),
        dtIni, dtFin,
        results: [{ label: 'LinxFaturas', isErr: true, errMsg: e.message, rawSnippet: e.message, rowCount: 0, fields: [] }],
      });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/contas-pagar', (req, res) => res.sendFile(path.join(__dirname, 'public/contas-pagar.html')));

// ── POST /api/contas-pagar/sync — busca faturas via LinxFaturas ───────────
app.post('/api/contas-pagar/sync', requireAdmin, async (req, res) => {
  try {
    const today  = new Date().toISOString().slice(0, 10);
    const dtIni  = '2020-01-01'; // cobre parcelamentos longos (ex: Simples Nacional 111x)
    // O LinxFaturas filtra pela data de EMISSÃO: a programação do ano seguinte é lançada
    // com emissão futura (01/01/2027 etc.) e não vinha lendo só até hoje (12/11/2026)
    const dtFin  = `${+today.slice(0, 4) + 1}-12-31`; // histórico até hoje + emissão futura (syncFaturasLoja)
    const lojas  = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const boards = Object.entries(lojas);
    const errors = [];
    let   total  = 0;
    const fallbackRows = []; // usado só sem MongoDB

    for (const [board, cnpj] of boards) {
      const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
      try {
        const { rows, erro, futuras } = await syncFaturasLoja(board, cnpj, chave, today, { soFuturas: !!req.body?.soFuturas });
        total += rows.length;
        if (!mongoDb) fallbackRows.push(...rows);
        if (erro) errors.push({ board, error: erro });
        console.log(`[contasPagar/sync] ${board}: ${rows.length} faturas (${futuras ?? '?'} com emissão futura)${erro ? ' — ' + erro : ''}`);
      } catch (e) {
        errors.push({ board, error: e.message });
        console.warn(`[contasPagar/sync] ${board}: ${e.message}`);
      }
    }

    const syncedAt = new Date().toISOString();
    // Só a programação futura: não marca como leitura completa
    if (!req.body?.soFuturas) await writeContasPagarMeta({ syncedAt, dtIni, dtFin, errors });
    else console.log(`[contasPagar/sync] só emissão futura: ${total} faturas`);

    if (!mongoDb) {
      const db = await readDB();
      db.contasPagar = { rows: fallbackRows, syncedAt, dtIni, dtFin, errors };
      await writeDB(db);
    }

    res.json({ ok: true, count: total, syncedAt, errors });
  } catch (e) {
    console.error('[contasPagar/sync]', e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// ── GET /api/contas-pagar/status ──────────────────────────────────────────
app.get('/api/contas-pagar/status', requireAdmin, async (req, res) => {
  try {
    if (mongoDb) {
      const [meta, count] = await Promise.all([
        mongoDb.collection('cpMeta').findOne({ _id: 'main' }),
        mongoDb.collection('cpFaturas').countDocuments(),
      ]);
      const { _id, ...m } = meta || {};
      res.json({ syncedAt: m.syncedAt || null, count, dtIni: m.dtIni, dtFin: m.dtFin, errors: m.errors || [] });
    } else {
      const cp = await readContasPagar();
      res.json({ syncedAt: cp.syncedAt || null, count: (cp.rows || []).length, dtIni: cp.dtIni, dtFin: cp.dtFin, errors: cp.errors || [] });
    }
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Fluxo de Caixa previsto ───────────────────────────────────────────────
// Venda projetada (regra do Dash de Performance) recebida em D+1 sem a taxa
// de cartão, menos as faturas a pagar do LinxFaturas. Ver services/fluxoCaixa.js.
const fluxoCaixa = require('./services/fluxoCaixa');
let _fluxoTaxas = null; // { em, taxas } — taxa efetiva dos 3 últimos meses, renovada a cada 12h
async function fluxoTaxas(hoje) {
  if (_fluxoTaxas && Date.now() - _fluxoTaxas.em < 12 * 3600e3) return _fluxoTaxas.taxas;
  const [y, m] = hoje.split('-').map(Number);
  const ini = new Date(Date.UTC(y, m - 4, 1)).toISOString().slice(0, 10);
  const fim = fluxoCaixa.addDias(`${y}-${String(m).padStart(2, '0')}-01`, -1);
  const taxas = {}, porForma = {};
  try {
    const { porLoja } = await computeConferenciaDashboard(ini, fim);
    for (const l of porLoja || []) {
      if (l.vlrLiquido > 0) taxas[l.board] = (l.vlrTaxa || 0) / l.vlrLiquido;
      // Taxa sobre o que passou em cada meio (para a Agenda: cartão e PIX separados)
      const card = (l.vlrCartao || 0) - (l.vlrPix || 0), taxaCard = (l.vlrTaxa || 0) - (l.vlrTaxaPix || 0);
      porForma[l.board] = {
        cartao: card > 0 ? taxaCard / card : null,
        pix: l.vlrPix > 0 ? (l.vlrTaxaPix || 0) / l.vlrPix : null,
      };
    }
  } catch (e) { console.warn('[fluxoCaixa] taxas:', e.message); }
  _fluxoTaxas = { em: Date.now(), taxas, porForma };
  return taxas;
}
// { board: { cartao, pix } } — fração descontada em cada meio (null = sem dado)
async function fluxoTaxasPorForma(hoje) {
  await fluxoTaxas(hoje);
  return _fluxoTaxas?.porForma || {};
}

// Cartão e taxa de cada venda nos dias pedidos, pela aba Taxas (mesma conta da
// Conferência, que bate com o extrato da Rede venda a venda). Só dias fechados.
// { board: { cartao, taxa } } — cartão sem o PIX. Um dia por vez, com cache de 12 h,
// para o Previsto e o Resumo do dia não refazerem a leitura de todas as lojas.
const _taxaDiaCache = new Map();
function _taxaDoDia(d) {
  const c = _taxaDiaCache.get(d);
  if (c && Date.now() - c.em < 12 * 3600e3) return c.p;
  const p = computeConferenciaDashboard(d, d).then(({ porLoja }) => {
    const out = {};
    for (const l of porLoja || []) out[l.board] = {
      cartao: (l.vlrCartao || 0) - (l.vlrPix || 0), taxa: (l.vlrTaxa || 0) - (l.vlrTaxaPix || 0), semTaxa: l.vlrCartaoSemTaxa || 0,
    };
    return out;
  });
  p.catch(() => _taxaDiaCache.delete(d));
  _taxaDiaCache.set(d, { em: Date.now(), p });
  if (_taxaDiaCache.size > 120) _taxaDiaCache.delete(_taxaDiaCache.keys().next().value);
  return p;
}
async function taxaCartaoDias(dias) {
  if (!dias.length || dias.some(d => d >= fluxoCaixa.hojeBRT())) return null;
  const out = {};
  for (const dia of await Promise.all(dias.map(_taxaDoDia)))
    for (const [b, v] of Object.entries(dia)) {
      const o = (out[b] ||= { cartao: 0, taxa: 0, semTaxa: 0 });
      o.cartao += v.cartao; o.taxa += v.taxa; o.semTaxa += v.semTaxa;
    }
  return out;
}

app.get('/fluxo-caixa', (req, res) => res.sendFile(path.join(__dirname, 'public/fluxo-caixa.html')));

// Parcelas previstas dos pedidos de compra ainda não entregues (Planejamento de
// Compras): entram como fatura em aberto, categoria Mercadoria. Quando a mercadoria
// chega, o pendente cai e a fatura real do Microvix toma o lugar.
const NOME_PEDIDO = p => `PEDIDO DE COMPRA · ${p.marca}`;
async function faturasDePedidos(de, ate) {
  // Desligado em 12/11/2026 a pedido do Leonardo até definir como o pagamento das compras
  // deve ser previsto (entrega ao longo do semestre, NF a NF). Religar: COMPRAS_NO_FLUXO=true.
  if (process.env.COMPRAS_NO_FLUXO !== 'true') return [];
  const lista = await comprasApi.parcelasPrevistas().catch(e => { console.error('[fluxo] pedidos:', e.message); return []; });
  return lista.filter(p => p.d >= de && p.d <= ate).map(p => ({ board: p.b, codigo_fatura: '', fornecedor: NOME_PEDIDO(p), documento: `pedido ${p.pedido}`,
    parcela: '', vencimento: p.d, baixa: '', valor: p.valor, valorLiquido: p.valor, valorPago: 0, isPagar: true, previsao: 'N', pedidoCompra: true }));
}

app.get('/api/fluxo-caixa', requireAdmin, async (req, res) => {
  try {
    const hoje  = fluxoCaixa.hojeBRT();
    const dias  = Math.min(Math.max(parseInt(req.query.dias) || 90, 7), 400);
    const boards = Object.keys(JSON.parse(process.env.MICROVIX_LOJAS || '{}'));
    const ate   = fluxoCaixa.addDias(hoje, dias);
    const corte = fluxoCaixa.addDias(hoje, -95);
    const [db, taxas, lancamentos, emAberto] = await Promise.all([readDB(), fluxoTaxas(hoje), fluxoLancamentos(), fluxoEmAberto()]);
    let faturas, saldos = {};
    if (mongoDb) {
      [faturas] = await Promise.all([
        mongoDb.collection('cpFaturas').find(
          { isPagar: true, previsao: { $ne: 'S' }, vencimento: { $gte: corte, $lte: ate }, baixa: { $in: ['', null] } },
          { projection: { _id: 0, board: 1, codigo_fatura: 1, fornecedor: 1, documento: 1, parcela: 1, vencimento: 1, baixa: 1, valor: 1, valorLiquido: 1, valorPago: 1, isPagar: 1 } },
        ).toArray(),
        mongoDb.collection('fluxoSaldos').find().forEach(s => { saldos[s._id] = { valor: s.valor, data: s.data, por: s.por }; }),
      ]);
    } else {
      faturas = (await readContasPagar(corte, ate)).rows;
      saldos = db.fluxoSaldos || {};
    }
    faturas = faturas.concat(await faturasDePedidos(corte, ate));
    const meta = mongoDb ? await mongoDb.collection('cpMeta').findOne({ _id: 'main' }) : db.contasPagar;
    const ag = await agendaApi.saldosParaFluxo(+hoje.slice(0, 4)).catch(() => null);
    // Saldo da agenda até hoje (sem lançamento futuro), na data do último lançamento de cada loja
    if (ag) for (const [b, p] of Object.entries(ag.partida || {}))
      if (p.ultimo && (!saldos[b] || (saldos[b].data || '') <= p.ultimo)) saldos[b] = { valor: p.valor, data: p.ultimo, por: 'agenda' };
    res.json({
      ...fluxoCaixa.calcular({ db, faturas, taxas, saldos, boards, lancamentos, hoje, dias, emAberto: emAberto.chaves }),
      labels: Object.fromEntries(boards.map(b => [b, BOARDS_LABEL[b] || b.toUpperCase()])),
      faturasSyncedAt: meta?.syncedAt || null,
    });
  } catch (e) { console.error('[fluxoCaixa]', e); res.status(500).json({ error: e.message }); }
});

// Agenda bancária (extrato C/C e C/G por empresa) — services/agendaRotas.js
const agendaApi = require('./services/agendaRotas').register(app, {
  getDb: () => mongoDb, readDB, requireAdmin, fluxoCaixa, fluxoTaxas, fluxoTaxasPorForma, taxaCartaoDias, formasPagamentoDias, boardsLabel: BOARDS_LABEL,
});

// Planejamento de compras por coleção (planilhas PEDIDOS S27/W27) — services/comprasPlano.js
app.get('/compras-plano', (req, res) => res.sendFile(path.join(__dirname, 'public/compras-plano.html')));
const comprasApi = require('./services/comprasPlano').register(app, {
  getDb: () => mongoDb, getNexoDb: () => (mongoDb ? mongoDb.client.db(process.env.NEXO_MONGODB_DB || 'integracao_site') : null), readDB, requireAdmin, microvix: require('./services/microvix'),
  getCatalog: () => _getCatalog(JSON.parse(process.env.MICROVIX_LOJAS || '{}')),
  criarProjecao: fluxoCaixa.criarProjecao, hojeBRT: fluxoCaixa.hojeBRT, boardsLabel: BOARDS_LABEL,
});

// DRE/Resultados, só do dono — services/dreResultados.js
app.get('/dre-resultados', (req, res) => {
  if (!souDono(req)) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public/dre-resultados.html'));
});
require('./services/dreResultados').register(app, {
  getDb: () => mongoDb, readDB, readContasPagar, requireAuth, souDono, computeConferenciaDashboard,
  hojeBRT: fluxoCaixa.hojeBRT, boardsLabel: BOARDS_LABEL, folhaDoMesComFaltas, dataDir: DATA_DIR,
  getNexoDb: () => (mongoDb ? mongoDb.client.db(process.env.NEXO_MONGODB_DB || 'integracao_site') : null),
  // NEXO servidor a servidor (frete do SITE); roboFetch é declarada mais abaixo
  nexoFetch: (caminho, opts) => roboFetch(caminho, opts),
});

// GET /api/fluxo-caixa/dia — card do painel: a pagar × venda a receber no próximo dia útil
app.get('/api/fluxo-caixa/dia', requireAdmin, async (req, res) => {
  try {
    const hoje = fluxoCaixa.hojeBRT();
    const boards = Object.keys(JSON.parse(process.env.MICROVIX_LOJAS || '{}'));
    const { pagar } = fluxoCaixa.janelaDoDia(hoje);
    const [db, taxas, emAberto] = await Promise.all([readDB(), fluxoTaxas(hoje), fluxoEmAberto()]);
    const faturas = (mongoDb
      ? await mongoDb.collection('cpFaturas').find(
          { isPagar: true, previsao: { $ne: 'S' }, vencimento: { $in: pagar }, baixa: { $in: ['', null] } },
          { projection: { _id: 0, board: 1, codigo_fatura: 1, fornecedor: 1, documento: 1, parcela: 1, vencimento: 1, baixa: 1, valor: 1, valorLiquido: 1, valorPago: 1, isPagar: 1 } },
        ).toArray()
      : (await readContasPagar(pagar[0], pagar[pagar.length - 1])).rows).filter(f => !emAberto.chaves.has(fluxoCaixa.chaveEmAberto(f)));
    res.json({
      ...fluxoCaixa.resumoDoDia({ db, faturas, taxas, boards, hoje }),
      labels: Object.fromEntries(boards.map(b => [b, BOARDS_LABEL[b] || b.toUpperCase()])),
    });
  } catch (e) { console.error('[fluxoCaixa dia]', e); res.status(500).json({ error: e.message }); }
});

// Lançamentos manuais (aporte, empréstimo, financiamento, transferência entre empresas)
// e saldo de 01/jan por empresa — o que o Microvix não tem.
async function fluxoLancamentos() {
  if (mongoDb) return mongoDb.collection('fluxoLancamentos').find({}, { projection: { _id: 0 } }).sort({ data: 1 }).toArray();
  return ((await readDB()).fluxoLancamentos || []).slice().sort((a, b) => a.data.localeCompare(b.data));
}

// Contas que o usuário deixou em aberto: saem do fluxo (Semanal, Mensal e card do dia)
// enquanto não tiverem baixa. Chave = loja|código da fatura (cada parcela tem o seu).
async function fluxoEmAberto() {
  const lista = mongoDb ? await mongoDb.collection('fluxoEmAberto').find().toArray()
    : Object.values((await readDB()).fluxoEmAberto || {});
  return { lista, chaves: new Set(lista.map(x => x._id)) };
}

app.get('/api/fluxo-caixa/em-aberto', requireAdmin, async (req, res) => {
  try { res.json({ lista: (await fluxoEmAberto()).lista }); } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/fluxo-caixa/em-aberto { board, codigo, marcar, forn, venc, valor }
app.put('/api/fluxo-caixa/em-aberto', requireAdmin, async (req, res) => {
  try {
    const { board, codigo, marcar, forn = '', venc = '', valor = 0 } = req.body || {};
    if (!board || !codigo) return res.status(400).json({ error: 'board e codigo obrigatórios' });
    const _id = fluxoCaixa.chaveEmAberto({ board, codigo_fatura: codigo });
    const doc = { _id, board, codigo: String(codigo), forn, venc, valor: Number(valor) || 0,
      por: req.session.user?.name || req.session.user?.login || '', em: new Date() };
    if (mongoDb) {
      const col = mongoDb.collection('fluxoEmAberto');
      if (marcar) await col.replaceOne({ _id }, doc, { upsert: true }); else await col.deleteOne({ _id });
    } else {
      const db = await readDB();
      db.fluxoEmAberto ||= {};
      if (marcar) db.fluxoEmAberto[_id] = doc; else delete db.fluxoEmAberto[_id];
      await writeDB(db);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/fluxo-caixa/mensal?ano= — quadro mês a mês por empresa
app.get('/api/fluxo-caixa/mensal', requireAdmin, async (req, res) => {
  try {
    const hoje  = fluxoCaixa.hojeBRT();
    const ano   = parseInt(req.query.ano) || +hoje.slice(0, 4);
    const boards = Object.keys(JSON.parse(process.env.MICROVIX_LOJAS || '{}'));
    const [db, taxas, lancamentos, emAberto] = await Promise.all([readDB(), fluxoTaxas(hoje), fluxoLancamentos(), fluxoEmAberto()]);
    let faturasMes = [], catManual = {};
    const saldosAno = {}, saldosMes = {};
    // Deixada em aberto sai enquanto não tiver baixa; paga, volta a contar
    const semEmAberto = emAberto.lista.length
      ? { $nor: emAberto.lista.map(x => ({ board: x.board, codigo_fatura: x.codigo, baixa: { $in: ['', null] } })) } : {};
    if (mongoDb) {
      [faturasMes] = await Promise.all([
        mongoDb.collection('cpFaturas').aggregate([
          { $match: { isPagar: true, previsao: { $ne: 'S' }, vencimento: { $gte: `${ano}-01-01`, $lte: `${ano}-12-31` }, ...semEmAberto } },
          // vp = pago (com baixa, o que saiu com juros/multa); va = em aberto (líquido de desconto e abatimento)
          { $group: { _id: { b: '$board', m: { $substrCP: ['$vencimento', 0, 7] }, f: '$fornecedor' },
            vp: { $sum: { $cond: [{ $and: [{ $gt: ['$baixa', ''] }, { $gt: ['$valorPago', 0] }] }, '$valorPago', 0] } },
            va: { $sum: { $cond: [{ $gt: ['$baixa', ''] }, 0, { $subtract: [{ $ifNull: ['$valorLiquido', '$valor'] }, { $ifNull: ['$valorPago', 0] }] }] } } } },
          { $project: { _id: 0, b: '$_id.b', m: '$_id.m', f: '$_id.f', vp: 1, va: 1 } },
        ]).toArray(),
        mongoDb.collection('fluxoSaldosAno').find({ ano }).forEach(s => { saldosAno[s.board] = s.valor; }),
        mongoDb.collection('fluxoCategorias').find().forEach(c => { catManual[c._id] = c.cat; }),
        mongoDb.collection('fluxoSaldosMes').find({ mes: { $regex: `^${ano}-` } }).forEach(x => { (saldosMes[x.board] ||= {})[x.mes] = x.valor; }),
      ]);
    } else {
      for (const f of (await readContasPagar(`${ano}-01-01`, `${ano}-12-31`)).rows)
        if (f.isPagar && f.previsao !== 'S' && (f.baixa || !emAberto.chaves.has(fluxoCaixa.chaveEmAberto(f)))) faturasMes.push({ b: f.board, m: f.vencimento.slice(0, 7), f: f.fornecedor,
          vp: f.baixa ? (f.valorPago || 0) : 0, va: f.baixa ? 0 : (f.valorLiquido ?? f.valor) - (f.valorPago || 0) });
      for (const [k, v] of Object.entries(db.fluxoSaldosAno || {})) if (k.startsWith(ano + '-')) saldosAno[k.slice(5)] = v;
      catManual = db.fluxoCategorias || {};
      for (const [k, v] of Object.entries(db.fluxoSaldosMes || {})) { const [b, mes] = k.split('|'); if (mes.startsWith(ano + '-')) (saldosMes[b] ||= {})[mes] = v; }
    }
    // Pedidos de compra pendentes: Mercadoria, em aberto, pelo mês da parcela
    for (const f of await faturasDePedidos(`${ano}-01-01`, `${ano}-12-31`)) {
      faturasMes.push({ b: f.board, m: f.vencimento.slice(0, 7), f: f.fornecedor, vp: 0, va: f.valorLiquido });
      catManual[fluxoCaixa.normForn(f.fornecedor)] ||= 'Mercadoria';
    }
    const agenda = await agendaApi.saldosParaFluxo(ano).catch(() => null);
    let atual = {};
    if (agenda && ano === +hoje.slice(0, 4)) {
      const corte = fluxoCaixa.addDias(hoje, -95), fimAno = `${ano}-12-31`;
      const faturasAbertas = mongoDb
        ? await mongoDb.collection('cpFaturas').find(
            { isPagar: true, previsao: { $ne: 'S' }, vencimento: { $gte: corte, $lte: fimAno }, baixa: { $in: ['', null] } },
            { projection: { _id: 0, board: 1, codigo_fatura: 1, vencimento: 1, baixa: 1, valor: 1, valorLiquido: 1, valorPago: 1, isPagar: 1, previsao: 1 } },
          ).toArray()
        : (await readContasPagar(corte, fimAno)).rows;
      faturasAbertas.push(...await faturasDePedidos(hoje, fimAno));
      atual = fluxoCaixa.mesAtualPelaAgenda({ db, faturasAbertas, taxas, lancamentos, partida: agenda.partida, boards, hoje, emAberto: emAberto.chaves });
    }
    res.json({
      ...fluxoCaixa.calcularMensal({ db, faturasMes, catManual, lancamentos, taxas, saldosAno, boards, hoje, ano, atual }),
      labels: Object.fromEntries(boards.map(b => [b, BOARDS_LABEL[b] || b.toUpperCase()])),
      lancamentos: lancamentos.filter(l => l.data.startsWith(ano + '-')),
      saldosMes,
      agenda,
      faturasSyncedAt: (mongoDb ? await mongoDb.collection('cpMeta').findOne({ _id: 'main' }) : db.contasPagar)?.syncedAt || null,
    });
  } catch (e) { console.error('[fluxoCaixa mensal]', e); res.status(500).json({ error: e.message }); }
});

// POST /api/fluxo-caixa/lancamento { board, data, tipo, valor, desc, para, repetir }
// repetir = nº de meses (parcelas mensais no mesmo dia).
app.post('/api/fluxo-caixa/lancamento', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const boards = Object.keys(JSON.parse(process.env.MICROVIX_LOJAS || '{}'));
    const valor = Math.abs(Number(b.valor));
    if (!boards.includes(b.board) || !/^\d{4}-\d{2}-\d{2}$/.test(b.data || '') || !Number.isFinite(valor) || !valor
      || !['entrada', 'saida', 'transf'].includes(b.tipo))
      return res.status(400).json({ error: 'empresa, data, tipo e valor obrigatórios' });
    if (b.tipo === 'transf' && (!boards.includes(b.para) || b.para === b.board))
      return res.status(400).json({ error: 'escolha a empresa que recebe a transferência' });
    const n = Math.min(Math.max(parseInt(b.repetir) || 1, 1), 120);
    const grupo = n > 1 ? crypto.randomUUID() : null;
    const por = req.session.user?.name || req.session.user?.login || '';
    const [y, m, d] = b.data.split('-').map(Number);
    const docs = Array.from({ length: n }, (_, i) => {
      const ult = new Date(Date.UTC(y, m - 1 + i + 1, 0)).getUTCDate();
      const dt = new Date(Date.UTC(y, m - 1 + i, Math.min(d, ult))).toISOString().slice(0, 10);
      return { id: crypto.randomUUID(), board: b.board, data: dt, tipo: b.tipo, valor: Math.round(valor * 100) / 100,
        desc: String(b.desc || '').trim().slice(0, 80), para: b.tipo === 'transf' ? b.para : null,
        grupo, parc: n > 1 ? `${i + 1}/${n}` : null, por, em: new Date() };
    });
    if (mongoDb) await mongoDb.collection('fluxoLancamentos').insertMany(docs);
    else { const db = await readDB(); (db.fluxoLancamentos ||= []).push(...docs); await writeDB(db); }
    res.json({ ok: true, n });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/fluxo-caixa/lancamento/:id[?grupo=1] — grupo=1 apaga todas as parcelas
app.delete('/api/fluxo-caixa/lancamento/:id', requireAdmin, async (req, res) => {
  try {
    const todos = await fluxoLancamentos();
    const alvo = todos.find(l => l.id === req.params.id);
    if (!alvo) return res.status(404).json({ error: 'não encontrado' });
    const filtro = req.query.grupo === '1' && alvo.grupo ? { grupo: alvo.grupo } : { id: alvo.id };
    if (mongoDb) await mongoDb.collection('fluxoLancamentos').deleteMany(filtro);
    else {
      const db = await readDB();
      db.fluxoLancamentos = (db.fluxoLancamentos || []).filter(l => !(filtro.grupo ? l.grupo === filtro.grupo : l.id === filtro.id));
      await writeDB(db);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/fluxo-caixa/categoria { fornecedor, cat } — categoria escolhida na tela
// (cat vazia volta para a regra automática pelo nome)
app.put('/api/fluxo-caixa/categoria', requireAdmin, async (req, res) => {
  try {
    const nome = fluxoCaixa.normForn(req.body?.fornecedor);
    const cat = req.body?.cat || null;
    if (!nome || (cat && !fluxoCaixa.NOMES_CATEGORIAS.includes(cat))) return res.status(400).json({ error: 'fornecedor e categoria válidos' });
    if (mongoDb) {
      const col = mongoDb.collection('fluxoCategorias');
      if (cat) await col.replaceOne({ _id: nome }, { _id: nome, cat, em: new Date() }, { upsert: true });
      else await col.deleteOne({ _id: nome });
    } else {
      const db = await readDB();
      db.fluxoCategorias ||= {};
      if (cat) db.fluxoCategorias[nome] = cat; else delete db.fluxoCategorias[nome];
      await writeDB(db);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/fluxo-caixa/saldo-mes { board, mes: 'YYYY-MM', valor|null } — saldo real que
// havia na conta no dia 01 do mês seguinte; substitui o acumulado calculado daquele mês.
app.put('/api/fluxo-caixa/saldo-mes', requireAdmin, async (req, res) => {
  try {
    const { board, mes } = req.body || {};
    const valor = req.body?.valor === null ? null : Number(req.body?.valor);
    if (!board || !/^\d{4}-\d{2}$/.test(mes || '') || (valor !== null && !Number.isFinite(valor)))
      return res.status(400).json({ error: 'board, mes e valor obrigatórios' });
    const por = req.session.user?.name || req.session.user?.login || '';
    if (mongoDb) {
      const col = mongoDb.collection('fluxoSaldosMes');
      if (valor === null) await col.deleteOne({ _id: `${board}|${mes}` });
      else await col.replaceOne({ _id: `${board}|${mes}` }, { _id: `${board}|${mes}`, board, mes, valor, por, em: new Date() }, { upsert: true });
    } else {
      const db = await readDB();
      db.fluxoSaldosMes ||= {};
      if (valor === null) delete db.fluxoSaldosMes[`${board}|${mes}`]; else db.fluxoSaldosMes[`${board}|${mes}`] = valor;
      await writeDB(db);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/fluxo-caixa/saldo-ano { board, ano, valor } — saldo em 01/jan, início do saldo acumulado
app.put('/api/fluxo-caixa/saldo-ano', requireAdmin, async (req, res) => {
  try {
    const { board } = req.body || {};
    const ano = parseInt(req.body?.ano), valor = req.body?.valor === null ? null : Number(req.body?.valor);
    if (!board || !ano || (valor !== null && !Number.isFinite(valor))) return res.status(400).json({ error: 'board, ano e valor obrigatórios' });
    if (mongoDb) {
      const col = mongoDb.collection('fluxoSaldosAno');
      if (valor === null) await col.deleteOne({ _id: `${ano}-${board}` });
      else await col.replaceOne({ _id: `${ano}-${board}` }, { _id: `${ano}-${board}`, ano, board, valor, em: new Date() }, { upsert: true });
    } else {
      const db = await readDB();
      db.fluxoSaldosAno ||= {};
      if (valor === null) delete db.fluxoSaldosAno[`${ano}-${board}`]; else db.fluxoSaldosAno[`${ano}-${board}`] = valor;
      await writeDB(db);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/fluxo-caixa/saldo — saldo em conta informado à mão { board, valor, data }
app.put('/api/fluxo-caixa/saldo', requireAdmin, async (req, res) => {
  try {
    const { board, data } = req.body || {};
    const valor = Number(req.body?.valor);
    if (!board || !Number.isFinite(valor) || !/^\d{4}-\d{2}-\d{2}$/.test(data || ''))
      return res.status(400).json({ error: 'board, valor e data obrigatórios' });
    const por = req.session.user?.name || req.session.user?.login || '';
    if (mongoDb) {
      await mongoDb.collection('fluxoSaldos').replaceOne({ _id: board }, { _id: board, valor, data, por, em: new Date() }, { upsert: true });
    } else {
      const db = await readDB();
      (db.fluxoSaldos ||= {})[board] = { valor, data, por };
      await writeDB(db);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Folha de Pagamento ─────────────────────────────────────────────────────

app.get('/folha',  (req, res) => res.sendFile(path.join(__dirname, 'public/folha.html')));
app.get('/marcas', (req, res) => res.sendFile(path.join(__dirname, 'public/marcas.html')));
app.get('/icms',   requireEscritorioOrAdmin, (req, res) => res.sendFile(path.join(__dirname, 'public/icms.html')));

// 13º salário (1ª parcela em novembro, 2ª em dezembro)
require('./services/decimoTerceiroRotas').register(app, { requireAdmin, readDB, writeDB, boardsLabel: BOARDS_LABEL });

// GET /api/folha/config — configurações por loja (faixas de meta, GM, DSR, prêmios)
app.get('/api/folha/config', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.folhaConfig || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/folha/config — salva configurações por loja
app.post('/api/folha/config', requireAdmin, async (req, res) => {
  try {
    const db = await readDB();
    db.folhaConfig = req.body;
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/folha/empconfig — configuração individual por funcionário (comissões, fixo, descontos)
app.get('/api/folha/empconfig', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.folhaEmpConfig || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/folha/debug-premiacao/:year/:month — diagnóstico de premiação semanal
app.get('/api/folha/debug-premiacao/:year/:month', requireAdmin, async (req, res) => {
  try {
    const year  = parseInt(req.params.year);
    const month = parseInt(req.params.month);
    const mk    = `${year}-${String(month).padStart(2,'0')}`;
    const db    = await readDB();
    const weeklyMetasMonth = (db.weeklyMetas || {})[mk] || {};
    const employees = (db.employees || []).filter(e => !e.inativo);
    const vsalesAll = db.vsales || {};
    const todayStr   = new Date().toISOString().slice(0, 10);
    const lastDay    = new Date(year, month, 0);
    const padD       = n => String(n).padStart(2,'0');
    const monthStart = `${year}-${String(month).padStart(2,'0')}-01`;
    const lastDayStr = `${year}-${padD(month)}-${padD(lastDay.getDate())}`;

    // Generate allWeekStarts (same logic as folha endpoint)
    const allWeekStarts = new Set();
    const msDate = new Date(monthStart + 'T12:00:00');
    const firstSunday = new Date(msDate);
    firstSunday.setDate(msDate.getDate() - msDate.getDay());
    for (let d = new Date(firstSunday); ; d.setDate(d.getDate() + 7)) {
      const ws = `${d.getFullYear()}-${padD(d.getMonth()+1)}-${padD(d.getDate())}`;
      if (ws > lastDayStr) break;
      const weEndD2 = new Date(d); weEndD2.setDate(weEndD2.getDate() + 6);
      const weEnd2 = `${weEndD2.getFullYear()}-${padD(weEndD2.getMonth()+1)}-${padD(weEndD2.getDate())}`;
      if (weEnd2 >= monthStart && weEnd2 <= lastDayStr) allWeekStarts.add(ws);
    }

    const semanas = [];
    for (const weekStart of allWeekStarts) {
      const wsDate = new Date(weekStart + 'T12:00:00');
      const weDate = new Date(wsDate); weDate.setDate(weDate.getDate() + 6);
      const weStr = `${weDate.getFullYear()}-${padD(weDate.getMonth()+1)}-${padD(weDate.getDate())}`;
      const skipped = weStr > lastDayStr || weStr >= todayStr;
      const hasMeta = weeklyMetasMonth[weekStart] && Object.keys(weeklyMetasMonth[weekStart]).length > 0;
      const weekData = weeklyMetasMonth[weekStart] || {};

      // Build ausencia days map for debug
      const ausenciasAll = db.ausencias || [];
      const _normNameDbg = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').trim();
      const ausenciaDiasMapDbg = {};
      for (const emp of employees) {
        const empNorm = _normNameDbg(emp.apelido || emp.name);
        const empAus  = ausenciasAll.filter(a =>
          _ausenciaTiraPremio(a) &&
          _ausDoEmp(a, emp, () => _normNameDbg(a.colaborador) === empNorm) &&
          a.dataFim >= monthStart && a.dataInicio <= lastDayStr
        );
        if (!empAus.length) continue;
        const days = new Set();
        for (const a of empAus) {
          const cur = new Date(a.dataInicio + 'T12:00:00');
          const fim = new Date(a.dataFim    + 'T12:00:00');
          while (cur <= fim) {
            const ds = cur.toISOString().slice(0,10);
            if (ds >= monthStart && ds <= lastDayStr) days.add(ds);
            cur.setDate(cur.getDate() + 1);
          }
        }
        if (days.size > 0) ausenciaDiasMapDbg[emp.id] = [...days].sort();
      }
      for (const [id, dias] of Object.entries(_faltasNoPeriodo(db, monthStart, lastDayStr)))
        ausenciaDiasMapDbg[id] = [...new Set([...(ausenciaDiasMapDbg[id] || []), ...dias])].sort();

      const empsDetalhes = employees.map(emp => {
        const vsEmp = vsalesAll[`${mk}-${emp.board}-${emp.id}`] || {};
        const vacSet = new Set(vsEmp.meta?.vacationDays || []);
        const ausenciaDias = new Set(ausenciaDiasMapDbg[emp.id] || []);
        let effectiveAdmissao = emp.admissao || null;
        if (!effectiveAdmissao) {
          const allEntryDates = Object.keys(vsEmp.entries || {})
            .filter(d => d >= monthStart && d <= lastDayStr).sort();
          if (allEntryDates.length > 0) effectiveAdmissao = allEntryDates[0];
        }
        const diasAvaliados = [];
        const d = new Date(weekStart + 'T12:00:00');
        const end = new Date(weStr + 'T12:00:00');
        let trabInteira = true;
        let motivoFalha = null;
        while (d <= end) {
          const ds = `${d.getFullYear()}-${padD(d.getMonth()+1)}-${padD(d.getDate())}`;
          if (ds >= monthStart && ds <= lastDayStr) {
            let bloqueio = null;
            if (vacSet.has(ds)) bloqueio = 'férias (Part%)';
            else if (ausenciaDias.has(ds)) bloqueio = 'férias/falta';
            else if (!vinculoNoDia(emp, ds, effectiveAdmissao)) bloqueio = (effectiveAdmissao && ds < effectiveAdmissao)
              ? `antes admissão (${effectiveAdmissao})` : `fora do vínculo (desligamento ${emp.desligamento || 'em passagem anterior'})`;
            if (bloqueio && trabInteira) { trabInteira = false; motivoFalha = `${ds}: ${bloqueio}`; }
            diasAvaliados.push({ ds, bloqueio });
          }
          d.setDate(d.getDate() + 1);
        }
        const we2 = Object.entries(vsEmp.entries||{}).filter(([d]) => d>=weekStart && d<=weStr);
        const empSales = we2.reduce((s,[,e]) => s+(e.value||0), 0);
        const mMeta = weekData[emp.id]?.meta || 0;
        const mMensal = vsEmp.meta?.mensal || 0;
        return {
          id: emp.id, name: emp.name, cargo: emp.cargo, board: emp.board,
          admissao: emp.admissao || null,
          effectiveAdmissao,
          vacationDays: [...vacSet],
          ausenciaDias: ausenciaDiasMapDbg[emp.id] || [],
          trabalhouSemanaInteira: trabInteira,
          motivoFalha,
          empSales,
          mMeta, mMensal,
          diasAvaliados,
        };
      });

      semanas.push({
        weekStart, weStr, skipped, hasMeta,
        empMetas: Object.keys(weekData).length,
        emps: empsDetalhes,
      });
    }
    res.json({
      mk, todayStr, monthStart, lastDayStr,
      allWeekStarts: [...allWeekStarts],
      semanas,
      employees: employees.map(e => ({ id: e.id, name: e.name, board: e.board, admissao: e.admissao || null, cargo: e.cargo })),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/folha/empconfig/:empId — salva configuração individual do funcionário
app.post('/api/folha/empconfig/:empId', requireAuth, async (req, res) => {
  try {
    const empId = parseInt(req.params.empId);
    const db = await readDB();
    if (!db.folhaEmpConfig) db.folhaEmpConfig = {};
    if (Object.keys(req.body).length === 0) {
      delete db.folhaEmpConfig[empId];
    } else {
      db.folhaEmpConfig[empId] = req.body;
    }
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Folha: quem entra na folha do mês ───────────────────────────────────────
// Extraído do GET /api/folha para a pauta de reunião usar exatamente o mesmo
// recorte de gente que a folha usa — inclusive quem entrou ou saiu no meio do mês.
function folhaEmployeesDoMes(db, year, month) {
  const mk = `${year}-${String(month).padStart(2,'0')}`;
  // Inclui funcionários inativos que têm folha salva OU vsales registradas neste mês
  const savedFolha  = (db.folhas || {})[mk] || {};
  const vsalesAll   = db.vsales || {};
  const savedEmpIds = new Set();
  for (const boardData of Object.values(savedFolha))
    for (const id of Object.keys(boardData.entries || {})) savedEmpIds.add(parseInt(id));
  // Garante que inativos com vendas no mês nunca desaparecem do histórico
  for (const [key, vs] of Object.entries(vsalesAll)) {
    if (!key.startsWith(mk + '-')) continue;
    const hasEntries = Object.keys(vs.entries || {}).some(d => d.startsWith(mk));
    if (!hasEntries) continue;
    const empId = parseInt(key.split('-').at(-1));
    if (empId) savedEmpIds.add(empId);
  }
  const mesIni     = `${mk}-01`;
  const monthEnd   = `${year}-${String(month).padStart(2,'0')}-${String(new Date(year, month, 0).getDate()).padStart(2,'0')}`;
  // Quem entrou ou saiu no meio do mês trabalhou dias que têm de ser pagos —
  // e "inativo" é a foto de hoje, não do mês. Quem decide é o vínculo:
  // admitido até o fim do mês e desligado a partir do começo dele entra.
  // Sem data de desligamento não dá para saber a janela: aí continua valendo
  // só o histórico (folha salva ou venda lançada no mês).
  const vinculoNoMes = e => vinculoNoPeriodo(e, mesIni, monthEnd);
  const employees = (db.employees || []).filter(e => {
    if (savedEmpIds.has(e.id)) return true;
    if (e.inativo && !e.desligamento) return false;
    return vinculoNoMes(e);
  }).map(e => comLojaDoMes(e, mk));   // a folha do mês sai pela loja daquele mês
  return employees;
}

// ── Folha: premiação semanal do mês ─────────────────────────────────────────
// O mesmo cálculo que a folha paga. A pauta de reunião chama esta função para
// que o valor discutido com a gerente nunca divirja do que caiu no bolso.
function calcPremiacaoSemanal(db, year, month, employees) {
  const vsalesAll = db.vsales || {};
  const isVend    = e => e.isVendedor !== false;
  // ── Premiação semanal — calcula para semanas cujo último dia está dentro do mês ──
  const PREMIO_VEND_W = 80, PREMIO_GER_W = 250, PREMIO_PA_W = 50, PA_THR = 1.80;
  const todayStr   = new Date().toISOString().slice(0, 10);
  const lastDay    = new Date(year, month, 0);
  const padD       = n => String(n).padStart(2,'0');
  const lastDayStr = `${year}-${padD(month)}-${padD(lastDay.getDate())}`;
  const monthStart = `${year}-${padD(month)}-01`;
  // A primeira semana do mês pode começar até 6 dias antes (domingo do mês anterior)
  const rangeStart = (() => {
    const d = new Date(monthStart + 'T12:00:00'); d.setDate(d.getDate() - 6);
    return `${d.getFullYear()}-${padD(d.getMonth()+1)}-${padD(d.getDate())}`;
  })();

  // Quem perdeu dia por férias ou falta não recebe a premiação da semana (atestado não conta)
  const ausenciaDiasMap = _diasSemPremio(db, employees, rangeStart, lastDayStr);
  // Semana só entra depois de encerrada. Guardar quais entraram é o que permite
  // dizer, num mês em curso, que o prêmio está zerado por falta de semana fechada.
  const semanasAvaliadas           = [];
  const premiacaoSemanal           = {};
  const premiacaoSemanalDetalhe    = {};
  const premiacaoSemanalGer        = {};
  const premiacaoSemanalGerDetalhe = {};
  for (const emp of employees) {
    premiacaoSemanal[emp.id]           = 0;
    premiacaoSemanalDetalhe[emp.id]    = [];
    premiacaoSemanalGer[emp.id]        = 0;
    premiacaoSemanalGerDetalhe[emp.id] = [];
  }

  const folhaEmpCfgMap = db.folhaEmpConfig || {};

  const boardEmpsMap = {};
  for (const emp of employees) {
    if (!boardEmpsMap[emp.board]) boardEmpsMap[emp.board] = [];
    boardEmpsMap[emp.board].push(emp);
  }

  // Supervisor/sócio recebe o prêmio de CADA loja que supervisiona, não só o da
  // loja onde está cadastrado — por isso não sai de boardEmpsMap (que agrupa por
  // emp.board), e sim de supervisedBoards.
  const isSupervisorLike = emp => /supervisor|sócio|socio/i.test(emp.cargo || '');
  const supervisoresPorLoja = {};
  for (const emp of employees) {
    if (!isSupervisorLike(emp)) continue;
    if (!(folhaEmpCfgMap[emp.id] || {}).recebePremiaoLoja) continue;
    for (const b of (emp.supervisedBoards || [])) {
      if (!supervisoresPorLoja[b]) supervisoresPorLoja[b] = [];
      supervisoresPorLoja[b].push(emp);
    }
  }

  // ── Semanas que cruzam dois meses ─────────────────────────────────────────
  // A semana domingo-sábado pode começar no mês anterior (ex.: 28/06 – 04/07).
  // Vendas, PA e meta têm que ser avaliados sobre a semana INTEIRA, como a tela
  // Meta Semanal faz. Antes só os dias do mês corrente entravam: a meta caía
  // proporcionalmente e a loja "batia meta" numa semana em que não bateu.
  const mkOf     = ds  => ds.slice(0, 7);
  const daysInMk = mkX => { const [y2, m2] = mkX.split('-').map(Number); return new Date(y2, m2, 0).getDate(); };
  const dayWeight = (ds, board) => {
    const w = pesosDoMes(db, mkOf(ds), board);
    return w[ds] !== undefined ? w[ds] : 100 / daysInMk(mkOf(ds));
  };
  const weekDays = (ws, we) => {
    const out = [];
    const d = new Date(ws + 'T12:00:00'), end = new Date(we + 'T12:00:00');
    while (d <= end) {
      out.push(`${d.getFullYear()}-${padD(d.getMonth()+1)}-${padD(d.getDate())}`);
      d.setDate(d.getDate() + 1);
    }
    return out;
  };
  // Meta manual da semana pode estar gravada sob o mês do início OU o do fim
  const manualWeekMeta = (ws, we, empId) => {
    const metas = db.weeklyMetas || {};
    for (const mkX of new Set([mkOf(ws), mkOf(we)])) {
      const v = metas[mkX]?.[ws]?.[empId]?.meta || 0;
      if (v > 0) return v;
    }
    return 0;
  };
  // Vendas/peças/atendimentos da semana, buscando cada dia no vsales do seu mês
  const empWeekAgg = (empId, board, dias) => {
    let value = 0, pecas = 0, atend = 0;
    for (const ds of dias) {
      const e = vsalesAll[`${mkOf(ds)}-${board}-${empId}`]?.entries?.[ds];
      if (e) { value += e.value || 0; pecas += e.pecas || 0; atend += e.atendimentos || 0; }
    }
    return { value, pecas, atend };
  };
  // ── Meta do dia de um vendedor — porta server-side de sellerDayGoal (public/app.js) ──
  // A meta semanal TEM que sair da meta da loja dividida pelos vendedores ativos NAQUELE
  // dia, igual à tela Meta Semanal. Antes daqui saía `vsales.meta.mensal * peso do dia`,
  // e esse `meta.mensal` é só um snapshot gravado quando alguém salva a meta da loja —
  // já vem proporcional aos dias do vendedor no mês. Para quem entrou/saiu no meio do mês
  // (ou teve férias), o snapshot encolhido era espalhado por TODAS as semanas, derrubando
  // a meta das semanas que ele trabalhou inteiras e gerando prêmio indevido — individual
  // e de loja, porque a meta da loja aqui é a soma das metas dos vendedores.
  const metaLojaOf = (mkX, board) => db.dailySales?.[`${mkX}-${board}`]?.meta?.mensal || 0;
  // Roster completo por loja, SEM filtro de inativo: o divisor precisa contar quem estava
  // ativo naquele dia, não quem está ativo hoje (mesma razão do S.allEmployees no cliente).
  const allVendByBoard = {};
  for (const emp of (db.employees || [])) {
    if (!isVend(emp)) continue;
    // em todas as lojas por onde passou; o dia a dia filtra por naLojaNoDia
    for (const b of new Set(trechosDeLoja(emp).map(t => t.board))) {
      if (!allVendByBoard[b]) allVendByBoard[b] = [];
      allVendByBoard[b].push(emp);
    }
  }
  const vacDaysMk    = (empId, board, mkX) => vsalesAll[`${mkX}-${board}-${empId}`]?.meta?.vacationDays || [];
  const sellerDayGoal = (emp, board, ds) => {
    if (emp.omniChannel) return 0;                    // canal Omni não divide meta
    if (!naLojaNoDia(emp, board, ds)) return 0;       // fora do vínculo ou em outra loja no dia
    const mkX = mkOf(ds);
    if (vacDaysMk(emp.id, board, mkX).includes(ds)) return 0;  // férias (Part%)
    const w = dayWeight(ds, board);
    const metaLoja = metaLojaOf(mkX, board);
    if (metaLoja > 0) {
      const nActive = Math.max(1, (allVendByBoard[board] || []).filter(e =>
        !e.omniChannel && naLojaNoDia(e, board, ds) && !vacDaysMk(e.id, board, mkX).includes(ds)
      ).length);
      return metaLoja * w / 100 / nActive;
    }
    // Mês sem meta da loja: mesmo fallback do cliente — meta individual gravada
    return (vsalesAll[`${mkX}-${board}-${emp.id}`]?.meta?.mensal || 0) * w / 100;
  };
  // Meta automática da semana: soma das metas diárias, cada dia com o peso do SEU mês
  const empWeekMetaAuto = (emp, board, dias) =>
    dias.reduce((s, ds) => s + sellerDayGoal(emp, board, ds), 0);
  const empWeekMeta = (emp, board, ws, we, dias) => {
    const manual = manualWeekMeta(ws, we, emp.id);
    return manual > 0 ? manual : empWeekMetaAuto(emp, board, dias);
  };
  // Dias de férias marcados via Part%, unindo os meses tocados pela semana
  const vacDaysOf = (empId, board, dias) => {
    const set = new Set();
    for (const mkX of new Set(dias.map(mkOf))) {
      for (const d of (vsalesAll[`${mkX}-${board}-${empId}`]?.meta?.vacationDays || [])) set.add(d);
    }
    return set;
  };

  // Generate all Sunday-based weeks overlapping the month + any manual-meta weeks
  // Somente semanas domingo-a-sábado, igual à view Meta Semanal
  const allWeekStarts = new Set();
  const msDate = new Date(monthStart + 'T12:00:00');
  const firstSunday = new Date(msDate);
  firstSunday.setDate(msDate.getDate() - msDate.getDay()); // rewind to Sunday
  for (let d = new Date(firstSunday); ; d.setDate(d.getDate() + 7)) {
    const ws = `${d.getFullYear()}-${padD(d.getMonth()+1)}-${padD(d.getDate())}`;
    if (ws > lastDayStr) break;
    const weEndD = new Date(d); weEndD.setDate(weEndD.getDate() + 6);
    const weEnd = `${weEndD.getFullYear()}-${padD(weEndD.getMonth()+1)}-${padD(weEndD.getDate())}`;
    // Inclui semana se o FIM cair dentro do mês — garante que semanas cross-month
    // (ex.: Dom 31/05–Sáb 06/06) sempre sejam avaliadas para o mês de junho,
    // permitindo que férias/admissão da semana parcial sejam verificados corretamente.
    if (weEnd >= monthStart && weEnd <= lastDayStr) allWeekStarts.add(ws);
  }

  for (const weekStart of allWeekStarts) {
    const wsDate = new Date(weekStart + 'T12:00:00');
    const weDate = new Date(wsDate); weDate.setDate(weDate.getDate() + 6);
    const weStr   = `${weDate.getFullYear()}-${padD(weDate.getMonth()+1)}-${padD(weDate.getDate())}`;
    const semLabel = `${padD(wsDate.getDate())}/${padD(wsDate.getMonth()+1)} – ${padD(weDate.getDate())}/${padD(weDate.getMonth()+1)}`;
    // inclui semana apenas se o último dia está dentro do mês e a semana já terminou
    if (weStr > lastDayStr || weStr >= todayStr) continue;
    semanasAvaliadas.push(semLabel);

    const dias = weekDays(weekStart, weStr);

    for (const board of Object.keys(boardEmpsMap)) {
      const bEmps = boardEmpsMap[board];
      let storeSales = 0, storePecas = 0, storeAtend = 0, storeMeta = 0;
      for (const emp of bEmps) {
        if (!isVend(emp)) continue;
        const agg = empWeekAgg(emp.id, board, dias);
        storeSales += agg.value;
        storePecas += agg.pecas;
        storeAtend += agg.atend;
        storeMeta  += empWeekMeta(emp, board, weekStart, weStr, dias);
      }
      const storeHitMeta = storeMeta > 0 && storeSales >= storeMeta;
      const storeHitPA   = storeAtend > 0 && (storePecas/storeAtend) >= PA_THR;

      for (const emp of bEmps) {
        const tipo  = (emp.cargo||'').toLowerCase();
        const isGer    = /gerente/.test(tipo) && !/^sub/.test(tipo) && !/g\.?\s*vend/.test(tipo) && !/gerente\s+vend/.test(tipo);
        const isGVend  = (/g\.?\s*vend/.test(tipo) || /gerente\s+vend/.test(tipo)) && !/^sub/.test(tipo);
        const isSubGer = /^sub/.test(tipo) && /gerente/.test(tipo);
        const empCfg   = folhaEmpCfgMap[emp.id] || {};
        // Sub-gerente NÃO recebe prêmio de loja por padrão — é vendedor com
        // comissionamento sobre a loja. Só recebe se marcar a flag no config.
        // Supervisor/sócio sai do laço dedicado abaixo (uma linha por loja supervisionada).
        const useStorePremio = !isSupervisorLike(emp) &&
          (isGer || isGVend || empCfg.recebePremiaoLoja);
        const storePremioVal = empCfg.premioLojaValor > 0 ? empCfg.premioLojaValor : PREMIO_GER_W;

        // Verifica se o funcionário trabalhou todos os dias da semana
        // Regra: % diário zerado (férias, admissão no meio, desligamento) = não trabalhou = sem prêmio
        const vacSet = vacDaysOf(emp.id, board, dias);

        // Se admissão não estiver cadastrada, usa a primeira entrada de vsales
        // da semana como fallback (detecta quem começou no meio do mês sem data)
        let effectiveAdmissao = emp.admissao || null;
        if (!effectiveAdmissao) {
          const allEntryDates = [...new Set(dias.map(mkOf))]
            .flatMap(mkX => Object.keys(vsalesAll[`${mkX}-${board}-${emp.id}`]?.entries || {}))
            .sort();
          if (allEntryDates.length > 0) effectiveAdmissao = allEntryDates[0];
        }

        const ausenciaDias = ausenciaDiasMap[emp.id] || new Set();
        const trabalhouSemanaInteira = dias.every(ds => {
          if (vacSet.has(ds))       return false; // férias via toggle Part%
          if (ausenciaDias.has(ds)) return false; // férias/atestado via calendário
          if (!vinculoNoDia(emp, ds, effectiveAdmissao)) return false;
          return true;
        });

        // Prêmio de loja para gerente, gerente vendedor e funcionários com flag no config
        if (useStorePremio && trabalhouSemanaInteira) {
          let val = 0;
          if (storeHitMeta) val += storePremioVal;
          // Caixa ganha só o prêmio da meta da loja — o adicional de PA é de quem vende
          if (storeHitMeta && storeHitPA && !/caixa/.test(tipo)) val += PREMIO_PA_W;
          if (val > 0) {
            premiacaoSemanalGer[emp.id] += val;
            premiacaoSemanalGerDetalhe[emp.id].push({ label: semLabel, valor: val, board });
          }
        }

        // Prêmio individual para vendedor, gerente vendedor e sub-gerente
        if (isGVend || isSubGer || (!isGer && isVend(emp))) {
          if (!trabalhouSemanaInteira) continue;
          const { value: empSales, pecas: empPecas, atend: empAtend } =
            empWeekAgg(emp.id, board, dias);
          const empMeta = empWeekMeta(emp, board, weekStart, weStr, dias);
          if (empMeta > 0 && empSales >= empMeta) {
            let val = PREMIO_VEND_W;
            if (empAtend > 0 && (empPecas/empAtend) >= PA_THR) val += PREMIO_PA_W;
            premiacaoSemanal[emp.id] += val;
            premiacaoSemanalDetalhe[emp.id].push({ label: semLabel, valor: val });
          }
        }
      }

      // Prêmio de loja do supervisor/sócio: uma linha por loja supervisionada
      // que bateu a meta na semana. Sem adicional de PA (regra do gerente).
      if (storeHitMeta) {
        for (const sup of (supervisoresPorLoja[board] || [])) {
          const ausSup = ausenciaDiasMap[sup.id] || new Set();
          const vacSup = vacDaysOf(sup.id, sup.board, dias);
          const trabalhou = dias.every(ds =>
            !vacSup.has(ds) && !ausSup.has(ds) &&
            vinculoNoDia(sup, ds));
          if (!trabalhou) continue;
          const supCfg = folhaEmpCfgMap[sup.id] || {};
          const val = supCfg.premioLojaValor > 0 ? supCfg.premioLojaValor : PREMIO_GER_W;
          premiacaoSemanalGer[sup.id] += val;
          premiacaoSemanalGerDetalhe[sup.id].push({ label: semLabel, valor: val, board });
        }
      }
    }
  }
  return { semanasAvaliadas, premiacaoSemanal, premiacaoSemanalDetalhe, premiacaoSemanalGer, premiacaoSemanalGerDetalhe };
}

// GET /api/folha/:year/:month — retorna dados completos para a folha do mês
app.get('/api/folha/:year/:month', requireAuth, async (req, res) => {
  try {
    const year  = parseInt(req.params.year);
    const month = parseInt(req.params.month);
    const mk    = `${year}-${String(month).padStart(2,'0')}`;
    const db    = await readDB();

    const vsalesAll = db.vsales || {};
    const employees = folhaEmployeesDoMes(db, year, month);

    const isVend = e => e.isVendedor !== false;

    const boards = [...new Set(employees.map(e => e.board))];
    const lojaMetaMap  = {}; // board → soma das metas dos vendedores
    const lojaVendaMap = {}; // board → total vendas loja (mês)

    for (const board of boards) {
      const bEmps = employees.filter(e => e.board === board);
      const bVend = bEmps.filter(isVend); // somente vendedores

      // Meta loja = soma das metas individuais dos vendedores
      lojaMetaMap[board] = bVend.reduce((s, e) => {
        return s + ((vsalesAll[`${mk}-${board}-${e.id}`]?.meta?.mensal) || 0);
      }, 0);

      // Total vendas loja (todos os funcionários da loja)
      lojaVendaMap[board] = bEmps.reduce((s, e) => {
        const vs = vsalesAll[`${mk}-${board}-${e.id}`] || {};
        return s + Object.entries(vs.entries || {})
          .filter(([d]) => d.startsWith(mk))
          .reduce((a,[,en]) => a + (en.value||0), 0);
      }, 0);
    }

    // Monta vsales — cada funcionário usa sua própria meta individual
    const vsales = {};
    for (const emp of employees) {
      const key = `${mk}-${emp.board}-${emp.id}`;
      vsales[emp.id] = vsalesAll[key] || { meta: { mensal: 0 }, entries: {} };
    }

    // Premiação semanal — mesma função que a pauta de reunião consome
    const { premiacaoSemanal, premiacaoSemanalDetalhe, premiacaoSemanalGer, premiacaoSemanalGerDetalhe } =
      calcPremiacaoSemanal(db, year, month, employees);

    // Extras do mês anterior como sugestão para novos lançamentos
    const prevMonth = month === 1 ? 12 : month - 1;
    const prevYear  = month === 1 ? year - 1 : year;
    const prevMk    = `${prevYear}-${String(prevMonth).padStart(2,'0')}`;
    const prevFolha = (db.folhas || {})[prevMk] || {};
    const prevExtras = {};
    // Ajuda de custo é valor fixo mensal — repete do mês anterior
    const prevAjudaCusto = {};
    for (const boardData of Object.values(prevFolha)) {
      for (const [empId, entry] of Object.entries(boardData.entries || {})) {
        // Premiação de balanço é do mês do balanço — não se repete como sugestão
        const extras     = (entry.extras     || []).filter(x => x.nome && x.valor && !/balan[cç]o/i.test(x.nome));
        const extrasDesc = (entry.extrasDesc || []).filter(x => x.nome && x.valor);
        if (extras.length || extrasDesc.length)
          prevExtras[empId] = { extras, extrasDesc };
        const ajuda = (entry.ajudaCustoLojas || []).filter(x => x.board && x.valor);
        if (ajuda.length)
          prevAjudaCusto[empId] = ajuda.map(x => ({ board: x.board, valor: x.valor }));
      }
    }

    // Vendas e meta totais para supervisores (soma das lojas supervisionadas)
    const supervisorVendaMap = {};
    const supervisorMetaMap  = {};
    for (const emp of employees) {
      if (!/supervisor|sócio|socio/i.test(emp.cargo || '')) continue;
      const sBoards = emp.supervisedBoards || [];
      supervisorVendaMap[emp.id] = sBoards.reduce((s, b) => s + (lojaVendaMap[b] || 0), 0);
      supervisorMetaMap[emp.id]  = sBoards.reduce((s, b) => s + (lojaMetaMap[b]  || 0), 0);
    }

    // Faturamento da loja no mês e no anterior — base da premiação de balanço
    // (perda do balanço < 0,5% do faturamento). Soma todo vsales da loja no
    // mês, inclusive de quem já saiu.
    const fatLoja = (mkx, board) => Object.entries(vsalesAll)
      .filter(([k]) => k.startsWith(`${mkx}-${board}-`))
      .reduce((s, [, vs]) => s + Object.entries(vs.entries || {})
        .filter(([d]) => d.startsWith(mkx))
        .reduce((a, [, en]) => a + (en.value || 0), 0), 0);
    const faturamentoLoja = {};
    for (const board of boards)
      faturamentoLoja[board] = { atual: fatLoja(mk, board), anterior: fatLoja(prevMk, board) };

    res.json({
      faturamentoLoja,
      folha:             folhaDoMesComFaltas(db, year, month),
      employees,
      vsales,
      folhaConfig:       db.folhaConfig    || {},
      empConfig:         db.folhaEmpConfig || {},
      folhaMensal:       (db.folhaConfigMensal || {})[mk] || {},
      lojaMetaMap,
      lojaVendaMap,
      supervisorVendaMap,
      supervisorMetaMap,
      premiacaoSemanal,
      premiacaoSemanalDetalhe,
      premiacaoSemanalGer,
      premiacaoSemanalGerDetalhe,
      prevExtras,
      prevAjudaCusto,
      ...(() => {
        const { porEmp, semVinculo } = adiantamentosDoMes(db, year, month);
        return { adiantamentos: porEmp, adiantamentosSemVinculo: semVinculo };
      })(),
      ...(() => {
        const { porEmp, semVinculo } = faltasDoMes(db, year, month);
        return { faltasLoja: porEmp, faltasSemVinculo: semVinculo };
      })(),
      ...(() => {
        const { porEmp, semVinculo, lojas } = dadosLojaDoMes(db, year, month);
        return { dadosLoja: porEmp, dadosLojaSemVinculo: semVinculo, dadosLojaLojas: lojas };
      })(),
      valoresLoja: folhaValoresLoja(db),
      cadastrosSite: await cadastrosSiteDoMes(db, year, month),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Cadastros de produto no site feitos no mês, por login do NEXO — pagos pela
// empresa SITE, por fora, a um valor único por produto (db.folhaCadastroSiteValor).
// Conta só o que o robô considera ativo e completo na LI. Robô fora do ar:
// pessoas null, e a folha usa a foto salva do mês.
async function cadastrosSiteDoMes(db, year, month) {
  const valor = Number(db.folhaCadastroSiteValor) || 0;
  if (!roboToken()) return { valor, pessoas: null };
  const mm = String(month).padStart(2, '0');
  const ultimo = new Date(Date.UTC(Number(year), Number(month), 0)).getUTCDate();
  try {
    const r = await roboFetch(`/cadastros/produtividade?de=${year}-${mm}-01&ate=${year}-${mm}-${ultimo}`, { timeout: 20_000 });
    if (!r.ok) return { valor, pessoas: null };
    const j = await r.json();
    const pessoas = (j.pessoas || []).filter(p => !String(p.pessoa).startsWith('(')).map(p => {
      const login = String(p.pessoa).trim().toLowerCase();
      return { login, nome: (db.users || {})[login]?.label || login,
        novos: p.novos || 0, completados: p.completados || 0, total: p.total || 0, pendentes: p.pendentes || 0 };
    });
    return { valor, pessoas };
  } catch { return { valor, pessoas: null }; }
}

// POST /api/folha/cadastro-site-valor — valor pago por produto cadastrado no site
app.post('/api/folha/cadastro-site-valor', requireAdmin, async (req, res) => {
  try {
    const valor = Math.max(0, Math.round((parseFloat(req.body?.valor) || 0) * 100) / 100);
    const db = await readDB();
    db.folhaCadastroSiteValor = valor;
    await writeDB(db);
    res.json({ valor });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/folha/valores-loja — quadro de valores do Loja em Ação, por loja
// (feriado e extensão por dia; VR, abertura e Instagram por mês). Vale para
// todos os meses; folha já gerada guarda o valor que tinha.
// db.folhaValoresLoja = { [board]: { feriado, extensao, vr, abertura, instagram, at, por } }
const FOLHA_VALORES_BOARDS = ['delrey', 'minas', 'contagem', 'estacao', 'tommy', 'lez', 'site', 'escritorio'];
function folhaValoresLoja(db) {
  const v = db.folhaValoresLoja || {};
  // Formato de 07/10/2026 (um valor para todas as lojas): vira o de cada loja
  if (typeof v.feriado === 'number' || typeof v.instagram === 'number') {
    const { at, por, ...vals } = v;
    return Object.fromEntries(FOLHA_VALORES_BOARDS.map(b => [b, { ...vals, at, por }]));
  }
  return v;
}
app.post('/api/folha/valores-loja', requireAdmin, async (req, res) => {
  try {
    const board = String(req.body?.board || '');
    if (!FOLHA_VALORES_BOARDS.includes(board)) return res.status(400).json({ error: 'Loja inválida' });
    const db = await readDB();
    const v = {};
    for (const k of ['feriado', 'extensao', ...DADOS_LOJA_RESP]) {
      const n = Math.round((parseFloat(req.body?.valores?.[k]) || 0) * 100) / 100;
      if (n < 0 || n > 100000) return res.status(400).json({ error: `Valor inválido: ${k}` });
      v[k] = n;
    }
    db.folhaValoresLoja = { ...folhaValoresLoja(db),
      [board]: { ...v, at: new Date().toISOString(), por: req.session.user?.username || '' } };
    await writeDB(db);
    res.json(db.folhaValoresLoja);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/folha/:year/:month/mensal — salva config mensal (dias úteis, dom/feriados)
app.post('/api/folha/:year/:month/mensal', requireAuth, async (req, res) => {
  try {
    const year  = parseInt(req.params.year);
    const month = parseInt(req.params.month);
    const mk    = `${year}-${String(month).padStart(2,'0')}`;
    const db    = await readDB();
    if (!db.folhaConfigMensal) db.folhaConfigMensal = {};
    db.folhaConfigMensal[mk] = {
      diasUteis:        parseInt(req.body.diasUteis)        || 22,
      domingosFeriados: parseInt(req.body.domingosFeriados) || 4,
    };
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/folha/:year/:month — salva dados da folha do mês
app.post('/api/folha/:year/:month', requireAuth, async (req, res) => {
  try {
    const year  = parseInt(req.params.year);
    const month = parseInt(req.params.month);
    const mk    = `${year}-${String(month).padStart(2,'0')}`;
    const db    = await readDB();
    if (!db.folhas) db.folhas = {};
    if (!db.folhas[mk]) db.folhas[mk] = {};
    const bloqueadas = [];
    const entriesBloqueadas = [];
    for (const [board, boardData] of Object.entries(req.body || {})) {
      if (!boardData) continue;
      if (!db.folhas[mk][board]) db.folhas[mk][board] = {};
      // Folha encerrada é histórico: nenhuma entry pode ser reescrita enquanto
      // ela estiver fechada. A única gravação aceita é a própria reabertura
      // (encerrada: false), que precisa vir explícita no mesmo payload.
      const estaEncerrada = db.folhas[mk][board].encerrada === true;
      const reabrindo     = boardData.encerrada === false;
      if (boardData.entries && estaEncerrada && !reabrindo) {
        bloqueadas.push(board);
      } else if (boardData.entries) {
        if (!db.folhas[mk][board].entries) db.folhas[mk][board].entries = {};
        const alvo = db.folhas[mk][board].entries;
        for (const [empId, entry] of Object.entries(boardData.entries)) {
          // Mesma regra, um nível abaixo: colaborador com folha individual
          // encerrada (rescisão fechada antes da folha do resto da loja) é
          // histórico. Só passa a própria reabertura, explícita no payload.
          if (alvo[empId]?.encerrada === true && entry?.encerrada !== false) {
            entriesBloqueadas.push(`${board}/${empId}`);
            continue;
          }
          alvo[empId] = entry;
        }
      }
      // Foto do mês dos cadastros do site (folha da empresa SITE); fechada não muda
      if (boardData.cadastrosSite && (!estaEncerrada || reabrindo))
        db.folhas[mk][board].cadastrosSite = boardData.cadastrosSite;
      if ('encerrada' in boardData) db.folhas[mk][board].encerrada = boardData.encerrada;
    }
    await writeDB(db);
    if (bloqueadas.length)
      console.warn(`[folha ${mk}] gravação recusada — folha encerrada: ${bloqueadas.join(', ')}`);
    if (entriesBloqueadas.length)
      console.warn(`[folha ${mk}] entry recusada — folha individual encerrada: ${entriesBloqueadas.join(', ')}`);
    res.json({ ok: true, bloqueadas, entriesBloqueadas });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/folha/:year/:month/export — gera Excel da folha
app.get('/api/folha/:year/:month/export', requireAuth, async (req, res) => {
  try {
    const year  = parseInt(req.params.year);
    const month = parseInt(req.params.month);
    const mk    = `${year}-${String(month).padStart(2,'0')}`;
    const board = req.query.board; // loja específica ou todas
    const db    = await readDB();
    const folha = folhaDoMesComFaltas(db, year, month);
    const savedFolhaEmpIds = new Set(
      Object.values(folha).flatMap(bd => Object.keys(bd.entries || {}).map(Number))
    );
    const employees = (db.employees || []).filter(e => !e.inativo || savedFolhaEmpIds.has(e.id))
      .map(e => comLojaDoMes(e, `${year}-${String(month).padStart(2, '0')}`));

    const MONTHS_PT = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho',
                       'Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
    const mesLabel = `${MONTHS_PT[month-1]} ${year}`;

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Gestão Lojas';

    const bFmt = v => {
      if (!v && v !== 0) return '';
      return Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    };

    // Determina quais lojas exportar
    const boardsToExport = board ? [board] : Object.keys(folha);

    for (const bk of boardsToExport) {
      const lojaData = folha[bk];
      if (!lojaData?.entries) continue;

      const lojaEmps = employees.filter(e => e.board === bk);

      // Sheet TOTAL para a loja
      const totalSheet = wb.addWorksheet(`TOTAL-${bk.toUpperCase()}`);
      totalSheet.addRow(['FUNCIONÁRIO', 'BANCO', 'AG', 'CONTA', 'INSS', 'TOTAL LÍQUIDO', 'PROVENTOS', 'POR FORA', 'TOTAL GERAL']);
      let totalLiq = 0, totalProv = 0, totalFora = 0;

      for (const emp of lojaEmps) {
        const entry = lojaData.entries[emp.id];
        if (!entry) continue;
        const fora = Number(entry.totalFora) || 0;
        totalSheet.addRow([
          emp.apelido || emp.name,
          emp.banco || '',
          '',
          emp.conta || '',
          bFmt(entry.inss),
          bFmt(entry.liquido),
          bFmt(entry.proventos),
          fora ? bFmt(fora) : '',
          bFmt((entry.liquido || 0) + fora),
        ]);
        totalLiq  += (entry.liquido  || 0);
        totalProv += (entry.proventos || 0);
        totalFora += fora;
      }
      totalSheet.addRow(['TOTAL', '', '', '', '', bFmt(totalLiq), bFmt(totalProv),
                         bFmt(totalFora), bFmt(totalLiq + totalFora)]);

      // Sheet por funcionário
      for (const emp of lojaEmps) {
        const entry = lojaData.entries[emp.id];
        if (!entry) continue;

        const sheetName = (emp.apelido || emp.name).substring(0, 31).replace(/[:\\\/\?\*\[\]]/g, '');
        const ws = wb.addWorksheet(sheetName);

        ws.addRow([emp.name]);
        ws.addRow(['MÊS', mesLabel, 'CARGO', emp.cargo]);
        ws.addRow([]);

        ws.addRow(['PROVENTOS', '', 'VALOR']);
        const addProv = (label, value) => {
          if (!value && value !== 0) return;
          if (value === 0 && !['TOTAL PROVENTOS'].includes(label)) return;
          ws.addRow([label, '', bFmt(value)]);
        };

        const isCaixa = /caixa|opcx/i.test(emp.cargo || '');
        if (isCaixa) {
          addProv('FIXO', entry.fixo);
          addProv('QUEBRA CAIXA', entry.quebra);
        } else {
          addProv('VENDAS', entry.vendas);
          addProv(`COMISSÃO CONTAB (${(entry.comissaoPct||0).toFixed(2)}%)`, entry.comissaoContab);
          addProv('DSR', entry.dsr);
          addProv('PRÊMIO', entry.premio);
          if (entry.fixo) addProv('SALÁRIO FIXO', entry.fixo);
          // No sub-gerente a comissão da loja já está dentro de COMISSÃO CONTAB + DSR + PRÊMIO
          if (entry.comissaoLoja && entry.tipo !== 'sub') addProv('COMISSÃO LOJA', entry.comissaoLoja);
          if (entry.gmComplement) addProv('GARANTIA SURFERS', entry.gmComplement);
        }
        if (entry.feriado) addProv('FERIADO', entry.feriado);
        // Ajuda de custo do supervisor/sócio — uma linha por empresa
        const AJUDA_LABEL = { site: 'ESCRITÓRIO', estacao: 'ESTAÇÃO', delrey: 'DEL REY', lez: 'LEZ A LEZ' };
        for (const aj of (entry.ajudaCustoLojas || [])) {
          if (aj.valor) addProv(`AJUDA DE CUSTO ${AJUDA_LABEL[aj.board] || (aj.board || '').toUpperCase()}`, aj.valor);
        }
        for (const ex of (entry.extras || [])) {
          if (ex.nome && ex.valor) addProv(ex.nome, ex.valor);
        }
        ws.addRow(['PROVENTOS', '', bFmt(entry.proventos)]);

        ws.addRow([]);
        ws.addRow(['DESCONTOS', '', 'VALOR']);
        const addDesc = (label, value) => {
          if (!value) return;
          ws.addRow([label, '', bFmt(value)]);
        };
        addDesc('VALE COMPRAS', entry.valeCompras);
        addDesc('ADIANTAMENTO', entry.adiantamento);
        addDesc(entry.faltas ? `FALTAS (${entry.faltas})` : 'FALTAS', entry.faltasValor);
        addDesc('INSS', entry.inss);
        addDesc('IR FP', entry.irpf);
        addDesc('VALE TRANSPORTE', entry.vt);
        if (entry.arredondamento) ws.addRow(['ARRED.', '', bFmt(entry.arredondamento)]);
        for (const ex of (entry.extrasDesc || [])) {
          if (ex.nome && ex.valor) addDesc(ex.nome, ex.valor);
        }
        ws.addRow(['TOTAL DESCONTOS', '', bFmt(entry.totalDescontos)]);

        ws.addRow([]);
        ws.addRow(['LÍQUIDO', '', bFmt(entry.liquido)]);

        // Pagamento por fora — só na planilha interna, nunca na contabilidade
        const foraRows = (entry.fora || []).filter(f => Number(f.valor));
        if (foraRows.length) {
          ws.addRow([]);
          ws.addRow(['POR FORA (não declarado)', '', 'VALOR']);
          for (const f of foraRows) ws.addRow([f.nome || 'COMPLEMENTO', '', bFmt(f.valor)]);
          ws.addRow(['TOTAL POR FORA', '', bFmt(entry.totalFora)]);
          ws.addRow([]);
          ws.addRow(['TOTAL GERAL', '', bFmt((entry.liquido || 0) + (Number(entry.totalFora) || 0))]);
        }
      }
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="folha-${mk}${board?'-'+board:''}.xlsx"`);
    await wb.xlsx.write(res);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/folha/:year/:month/contabilidade — planilha contabilidade (1 sheet por loja)
app.get('/api/folha/:year/:month/contabilidade', requireAuth, async (req, res) => {
  try {
    const year  = parseInt(req.params.year);
    const month = parseInt(req.params.month);
    const mk    = `${year}-${String(month).padStart(2,'0')}`;
    const board = req.query.board;
    const db    = await readDB();
    const folha = folhaDoMesComFaltas(db, year, month);
    const savedFolhaEmpIds2 = new Set(
      Object.values(folha).flatMap(bd => Object.keys(bd.entries || {}).map(Number))
    );
    const employees = (db.employees || []).filter(e => !e.inativo || savedFolhaEmpIds2.has(e.id))
      .map(e => comLojaDoMes(e, `${year}-${String(month).padStart(2, '0')}`));

    const MONTHS_PT = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho',
                       'Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
    const mesLabel = `${MONTHS_PT[month-1]} ${year}`;

    const BOARDS_LABEL = {
      delrey:'DEL REY', minas:'MINAS', contagem:'CONTAGEM',
      estacao:'ESTAÇÃO', tommy:'TOMMY', lez:'LEZ A LEZ',
      escritorio:'ESCRITÓRIO',
    };

    const r2 = v => Math.round((parseFloat(v)||0)*100)/100;
    const n2 = v => r2(v) || null;  // número real (null = célula em branco)

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Gestão Lojas';

    const boardsToExport = board ? [board] : Object.keys(BOARDS_LABEL);

    for (const bk of boardsToExport) {
      const lojaData = folha[bk];
      if (!lojaData?.entries) continue;

      const lojaEmps = employees.filter(e => e.board === bk);
      const shName = (BOARDS_LABEL[bk] || bk.toUpperCase()).substring(0,31);
      const ws = wb.addWorksheet(shName);

      // Title
      ws.addRow([`CONTABILIDADE — ${BOARDS_LABEL[bk]||bk.toUpperCase()} — ${mesLabel}`]);
      ws.getRow(1).font = { bold: true, size: 12 };
      ws.addRow([]);

      // Header — cada desconto na sua coluna. A antiga DESC. mandava o total,
      // repetindo o que AD e VALE já diziam; saiu. OUTROS DESC. é o resto:
      // INSS, IR, arredondamento, falta e lançamento avulso sem coluna própria.
      // A    B      C     D     E    F          G    H       I   J        K      L       M            N   O   P     Q       R       S               T             U
      // NOME CARGO  FIXO  Q.CX  S.F  COMISSÕES  DSR  PRÊMIO  GM  FERIADO  PREM.  T+PREM  VERIFICAÇÃO  OK  AD  VALE  MAX.VT  FALTAS  PLANO DE SAÚDE  OUTROS DESC.  OBS
      const headers = ['NOME','CARGO','FIXO','Q.CX','S.F','COMISSÕES','DSR','PRÊMIO','GM','FERIADO','PREM.','T+PREM','VERIFICAÇÃO','OK','AD','VALE','MAX. VT','FALTAS','PLANO DE SAÚDE','OUTROS DESC.','OBSERVAÇÕES'];
      ws.addRow(headers);
      const hRow = ws.getRow(3);
      hRow.font = { bold: true, color: { argb: 'FFE6EDF3' } };
      hRow.fill = { type:'pattern', pattern:'solid', fgColor:{argb:'FF21262D'} };
      hRow.eachCell(c => { c.border = { bottom:{style:'thin',color:{argb:'FF30363D'}} }; });

      // Widths: text cols = 5(S.F) 14(OK) 18(FALTAS) 21(OBS)
      ws.getColumn(1).width = 22;
      ws.getColumn(2).width = 14;
      ws.getColumn(5).width = 5;
      ws.getColumn(14).width = 5;
      ws.getColumn(18).width = 18;
      ws.getColumn(21).width = 22;
      const numCols = [3,4,6,7,8,9,10,11,12,13,15,16,17,19,20];
      numCols.forEach(i => { ws.getColumn(i).width = 12; ws.getColumn(i).numFmt = '#,##0.00'; });
      ws.getColumn(19).width = 16;  // "PLANO DE SAÚDE" e "OUTROS DESC." não
      ws.getColumn(20).width = 14;  // cabem em 12

      const folhaEmpCfg = db.folhaEmpConfig || {};

      let sumFixo=0, sumQcx=0, sumCom=0, sumDsr=0, sumPremio=0,
          sumGm=0, sumFer=0, sumPrem=0, sumTotal=0,
          sumAd=0, sumVc=0, sumPs=0, sumOut=0, sumVt=0;

      for (const emp of lojaEmps) {
        const entry = lojaData.entries[emp.id];
        if (!entry) continue;

        // Valores DECLARADOS: o que é pago por fora já foi abatido do componente
        // de origem (fixoDeclarado / comissaoContab) e de entry.proventos.
        const fixo      = r2(entry.fixoDeclarado != null ? entry.fixoDeclarado : (entry.fixo || 0));
        const qcx       = r2(entry.quebra         || 0);
        const comissoes = r2(entry.comissaoContab || 0);
        const dsr       = r2(entry.dsr            || 0);
        const premio    = r2(entry.premio         || 0);
        const gm        = r2(entry.gmComplement   || 0);
        const feriado   = r2(entry.feriado        || 0);
        const tTotal    = r2(entry.proventos      || 0);
        // PREM. = tudo além das colunas fixas (premiação semanal + comissão loja + extras)
        const prem      = r2(tTotal - fixo - qcx - comissoes - dsr - premio - gm - feriado);
        const verif     = r2(fixo + qcx + comissoes + dsr + premio + gm + feriado + prem);
        const ok        = Math.abs(tTotal - verif) < 0.02 ? 'OK' : '⚠';
        const sf        = gm > 0 ? 'GM' : '';
        const fc        = folhaEmpCfg[emp.id] || {};

        const ad        = r2(entry.adiantamento || 0);
        const vale      = r2(entry.valeCompras  || 0);
        const vtVal     = r2(fc.maxVT           || 0);

        // Plano de saúde é linha de desconto solta na folha, com nome livre.
        // Sai pelo nome, como as faltas, e ganha coluna própria na planilha.
        const _norm = s => String(s || '').trim().toUpperCase()
          .normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ');
        const ehPlanoSaude = nome => {
          const n = _norm(nome);
          return (n.includes('PLANO') && n.includes('SAUDE')) || /^P\.?\s*S\.?$/.test(n);
        };
        const planoSaude = r2((entry.extrasDesc || [])
          .filter(x => ehPlanoSaude(x.nome))
          .reduce((s, x) => s + (parseFloat(x.valor) || 0), 0));

        // Sobra: INSS, IR, arredondamento, falta e avulso sem coluna própria.
        // Nada de desconto some da planilha, e nada aparece em duas colunas.
        const outros = r2((entry.totalDescontos || 0)
          - r2(entry.vt || 0) - ad - vale - planoSaude);

        // Férias do mês vão para OBSERVAÇÕES: explicam por que fixo e comissão
        // de loja saíram proporcionais, sem virar verba nenhuma na planilha.
        const fer = entry.ferias;
        const dm  = iso => iso ? `${iso.slice(8,10)}/${iso.slice(5,7)}` : '';
        const obs = (fer?.ativo && fer.ini && fer.fim)
          ? `Férias ${dm(fer.ini)} a ${dm(fer.fim)}` : '';

        // FALTAS é coluna de texto: leva as datas do campo da folha e também as
        // linhas de desconto escritas como "FALTA 27/08", que era como se
        // anotava antes do campo existir. O valor descontado vai junto, como
        // nota — a coluna é de texto, o dinheiro fica na folha.
        const faltasExtras = (entry.extrasDesc || [])
          .map(x => String(x.nome || ''))
          .filter(nome => /^\s*faltas?\b/i.test(nome))
          .map(nome => nome.replace(/^\s*faltas?\s*[:\-–]?\s*/i, '').trim() || nome.trim())
          .filter(Boolean);
        const faltasTxt = [String(entry.faltas || '').trim(), ...faltasExtras]
          .filter(Boolean).join(' · ');
        const faltasVal = r2(entry.faltasValor || 0);
        const faltas = [
          faltasTxt,
          faltasVal ? `R$ ${faltasVal.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}` : '',
        ].filter(Boolean).join(' — ') || null;

        const empRow = ws.addRow([
          emp.apelido || emp.name, emp.cargo,
          n2(fixo), n2(qcx), sf||null,
          n2(comissoes), n2(dsr), n2(premio),
          n2(gm)||null, n2(feriado)||null, n2(prem)||null,
          n2(tTotal), n2(verif), ok,
          n2(ad)||null, n2(vale)||null, n2(vtVal)||null,
          faltas, n2(planoSaude)||null, n2(outros)||null, obs,
        ]);
        empRow.getCell(14).font = { bold: true, color: { argb: ok==='OK'?'FF3FB950':'FFF85149' } };
        if (sf) empRow.getCell(5).font = { bold: true, color: { argb: 'FFD29922' } };

        sumFixo+=fixo; sumQcx+=qcx; sumCom+=comissoes; sumDsr+=dsr;
        sumPremio+=premio; sumGm+=gm; sumFer+=feriado; sumPrem+=prem;
        sumTotal+=tTotal; sumAd+=ad; sumVc+=vale;
        sumPs+=planoSaude; sumOut+=outros; sumVt+=vtVal;
      }

      // Totals row
      const totRow = ws.addRow([
        'TOTAL','',
        r2(sumFixo), r2(sumQcx), '',
        r2(sumCom), r2(sumDsr), r2(sumPremio),
        r2(sumGm)||null, r2(sumFer)||null, r2(sumPrem)||null,
        r2(sumTotal), r2(sumTotal), '',
        r2(sumAd)||null, r2(sumVc)||null, r2(sumVt)||null,
        null, r2(sumPs)||null, r2(sumOut)||null, '',
      ]);
      totRow.font = { bold: true };
      totRow.eachCell(c => { c.border = { top:{style:'thin',color:{argb:'FF30363D'}} }; });
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="contabilidade-${mk}${board?'-'+board:''}.xlsx"`);
    await wb.xlsx.write(res);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// ── API interna do app CRM (crm-lojas) ─────────────────────────────────────
// Servidor a servidor, sem sessão: o CRM manda o token em x-crm-token. Sem
// CRM_INTERNAL_TOKEN configurado a API inteira fica fechada.
function requireCrmToken(req, res, next) {
  const esperado = process.env.CRM_INTERNAL_TOKEN || '';
  const veio     = String(req.get('x-crm-token') || '');
  const ok = esperado.length >= 24 && veio.length === esperado.length &&
             crypto.timingSafeEqual(Buffer.from(veio), Buffer.from(esperado));
  if (!ok) return res.status(401).json({ error: 'Token inválido' });
  next();
}

// Perfil no CRM a partir do usuário do gestão (mesma regra do requireAdmin)
function perfilCrm(u) {
  if (!u.board) return (u.lojas && u.lojas.length) ? 'supervisor' : 'admin';
  return u.board === 'escritorio' ? 'escritorio' : 'gerente';
}

app.post('/api/internal/crm/auth', requireCrmToken, (req, res) => {
  const key  = String(req.body?.username || '').toLowerCase();
  const user = readUsers()[key];
  if (!user || !senhaConfere(user, req.body?.password))
    return res.status(401).json({ error: 'Usuário ou senha incorretos' });
  if (user.suspenso) return res.status(403).json({ error: 'Acesso suspenso. Fale com o administrador.' });
  migrarSenha(key, req.body.password);
  res.json({ username: key, label: user.label || key, board: user.board || null,
             lojas: user.lojas || null, perfil: perfilCrm(user) });
});

app.get('/api/internal/crm/config', requireCrmToken, (req, res) => {
  const lojas = Object.keys(JSON.parse(process.env.MICROVIX_LOJAS || '{}'))
    .filter(b => b !== 'site')
    .map(b => ({ board: b, label: BOARDS_LABEL[b] || b.toUpperCase() }));
  const grupos = crmFeed.gruposDeCadastro().map(g => ({ id: g.id, boards: g.boards }));
  res.json({ lojas, grupos });
});

app.get('/api/internal/crm/vendedores', requireCrmToken, async (req, res) => {
  const db = await readDB();
  res.json((db.employees || []).filter(e => e.board && e.board !== 'site').map(e => ({
    id: e.id, nome: e.name, apelido: e.apelido || '', board: e.board, cargo: e.cargo || '',
    microvixCod: e.microvixCod || '', isVendedor: e.isVendedor !== false,
    omniChannel: !!e.omniChannel, inativo: !!e.inativo,
  })));
});

for (const [rota, col] of [['vendas', 'crm_vendas'], ['clientes', 'crm_clientes']]) {
  app.get(`/api/internal/crm/${rota}`, requireCrmToken, async (req, res) => {
    if (!mongoDb) return res.status(503).json({ error: 'MongoDB não configurado' });
    const limite = Math.min(parseInt(req.query.limite) || 2000, 5000);
    try { res.json(await crmFeed.lerDelta(mongoDb, col, req.query.cursor, limite)); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
}

app.post('/api/internal/crm/clientes/sync', requireCrmToken, async (req, res) => {
  if (!mongoDb) return res.status(503).json({ error: 'MongoDB não configurado' });
  if (req.body?.completo === true) await crmFeed.zerarCursorClientes(mongoDb);
  crmFeed.syncClientes(mongoDb).catch(e => console.error('[CRM feed] clientes:', e.message));
  res.json({ ok: true, iniciado: true });
});

app.post('/api/internal/crm/vendas/backfill', requireCrmToken, async (req, res) => {
  if (!mongoDb) return res.status(503).json({ error: 'MongoDB não configurado' });
  const { dtIni, dtFin, boards } = req.body || {};
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dtIni || '') || !/^\d{4}-\d{2}-\d{2}$/.test(dtFin || '') || dtIni > dtFin)
    return res.status(400).json({ error: 'dtIni e dtFin (YYYY-MM-DD) obrigatórios' });
  try {
    const db = await readDB();
    res.json(await crmFeed.backfillVendas(mongoDb, db.employees || [], dtIni, dtFin, boards));
  } catch (e) { res.status(409).json({ error: e.message }); }
});

app.get('/api/internal/crm/status', requireCrmToken, async (req, res) => {
  if (!mongoDb) return res.status(503).json({ error: 'MongoDB não configurado' });
  const [vendas, clientes, estado] = await Promise.all([
    mongoDb.collection('crm_vendas').estimatedDocumentCount(),
    mongoDb.collection('crm_clientes').estimatedDocumentCount(),
    mongoDb.collection('crm_feed_estado').find().toArray(),
  ]);
  res.json({ vendas, clientes, estado, backfill: crmFeed.statusBackfill() });
});

// ── Login do robô do site (integracao-site) ────────────────────────────────
// O painel do robô entra com o usuário e a senha do gestão. Servidor a servidor:
// o robô manda o SERVICE_TOKEN dele em x-robo-token, que tem que ser igual a
// ROBO_SITE_TOKEN daqui. Mesma regra do manual de produtos do site: admin e
// escritório entram; supervisor e loja não.
app.post('/api/internal/robo-site/auth', (req, res) => {
  const esperado = process.env.ROBO_SITE_TOKEN || '';
  const veio     = String(req.get('x-robo-token') || '');
  const tokenOk  = esperado.length >= 24 && veio.length === esperado.length &&
                   crypto.timingSafeEqual(Buffer.from(veio), Buffer.from(esperado));
  if (!tokenOk) return res.status(401).json({ error: 'Token inválido' });
  const key  = String(req.body?.username || '').toLowerCase().trim();
  const user = readUsers()[key];
  // Diz ao robô qual dos dois falhou (só ele chama esta rota, com o token)
  // (o IP registrado é o do robô: a pessoa entrou pela tela do NEXO)
  const nexo = (ok, motivo) => registrarAcesso(req, { usuario: key, origem: 'NEXO', ok, ...(motivo ? { motivo } : {}) });
  if (!user) { nexo(false, 'usuário não existe'); return res.status(401).json({ error: `Usuário "${key}" não existe no gestão`, motivo: 'usuario' }); }
  if (!senhaConfere(user, req.body?.password)) {
    nexo(false, 'senha errada');
    return res.status(401).json({ error: 'Senha não confere com a do gestão', motivo: 'senha' });
  }
  if (user.suspenso) { nexo(false, 'suspenso'); return res.status(403).json({ error: 'Acesso suspenso. Fale com o administrador.' }); }
  if (user.board ? !['escritorio', 'site'].includes(user.board) : (user.lojas && user.lojas.length)) {
    nexo(false, 'sem permissão no NEXO');
    return res.status(403).json({ error: 'O robô do site é só para o escritório, a loja Site e o administrador' });
  }
  nexo(true);
  migrarSenha(key, req.body.password);
  res.json({ username: key, label: user.label || key, perfil: perfilRobo(user) });
});

// ── NEXO (robô do site): atalho, aviso de faturamento e janela da loja ──────
// O robô fica em outro serviço (integracao-site). Daqui saem três coisas:
//   /nexo                 entra no painel do robô já logado (bilhete assinado de 60 s)
//   /api/site/...         a janela "Pedidos do site" da loja e o aviso do adm/escritório,
//                         lidos do robô servidor a servidor (Bearer ROBO_SITE_TOKEN)
// Fluxo: pedido pago → a loja que tem a peça transfere para o SITE → o escritório
// fatura pela empresa 6 e anexa a etiqueta → a loja imprime nota e etiqueta,
// posta e informa o rastreio → o pedido é finalizado.
const roboBase = () => (process.env.ROBO_SITE_URL || 'https://integracao-site.onrender.com').replace(/\/+$/, '');
const roboToken = () => process.env.ROBO_SITE_TOKEN || '';
const ehAdminOuEscritorio = u => !!u && (u.board ? u.board === 'escritorio' : !(u.lojas && u.lojas.length));

async function roboFetch(caminho, opts = {}) {
  return fetch(roboBase() + caminho, { ...opts, headers: { Authorization: `Bearer ${roboToken()}`, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(opts.timeout || 60_000) });
}

// Mesmo formato do cookie de sessão do robô: base64url(json).hmac
// Perfil no NEXO: escritório, loja Site (funcionário do site: só o NEXO, nada do gestão) ou admin
function perfilRobo(u) {
  return u.board === 'escritorio' ? 'escritorio' : u.board === 'site' ? 'site' : 'admin';
}

function bilheteRobo(u) {
  const corpo = Buffer.from(JSON.stringify({ u: u.username, n: u.label || u.username,
    p: perfilRobo(u), exp: Date.now() + 60_000 })).toString('base64url');
  return `${corpo}.${crypto.createHmac('sha256', roboToken()).update(corpo).digest('base64url')}`;
}

app.get('/nexo', (req, res) => {
  const u = req.session?.user;
  if (!u) return res.redirect('/');
  if (!(ehAdminOuEscritorio(u) || u.board === 'site') || !roboToken()) return res.redirect(roboBase() + '/painel');
  const ir = /^[a-z]+$/.test(String(req.query.ir || '')) ? req.query.ir : '';
  res.redirect(`${roboBase()}/sso?t=${encodeURIComponent(bilheteRobo(u))}${ir ? '&ir=' + ir : ''}`);
});

// Qual janela o usuário vê: a loja dele, o escritório (SITE e pedidos divididos) ou tudo (adm)
function lojaSiteDoUsuario(u) {
  if (!u.board) return null;
  return u.board;
}

app.get('/api/site/pedidos', requireAuth, async (req, res) => {
  const u = req.session.user;
  if (!roboToken()) return res.json({ lista: [], desligado: true });
  try {
    const loja = lojaSiteDoUsuario(u);
    const r = await roboFetch('/loja/pedidos' + (loja ? '?loja=' + encodeURIComponent(loja) : ''));
    if (!r.ok) return res.status(502).json({ error: `robô respondeu HTTP ${r.status}` });
    let { lista } = await r.json();
    // Supervisor: só as lojas dele
    if (!u.board && u.lojas && u.lojas.length) lista = lista.filter(p => u.lojas.includes(p.posta) || p.transferir.some(t => u.lojas.includes(t.empresa)));
    res.json({ lista, loja });
  } catch (e) { res.status(502).json({ error: 'robô do site fora do ar: ' + e.message }); }
});

app.get('/api/site/pendencias', requireAuth, async (req, res) => {
  if (!ehAdminOuEscritorio(req.session.user) || !roboToken()) return res.json(null);
  try {
    const r = await roboFetch('/envio/pendencias', { timeout: 30_000 });
    res.status(r.ok ? 200 : 502).json(r.ok ? await r.json() : { error: `robô respondeu HTTP ${r.status}` });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// A loja só mexe no pedido que ela posta — ou, no pedido dividido, em que ela tem peça
// (souQuemPosta, calculado pelo robô para a loja) — adm e escritório em todos
async function pedidoSiteDoUsuario(u, numero) {
  const loja = lojaSiteDoUsuario(u);
  const r = await roboFetch('/loja/pedidos' + (loja ? '?loja=' + encodeURIComponent(loja) : ''));
  if (!r.ok) return null;
  const p = (await r.json()).lista.find(x => String(x.numero) === String(numero));
  if (!p) return null;
  return ehAdminOuEscritorio(u) || p.posta === u.board || (u.board && p.souQuemPosta) ? p : null;
}

for (const tipo of ['danfe', 'etiqueta']) {
  app.get(`/api/site/pedidos/:numero/${tipo}`, requireAuth, async (req, res) => {
    try {
      const p = await pedidoSiteDoUsuario(req.session.user, req.params.numero);
      if (!p) return res.status(404).send('Pedido não encontrado para a sua loja');
      const r = await roboFetch(`/pedido/${tipo}?numero=${encodeURIComponent(req.params.numero)}`);
      if (!r.ok) return res.status(r.status).send((await r.json().catch(() => ({}))).erro || 'Ainda não disponível');
      res.setHeader('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
      if (r.headers.get('content-disposition')) res.setHeader('Content-Disposition', r.headers.get('content-disposition'));
      res.send(Buffer.from(await r.arrayBuffer()));
    } catch (e) { res.status(502).send('Robô do site fora do ar: ' + e.message); }
  });
}

app.post('/api/site/pedidos/:numero/rastreio', requireAuth, async (req, res) => {
  try {
    const u = req.session.user;
    const p = await pedidoSiteDoUsuario(u, req.params.numero);
    if (!p) return res.status(404).json({ error: 'Pedido não encontrado para a sua loja' });
    const r = await roboFetch('/pedido/rastreio', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ numero: Number(req.params.numero), codigo: req.body?.codigo, quem: u.username,
        maoPropria: req.body?.maoPropria === true }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(r.status).json({ error: j.erro || `robô respondeu HTTP ${r.status}` });
    res.json(j);
  } catch (e) { res.status(502).json({ error: 'Robô do site fora do ar: ' + e.message }); }
});

// ── CRM ────────────────────────────────────────────────────────────────────
// O botão CRM abre o app crm-lojas direto: tudo o que o dashboard daqui
// mostrava está no Painel de lá. Os números do card CRM do painel vêm da API
// interna do CRM (mesmo token do feed). Admin, escritório e supervisor veem as
// suas lojas; o gerente, só a dele.
const crmBase = () => (process.env.CRM_URL || 'https://crm-lojas.onrender.com').replace(/\/+$/, '');
app.get('/crm', (req, res) => res.redirect(crmBase() + '/'));

function lojasCrmDoUsuario(u) {
  const microvix = Object.keys(JSON.parse(process.env.MICROVIX_LOJAS || '{}')).filter(b => b !== 'site');
  if (!u.board || u.board === 'escritorio') return (u.lojas && u.lojas.length) ? u.lojas.filter(b => microvix.includes(b)) : microvix;
  return microvix.includes(u.board) ? [u.board] : [];
}

const _crmDashCache = new Map();   // 2 min: o painel recarrega e o CRM não sofre
// Números do CRM (cadastro nas vendas, campanhas, ranking) das lojas e período
async function crmDashboard(lojas, de, ate) {
  const qs = new URLSearchParams({ lojas: lojas.join(',') });
  if (/^\d{4}-\d{2}-\d{2}$/.test(de || '')) qs.set('de', de);
  if (/^\d{4}-\d{2}-\d{2}$/.test(ate || '')) qs.set('ate', ate);
  const chave = qs.toString();
  const c = _crmDashCache.get(chave);
  if (c && Date.now() - c.at < 120_000) return c.dados;
  const r = await fetch(`${crmBase()}/api/internal/dashboard?${chave}`, {
    headers: { 'x-crm-token': (process.env.CRM_INTERNAL_TOKEN || '').trim() },
    signal: AbortSignal.timeout(60000),
  });
  const dados = await r.json().catch(() => ({ error: `CRM respondeu ${r.status}` }));
  if (!r.ok) throw new Error(dados.error || `CRM respondeu ${r.status}`);
  _crmDashCache.set(chave, { at: Date.now(), dados });
  return dados;
}

app.get('/api/crm/dashboard', requireAuth, async (req, res) => {
  const u = req.session.user;
  const permitidas = lojasCrmDoUsuario(u);
  const pedidas = String(req.query.loja || '').split(',').filter(b => permitidas.includes(b));
  const lojas = pedidas.length ? pedidas : permitidas;
  if (!lojas.length) return res.json({ semLojas: true, permitidas: [] });
  try {
    res.json({ ...(await crmDashboard(lojas, req.query.de, req.query.ate)), permitidas });
  } catch (e) {
    res.status(502).json({ error: 'CRM indisponível: ' + e.message });
  }
});

// ══════════════════════════════════════════════════════════════════════════
// MÓDULO: CONFERÊNCIA DE CAIXA — ESCRITÓRIO
// ══════════════════════════════════════════════════════════════════════════

// Middleware: permite escritório e admin
function requireEscritorioOrAdmin(req, res, next) {
  if (!req.session?.user) return res.status(401).json({ error: 'Não autenticado' });
  if (sessaoSuspensa(req, res)) return;
  const b = req.session.user.board;
  if (b && b !== 'escritorio') return res.status(403).json({ error: 'Acesso restrito ao escritório' });
  next();
}

// GET /conferencia — serve a página
app.get('/conferencia', requireEscritorioOrAdmin, (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'conferencia.html')));

// GET /api/conferencia/regras — retorna regras por loja
app.get('/api/conferencia/regras', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.confRegras || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/conferencia/regras — salva regras por loja
// body: { delrey: { parcelaMin: 50, descontoMaxItem: 10, descontoMaxVenda: 15 }, ... }
app.put('/api/conferencia/regras', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    db.confRegras = req.body;
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/conferencia/taxas — retorna tabela de taxas de cartão por bandeira/parcelas
app.get('/api/conferencia/taxas', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.confTaxas || {});
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/conferencia/taxas — salva tabela de taxas
app.put('/api/conferencia/taxas', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    db.confTaxas = req.body;
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Consolida todas as lojas no período: desconto e CMV por loja e por vendedor,
// mais a taxa de maquineta. Usado pelo dashboard da Conferência e pelo ranking
// de campanhas por loja.
async function computeConferenciaDashboard(dtIni, dtFin) {
  { // bloco só preserva a indentação de quando isto era o try da rota
    const lojas   = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    // O Site entra em tudo menos no detalhamento por modalidade (porTaxa), que
    // é o mix das maquinetas das lojas físicas.
    const BOARDS  = ['delrey','minas','contagem','estacao','tommy','surfers','site'];
    const parseBR = s => { const t = String(s||'').trim(); if (!t) return 0; return t.includes(',') ? parseFloat(t.replace(/\./g,'').replace(',','.')) || 0 : parseFloat(t) || 0; };

    const { fetchMovimento, fetchVendedores, fetchMovimentoPlanos, fetchMovimentoCartoes } = require('./services/microvix');

    // ── Taxas de maquineta cadastradas na aba Taxas ──────────────────────────
    // São a taxa TOTAL descontada pela adquirente (MDR + recebimento automático),
    // não só o MDR — logo vlrTaxa já é o desconto real da maquineta.
    // db.confTaxas = { mastercard: { debito: 0.72, '1': 2.76, '2': 3.62, ... }, pix: { pix: 0 } }
    const confTaxas = (await readDB()).confTaxas || {};

    const MAX_PARCELAS = 12; // contrato Rede vai até 12x

    // Bandeira canônica → id usado na aba Taxas
    const BAND_ID = {
      'Mastercard': 'mastercard', 'Visa': 'visa', 'Elo': 'elo', 'Amex': 'amex',
      'Maestro': 'maestro', 'Visa Electron': 'visa_elec', 'Hipercard': 'hipercard',
      'Diners': 'diners', 'Cabal': 'cabal', 'Sicredi': 'sicredi', 'Sorocred': 'sorocred',
      'Banescard': 'banescard', 'JCB': 'jcb', 'Credz': 'credz', 'Cup': 'cup',
    };
    // Compatibilidade: antes o débito de Visa/Master só podia ser cadastrado nas
    // linhas Visa Electron/Maestro. Só entra quando a linha própria está em branco.
    const BAND_DEBITO_ALIAS = { visa: 'visa_elec', mastercard: 'maestro' };

    // Mesma normalização usada na aba Vendas (desc_plano → bandeira canônica)
    function extractBandeira(descPlano) {
      const d = (descPlano || '').toUpperCase();
      if (/MAESTRO/.test(d))               return 'Maestro';
      if (/MASTER/.test(d))                return 'Mastercard';
      if (/VISA/.test(d))                  return 'Visa';
      if (/\bELO\b/.test(d))               return 'Elo';
      if (/AMEX|AMERICAN EXPRESS/.test(d)) return 'Amex';
      if (/HIPERCARD|HIPER/.test(d))       return 'Hipercard';
      if (/DINERS/.test(d))                return 'Diners';
      if (/CABAL/.test(d))                 return 'Cabal';
      if (/SICREDI/.test(d))               return 'Sicredi';
      if (/SOROCRED/.test(d))              return 'Sorocred';
      if (/BANESCARD/.test(d))             return 'Banescard';
      if (/\bJCB\b/.test(d))               return 'JCB';
      if (/CREDZ/.test(d))                 return 'Credz';
      if (/\bCUP\b|UNION\s*PAY/.test(d))   return 'Cup';
      if (/ALELO/.test(d))                 return 'Alelo';
      if (/SODEXO/.test(d))                return 'Sodexo';
      if (/\bVR\b/.test(d))                return 'VR';
      return '';
    }

    const num = v => (v !== undefined && v !== null && v !== '' && Number.isFinite(+v)) ? +v : null;

    // Retorna { taxa, label, mod, teto } — taxa null quando não há cadastro.
    // teto = tarifa máxima por transação em R$ (o PIX da Rede é % até um limite).
    function resolveTaxa({ isPix, debito, bandeira, parcelas }) {
      if (isPix) {
        const pix = confTaxas.pix || {};
        return { taxa: num(pix.pix), label: 'PIX', mod: 'PIX', teto: num(pix.max) };
      }
      const bandId = BAND_ID[bandeira] || '';
      const label  = bandeira || 'Sem bandeira';
      if (!bandId) return { taxa: null, label, mod: debito ? 'Débito' : 'Crédito', teto: null };
      if (debito) {
        const ids = [bandId, BAND_DEBITO_ALIAS[bandId]].filter(Boolean);
        for (const id of ids) {
          const t = num(confTaxas[id] && confTaxas[id].debito);
          if (t !== null) return { taxa: t, label, mod: 'Débito', teto: null };
        }
        return { taxa: null, label, mod: 'Débito', teto: null };
      }
      const p = Math.min(Math.max(parseInt(parcelas) || 1, 1), MAX_PARCELAS);
      return {
        taxa: num(confTaxas[bandId] && confTaxas[bandId][String(p)]),
        label, mod: `Crédito ${p}x`, teto: null,
      };
    }

    // Busca todas as lojas em paralelo (movimento + vendedores + formas de pagamento)
    const resultados = await Promise.all(BOARDS.map(async board => {
      const cnpj = lojas[board];
      if (!cnpj) return { board, erro: 'não configurada' };
      const chave     = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
      const cnpjClean = cnpj.replace(/\D/g,'');
      try {
        const [rows, vendRows, planoRows, cartoesRows] = await Promise.all([
          fetchMovimento(cnpj, dtIni, dtFin, chave),
          fetchVendedores(cnpjClean, chave).catch(() => []),
          fetchMovimentoPlanos(cnpj, dtIni, dtFin, chave).catch(() => []),
          fetchMovimentoCartoes(cnpj, dtIni, dtFin, chave).catch(() => []),
        ]);
        const vendNomes = {};
        for (const v of (Array.isArray(vendRows) ? vendRows : [])) {
          const cod = String(v.cod_vendedor || '').trim();
          const nom = (v.nome_vendedor || v.nome || '').trim();
          if (cod && nom) vendNomes[cod] = nom;
        }
        return {
          board, cnpjClean,
          rows:        Array.isArray(rows)        ? rows        : [],
          planoRows:   Array.isArray(planoRows)   ? planoRows   : [],
          cartoesRows: Array.isArray(cartoesRows) ? cartoesRows : [],
          vendNomes,
        };
      } catch (e) {
        return { board, erro: e.message, rows: [], planoRows: [], cartoesRows: [], vendNomes: {} };
      }
    }));

    const porLoja      = {};
    const porVendedor  = {};
    const taxaGlobal   = {}; // `${label}::${mod}` → { bandeira, mod, taxa, valor, vlrTaxa, semTaxa }
    let vlrDinheiroGlobal = 0; // entra só na tabela de modalidades, com taxa 0

    for (const { board, cnpjClean, rows, planoRows, cartoesRows, erro, vendNomes } of resultados) {
      if (erro) { porLoja[board] = { board, erro }; continue; }

      const loja = { board, vlrLiquido:0, vlrBruto:0, vlrDesconto:0, vlrCusto:0, qtdItens:0,
                     vlrCartao:0, vlrTaxa:0, vlrCartaoSemTaxa:0, vlrPix:0, vlrTaxaPix:0 };
      const seenDocs = new Set();
      const docSign  = {}; // documento válido da loja → sinal (+1 venda, -1 devolução)
      const identMap = {}; // identificador → documento (LinxMovimentoPlanos usa identificador)

      for (const r of rows) {
        const rowCnpj = (r.cnpj_emp||r.cnpj||'').replace(/\D/g,'');
        if (!rowCnpj || rowCnpj !== cnpjClean) continue;
        if (r.cancelado === 'S' || r.cancelado === '1') continue;
        if ((r.soma_relatorio||'S').toUpperCase() === 'N') continue;
        const op    = (r.operacao||'').trim().toUpperCase();
        if (op !== 'S' && op !== 'DS') continue;
        const serie = String(r.serie||r.serie_documento||'').trim();
        if (serie === '999') continue;
        if (serie === '4' && op !== 'DS') continue;
        if (serie === 'J') continue;
        // Site: reserva B2C sem NF chega com documento 0 — ainda não é venda
        // (mesma regra do sync do Site em microvixSync.js)
        if (board === 'site' && !parseInt(r.documento || '0')) continue;

        const sign     = op === 'DS' ? -1 : 1;

        // Registra os documentos válidos da loja para cruzar com as formas de pagamento
        {
          const d0 = String(r.documento||'').trim();
          const i0 = String(r.identificador||'').trim();
          if (d0) {
            docSign[d0] = sign;
            if (i0 && !identMap[i0]) identMap[i0] = d0;
          }
        }

        const qty      = parseBR(r.quantidade||'1');
        const vlrUnit  = parseBR(r.preco_tabela_epoca||r.preco_unitario||'0');
        const vlrDesc  = parseBR(r.desconto_item||r.desconto_total_item||'0');
        const vlrCusto = parseBR(r.custo_medio_epoca||r.preco_custo||'0');

        // Bruto, desconto e custo: por item (campos granulares por linha)
        loja.vlrBruto    += sign * vlrUnit * qty;
        loja.vlrDesconto += sign * vlrDesc * qty;
        loja.vlrCusto    += sign * vlrCusto * qty;
        loja.qtdItens    += sign;

        // Vendedor — bruto/desconto/qtd por item (antes do seenDocs)
        const cod  = String(r.cod_vendedor||'').trim();
        if (cod) {
          const obsNome = (r.obs||'').match(/Nome do Vendedor:\s*(.+?)(?:\s*\|.*)?$/i);
          const nome    = (vendNomes[cod] || r.nome_vendedor || (obsNome && obsNome[1]) || cod).trim();
          const vkey    = `${board}::${cod}`;
          if (!porVendedor[vkey]) porVendedor[vkey] = { board, cod, nome, vlrLiquido:0, vlrBruto:0, vlrDesconto:0, qtdItens:0 };
          porVendedor[vkey].vlrBruto    += sign * vlrUnit * qty;
          porVendedor[vkey].vlrDesconto += sign * vlrDesc * qty;
          porVendedor[vkey].qtdItens    += sign;
        }

        // Site: venda líquida = soma do valor_total de cada item, igual ao sync
        // do Site que alimenta a Performance Mensal.
        if (board === 'site') {
          const vlrItem = parseBR(r.valor_total||'0');
          loja.vlrLiquido += sign * vlrItem;
          if (cod && porVendedor[`${board}::${cod}`]) porVendedor[`${board}::${cod}`].vlrLiquido += sign * vlrItem;
          continue;
        }

        // Venda líquida: por documento (igual ao sync de Performance Mensal)
        // total_* repete o valor total do doc em cada item — deduplica com seenDocs
        const doc = String(r.documento||'').trim();
        if (!doc || seenDocs.has(doc)) continue;
        seenDocs.add(doc);
        const vlrLiq = ['total_cartao','total_dinheiro','total_pix','total_cheque',
                        'total_crediario','total_convenio','total_cheque_prazo','total_deposito_bancario']
          .reduce((s, k) => s + parseBR(r[k]||'0'), 0)
          || parseBR(r.valor_total||r.total_liquido||'0');
        loja.vlrLiquido += sign * vlrLiq;
        if (board !== 'site') vlrDinheiroGlobal += sign * parseBR(r.total_dinheiro||'0');

        // vlrLiquido do vendedor: por documento (após seenDocs)
        if (cod && porVendedor[`${board}::${cod}`]) {
          porVendedor[`${board}::${cod}`].vlrLiquido += sign * vlrLiq;
        }
      }

      // ── Taxas de maquineta ──────────────────────────────────────────────
      // Fonte primária: LinxMovimentoPlanos (traz desc_plano + qtde_parcelas).
      // LinxMovimentoCartoes entra só como fallback nos docs sem cartão nos planos,
      // pois não informa parcelamento (seria tratado como 1x e subestimaria a taxa).
      const pagamentos  = [];
      const docsComCard = new Set();
      const docsComPix  = new Set();

      for (const r of planoRows) {
        const rowCnpj = (r.cnpj_emp||r.cnpj||'').replace(/\D/g,'');
        if (rowCnpj && rowCnpj !== cnpjClean) continue;
        const ident = String(r.identificador||'').trim();
        const doc   = (ident && identMap[ident]) || String(r.documento||'').trim();
        if (!doc || docSign[doc] === undefined) continue;

        const descP = (r.desc_plano||'').trim();
        const tipoT = (r.tipo_transacao||'').trim().toUpperCase();
        const forma = (r.forma_pgto||'').trim();
        const isPix = /pix/i.test(forma) || /\bPIX\b/.test(descP.toUpperCase());
        const isCard= !isPix && (tipoT === 'C' || tipoT === 'D');
        if (!isPix && !isCard) continue;

        const valor = parseBR(r.total || r.valor || r.valor_plano || '0');
        if (valor === 0) continue;

        const parcelas = parseInt(r.qtde_parcelas || '') || (() => {
          const m = descP.toUpperCase().match(/\b(\d+)\s*X\b/);
          return m ? parseInt(m[1]) : 1;
        })();

        if (isCard) docsComCard.add(doc);
        if (isPix)  docsComPix.add(doc);
        pagamentos.push({
          isPix, debito: tipoT === 'D',
          bandeira: isCard ? extractBandeira(descP) : '',
          parcelas, valor: docSign[doc] * valor,
        });
      }

      // Fallback PIX: LinxMovimentoPlanos nem sempre devolve a entrada de PIX
      // separada — lê total_pix do LinxMovimento (total_* repete por item, dedup por doc)
      const pixPorDoc = {};
      for (const r of rows) {
        const rowCnpj = (r.cnpj_emp||r.cnpj||'').replace(/\D/g,'');
        if (!rowCnpj || rowCnpj !== cnpjClean) continue;
        const doc = String(r.documento||'').trim();
        if (!doc || docSign[doc] === undefined || docsComPix.has(doc)) continue;
        if (pixPorDoc[doc] !== undefined) continue;
        const vlrPix = parseBR(r.total_pix||'0');
        if (vlrPix !== 0) pixPorDoc[doc] = vlrPix;
      }
      for (const [doc, vlrPix] of Object.entries(pixPorDoc)) {
        pagamentos.push({ isPix: true, debito: false, bandeira: '', parcelas: 1, valor: docSign[doc] * vlrPix });
      }

      for (const r of cartoesRows) {
        const rowCnpj = (r.cnpj_emp||r.cnpj||'').replace(/\D/g,'');
        if (rowCnpj && rowCnpj !== cnpjClean) continue;
        const doc = String(r.cupomfiscal || r.documento || '').trim();
        if (!doc || docSign[doc] === undefined || docsComCard.has(doc)) continue;
        const valor = parseBR(r.valor || r.valor_total || '0');
        if (valor === 0) continue;
        const cd          = String(r.credito_debito||'').trim().toUpperCase();
        const bandeiraRaw = (r.descricao_bandeira || r.bandeira || r.desc_bandeira || '').trim();
        pagamentos.push({
          isPix: false, debito: cd === 'D',
          bandeira: extractBandeira(bandeiraRaw) || bandeiraRaw,
          parcelas: 1, valor: docSign[doc] * valor,
        });
      }

      for (const p of pagamentos) {
        const { taxa, label, mod, teto } = resolveTaxa(p);
        let vlrTaxa = taxa === null ? 0 : p.valor * (taxa / 100);
        // Tarifa com teto por transação (PIX): limita o módulo, preservando o sinal
        if (taxa !== null && teto !== null && Math.abs(vlrTaxa) > teto) {
          vlrTaxa = (vlrTaxa < 0 ? -1 : 1) * teto;
        }
        loja.vlrCartao += p.valor;
        loja.vlrTaxa   += vlrTaxa;
        if (taxa === null) loja.vlrCartaoSemTaxa += p.valor;
        if (p.isPix) { loja.vlrPix += p.valor; loja.vlrTaxaPix += vlrTaxa; }

        if (board === 'site') continue; // fora das Taxas por Modalidade
        const gk = `${label}::${mod}`;
        if (!taxaGlobal[gk]) taxaGlobal[gk] = { bandeira: label, mod, taxa, valor: 0, vlrTaxa: 0, semTaxa: taxa === null };
        taxaGlobal[gk].valor   += p.valor;
        taxaGlobal[gk].vlrTaxa += vlrTaxa;
      }

      loja.percDesconto = loja.vlrBruto > 0 ? (loja.vlrDesconto / loja.vlrBruto) * 100 : 0;
      loja.cmvPerc      = loja.vlrLiquido > 0 ? (loja.vlrCusto / loja.vlrLiquido) * 100 : 0;
      // % efetivo da taxa sobre o que passou na maquineta e sobre a venda líquida
      loja.taxaPercCartao  = loja.vlrCartao  > 0 ? (loja.vlrTaxa / loja.vlrCartao)  * 100 : 0;
      loja.taxaPercLiquido = loja.vlrLiquido > 0 ? (loja.vlrTaxa / loja.vlrLiquido) * 100 : 0;
      porLoja[board] = loja;
    }

    // Calcula % desconto por vendedor
    const vendedores = Object.values(porVendedor).map(v => ({
      ...v,
      percDesconto: v.vlrBruto > 0 ? (v.vlrDesconto / v.vlrBruto) * 100 : 0,
    }));

    // Consolidado de taxas por bandeira/modalidade (todas as lojas)
    const porTaxa = Object.values(taxaGlobal)
      .filter(t => Math.abs(t.valor) > 0.005)
      .map(t => ({
        bandeira: t.bandeira,
        mod:      t.mod,
        taxa:     t.taxa,
        valor:    +t.valor.toFixed(2),
        vlrTaxa:  +t.vlrTaxa.toFixed(2),
        semTaxa:  t.semTaxa,
      }))
      .sort((a,b) => b.valor - a.valor);
    // Dinheiro não passa na maquineta, mas o Leonardo quer ver o peso dele no
    // mix de pagamento. Fica só nesta lista: taxa e margem por loja seguem
    // calculadas sobre cartão/PIX.
    if (Math.abs(vlrDinheiroGlobal) > 0.005) {
      porTaxa.push({ bandeira: 'Dinheiro', mod: 'Dinheiro', taxa: 0,
        valor: +vlrDinheiroGlobal.toFixed(2), vlrTaxa: 0, semTaxa: false });
    }

    return {
      dtIni, dtFin,
      porLoja:     Object.values(porLoja),
      porVendedor: vendedores.sort((a,b) => b.percDesconto - a.percDesconto).slice(0, 20),
      porTaxa,
      taxasCadastradas: Object.keys(confTaxas).length > 0,
    };
  }
}

// GET /api/conferencia/dashboard?dtIni=2026-06-01&dtFin=2026-06-08
app.get('/api/conferencia/dashboard', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { dtIni, dtFin } = req.query;
    if (!dtIni || !dtFin) return res.status(400).json({ error: 'dtIni e dtFin obrigatórios' });
    res.json(await computeConferenciaDashboard(dtIni, dtFin));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Margem por loja do painel principal (foto diária) ──────────────────────
// O card do painel do adm mostra a mesma Margem por Loja do Dashboard da
// Conferência, mas o painel se redesenha a cada clique e cada cálculo são ~20
// consultas pesadas ao Microvix. Então ele lê uma foto: calculada 1× por dia
// às 08:00 (Brasília), do dia 1º do mês até ontem, e guardada em
// db.margemSnapshot. O Dashboard da Conferência continua ao vivo, sem cache.
function _ontemBRT() {
  const brt = new Date(Date.now() - 3 * 60 * 60 * 1000);
  brt.setUTCDate(brt.getUTCDate() - 1);
  return brt.toISOString().slice(0, 10);
}

let _margemSnapshotRodando = false;
async function gerarMargemSnapshot() {
  if (_margemSnapshotRodando) return;
  _margemSnapshotRodando = true;
  try {
    const dtFin = _ontemBRT();
    const dtIni = dtFin.slice(0, 8) + '01';
    const { porLoja } = await computeConferenciaDashboard(dtIni, dtFin);
    const campos = ['board', 'vlrLiquido', 'vlrBruto', 'vlrDesconto', 'vlrCusto', 'vlrTaxa', 'vlrCartao', 'percDesconto', 'cmvPerc', 'taxaPercLiquido'];
    const lojas = (porLoja || []).filter(l => !l.erro && l.vlrLiquido > 0)
      .map(l => Object.fromEntries(campos.map(k => [k, l[k] ?? 0])));
    const db = await readDB();
    db.margemSnapshot = { dtIni, dtFin, geradoEm: new Date().toISOString(), lojas };
    await writeDB(db);
    console.log(`[margem] Foto ${dtIni} → ${dtFin} gravada (${lojas.length} loja(s))`);
  } catch (e) {
    console.warn('[margem] Falha ao gerar foto:', e.message);
  } finally { _margemSnapshotRodando = false; }
}

// GET /api/margem-snapshot — a foto do dia para o card do painel (só adm)
app.get('/api/margem-snapshot', requireAdmin, async (req, res) => {
  try { res.json((await readDB()).margemSnapshot || null); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Extrato Rede (mensal) ─────────────────────────────────────────────────────
let _redeExtratoColReady = false;
async function getRedeExtratoCol() {
  if (!mongoDb) throw new Error('MongoDB não conectado');
  const col = mongoDb.collection('confRedeExtrato');
  if (!_redeExtratoColReady) {
    _redeExtratoColReady = true;
    col.createIndex({ board: 1, date: 1 }, { unique: true, background: true }).catch(() => {});
  }
  return col;
}

// POST /api/conferencia/rede-extrato — salva extrato mensal agrupado por dia
// body: { board, data: { "2026-06-01": [{ mod, bandeira, valor }], ... } }
app.post('/api/conferencia/rede-extrato', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const { board, data } = req.body;
    if (!board || !data) return res.status(400).json({ error: 'board e data obrigatórios' });
    const col = await getRedeExtratoCol();
    const ops = Object.entries(data).map(([date, rows]) => ({
      updateOne: {
        filter: { board, date },
        update: { $set: { board, date, rows, uploadedBy: user.name || user.login, uploadedAt: new Date() } },
        upsert: true,
      },
    }));
    if (ops.length) await col.bulkWrite(ops);
    res.json({ ok: true, dias: ops.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/conferencia/rede-extrato?board=X&date=Y
app.get('/api/conferencia/rede-extrato', requireAuth, async (req, res) => {
  try {
    const { board, date } = req.query;
    if (!board || !date) return res.status(400).json({ error: 'board e date obrigatórios' });
    const col = await getRedeExtratoCol();
    const entry = await col.findOne({ board, date });
    res.json(entry ? { rows: entry.rows, uploadedBy: entry.uploadedBy, uploadedAt: entry.uploadedAt } : { rows: null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Conferência Revisão helpers ──────────────────────────────────────────────
let _conferenciaRevisoesColReady = false;
async function getConferenciaRevisoesCol() {
  if (!mongoDb) throw new Error('MongoDB não conectado');
  const col = mongoDb.collection('confRevisoes');
  // Cria índices apenas uma vez por ciclo de vida do servidor, sem bloquear a requisição:
  // se a coleção já tiver muitos documentos acumulados, o createIndex(unique) pode demorar
  // dezenas de segundos (scan completo p/ validar unicidade) e o gateway do Render mata a
  // conexão com 502 antes do Mongo responder. Marca ready de imediato e deixa o índice
  // terminar de construir em background — não precisamos dele pronto para servir leituras.
  if (!_conferenciaRevisoesColReady) {
    _conferenciaRevisoesColReady = true;
    col.createIndex({ doc: 1, board: 1 }, { unique: true, background: true }).catch(() => {});
    col.createIndex({ data: 1, board: 1 }, { background: true }).catch(() => {});
  }
  return col;
}

// GET /api/conferencia/revisoes?board=X&dtIni=Y&dtFin=Z
app.get('/api/conferencia/revisoes', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, dtIni, dtFin } = req.query;
    if (!dtIni || !dtFin) return res.status(400).json({ error: 'dtIni e dtFin obrigatórios' });
    const col = await getConferenciaRevisoesCol();
    const query = { data: { $gte: dtIni, $lte: dtFin } };
    if (board && board !== 'all') query.board = board;
    const revisoes = await col.find(query).toArray();
    res.json(revisoes);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/conferencia/revisao
app.post('/api/conferencia/revisao', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { doc, board, data, dtIni, dtFin, vendedorCod, vendedorNome, valorTotal, valorCobrar, status, obs, alertas } = req.body;
    if (!doc || !board || !status) return res.status(400).json({ error: 'doc, board e status obrigatórios' });
    if (status === 'reprovada' && !obs) return res.status(400).json({ error: 'Observação obrigatória para reprovação' });
    if (!['conferida', 'reprovada'].includes(status)) return res.status(400).json({ error: 'status inválido' });
    const col = await getConferenciaRevisoesCol();
    const existing = await col.findOne({ doc, board });
    const updatedBy = req.session?.user?.username || 'desconhecido';
    const updatedAt = new Date();
    const docSave = { doc, board, data, dtIni, dtFin, vendedorCod, vendedorNome, valorTotal, valorCobrar: valorCobrar || 0, status, obs: obs || '', alertas: alertas || [], updatedBy, updatedAt };
    // Preserva o histórico de pedido/resposta de justificativa ao confirmar/reprovar depois dele
    if (existing?.justificativa) docSave.justificativa = existing.justificativa;
    await col.replaceOne({ doc, board }, docSave, { upsert: true });
    res.json(docSave);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/conferencia/solicitar-justificativa — escritório pede que a gerente da loja
// justifique o desconto de uma venda; tira a venda da fila normal (status aguardando_justificativa)
app.post('/api/conferencia/solicitar-justificativa', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { doc, board, data, dtIni, dtFin, vendedorCod, vendedorNome, valorTotal, alertas, pergunta, itens, formas } = req.body;
    if (!doc || !board) return res.status(400).json({ error: 'doc e board obrigatórios' });
    const col = await getConferenciaRevisoesCol();
    const updatedBy = req.session?.user?.username || 'desconhecido';
    const updatedAt = new Date();
    const docSave = {
      doc, board, data, dtIni, dtFin, vendedorCod, vendedorNome, valorTotal, valorCobrar: 0,
      status: 'aguardando_justificativa', obs: '', alertas: alertas || [], itens: itens || [], formas: formas || [],
      updatedBy, updatedAt,
      justificativa: { pergunta: pergunta || '', perguntaPor: updatedBy, perguntaEm: updatedAt, resposta: null, respostaEm: null },
    };
    await col.replaceOne({ doc, board }, docSave, { upsert: true });
    res.json(docSave);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/conferencia/justificativas-pendentes?board=X — vendas aguardando resposta da gerente da loja
app.get('/api/conferencia/justificativas-pendentes', requireAuth, async (req, res) => {
  try {
    const user = req.session.user;
    const isEscritorio = !user.board || user.board === 'escritorio';
    const board = isEscritorio ? req.query.board : user.board;
    if (!board) return res.status(400).json({ error: 'board obrigatório' });
    if (!isEscritorio && req.query.board && req.query.board !== user.board) return res.status(403).json({ error: 'Sem acesso' });
    const col = await getConferenciaRevisoesCol();
    const pendentes = await col.find({ board, status: 'aguardando_justificativa' }).toArray();
    res.json(pendentes);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/conferencia/justificativa-resposta — gerente responde o pedido; some da fila dela
// e volta destacada para o escritório revisar (status justificativa_respondida)
app.post('/api/conferencia/justificativa-resposta', requireAuth, async (req, res) => {
  try {
    const { doc, board, resposta } = req.body;
    if (!doc || !board || !String(resposta || '').trim()) return res.status(400).json({ error: 'doc, board e resposta obrigatórios' });
    const user = req.session.user;
    const isEscritorio = !user.board || user.board === 'escritorio';
    if (!isEscritorio && user.board !== board) return res.status(403).json({ error: 'Sem acesso' });
    const col = await getConferenciaRevisoesCol();
    const existing = await col.findOne({ doc, board });
    if (!existing || existing.status !== 'aguardando_justificativa') return res.status(404).json({ error: 'Pedido de justificativa não encontrado' });
    await col.updateOne({ doc, board }, { $set: {
      status: 'justificativa_respondida',
      'justificativa.resposta': resposta.trim(),
      'justificativa.respostaEm': new Date(),
      'justificativa.respondidoPor': user.username,
    } });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/conferencia/revisao?doc=X&board=Y — remove revisão, volta para pendentes
app.delete('/api/conferencia/revisao', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { doc, board } = req.query;
    if (!doc || !board) return res.status(400).json({ error: 'doc e board obrigatórios' });
    const col = await getConferenciaRevisoesCol();
    await col.deleteOne({ doc, board });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/conferencia/reprovadas?dtIni=Y&dtFin=Z[&board=delrey]
app.get('/api/conferencia/reprovadas', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { dtIni, dtFin, board } = req.query;
    if (!dtIni || !dtFin) return res.status(400).json({ error: 'dtIni e dtFin obrigatórios' });
    const col = await getConferenciaRevisoesCol();
    const query = { data: { $gte: dtIni, $lte: dtFin }, status: 'reprovada' };
    if (board) query.board = board;
    const reprovadas = await col.find(query).toArray();
    // Agrupa por vendedor
    const byVend = {};
    for (const r of reprovadas) {
      const key = `${r.board}::${r.vendedorCod}`;
      if (!byVend[key]) byVend[key] = { vendedorNome: r.vendedorNome, vendedorCod: r.vendedorCod, board: r.board, count: 0, valorTotal: 0, valorCobrar: 0, vendas: [] };
      byVend[key].count++;
      byVend[key].valorTotal  += r.valorTotal  || 0;
      byVend[key].valorCobrar += r.valorCobrar || 0;
      byVend[key].vendas.push(r);
    }
    res.json(Object.values(byVend).sort((a, b) => b.valorCobrar - a.valorCobrar));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Saldo Reserva (cobrança antecipada não lançada no Microvix) ──────────────
let _saldoReservaColReady = false;
async function getSaldoReservaCol() {
  if (!mongoDb) throw new Error('MongoDB não conectado');
  const col = mongoDb.collection('confSaldoReserva');
  if (!_saldoReservaColReady) {
    _saldoReservaColReady = true;
    col.createIndex({ board: 1, mod: 1, bandeira: 1 }, { unique: true, background: true }).catch(() => {});
  }
  return col;
}

// GET /api/conferencia/saldo-reserva?board=X
app.get('/api/conferencia/saldo-reserva', requireAuth, async (req, res) => {
  try {
    const { board } = req.query;
    if (!board) return res.status(400).json({ error: 'board obrigatório' });
    const col   = await getSaldoReservaCol();
    const docs  = await col.find({ board }).toArray();
    // retorna map: { 'crédito::visa': { valor, obs, updatedBy, updatedAt } }
    const map = {};
    for (const d of docs) map[d.mod + '::' + d.bandeira] = { valor: d.valor, obs: d.obs || '', updatedBy: d.updatedBy, updatedAt: d.updatedAt };
    res.json(map);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/conferencia/saldo-reserva
app.post('/api/conferencia/saldo-reserva', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, mod, bandeira, valor, obs } = req.body;
    if (!board || !mod) return res.status(400).json({ error: 'board e mod obrigatórios' });
    const col = await getSaldoReservaCol();
    const updatedBy = req.session?.user?.username || 'sistema';
    const v = parseFloat(valor) || 0;
    if (v <= 0) {
      await col.deleteOne({ board, mod, bandeira: bandeira || '' });
    } else {
      await col.updateOne(
        { board, mod, bandeira: bandeira || '' },
        { $set: { board, mod, bandeira: bandeira || '', valor: v, obs: obs || '', updatedBy, updatedAt: new Date() } },
        { upsert: true }
      );
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/conferencia/debug-doc?board=X&date=Y&doc=Z  — diagnóstico de formas de um doc específico
app.get('/api/conferencia/debug-doc', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, date, doc } = req.query;
    if (!board || !date) return res.status(400).json({ error: 'board e date obrigatórios' });
    const result = await _buildConferenciaVendas(board, date, date);
    const vendas = result.vendas || [];
    if (doc) {
      const venda = vendas.find(v => String(v.doc) === String(doc));
      if (!venda) return res.json({ error: `doc ${doc} não encontrado`, totalVendas: result.totalVendas, qtd: vendas.length });
      const sumFormas = venda.formas.reduce((s, f) => s + f.valor, 0);
      return res.json({
        doc:        venda.doc,
        valorTotal: +venda.valorTotal.toFixed(2),
        sumFormas:  +sumFormas.toFixed(2),
        gap:        +(venda.valorTotal - sumFormas).toFixed(2),
        formas:     venda.formas.map(f => ({ forma: f.forma, bandeira: f.bandeira||'—', valor: +f.valor.toFixed(2) })),
        desconto:   venda.desconto,
        itens:      venda.itens.map(i => ({ cod: i.cod_produto, desc: i.descricao, vlrBruto: +i.vlrBruto.toFixed(2), vlrLiquido: +i.vlrLiquido.toFixed(2), vlrDesconto: +i.vlrDesconto.toFixed(2) })),
      });
    }
    // Sem doc: retorna sumário por forma e docsComGap
    return res.json({
      totalVendas: +result.totalVendas.toFixed(2),
      qtdVendas:   result.qtdVendas,
      porForma:    result.porForma.map(f => ({ forma: f.forma, bandeira: f.bandeira||'—', total: +f.total.toFixed(2) })),
      docsComGap:  result.docsComGap || [],
    });
  } catch (e) { res.status(500).json({ error: e.message, stack: e.stack }); }
});

// ── Confirmações Manuais (PIX direto, Cielo, etc.) ──────────────────────────
let _confirmacoesManualColReady = false;
async function getConfirmacoesManualCol() {
  if (!mongoDb) throw new Error('MongoDB não conectado');
  const col = mongoDb.collection('confConfirmacoesManual');
  if (!_confirmacoesManualColReady) {
    _confirmacoesManualColReady = true;
    col.createIndex({ board: 1, date: 1 }, { unique: true, background: true }).catch(() => {});
  }
  return col;
}

// GET /api/conferencia/confirmacoes-manuais?board=X&date=Y
app.get('/api/conferencia/confirmacoes-manuais', requireAuth, async (req, res) => {
  try {
    const { board, date } = req.query;
    if (!board || !date) return res.status(400).json({ error: 'board e date obrigatórios' });
    const col = await getConfirmacoesManualCol();
    const doc = await col.findOne({ board, date });
    res.json(doc ? { entries: doc.entries || {}, updatedBy: doc.updatedBy, updatedAt: doc.updatedAt } : { entries: {} });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/conferencia/confirmacoes-manuais
app.post('/api/conferencia/confirmacoes-manuais', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, date, entries } = req.body;
    if (!board || !date) return res.status(400).json({ error: 'board e date obrigatórios' });
    const col  = await getConfirmacoesManualCol();
    const updatedBy = req.session?.user?.username || 'sistema';
    await col.updateOne(
      { board, date },
      { $set: { board, date, entries: entries || {}, updatedBy, updatedAt: new Date() } },
      { upsert: true }
    );
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Campanhas promocionais da conferência ─────────────────────────────────
// Uma campanha autoriza, para os itens que casam com o filtro, o desconto que
// os alertas normalmente acusariam. Ex.: "compra 1 leve 2" libera 50% nas
// t-shirts até a coleção WINTER 25; "chinelo Mizuno a 200" libera a marca que
// não aceita desconto desde que o preço unitário fique em pelo menos R$ 200.
function _campNorm(s) {
  return String(s || '').trim().toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Lista vazia não restringe. Aceita curinga "*" (ex.: "WINTER*").
function _campMatchLista(lista, valor) {
  if (!Array.isArray(lista) || !lista.length) return true;
  const v = _campNorm(valor);
  if (!v) return false;
  return lista.some(p => {
    const pn = _campNorm(p);
    if (!pn) return false;
    if (!pn.includes('*')) return pn === v;
    const re = new RegExp('^' + pn.split('*')
      .map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return re.test(v);
  });
}

// "até WINTER 25" usa a ordem cadastrada em db.confColecoes (mais antiga →
// mais nova). Coleção fora da lista não é liberada — na dúvida, alerta.
function _campColecaoOk(filtro, colecaoItem, ordem) {
  if (Array.isArray(filtro.colecoes) && filtro.colecoes.length)
    return _campMatchLista(filtro.colecoes, colecaoItem);
  if (!filtro.colecaoAte) return true;
  const lista   = Array.isArray(ordem) ? ordem : [];
  const idxAte  = lista.findIndex(c => _campNorm(c) === _campNorm(filtro.colecaoAte));
  const idxItem = lista.findIndex(c => _campNorm(c) === _campNorm(colecaoItem));
  if (idxAte < 0 || idxItem < 0) return false;
  return idxItem <= idxAte;
}

// Primeira campanha vigente que cobre o item (ou null)
function _campanhaDoItem(campanhas, ordem, ctx) {
  if (!Array.isArray(campanhas) || !campanhas.length) return null;
  return campanhas.find(c => {
    if (c.ativa === false) return false;
    if (c.inicio && ctx.data && ctx.data < c.inicio) return false;
    if (c.fim    && ctx.data && ctx.data > c.fim)    return false;
    if (Array.isArray(c.lojas) && c.lojas.length && !c.lojas.includes(ctx.board)) return false;
    const f = c.filtro || {};
    if (!_campMatchLista(f.marcas,  ctx.marca)) return false;
    if (!_campMatchLista(f.setores, ctx.setor)) return false;
    if (Array.isArray(f.refs) && f.refs.length &&
        !_campMatchLista(f.refs, ctx.referencia) && !_campMatchLista(f.refs, ctx.cod)) return false;
    if (f.descContem && !_campNorm(ctx.descricao).includes(_campNorm(f.descContem))) return false;
    if (!_campColecaoOk(f, ctx.colecao, ordem)) return false;
    return true;
  }) || null;
}

// A campanha cobre o item, mas o preço praticado atende ao que ela permite?
// Condições preenchidas são cumulativas; campanha sem condição libera o item.
function _campanhaLibera(camp, { precoUnit, percDesc }) {
  return _campanhaPrecoOk(camp, precoUnit) && _campanhaDescOk(camp, percDesc);
}

function _campanhaPrecoOk(camp, precoUnit) {
  const p = camp?.permite || {};
  if (p.precoMinimo != null && p.precoMinimo !== '' && +p.precoMinimo > 0)
    return precoUnit >= +p.precoMinimo - 0.005;
  return true;
}

function _campanhaDescOk(camp, percDesc) {
  const p = camp?.permite || {};
  if (p.descontoMaxItem != null && p.descontoMaxItem !== '')
    return percDesc <= +p.descontoMaxItem + 0.05;
  return true;
}

// "Compra 1 leve 2": a loja lança 0% numa peça e 100% na outra. O % máximo
// da campanha vale para o conjunto das peças dela na mesma venda — se a soma
// fica dentro do limite, todas são liberadas e os alertas delas saem.
// A peça sozinha com 100% continua alertando.
function _campanhaAgruparVenda(d, alertasPorItem) {
  const grupos = new Map();
  d.itens.forEach((it, idx) => {
    if (!it._camp || it.campanhaOk || !it._precoOk) return;
    if (!grupos.has(it._camp)) grupos.set(it._camp, []);
    grupos.get(it._camp).push(idx);
  });
  for (const [camp, idxs] of grupos) {
    const membros = d.itens.filter(it => it._camp === camp && it._precoOk);
    const bruto = membros.reduce((s, i) => s + i.vlrBruto,    0);
    const desc  = membros.reduce((s, i) => s + i.vlrDesconto, 0);
    const perc  = bruto > 0 && desc > 0 ? (desc / bruto) * 100 : 0;
    if (!_campanhaDescOk(camp, perc)) continue;
    const remover = new Set();
    for (const idx of idxs) {
      d.itens[idx].campanhaOk = true;
      for (const a of (alertasPorItem[idx] || [])) remover.add(a);
    }
    if (remover.size) d.alertas = d.alertas.filter(a => !remover.has(a));
  }
  for (const it of d.itens) { delete it._camp; delete it._precoOk; }
}

// GET /api/conferencia/colecoes — ordem cronológica das coleções
app.get('/api/conferencia/colecoes', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.confColecoes || []);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Ordem de coleção pelo nome: "SUMMER 26" (verão 25/26) vem antes de
// "WINTER 26". Nome sem estação + ano fica no começo, para o usuário arrumar.
function _colecaoChave(nome) {
  const n   = _campNorm(nome);
  const ano = n.match(/(?:^|\D)(20\d{2}|\d{2})(?:\D|$)/);
  if (!ano) return null;
  const a = ano[1].length === 2 ? 2000 + +ano[1] : +ano[1];
  // FALL (Tommy) anda junto com o WINTER do mesmo ano; SPRING com o SUMMER
  const estacao = /WINTER|INVERNO|\bINV\b|\bW\b|FALL|OUTONO|AUTUMN/.test(n) ? 1
                : /SUMMER|VERAO|\bVER\b|\bS\b|SPRING|PRIMAVERA/.test(n)  ? 0 : null;
  if (estacao == null) return null;
  return a * 2 + estacao;
}

// Valores distintos de um campo do catálogo Microvix (sem repetir por acento/caixa)
async function _catalogoDistintos(campo) {
  const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
  return _distintosDe(await _getCatalog(lojas), campo);
}

function _distintosDe(catalog, campo) {
  const vistos = new Map();
  for (const p of Object.values(catalog || {})) {
    if (p?.tipo === 'servico') continue;
    const v = String(p?.[campo] || '').trim();
    if (v && !vistos.has(_campNorm(v))) vistos.set(_campNorm(v), v);
  }
  return [...vistos.values()];
}

function _ordenarColecoes(nomes) {
  const semOrdem = nomes.filter(c => _colecaoChave(c) == null).sort();
  const comChave = nomes.filter(c => _colecaoChave(c) != null)
    .sort((x, y) => _colecaoChave(x) - _colecaoChave(y) || x.localeCompare(y));
  return { colecoes: [...semOrdem, ...comChave], semOrdem };
}

// GET /api/conferencia/colecoes/catalogo — coleções do catálogo Microvix,
// já na ordem antiga → nova
app.get('/api/conferencia/colecoes/catalogo', requireEscritorioOrAdmin, async (req, res) => {
  try {
    res.json(_ordenarColecoes(await _catalogoDistintos('linha')));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/conferencia/campanhas/opcoes — o que dá para escolher nos filtros
// da campanha: marcas, setores e coleções que existem no catálogo Microvix
app.get('/api/conferencia/campanhas/opcoes', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const [marcas, setores, colecoes] = await Promise.all(
      ['marca', 'setor', 'linha'].map(c => _catalogoDistintos(c)));
    const abc = l => l.sort((a, b) => a.localeCompare(b, 'pt-BR'));
    res.json({ marcas: abc(marcas), setores: abc(setores), colecoes: _ordenarColecoes(colecoes).colecoes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/conferencia/colecoes — body: ["WINTER 23","SUMMER 24",...] (antiga → nova)
app.put('/api/conferencia/colecoes', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const lista = Array.isArray(req.body) ? req.body : (req.body?.colecoes || []);
    const db = await readDB();
    db.confColecoes = lista.map(c => String(c).trim()).filter(Boolean);
    await writeDB(db);
    res.json({ ok: true, colecoes: db.confColecoes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/conferencia/campanhas
app.get('/api/conferencia/campanhas', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    res.json(db.confCampanhas || []);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/conferencia/campanhas — body: [ {nome, ativa, inicio, fim, lojas[], filtro{}, permite{}}, ... ]
app.put('/api/conferencia/campanhas', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const arr = Array.isArray(req.body) ? req.body : (req.body?.campanhas || []);
    const db  = await readDB();
    const norm = s => String(s || '').trim();
    const tags = v => (Array.isArray(v) ? v : String(v || '').split(','))
      .map(x => String(x).trim()).filter(Boolean);
    const numOrNull = v => (v === '' || v == null || isNaN(parseFloat(v))) ? null : parseFloat(v);
    db.confCampanhas = arr.map(c => ({
      id:     c.id || nextId(db),
      nome:   norm(c.nome) || 'Campanha',
      ativa:  c.ativa !== false,
      inicio: norm(c.inicio), fim: norm(c.fim),
      lojas:  tags(c.lojas),
      filtro: {
        marcas:     tags(c.filtro?.marcas),
        setores:    tags(c.filtro?.setores),
        refs:       tags(c.filtro?.refs),
        colecoes:   tags(c.filtro?.colecoes),
        colecaoAte: norm(c.filtro?.colecaoAte),
        descContem: norm(c.filtro?.descContem),
      },
      permite: {
        descontoMaxItem: numOrNull(c.permite?.descontoMaxItem),
        precoMinimo:     numOrNull(c.permite?.precoMinimo),
      },
      updatedBy: req.session.user.username,
      updatedAt: new Date().toISOString(),
    }));
    await writeDB(db);
    res.json({ ok: true, campanhas: db.confCampanhas });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Função extraída para reuso no board=all
async function _buildConferenciaVendas(board, dtIni, dtFin) {
  const db    = await readDB();
  const regra = (db.confRegras || {})[board] || {};
  const parcelaMin           = parseFloat(regra.parcelaMin      || 0);
  const descontoMaxItem      = parseFloat(regra.descontoMaxItem || 100);
  const descontoMaxVenda     = parseFloat(regra.descontoMaxVenda|| 100);
  const descontoSomenteAVista= regra.descontoSomenteAVista === true || regra.descontoSomenteAVista === 'true';
  const marcasSemDesconto    = Array.isArray(regra.marcasSemDesconto) ? regra.marcasSemDesconto.map(m => m.trim().toUpperCase()) : [];

  const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
  const cnpj  = lojas[board];
  if (!cnpj) throw new Error(`Loja "${board}" não configurada`);

  // Campanhas promocionais: liberam itens dos alertas de desconto
  const promoCfg = { campanhas: db.confCampanhas || [], colecoes: db.confColecoes || [] };

  // Reutiliza todo o código do handler movendo req/res para fora
  // Chama o handler interno via _buildConferenciaVendasCore
  return _buildConferenciaVendasCore(board, dtIni, dtFin, regra, parcelaMin, descontoMaxItem, descontoMaxVenda, descontoSomenteAVista, marcasSemDesconto, cnpj, promoCfg);
}

// GET /api/conferencia/vendas?board=delrey&dtIni=2026-06-01&dtFin=2026-06-08
// board=all: busca todas as lojas em paralelo, retorna apenas vendas com alertas
// Retorna TODAS as vendas do período com formas de pagamento, vendedor e alertas de regra
app.get('/api/conferencia/vendas', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, dtIni, dtFin } = req.query;
    if (!board || !dtIni || !dtFin) return res.status(400).json({ error: 'board, dtIni e dtFin obrigatórios' });

    // ── board=all: busca todas as lojas em paralelo ──────────────────────────
    if (board === 'all') {
      const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
      const boards = Object.keys(lojas);
      if (!boards.length) return res.status(400).json({ error: 'Nenhuma loja configurada em MICROVIX_LOJAS' });
      const results = await Promise.allSettled(boards.map(b => _buildConferenciaVendas(b, dtIni, dtFin)));
      const allVendas = [];
      for (const r of results) {
        if (r.status === 'fulfilled' && Array.isArray(r.value?.vendas)) {
          for (const v of r.value.vendas) {
            if (v.alertas?.length > 0) allVendas.push(v);
          }
        }
      }
      // Por data e hora, misturando as lojas — a tela mostra a coluna Loja.
      allVendas.sort((a, b) => (a.data + a.hora + a.board).localeCompare(b.data + b.hora + b.board));
      const totalVendas = allVendas.reduce((s, v) => s + v.valorTotal, 0);
      return res.json({
        board: 'all', dtIni, dtFin, regra: {},
        totalVendas, totalAlertas: allVendas.length, qtdVendas: allVendas.length,
        vendas: allVendas,
        porForma: [], porVendedor: [],
      });
    }

    if (board === 'surfers') {
      const surferBoards = ['delrey','minas','contagem','estacao','site'];
      const results = await Promise.allSettled(surferBoards.map(b => _buildConferenciaVendas(b, dtIni, dtFin)));
      const allVendas = [];
      for (const r of results) {
        if (r.status === 'fulfilled' && Array.isArray(r.value?.vendas)) allVendas.push(...r.value.vendas);
      }
      allVendas.sort((a, b) => (a.data + a.hora).localeCompare(b.data + b.hora));
      const totalVendas = allVendas.reduce((s, v) => s + v.valorTotal, 0);
      return res.json({ board: 'surfers', dtIni, dtFin, totalVendas, qtdVendas: allVendas.length, vendas: allVendas, porForma: [], porVendedor: [] });
    }

    const result = await _buildConferenciaVendas(board, dtIni, dtFin);
    return res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

async function _buildConferenciaVendasCore(board, dtIni, dtFin, regra, parcelaMin, descontoMaxItem, descontoMaxVenda, descontoSomenteAVista, marcasSemDesconto, cnpj, promoCfg = {}) {
    const campanhas    = Array.isArray(promoCfg.campanhas) ? promoCfg.campanhas : [];
    let colecaoOrdem   = Array.isArray(promoCfg.colecoes)  ? promoCfg.colecoes  : [];
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const chave     = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const cnpjClean = cnpj.replace(/\D/g, '');

    const { fetchMovimento, fetchMovimentoPlanos, fetchMovimentoCartoes,
            fetchLinxPlanos, fetchLinxPlanosBandeiras, fetchVendedores,
            fetchProdutosPromocoes, parseBrNum } = require('./services/microvix');

    const promoPromise = _promoIsValid(cnpj)
      ? Promise.resolve(_promoGet(cnpj))
      : fetchProdutosPromocoes(cnpj, dtIni, dtFin, chave).then(rows => { _promoSet(cnpj, rows); return rows; }).catch(() => []);

    const [movRows, planoRows, cartoesRows, planosCatalog, bandeirasCatalog, vendedoresRows, promoRows, catalog] = await Promise.all([
      fetchMovimento(cnpj, dtIni, dtFin, chave).catch(e => { throw e; }), // propaga erro mas com timeout já garantido no postRequest
      fetchMovimentoPlanos(cnpj, dtIni, dtFin, chave).catch(() => []),
      fetchMovimentoCartoes(cnpj, dtIni, dtFin, chave).catch(() => []),
      _cachedFetch('planos', cnpj, () => fetchLinxPlanos(cnpj, chave)).catch(() => []),
      _cachedFetch('bandeiras', cnpj, () => fetchLinxPlanosBandeiras(cnpj, chave)).catch(() => []),
      _cachedFetch('vendedores', cnpj, () => fetchVendedores(cnpj, chave)).catch(() => []),
      promoPromise,
      Promise.race([_getCatalog(lojas), new Promise(r => setTimeout(() => r({}), 20_000))]).catch(() => ({})),
    ]);

    const parseBR = s => { const t = String(s||'').trim(); if (!t) return 0; return t.includes(',') ? parseFloat(t.replace(/\./g,'').replace(',','.')) || 0 : parseFloat(t) || 0; };

    // Sem ordem cadastrada no quadro, o "até" usa a ordem automática do catálogo
    if (!colecaoOrdem.length && campanhas.some(c => c.filtro?.colecaoAte))
      colecaoOrdem = _ordenarColecoes(_distintosDe(catalog, 'linha')).colecoes;

    // Mapa de preços promocionais: cod_produto → preco_promocao
    // Filtra apenas promoções vigentes hoje (API retorna range amplo)
    // Datas da API vêm em DD/MM/YYYY HH:MM:SS — parser manual para evitar interpretação MM/DD
    // O Microvix pode retornar o campo de preco com diferentes nomes dependendo da versão
    const parseBRDt = s => { const m = String(s||'').match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? new Date(+m[3], +m[2]-1, +m[1]) : null; };
    const agora = new Date();
    const promoMap = {};
    for (const p of (Array.isArray(promoRows) ? promoRows : [])) {
      const cod   = String(p.cod_produto || p.codigo_produto || p.codigo || '').trim();
      const preco = parseBR(
        p.preco_promocao || p.preco_venda_promocao || p.preco_promo ||
        p.preco_venda_promo || p.preco_venda || p.valor || '0'
      );
      if (!cod || preco <= 0) continue;
      const inicio = parseBRDt(p.data_inicio_promocao);
      const fim2   = parseBRDt(p.data_termino_promocao);
      if (inicio && fim2 && (agora < inicio || agora > fim2)) continue;
      promoMap[cod] = preco;
    }

    // Catálogos
    const vendNomeCache = {};
    for (const v of vendedoresRows) {
      const cod = String(v.cod_vendedor || v.codigo || '').trim();
      const nome = (v.nome_vendedor || v.nome || '').trim();
      if (cod && nome) vendNomeCache[cod] = nome;
    }
    const planoNomeMap = {};
    for (const p of planosCatalog) {
      const cod  = String(p.cod_plano || p.codigo || p.id || '').trim();
      const nome = (p.descricao || p.desc_plano || p.nome || '').trim();
      if (cod && nome) planoNomeMap[cod] = nome;
    }
    const bandeiraNomeMap = {};
    for (const b of bandeirasCatalog) {
      const cod  = String(b.cod_bandeira || b.id_bandeira || b.cod || '').trim();
      const nome = (b.desc_bandeira || b.nome_bandeira || b.bandeira || b.nome || '').trim();
      if (cod && nome) bandeiraNomeMap[cod] = nome;
    }

    function extractBandeira(descPlano) {
      const d = (descPlano || '').toUpperCase();
      if (/MAESTRO/.test(d))              return 'Maestro';
      if (/MASTER/.test(d))               return 'Mastercard';
      if (/VISA/.test(d))                 return 'Visa';
      if (/\bELO\b/.test(d))              return 'Elo';
      if (/AMEX|AMERICAN EXPRESS/.test(d))return 'Amex';
      if (/HIPERCARD|HIPER/.test(d))      return 'Hipercard';
      if (/DINERS/.test(d))               return 'Diners';
      if (/ALELO/.test(d))                return 'Alelo';
      if (/SODEXO/.test(d))               return 'Sodexo';
      if (/\bVR\b/.test(d))               return 'VR';
      return '';
    }
    function buildForma(formaPgto, tipoTransacao, descPlano) {
      const f = (formaPgto || '').trim();
      const t = (tipoTransacao || '').trim().toUpperCase();
      const d = (descPlano   || '').toUpperCase();
      if (/pix/i.test(f) || /\bpix\b/.test(d)) return 'PIX';
      if (t === 'C') return 'Cartão Crédito';
      if (t === 'D') return 'Cartão Débito';
      if (/cart[aã]o/i.test(f)) return 'Cartão Crédito';
      if (/d[eé]bito/i.test(f)) return 'Cartão Débito';
      if (/cr[eé]dito/i.test(f))return 'Cartão Crédito';
      return f || 'Outros';
    }

    // ── Processar LinxMovimento ─────────────────────────────────────────────
    // LinxMovimento retorna UMA LINHA POR ITEM — agrupamos por documento
    const identMap = {};
    const alertasPorItem = {}; // doc → { idxItem: [alertas] }
    const docMap   = {}; // doc → { doc, data, hora, valorTotal, vendedorCod, vendedorNome, formas[], alertas[], itens[] }

    for (const r of movRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      if (!rowCnpj || rowCnpj !== cnpjClean) continue;
      if (r.cancelado === 'S' || r.cancelado === '1') continue;
      // soma_relatorio='N' indica lançamento interno/ajuste que não deve aparecer em relatórios
      if ((r.soma_relatorio || 'S').toUpperCase() === 'N') continue;
      const op    = (r.operacao || '').trim().toUpperCase();
      if (op !== 'S' && op !== 'DS') continue;
      // Ajuste de balanço/estoque: documento 0, com 'J' no tipo_transacao (Tommy: FALTA BALANÇO)
      // ou na serie (Del Rey) — nunca é venda
      if (isAjusteEstoque(r)) continue;
      const serie = String(r.serie || r.serie_documento || '').trim();
      if (serie === '999') continue;
      // Série 4: processa normalmente — pós-filtro vai remover os de total positivo (transferências internas)
      const doc   = String(r.documento || '').trim();
      const ident = String(r.identificador || '').trim();
      if (!doc) continue;
      if (ident && !identMap[ident]) identMap[ident] = doc;

      const sign = op === 'DS' ? -1 : 1;

      // Cria entrada do documento na primeira linha encontrada
      if (!docMap[doc]) {
        const cod  = String(r.cod_vendedor || '').trim();
        // nome_vendedor não existe no LinxMovimento; extrai do campo obs como fallback
        const obsNome = (r.obs || '').match(/Nome do Vendedor:\s*(.+?)(?:\s*\|.*)?$/i);
        const nome = (r.nome_vendedor || (obsNome && obsNome[1]) || '').trim();
        // data_documento vem como "DD/MM/YYYY" no Microvix
        const rawDate = String(r.data_documento || r.data_emissao || r.data || '').trim();
        const mD = rawDate.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
        const dataISO = mD ? `${mD[3]}-${mD[2]}-${mD[1]}` : rawDate.slice(0, 10);
        docMap[doc] = {
          doc,
          board,
          serie,
          data:         dataISO,
          hora:         String(r.hora_lancamento || r.hora_documento || r.hora_emissao || '').trim().slice(0, 5),
          valorTotal:   0, // acumulado abaixo a partir de valor_liquido de cada item
          vendedorCod:  cod,
          vendedorNome: vendNomeCache[cod] || nome || cod,
          formas:  [],
          alertas: [],
          itens:   [],
          codPlano: String(r.cod_plano || r.plano || '').trim(),
          sign,
        };
      }

      // Cada linha do LinxMovimento é um item da venda
      const qty       = parseBR(r.quantidade || '1');
      const vlrUnit   = parseBR(r.preco_tabela_epoca || r.preco_unitario || '0'); // preço bruto de tabela
      const vlrLiq    = parseBR(r.preco_unitario || r.valor_liquido || '0');      // preço vendido (já com desconto)
      const vlrDesc   = parseBR(r.desconto_item || r.desconto_total_item || '0'); // desconto por item
      const vlrBruto  = vlrUnit * qty;
      const vlrLiqTot = vlrLiq * qty;
      const percItem  = vlrBruto > 0 && vlrDesc > 0 ? (vlrDesc / vlrBruto) * 100 : 0;

      // Acumula o total da venda somando preco_unitario × quantidade
      docMap[doc].valorTotal += docMap[doc].sign * vlrLiqTot;

      if (vlrUnit > 0 || vlrLiq > 0) {
        const codProd      = String(r.cod_produto || '').trim();
        const precoPromo   = promoMap[codProd] || null;
        const emPromocao   = !!precoPromo;

        const catInfo = catalog[codProd] || {};

        // Campanha promocional que cobre este item, se houver
        const _descItem = (catInfo.nome || catInfo.nomeBase || r.descricao || r.nome_produto || '').trim();
        const _percItem = vlrBruto > 0 && vlrDesc > 0 ? (vlrDesc / vlrBruto) * 100 : 0;
        const camp = _campanhaDoItem(campanhas, colecaoOrdem, {
          board, data: docMap[doc].data,
          marca:      (catInfo.marca  || '').trim(),
          setor:      (catInfo.setor  || r.desc_setor || '').trim(),
          colecao:    (catInfo.linha  || '').trim(),
          referencia: (catInfo.referencia || r.referencia || '').trim(),
          cod:        codProd,
          descricao:  _descItem,
        });
        const campOk = camp ? _campanhaLibera(camp, { precoUnit: vlrLiq, percDesc: _percItem }) : false;

        // Alertas deste item ficam anotados: se a campanha fechar no conjunto
        // da venda (_campanhaAgruparVenda), eles são retirados.
        const itemIdx = docMap[doc].itens.length;
        const alertasItem = (alertasPorItem[doc] ||= {})[itemIdx] = [];
        const pushAlertaItem = a => { alertasItem.push(a); docMap[doc].alertas.push(a); };

        docMap[doc].itens.push({
          cod_produto:  codProd,
          referencia:   (catInfo.referencia || r.referencia || '').trim(),
          descricao:    (r.descricao || r.nome_produto || r.referencia || codProd || '—').trim(),
          nome:         (catInfo.nome || catInfo.nomeBase || '').trim(),
          colecao:      (catInfo.linha || '').trim(),
          marca:        (catInfo.marca || '').trim(),
          setor:        (catInfo.setor || r.desc_setor || '').trim(),
          cor:          (catInfo.desc_cor || r.desc_cor || '').trim(),
          quantidade:   qty,
          vlrUnitario:  +vlrUnit.toFixed(2),
          vlrBruto:     +vlrBruto.toFixed(2),
          vlrLiquido:   +vlrLiqTot.toFixed(2),
          vlrDesconto:  +vlrDesc.toFixed(2),
          percDesconto: +percItem.toFixed(1),
          emPromocao,
          precoPromocao: precoPromo,
          campanha:     camp ? camp.nome : null,
          campanhaOk:   campOk,
          _camp:        camp,
          _precoOk:     camp ? _campanhaPrecoOk(camp, vlrLiq) : false,
        });

        // Se tem preço promo: desconto é relativo ao preço promo, não ao de tabela
        // Vendeu >= promo → ok. Vendeu < promo → alerta com diferença.
        const vlrLiqUnit   = vlrLiq; // preço unitário vendido
        const baseDesconto = emPromocao ? precoPromo : vlrUnit; // base para cálculo de desconto
        const abaixoPromo  = emPromocao && vlrLiqUnit < precoPromo && vlrLiqUnit > 0;
        const descAjustado = emPromocao ? Math.max(0, (precoPromo - vlrLiqUnit) * qty) : vlrDesc * qty;
        const percAjustado = baseDesconto > 0 && descAjustado > 0 ? (descAjustado / (baseDesconto * qty)) * 100 : 0;

        // campOk = campanha vigente cobre o item e o preço praticado respeita o
        // que ela permite → o desconto foi autorizado, não vira alerta.
        if (abaixoPromo && !campOk) {
          pushAlertaItem({
            tipo: 'desconto_item',
            msg:  `"${(r.descricao || r.referencia || codProd || '').trim()}" vendido abaixo do preço promo (R$${vlrLiqUnit.toFixed(2)} < R$${precoPromo.toFixed(2)})`,
          });
        } else if (!emPromocao && !campOk && descontoMaxItem < 100 && percItem > descontoMaxItem && vlrDesc > 0) {
          pushAlertaItem({
            tipo: 'desconto_item',
            msg:  `"${(r.descricao || r.referencia || codProd || '').trim()}" ${percItem.toFixed(1)}% desc (máx ${descontoMaxItem}%)`,
          });
        }
        // Alerta: marca sem desconto — não dispara se tem promo e vendeu >= promo
        const marcaItem    = (catInfo.marca || '').trim().toUpperCase();
        const cobertoPelaPromo = (emPromocao && !abaixoPromo) || campOk;
        if (marcasSemDesconto.length && marcaItem && marcasSemDesconto.includes(marcaItem) && vlrDesc > 0 && !cobertoPelaPromo) {
          pushAlertaItem({
            tipo: 'marca_sem_desconto',
            msg:  `"${(r.descricao || r.referencia || codProd || '').trim()}" (${catInfo.marca}) não permite desconto`,
          });
        }
      }
    }

    // Alertas de desconto por venda e totais de desconto
    for (const d of Object.values(docMap)) {
      _campanhaAgruparVenda(d, alertasPorItem[d.doc] || {});
      const totalBruto   = d.itens.reduce((s, i) => s + i.vlrBruto, 0);
      const totalDesc    = d.itens.reduce((s, i) => s + i.vlrDesconto, 0);
      const totalLiquido = d.itens.reduce((s, i) => s + i.vlrLiquido, 0);
      // Vendas com líquido > bruto (ex: acréscimo de parcelamento) não geram alertas de desconto
      const liquidoAcimaBruto = totalLiquido > totalBruto + 0.01;
      if (totalDesc > 0 || totalBruto > 0) {
        d.desconto = {
          valor: +totalDesc.toFixed(2),
          perc:  totalBruto > 0 ? +((totalDesc / totalBruto) * 100).toFixed(1) : 0,
        };
        // O % da venda ignora os itens liberados por campanha — senão um
        // "compra 1 leve 2" estouraria o limite da venda inteira.
        const livres     = d.itens.filter(i => !i.campanhaOk);
        const brutoLivre = livres.reduce((s, i) => s + i.vlrBruto,    0);
        const descLivre  = livres.reduce((s, i) => s + i.vlrDesconto, 0);
        if (!liquidoAcimaBruto && descontoMaxVenda < 100 && brutoLivre > 0 && descLivre > 0) {
          const percV = (descLivre / brutoLivre) * 100;
          if (percV > descontoMaxVenda) {
            const nota = livres.length < d.itens.length ? ' — fora os itens em campanha' : '';
            d.alertas.push({
              tipo: 'desconto_venda',
              msg:  `Desconto total ${percV.toFixed(1)}% na venda (máx ${descontoMaxVenda}%)${nota}`,
            });
          }
        }
        // Remove alertas de item gerados anteriormente se líquido > bruto
        if (liquidoAcimaBruto) {
          d.alertas = d.alertas.filter(a => a.tipo !== 'desconto_item' && a.tipo !== 'marca_sem_desconto');
        }
      }
    }

    // ── Formas de pagamento via LinxMovimentoPlanos ─────────────────────────
    const docFormaMap = {};
    for (const r of planoRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      if (!rowCnpj || rowCnpj !== cnpjClean) continue;
      const ident = String(r.identificador || '').trim();
      const doc   = (ident && identMap[ident]) || String(r.documento || '').trim();
      if (!doc || !docMap[doc]) continue;
      const sign    = docMap[doc].valorTotal < 0 ? -1 : 1;
      const descP   = (r.desc_plano || '').trim();
      const forma   = buildForma(r.forma_pgto, r.tipo_transacao, descP);
      const isPix   = forma === 'PIX';
      const isCard  = !isPix && /(C|D)/.test((r.tipo_transacao || '').toUpperCase());
      const bandeira= isCard ? extractBandeira(descP) : '';
      const valor   = parseBR(r.total || r.valor || r.valor_plano || '0');
      if (valor === 0) continue;
      // parcelas: usa qtde_parcelas diretamente ou extrai do desc_plano (ex: "MASTER 3X")
      const parcelas = parseInt(r.qtde_parcelas || '') || (() => {
        const m = descP.toUpperCase().match(/\b(\d+)\s*X\b/);
        return m ? parseInt(m[1]) : 1;
      })();
      if (!docFormaMap[doc]) docFormaMap[doc] = [];
      docFormaMap[doc].push({ forma, bandeira, descPlano: descP, valor: sign * valor, tipoTrans: (r.tipo_transacao || '').toUpperCase(), parcelas });
    }

    // Fallback: LinxMovimentoCartoes (sobrescreve bandeiras de cartão)
    for (const r of cartoesRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      if (!rowCnpj || rowCnpj !== cnpjClean) continue;
      const doc = String(r.cupomfiscal || r.documento || '').trim();
      if (!doc || !docMap[doc]) continue;
      const cd       = String(r.credito_debito || '').trim().toUpperCase();
      const forma    = cd === 'D' ? 'Cartão Débito' : 'Cartão Crédito';
      // Normaliza a bandeira para o nome canônico (portal Tommy manda nomes verbosos
      // como "VISA ELECTRON"/"MAESTRO") para casar com o extrato Rede.
      const bandeiraRaw = (r.descricao_bandeira || r.bandeira || '').trim();
      const bandeira    = extractBandeira(bandeiraRaw) || bandeiraRaw;
      const valor    = parseBR(r.valor || '0');
      if (valor === 0) continue;
      const sign = docMap[doc].valorTotal < 0 ? -1 : 1;
      const existing = (docFormaMap[doc] || []).filter(f => !/cart[aã]o/i.test(f.forma));
      if (!docFormaMap[doc]) docFormaMap[doc] = [...existing];
      else docFormaMap[doc] = existing;
      docFormaMap[doc].push({ forma, bandeira, descPlano: bandeira, valor: sign * valor, tipoTrans: cd });
    }

    // Popula formas em cada doc
    for (const [doc, formas] of Object.entries(docFormaMap)) {
      if (docMap[doc]) docMap[doc].formas = formas;
    }
    // Docs sem formas: usa cod_plano como fallback
    for (const d of Object.values(docMap)) {
      if (d.formas.length === 0 && d.codPlano && planoNomeMap[d.codPlano]) {
        const nome = planoNomeMap[d.codPlano];
        d.formas = [{ forma: nome, bandeira: '', descPlano: nome, valor: d.valorTotal, tipoTrans: '' }];
      }
    }

    // Fallback PIX: lê total_pix diretamente do LinxMovimento (mesmo método usado no botão Caixa)
    // Garante que PIX apareça mesmo quando LinxMovimentoPlanos não retorna a entrada separada
    for (const r of movRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      if (!rowCnpj || rowCnpj !== cnpjClean) continue;
      const doc = String(r.documento || '').trim();
      if (!doc || !docMap[doc]) continue;
      const vlrPix = parseBR(r.total_pix || '0');
      if (vlrPix === 0) continue;
      // Só adiciona se o doc ainda não tem PIX nas formas
      const jaTemPix = (docFormaMap[doc] || []).some(f => /pix/i.test(f.forma));
      if (jaTemPix) continue;
      const sign = docMap[doc].valorTotal < 0 ? -1 : 1;
      if (!docFormaMap[doc]) docFormaMap[doc] = [];
      docFormaMap[doc].push({ forma: 'PIX', bandeira: '', descPlano: 'PIX', valor: sign * vlrPix, tipoTrans: '' });
      docMap[doc].formas = docFormaMap[doc];
      // Quando LinxMovimentoPlanos reporta Dinheiro com o valor cheio (inclui o PIX),
      // o fallback PIX duplica o valor. Detecta e corrige deduzindo o PIX do Dinheiro.
      const sumComPix = docFormaMap[doc].reduce((s, f) => s + f.valor, 0);
      const excesso   = +(sumComPix - docMap[doc].valorTotal).toFixed(2);
      if (excesso > 0.02) {
        let restante = excesso;
        for (const f of docFormaMap[doc]) {
          if (/dinheiro|esp[eé]cie/i.test(f.forma) && f.valor > 0) {
            const deduz = Math.min(f.valor, restante);
            f.valor    = +(f.valor - deduz).toFixed(2);
            restante   = +(restante - deduz).toFixed(2);
            if (restante <= 0.01) break;
          }
        }
        // Remove formas zeradas
        docMap[doc].formas = docFormaMap[doc].filter(f => Math.abs(f.valor) > 0.01);
        docFormaMap[doc]   = docMap[doc].formas;
      }
    }

    // ── Desconto no total da venda: redistribui proporcionalmente nos itens ──
    for (const d of Object.values(docMap)) {
      if (!d.formas.length || d.itens.length === 0) continue;
      const sumFormas = +d.formas.reduce((s, f) => s + f.valor, 0).toFixed(2);
      // Em docs negativos (troca/devolução) o "desconto" aparece invertido: o valor calculado
      // pelos itens (preço cheio) é mais negativo que as formas de pagamento (valor líquido
      // realmente pago/devolvido). Multiplica pelo sinal do doc para tratar os dois casos
      // com a mesma lógica de distribuição abaixo.
      const signDoc   = d.valorTotal < 0 ? -1 : 1;
      const descTotal = +(signDoc * (d.valorTotal - sumFormas)).toFixed(2);
      if (descTotal <= 0.02) continue;
      const totalBruto = d.itens.reduce((s, i) => s + i.vlrBruto, 0);
      if (totalBruto > 0) {
        let distribuido = 0;
        for (let i = 0; i < d.itens.length; i++) {
          const it = d.itens[i];
          const descItem = i < d.itens.length - 1
            ? +(descTotal * (it.vlrBruto / totalBruto)).toFixed(2)
            : +(descTotal - distribuido).toFixed(2);
          it.vlrDesconto = +(it.vlrDesconto + descItem).toFixed(2);
          it.vlrLiquido  = +(it.vlrLiquido  - descItem).toFixed(2);
          distribuido += descItem;
        }
      }
      d.valorTotal = sumFormas;
      const totalDescItens = d.itens.reduce((s, i) => s + i.vlrDesconto, 0);
      d.desconto = {
        valor: +totalDescItens.toFixed(2),
        perc:  totalBruto > 0 ? +((totalDescItens / totalBruto) * 100).toFixed(1) : 0,
      };
    }

    // ── Alertas: parcela mínima ─────────────────────────────────────────────
    if (parcelaMin > 0) {
      for (const r of planoRows) {
        const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
        if (!rowCnpj || rowCnpj !== cnpjClean) continue;
        const ident = String(r.identificador || '').trim();
        const doc   = (ident && identMap[ident]) || String(r.documento || '').trim();
        if (!doc || !docMap[doc]) continue;
        if ((r.tipo_transacao || '').toUpperCase() !== 'C') continue;
        // qtde_parcelas é campo direto no LinxMovimentoPlanos
        const nP = parseInt(r.qtde_parcelas || '') || (() => {
          const mP = (r.desc_plano || '').toUpperCase().match(/\b(\d+)\s*X\b/);
          return mP ? parseInt(mP[1]) : 1;
        })();
        if (nP <= 1) continue;
        const vlrLiqVenda = Math.abs(docMap[doc].valorTotal || 0);
        const vlrParc     = vlrLiqVenda > 0 ? vlrLiqVenda / nP : parseBR(r.total || r.valor || r.valor_plano || '0') / nP;
        if (vlrParc < parcelaMin && vlrParc > 0) {
          docMap[doc].alertas.push({
            tipo: 'parcela_minima',
            msg:  `Parcela de R$ ${vlrParc.toFixed(2)} abaixo do mínimo (${nP}x em ${r.desc_plano})`,
          });
        }
      }
    }


    // ── Alerta: desconto somente à vista ───────────────────────────────────
    // Débito, PIX, dinheiro e crédito 1x = à vista. Crédito 2x+ = parcelado.
    if (descontoSomenteAVista) {
      for (const d of Object.values(docMap)) {
        if (!d.desconto || d.desconto.valor <= 0) continue;
        const temParcelado = d.formas.some(f =>
          f.tipoTrans === 'C' && (f.parcelas || 1) > 1
        );
        if (!temParcelado) continue;
        // Não alerta se todos os itens com desconto estão cobertos por promoção
        // (vendido >= preço promo → promoção se aplica também em parcelado)
        const itensCobertos = d.itens.every(it =>
          it.vlrDesconto <= 0 || it.campanhaOk ||
          (it.emPromocao && it.precoPromocao && it.vlrLiquido / it.quantidade >= it.precoPromocao)
        );
        if (itensCobertos) continue;
        const parcInfo = d.formas
          .filter(f => f.tipoTrans === 'C' && (f.parcelas || 1) > 1)
          .map(f => `${f.bandeira || f.forma} ${f.parcelas}x`)
          .join(', ');
        d.alertas.push({
          tipo: 'desconto_parcelado',
          msg:  `Desconto de R$ ${d.desconto.valor.toFixed(2).replace('.',',')} concedido em venda parcelada (${parcInfo})`,
        });
      }
    }

    // ── Montar lista e agrupamentos ─────────────────────────────────────────
    const vendas = Object.values(docMap)
      // Exclui docs com total zero
      // Série 4 com total positivo = transferência interna / lançamento especial → exclui
      // Qualquer série com total negativo = devolução/troca → mantém para subtrair do total
      .filter(v => {
        if (v.valorTotal === 0) return false;
        if (v.serie === '4' && v.valorTotal > 0) return false;
        return true;
      })
      .sort((a, b) => (a.data + a.hora).localeCompare(b.data + b.hora))
      .map(v => ({
        doc:          v.doc,
        board:        v.board,
        data:         v.data,
        hora:         v.hora,
        vendedor:     v.vendedorNome || v.vendedorCod || '—',
        vendedorCod:  v.vendedorCod,
        vendedorNome: v.vendedorNome,
        valorTotal:   v.valorTotal,
        formas:       v.formas,
        desconto:     v.desconto || null,
        alertas:      v.alertas,
        itens:        v.itens,
      }));

    // Agrupamento por forma de pagamento
    const porForma = {};
    for (const v of vendas) {
      const formasDoc = v.formas.length ? v.formas : [{ forma: 'Sem informação', bandeira: '', valor: v.valorTotal }];
      for (const f of formasDoc) {
        const key = f.bandeira ? `${f.forma} / ${f.bandeira}` : f.forma;
        if (!porForma[key]) porForma[key] = { label: key, forma: f.forma, bandeira: f.bandeira, total: 0, qtd: 0, vendas: [] };
        porForma[key].total += f.valor;
        porForma[key].qtd   += 1;
        if (!porForma[key].vendas.find(x => x.doc === v.doc)) porForma[key].vendas.push(v);
      }
    }

    // Agrupamento por vendedor
    const porVendedor = {};
    for (const v of vendas) {
      const key = v.vendedor || '—';
      if (!porVendedor[key]) porVendedor[key] = { label: key, total: 0, qtd: 0, vendas: [] };
      porVendedor[key].total += v.valorTotal;
      porVendedor[key].qtd   += 1;
      porVendedor[key].vendas.push(v);
    }

    // Diagnóstico: docs onde sum(formas.valor) ≠ valorTotal
    const docsComGap = vendas
      .map(v => {
        const sumF = +v.formas.reduce((s, f) => s + f.valor, 0).toFixed(2);
        const gap  = +(v.valorTotal - sumF).toFixed(2);
        if (Math.abs(gap) < 0.02) return null;
        return {
          doc:        v.doc,
          hora:       v.hora,
          vendedor:   v.vendedor,
          valorTotal: +v.valorTotal.toFixed(2),
          sumFormas:  sumF,
          gap,
          formas: v.formas.map(f => ({ forma: f.forma, bandeira: f.bandeira, valor: +f.valor.toFixed(2) })),
        };
      })
      .filter(Boolean);

    if (docsComGap.length) {
      console.log(`[conferencia/vendas] ${board} ${dtIni}: ${docsComGap.length} doc(s) com gap forma×total →`,
        docsComGap.map(g => `doc ${g.doc}: total=${g.valorTotal} formas=${g.sumFormas} gap=${g.gap} formas=[${g.formas.map(f=>`${f.forma}/${f.bandeira}:${f.valor}`).join(',')}]`).join(' | ')
      );
    }

    return {
      board, dtIni, dtFin, regra,
      totalVendas: vendas.reduce((s, v) => s + v.valorTotal, 0),
      totalAlertas: vendas.filter(v => v.alertas.length > 0).length,
      qtdVendas: vendas.length,
      vendas,
      porForma:    Object.values(porForma).sort((a, b) => b.total - a.total),
      porVendedor: Object.values(porVendedor).sort((a, b) => b.total - a.total),
      docsComGap,
    };
}

// GET /api/conferencia/debug?board=delrey&dtIni=2026-06-01&dtFin=2026-06-01
// Retorna amostras brutas das tabelas Microvix para conferir campos
app.get('/api/conferencia/debug', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, dtIni, dtFin } = req.query;
    if (!board || !dtIni || !dtFin) return res.status(400).json({ error: 'board, dtIni, dtFin obrigatórios' });
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) return res.status(400).json({ error: `Loja "${board}" não configurada` });
    const chave     = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const cnpjClean = cnpj.replace(/\D/g, '');
    const { fetchMovimento, fetchMovimentoPlanos, fetchAcoesPromocionais, fetchMovimentoAcoesPromocionais, fetchProdutos, fetchProdutosPromocoes } = require('./services/microvix');
    const [movRows, planoRows, acoesRowsDbg, movAcoesRowsDbg, produtosPromoDbg] = await Promise.all([
      fetchMovimento(cnpj, dtIni, dtFin, chave).catch(e => []),
      fetchMovimentoPlanos(cnpj, dtIni, dtFin, chave).catch(e => []),
      fetchAcoesPromocionais(cnpj, chave).catch(e => ({ error: e.message })),
      fetchMovimentoAcoesPromocionais(cnpj, dtIni, dtFin, chave).catch(e => ({ error: e.message })),
      fetchProdutosPromocoes(cnpj, dtIni, dtFin, chave).catch(e => ({ error: e.message })),
    ]);

    const parseBR = s => { const t = String(s||'').trim(); if (!t) return 0; return t.includes(',') ? parseFloat(t.replace(/\./g,'').replace(',','.')) || 0 : parseFloat(t) || 0; };

    // Agrupa linhas por documento e calcula valores como o endpoint real faz
    const docsRaw = {}; // doc → { linhas_mov[], linhas_plano[] }
    for (const r of (Array.isArray(movRows) ? movRows : [])) {
      const rowCnpj = (r.cnpj_emp||r.cnpj||'').replace(/\D/g,'');
      if (rowCnpj && rowCnpj !== cnpjClean) continue;
      if (r.cancelado === 'N' || !r.cancelado) {
        const op = (r.operacao||'').toUpperCase();
        if (op === 'S' || op === 'DS') {
          const doc = String(r.documento||'').trim();
          if (doc) {
            if (!docsRaw[doc]) docsRaw[doc] = { linhas_mov: [], linhas_plano: [] };
            docsRaw[doc].linhas_mov.push(r);
          }
        }
      }
    }
    for (const r of (Array.isArray(planoRows) ? planoRows : [])) {
      const ident = String(r.identificador||'').trim();
      // encontra doc pelo identificador
      const doc = Object.keys(docsRaw).find(d =>
        docsRaw[d].linhas_mov.some(m => String(m.identificador||'').trim() === ident)
      );
      if (doc) docsRaw[doc].linhas_plano.push(r);
    }

    // Para cada doc, mostra campos-chave e o que seria calculado
    const docsSample = Object.entries(docsRaw).slice(0, 5).map(([doc, d]) => {
      const computed_itens = d.linhas_mov.map(r => {
        const qty      = parseBR(r.quantidade||'1');
        const vlrUnit  = parseBR(r.preco_tabela_epoca||r.preco_unitario||'0');
        const vlrLiq   = parseBR(r.preco_unitario||r.valor_liquido||'0');
        const vlrDesc  = parseBR(r.desconto_item||r.desconto_total_item||'0');
        const vlrCusto = parseBR(r.custo_medio_epoca||r.preco_custo||'0');
        const cmvItem  = vlrLiq > 0 ? (vlrCusto / vlrLiq * 100).toFixed(1) : '—';
        return {
          cod_produto:          r.cod_produto,
          quantidade:           r.quantidade,
          preco_tabela_epoca:   r.preco_tabela_epoca,
          preco_unitario:       r.preco_unitario,
          preco_custo:          r.preco_custo,
          custo_medio_epoca:    r.custo_medio_epoca,
          desconto_item:        r.desconto_item,
          '→ vlrUnitBruto':     vlrUnit.toFixed(2),
          '→ vlrLiq(unit)':     vlrLiq.toFixed(2),
          '→ vlrLiq(×qtd)':     (vlrLiq*qty).toFixed(2),
          '→ vlrCusto(unit)':   vlrCusto.toFixed(2),
          '→ vlrCusto(×qtd)':   (vlrCusto*qty).toFixed(2),
          '→ CMV_item(%)':      cmvItem + '%  [custo_medio_epoca÷preco_unitario]',
        };
      });
      const totalCalc = computed_itens.reduce((s,i) => s + parseFloat(i['→ vlrLiq(×qtd)']), 0);
      const formas = d.linhas_plano.map(r => ({
        desc_plano:    r.desc_plano,
        tipo_transacao:r.tipo_transacao,
        total:         r.total,
        qtde_parcelas: r.qtde_parcelas,
      }));
      return { doc, '→ totalVendaCalculado': totalCalc.toFixed(2), itens: computed_itens, formas };
    });

    // Filtra linhas do produto 701464 para diagnóstico
    const mov701464 = (Array.isArray(movRows) ? movRows : []).filter(r => String(r.cod_produto||'').trim() === '701464');
    const transacoes701464 = mov701464.map(r => String(r.transacao||'').trim()).filter(Boolean);
    const movAcoes701464 = (Array.isArray(movAcoesRowsDbg) ? movAcoesRowsDbg : []).filter(r =>
      transacoes701464.includes(String(r.transacao||'').trim())
    );

    res.json({
      movimento:        { total: Array.isArray(movRows)?movRows.length:'erro', amostra: (Array.isArray(movRows)?movRows:[]).slice(0,3) },
      movimentoPlanos:  { total: Array.isArray(planoRows)?planoRows.length:'erro', amostra: (Array.isArray(planoRows)?planoRows:[]).slice(0,3) },
      acoesPromocionais:{ total: Array.isArray(acoesRowsDbg)?acoesRowsDbg.length:'erro', erro: Array.isArray(acoesRowsDbg)?null:acoesRowsDbg?.error, amostra: Array.isArray(acoesRowsDbg)?acoesRowsDbg.slice(0,5):[] },
      movimentoAcoes:   { total: Array.isArray(movAcoesRowsDbg)?movAcoesRowsDbg.length:'erro', erro: Array.isArray(movAcoesRowsDbg)?null:movAcoesRowsDbg?.error, amostra: Array.isArray(movAcoesRowsDbg)?movAcoesRowsDbg.slice(0,5):[] },
      produtosPromocoes:{ total: Array.isArray(produtosPromoDbg)?produtosPromoDbg.length:'erro', erro: Array.isArray(produtosPromoDbg)?null:produtosPromoDbg?.error, campos: Array.isArray(produtosPromoDbg)&&produtosPromoDbg[0]?Object.keys(produtosPromoDbg[0]):[], amostra: Array.isArray(produtosPromoDbg)?produtosPromoDbg.slice(0,3):[] },
      diagnostico_701464: {
        linhas_movimento: mov701464,
        transacoes: transacoes701464,
        acoes_encontradas: movAcoes701464,
      },
      vendas_calculadas: docsSample,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/conferencia/cmv-itens?board=minas&dtIni=DD/MM/YYYY&dtFin=DD/MM/YYYY
// Retorna custo por produto (da API Microvix) para comparar com relatório Microvix portal
app.get('/api/conferencia/cmv-itens', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, dtIni, dtFin } = req.query;
    if (!board || !dtIni || !dtFin) return res.status(400).json({ error: 'board, dtIni e dtFin obrigatórios' });

    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const SURFERS_BOARDS = ['delrey','minas','contagem','estacao','site'];
    const targetBoards   = board === 'surfers' ? SURFERS_BOARDS : [board];

    // Valida que todos os boards existem
    for (const b of targetBoards) {
      if (!lojas[b]) return res.status(400).json({ error: `Loja "${b}" não configurada` });
    }

    const parseBR = s => { const t = String(s||'').trim(); if (!t) return 0; return t.includes(',') ? parseFloat(t.replace(/\./g,'').replace(',','.')) || 0 : parseFloat(t) || 0; };

    const { fetchMovimento, fetchEstoque } = require('./services/microvix');
    const today = new Date().toISOString().slice(0, 10);
    const [allRowsNested, allEstoqueNested, catalog] = await Promise.all([
      Promise.all(targetBoards.map(b => {
        const c = lojas[b];
        const k = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
        return fetchMovimento(c, dtIni, dtFin, k).then(r => Array.isArray(r) ? r : []);
      })),
      Promise.all(targetBoards.map(b => {
        const c = lojas[b];
        const k = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
        return fetchEstoque(c, k, today).catch(() => []);
      })),
      _getCatalog(lojas).catch(() => ({})),
    ]);
    const rows = allRowsNested.flat();

    // Conjunto de CNPJs válidos para filtrar linhas
    const validCnpjs = new Set(targetBoards.map(b => lojas[b].replace(/\D/g,'')));

    const itens = {};
    let totalCusto = 0, totalVenda = 0;

    for (const r of rows) {
      const rowCnpj = (r.cnpj_emp||r.cnpj||'').replace(/\D/g,'');
      if (!rowCnpj || !validCnpjs.has(rowCnpj)) continue;
      if (r.cancelado === 'S' || r.cancelado === '1') continue;
      if ((r.soma_relatorio||'S').toUpperCase() === 'N') continue;
      const op = (r.operacao||'').trim().toUpperCase();
      if (op !== 'S' && op !== 'DS') continue;
      const serie = String(r.serie||r.serie_documento||'').trim();
      if (serie === '999') continue;
      if (serie === '4' && op !== 'DS') continue;
      if (serie === 'J') continue;

      const sign    = op === 'DS' ? -1 : 1;
      const qty     = parseBR(r.quantidade||'1');
      const custo   = parseBR(r.custo_medio_epoca||r.preco_custo||'0');
      const vlrUnit = parseBR(r.preco_tabela_epoca||r.preco_unitario||'0');
      const vlrDesc = parseBR(r.desconto_item||r.desconto_total_item||'0');
      const vlrLiq  = Math.max(0, vlrUnit - vlrDesc);

      const cod  = String(r.cod_produto||'').trim();
      const desc = String(r.descricao||r.descricao_produto||'').trim();
      const key  = cod || desc;
      if (!key) continue;

      if (!itens[key]) {
        const cat   = catalog[cod] || {};
        const marca = (cat.marca || cat.desc_marca || r.desc_marca || '').trim() || '(sem marca)';
        const setor = (cat.setor || cat.desc_setor || r.desc_setor || '').trim() || '(sem setor)';
        itens[key] = { cod, desc, marca, setor, qty: 0, custoTotal: 0, vendaTotal: 0, custo_unit_api: custo, series: new Set() };
      }
      itens[key].qty        += sign * qty;
      itens[key].custoTotal += sign * custo * qty;
      itens[key].vendaTotal += sign * vlrLiq * qty;
      itens[key].series.add(serie);

      totalCusto += sign * custo * qty;
      totalVenda += sign * vlrLiq * qty;
    }

    const lista = Object.values(itens)
      .filter(i => i.qty !== 0)
      .map(i => ({
        cod:          i.cod,
        desc:         i.desc,
        marca:        i.marca,
        setor:        i.setor,
        qty:          +i.qty.toFixed(0),
        custo_unit:   +i.custo_unit_api.toFixed(2),
        custo_total:  +i.custoTotal.toFixed(2),
        venda_total:  +i.vendaTotal.toFixed(2),
        cmv_pct:      i.vendaTotal > 0 ? +(i.custoTotal / i.vendaTotal * 100).toFixed(2) : null,
        series:       [...i.series].join(','),
      }))
      .sort((a, b) => b.custo_total - a.custo_total);

    // Estoque atual por cod_produto (soma todas as lojas)
    const estoqueQty = {};
    for (const row of allEstoqueNested.flat()) {
      const cod = String(row.cod_produto || '').trim();
      if (!cod) continue;
      const qty = parseBR(row.quantidade || row.saldo || row.qtd || '0');
      estoqueQty[cod] = (estoqueQty[cod] || 0) + qty;
    }

    // Nº de meses do período consultado (mínimo 1)
    const msToDate = s => { const p = String(s).trim(); if (p.includes('-')) return new Date(p); const [d,m,y] = p.split('/'); return new Date(`${y}-${m}-${d}`); };
    const d1 = msToDate(dtIni), d2 = msToDate(dtFin);
    const mesesPeriodo = Math.max(1, (d2 - d1) / (1000 * 60 * 60 * 24 * 30.44));

    // Agrupamento sintético por marca → setor
    const porMarca = {};
    for (const i of lista) {
      const m = i.marca || '(sem marca)';
      const s = i.setor || '(sem setor)';
      if (!porMarca[m]) porMarca[m] = { marca: m, qtd_itens: 0, custo_total: 0, venda_total: 0, qty_vendida: 0, qty_estoque: 0, setores: {} };
      const absQty = Math.abs(i.qty);
      porMarca[m].qtd_itens   += absQty;
      porMarca[m].custo_total += i.custo_total;
      porMarca[m].venda_total += i.venda_total;
      porMarca[m].qty_vendida += absQty;
      porMarca[m].qty_estoque += (estoqueQty[i.cod] || 0);
      if (!porMarca[m].setores[s]) porMarca[m].setores[s] = { setor: s, qtd_itens: 0, custo_total: 0, venda_total: 0 };
      porMarca[m].setores[s].qtd_itens   += absQty;
      porMarca[m].setores[s].custo_total += i.custo_total;
      porMarca[m].setores[s].venda_total += i.venda_total;
    }
    const marcas = Object.values(porMarca)
      .map(m => {
        const mediaVendaMensal = m.qty_vendida / mesesPeriodo;
        const estoque_meses    = mediaVendaMensal > 0 ? +(m.qty_estoque / mediaVendaMensal).toFixed(1) : null;
        return {
          marca:          m.marca,
          qtd_itens:      m.qtd_itens,
          custo_total:    +m.custo_total.toFixed(2),
          venda_total:    +m.venda_total.toFixed(2),
          cmv_pct:        m.venda_total > 0 ? +(m.custo_total / m.venda_total * 100).toFixed(2) : null,
          qty_estoque:    +m.qty_estoque.toFixed(0),
          estoque_meses,
          setores:        Object.values(m.setores)
            .map(s => ({ ...s, custo_total: +s.custo_total.toFixed(2), venda_total: +s.venda_total.toFixed(2), cmv_pct: s.venda_total > 0 ? +(s.custo_total / s.venda_total * 100).toFixed(2) : null }))
            .sort((a, b) => (a.cmv_pct ?? 999) - (b.cmv_pct ?? 999)),
        };
      })
      .sort((a, b) => (a.cmv_pct ?? 999) - (b.cmv_pct ?? 999));

    res.json({
      board, dtIni, dtFin,
      total_custo:  +totalCusto.toFixed(2),
      total_venda:  +totalVenda.toFixed(2),
      cmv_pct:      totalVenda > 0 ? +(totalCusto / totalVenda * 100).toFixed(2) : null,
      qtd_itens:    lista.length,
      marcas,
      itens:        lista,
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/conferencia/vendas-vendedor?board=surfers&dtIni=YYYY-MM-DD&dtFin=YYYY-MM-DD
// Retorna itens vendidos agrupados por loja → vendedor → marca → item
app.get('/api/conferencia/vendas-vendedor', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, dtIni, dtFin } = req.query;
    if (!board || !dtIni || !dtFin) return res.status(400).json({ error: 'board, dtIni e dtFin obrigatórios' });

    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const SURFERS_BOARDS = ['delrey','minas','contagem','estacao','site'];
    const targetBoards   = board === 'surfers' ? SURFERS_BOARDS : [board];

    for (const b of targetBoards) {
      if (!lojas[b]) return res.status(400).json({ error: `Loja "${b}" não configurada` });
    }

    const parseBR = s => { const t = String(s||'').trim(); if (!t) return 0; return t.includes(',') ? parseFloat(t.replace(/\./g,'').replace(',','.')) || 0 : parseFloat(t) || 0; };
    const BOARD_LABEL = { minas:'Minas', estacao:'Estação', contagem:'Contagem', delrey:'Del Rey', tommy:'Tommy', surfers:'Surfers', site:'Site' };

    const { fetchMovimento, fetchVendedores } = require('./services/microvix');

    // Busca movimentos, catálogo e vendedores em paralelo
    const [allRowsNested, allVendNested, catalog] = await Promise.all([
      Promise.all(targetBoards.map(b => {
        const cnpj  = lojas[b];
        const chave = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
        return fetchMovimento(cnpj, dtIni, dtFin, chave).then(r => Array.isArray(r) ? r.map(row => ({ ...row, _board: b })) : []);
      })),
      Promise.all(targetBoards.map(b => {
        const cnpj  = lojas[b];
        const chave = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
        return fetchVendedores(cnpj, chave).catch(() => []);
      })),
      _getCatalog(lojas).catch(() => ({})),
    ]);
    const rows = allRowsNested.flat();

    // Monta cache cod_vendedor → nome (todos os boards)
    const vendNomeCache = {};
    for (const vRows of allVendNested) {
      for (const v of vRows) {
        const cod  = String(v.cod_vendedor || v.codigo || '').trim();
        const nome = (v.nome_vendedor || v.nome || '').trim();
        if (cod && nome) vendNomeCache[cod] = nome;
      }
    }

    const validCnpjs = new Set(targetBoards.map(b => lojas[b].replace(/\D/g,'')));

    // loja → vendedor → marca → item_key
    const tree = {};

    for (const r of rows) {
      const rowCnpj = (r.cnpj_emp||r.cnpj||'').replace(/\D/g,'');
      if (!rowCnpj || !validCnpjs.has(rowCnpj)) continue;
      if (r.cancelado === 'S' || r.cancelado === '1') continue;
      if ((r.soma_relatorio||'S').toUpperCase() === 'N') continue;
      const op = (r.operacao||'').trim().toUpperCase();
      if (op !== 'S' && op !== 'DS') continue;
      const serie = String(r.serie||r.serie_documento||'').trim();
      if (serie === '999') continue;
      if (serie === '4' && op !== 'DS') continue;
      if (serie === 'J') continue;

      const sign    = op === 'DS' ? -1 : 1;
      const qty     = parseBR(r.quantidade||'1');
      const vlrUnit = parseBR(r.preco_tabela_epoca||r.preco_unitario||'0');
      const vlrDesc = parseBR(r.desconto_item||r.desconto_total_item||'0');
      const vlrLiq  = Math.max(0, vlrUnit - vlrDesc);

      const lojaBoard  = r._board || targetBoards[0];
      const lojaLabel  = BOARD_LABEL[lojaBoard] || lojaBoard;
      const vendCod    = String(r.cod_vendedor||'').trim();
      const vendNome   = vendNomeCache[vendCod] || (r.nome_vendedor||r.vendedor||'').trim() || `Vendedor ${vendCod||'?'}`;
      const cod        = String(r.cod_produto||'').trim();
      const cat        = catalog[cod] || {};
      const marca      = (cat.marca || r.desc_marca || r.marca || '(sem marca)').trim();
      const desc       = (cat.nomeBase || r.descricao || r.descricao_produto || '').trim();
      const itemKey    = cod || desc;
      if (!itemKey) continue;

      if (!tree[lojaBoard]) tree[lojaBoard] = { label: lojaLabel, vendedores: {} };
      const T = tree[lojaBoard];
      if (!T.vendedores[vendCod]) T.vendedores[vendCod] = { cod: vendCod, nome: vendNome, marcas: {} };
      const V = T.vendedores[vendCod];
      if (!V.marcas[marca]) V.marcas[marca] = { marca, itens: {} };
      const M = V.marcas[marca];
      if (!M.itens[itemKey]) M.itens[itemKey] = { cod, desc, marca, qty: 0, venda_total: 0 };
      M.itens[itemKey].qty        += sign * qty;
      M.itens[itemKey].venda_total += sign * vlrLiq * qty;
    }

    // Serializa para lista plana ordenada: loja / vendedor / marca / item
    const resultado = [];
    for (const [, loja] of Object.entries(tree).sort((a,b) => a[0].localeCompare(b[0]))) {
      for (const [, vend] of Object.entries(loja.vendedores).sort((a,b) => a[1].nome.localeCompare(b[1].nome))) {
        for (const [, marc] of Object.entries(vend.marcas).sort((a,b) => a[0].localeCompare(b[0]))) {
          const itens = Object.values(marc.itens)
            .filter(i => i.qty !== 0)
            .sort((a,b) => b.venda_total - a.venda_total);
          for (const it of itens) {
            resultado.push({
              loja:        loja.label,
              vendedor:    vend.nome,
              marca:       marc.marca,
              cod:         it.cod,
              desc:        it.desc,
              qty:         +it.qty.toFixed(0),
              venda_total: +it.venda_total.toFixed(2),
            });
          }
        }
      }
    }

    res.json({ board, dtIni, dtFin, total: resultado.length, rows: resultado });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /api/conferencia/conciliacao-rede
// Recebe arquivo da Rede (Excel/CSV) e cruza com LinxMovimentoCartoes do Microvix
app.post('/api/conferencia/conciliacao-rede', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, dtIni, dtFin, linhas } = req.body;
    // linhas: [{ nsu, bandeira, valor, data }] — parseado no frontend
    if (!board || !dtIni || !dtFin || !Array.isArray(linhas)) {
      return res.status(400).json({ error: 'board, dtIni, dtFin e linhas obrigatórios' });
    }
    res.json(await conciliarRede(board, dtIni, dtFin, linhas));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// POST /api/conferencia/conciliacao-rede-api { board, dtIni, dtFin }
// Mesmo cruzamento, com as vendas buscadas direto na API Gestão de Vendas da Rede.
app.post('/api/conferencia/conciliacao-rede-api', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { board, dtIni, dtFin } = req.body || {};
    const redeApi = require('./services/redeApi');
    const pv = redeApi.PV_DA_LOJA[board];
    if (!pv) return res.status(400).json({ error: 'Loja sem estabelecimento Rede cadastrado' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dtIni || '') || !/^\d{4}-\d{2}-\d{2}$/.test(dtFin || '') || dtIni > dtFin)
      return res.status(400).json({ error: 'período inválido' });
    if (!redeApi.configurada()) return res.status(400).json({ error: 'API da Rede não configurada no servidor' });
    const vendas = await redeApi.vendas(pv, dtIni, dtFin);
    const linhas = vendas.filter(v => v.status === 'APPROVED')
      .map(v => ({ nsu: String(v.nsu), bandeira: v.bandeira, valor: v.amount, data: v.saleDate }));
    res.json({ ...(await conciliarRede(board, dtIni, dtFin, linhas)), fonte: 'api', pv });
  } catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});

// GET /api/conferencia/rede-api-dia?board=&date= — vendas de cartão do dia pela API da
// Rede, no formato do extrato do Passo 2 ({ mod, bandeira, valor }). A Rede só tem até
// ontem e não traz PIX. Sem dado: { rows: null, motivo }.
app.get('/api/conferencia/rede-api-dia', requireAuth, async (req, res) => {
  try {
    const { board, date } = req.query;
    const redeApi = require('./services/redeApi');
    const pv = redeApi.PV_DA_LOJA[board];
    if (!pv || !redeApi.configurada()) return res.json({ rows: null, motivo: '' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date inválida' });
    if (date >= fluxoCaixa.hojeBRT()) return res.json({ rows: null, motivo: 'A Rede só disponibiliza as vendas a partir do dia seguinte. Arraste o extrato ou volte amanhã.' });
    const MOD = { CREDIT: 'crédito', DEBIT: 'débito' };
    const rows = (await redeApi.vendas(pv, date, date)).filter(v => v.status === 'APPROVED' && MOD[v.modality?.type])
      .map(v => ({ mod: MOD[v.modality.type], bandeira: v.bandeira, valor: v.amount }));
    if (!rows.length) return res.json({ rows: null, motivo: 'A Rede não tem venda de cartão neste dia (ou ainda não processou). Arraste o extrato se precisar.' });
    res.json({ rows });
  } catch (e) { res.json({ rows: null, motivo: 'Não deu para buscar na Rede: ' + e.message }); }
});

async function conciliarRede(board, dtIni, dtFin, linhas) {
    const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
    const cnpj  = lojas[board];
    if (!cnpj) throw Object.assign(new Error(`Loja "${board}" não configurada`), { status: 400 });
    const chave     = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
    const cnpjClean = cnpj.replace(/\D/g, '');

    const { fetchMovimentoCartoes } = require('./services/microvix');
    const cartoesRows = await fetchMovimentoCartoes(cnpj, dtIni, dtFin, chave).catch(() => []);

    const parseBR = s => { const t = String(s||'').trim(); if (!t) return 0; return t.includes(',') ? parseFloat(t.replace(/\./g,'').replace(',','.')) || 0 : parseFloat(t) || 0; };

    // Monta mapa Microvix por NSU normalizado
    const mxMap = {};
    for (const r of cartoesRows) {
      const rowCnpj = (r.cnpj_emp || r.cnpj || '').replace(/\D/g, '');
      if (rowCnpj && rowCnpj !== cnpjClean) continue;
      const nsu = String(r.nsu || r.nsu_host || r.autorizacao || r.cod_autorizacao || '').trim().replace(/^0+/, '');
      if (!nsu) continue;
      mxMap[nsu] = {
        nsu,
        bandeira: (r.bandeira || r.desc_bandeira || '').trim(),
        valor:    parseBR(r.valor || r.valor_total || '0'),
        data:     String(r.data || r.data_movimento || '').trim().slice(0, 10),
        doc:      String(r.documento || '').trim(),
      };
    }

    // Monta mapa Rede por NSU normalizado
    const redeMap = {};
    for (const l of linhas) {
      const nsu = String(l.nsu || '').trim().replace(/^0+/, '');
      if (!nsu) continue;
      redeMap[nsu] = { nsu, bandeira: l.bandeira || '', valor: parseFloat(l.valor) || 0, data: l.data || '' };
    }

    const allNsus = new Set([...Object.keys(mxMap), ...Object.keys(redeMap)]);
    const resultado = [];
    for (const nsu of allNsus) {
      const mx   = mxMap[nsu];
      const rede = redeMap[nsu];
      if (mx && rede) {
        const difValor = +(rede.valor - mx.valor).toFixed(2);
        resultado.push({ nsu, status: Math.abs(difValor) > 0.01 ? 'divergencia_valor' : 'ok', mx, rede, difValor });
      } else if (mx && !rede) {
        resultado.push({ nsu, status: 'somente_microvix', mx, rede: null, difValor: null });
      } else {
        resultado.push({ nsu, status: 'somente_rede', mx: null, rede, difValor: null });
      }
    }

    resultado.sort((a, b) => {
      const ordem = { divergencia_valor: 0, somente_rede: 1, somente_microvix: 2, ok: 3 };
      return (ordem[a.status] ?? 9) - (ordem[b.status] ?? 9);
    });

    return {
      board, dtIni, dtFin,
      totalMx: Object.keys(mxMap).length,
      totalRede: Object.keys(redeMap).length,
      ok: resultado.filter(r => r.status === 'ok').length,
      divergencias: resultado.filter(r => r.status !== 'ok').length,
      resultado,
    };
}

// ════════════════════════════════════════════════════════════════════════════
// BALANÇO DE LOJA — leitura do coletor × estoque (services/balancoRotas.js)
// ════════════════════════════════════════════════════════════════════════════
require('./services/balancoRotas').register(app, {
  getDb: () => mongoDb, requireAuth, requireEscritorioOrAdmin, boardsLabel: BOARDS_LABEL,
  // Notas do card Recebimento de NF: as autorizadas e não armazenadas explicam falta
  getNfItems: async () => (await readDB()).nfItems || [],
  // Cadastro de produtos que o NEXO já mantém, se estiver no mesmo cluster
  getNexoDb: () => mongoDb ? mongoDb.client.db(process.env.NEXO_MONGODB_DB || 'integracao_site') : null,
});

// ════════════════════════════════════════════════════════════════════════════
// CERTIFICADOS DIGITAIS
// ════════════════════════════════════════════════════════════════════════════

let _certColReady = false;
async function getCertCol() {
  const col = mongoDb.collection('certificados');
  if (!_certColReady) {
    _certColReady = true;
    col.createIndex({ id: 1 }, { unique: true, background: true }).catch(() => {});
  }
  return col;
}

// GET /certificados — serve a página
app.get('/certificados', requireEscritorioOrAdmin, (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'certificados.html')));

// GET /api/certificados
app.get('/api/certificados', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const col = await getCertCol();
    const docs = await col.find({}).sort({ validade: 1 }).toArray();
    res.json(docs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/certificados
app.post('/api/certificados', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { loja, tipo, validade, obs } = req.body;
    if (!loja || !validade) return res.status(400).json({ error: 'loja e validade são obrigatórios' });
    const col = await getCertCol();
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const doc = {
      id, loja, tipo: tipo || 'e-CNPJ A1', validade, obs: obs || '',
      criadoPor: req.session?.user?.username || '?',
      criadoEm: new Date().toISOString(),
      atualizadoPor: null, atualizadoEm: null,
    };
    await col.insertOne(doc);
    res.json(doc);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/certificados/:id
app.put('/api/certificados/:id', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { loja, tipo, validade, obs } = req.body;
    const col = await getCertCol();
    const upd = {
      ...(loja     !== undefined && { loja }),
      ...(tipo     !== undefined && { tipo }),
      ...(validade !== undefined && { validade }),
      ...(obs      !== undefined && { obs }),
      atualizadoPor: req.session?.user?.username || '?',
      atualizadoEm: new Date().toISOString(),
    };
    const r = await col.findOneAndUpdate({ id: req.params.id }, { $set: upd }, { returnDocument: 'after' });
    if (!r) return res.status(404).json({ error: 'não encontrado' });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/certificados/:id
app.delete('/api/certificados/:id', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const col = await getCertCol();
    await col.deleteOne({ id: req.params.id });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/certificados/alertas — retorna certs vencidos ou próximos (para notif no login)
app.get('/api/certificados/alertas', requireAuth, async (req, res) => {
  try {
    const col = await getCertCol();
    const dias = parseInt(req.query.dias) || 30;
    const hoje = new Date(); hoje.setHours(0,0,0,0);
    const limite = new Date(hoje); limite.setDate(limite.getDate() + dias);
    const docs = await col.find({ validade: { $lte: limite.toISOString().slice(0,10) } }).sort({ validade: 1 }).toArray();
    res.json(docs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════════════════════════════════════
// SEGUROS
// ════════════════════════════════════════════════════════════════════════════

let _seguroColReady = false;
async function getSeguroCol() {
  const col = mongoDb.collection('seguros');
  if (!_seguroColReady) {
    _seguroColReady = true;
    col.createIndex({ id: 1 }, { unique: true, background: true }).catch(() => {});
  }
  return col;
}

// GET /api/seguros
app.get('/api/seguros', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const col = await getSeguroCol();
    const docs = await col.find({}).sort({ validade: 1 }).toArray();
    res.json(docs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/seguros
app.post('/api/seguros', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { loja, tipo, seguradora, apolice, validade, obs } = req.body;
    if (!loja || !validade) return res.status(400).json({ error: 'loja e validade são obrigatórios' });
    const col = await getSeguroCol();
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const doc = {
      id, loja, tipo: tipo || 'Seguro Empresarial', seguradora: seguradora || '', apolice: apolice || '',
      validade, obs: obs || '',
      criadoPor: req.session?.user?.username || '?',
      criadoEm: new Date().toISOString(),
      atualizadoPor: null, atualizadoEm: null,
    };
    await col.insertOne(doc);
    res.json(doc);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/seguros/:id
app.put('/api/seguros/:id', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { loja, tipo, seguradora, apolice, validade, obs } = req.body;
    const col = await getSeguroCol();
    const upd = {
      ...(loja       !== undefined && { loja }),
      ...(tipo       !== undefined && { tipo }),
      ...(seguradora !== undefined && { seguradora }),
      ...(apolice    !== undefined && { apolice }),
      ...(validade   !== undefined && { validade }),
      ...(obs        !== undefined && { obs }),
      atualizadoPor: req.session?.user?.username || '?',
      atualizadoEm: new Date().toISOString(),
    };
    const r = await col.findOneAndUpdate({ id: req.params.id }, { $set: upd }, { returnDocument: 'after' });
    if (!r) return res.status(404).json({ error: 'não encontrado' });
    res.json(r);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/seguros/:id
app.delete('/api/seguros/:id', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const col = await getSeguroCol();
    await col.deleteOne({ id: req.params.id });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/seguros/alertas — retorna seguros vencidos ou próximos (para notif no login)
app.get('/api/seguros/alertas', requireAuth, async (req, res) => {
  try {
    const col = await getSeguroCol();
    const dias = parseInt(req.query.dias) || 30;
    const hoje = new Date(); hoje.setHours(0,0,0,0);
    const limite = new Date(hoje); limite.setDate(limite.getDate() + dias);
    const docs = await col.find({ validade: { $lte: limite.toISOString().slice(0,10) } }).sort({ validade: 1 }).toArray();
    res.json(docs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════════════════════════════════════
// CONTRATOS DE LOCAÇÃO (lojas × shoppings)
// ════════════════════════════════════════════════════════════════════════════
const contratosLocacao = require('./services/contratosLocacao');

// Valor de aluguel não abre para supervisor, que passaria no requireEscritorioOrAdmin
function requireContratosLocacao(req, res, next) {
  requireEscritorioOrAdmin(req, res, () => {
    if (!ehAdminOuEscritorio(req.session.user)) return res.status(403).json({ error: 'Acesso restrito ao escritório' });
    next();
  });
}
const gravarContratosLocacao = db => writeDB(db, { caminhos: new Set(['contratosLocacao']) });

// GET /contratos-locacao — serve a página
app.get('/contratos-locacao', requireContratosLocacao, (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'contratos-locacao.html')));

// GET /api/contratos-locacao
app.get('/api/contratos-locacao', requireContratosLocacao, async (req, res) => {
  try {
    const db = await readDB();
    res.json({
      lojas: contratosLocacao.LOJAS,
      contratos: contratosLocacao.classificarTodos(db.contratosLocacao, todayBRT()),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/contratos-locacao/alertas — o que pede atenção, para a linha de Pendências
app.get('/api/contratos-locacao/alertas', requireContratosLocacao, async (req, res) => {
  try {
    const db = await readDB();
    res.json(contratosLocacao.classificarTodos(db.contratosLocacao, todayBRT())
      .filter(c => c.faixa !== 'ok')
      .map(({ loja, shopping, faixa, marco, alvo, dias }) =>
        ({ loja: contratosLocacao.LOJAS[loja] || loja, shopping, faixa, marco, alvo, dias })));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/contratos-locacao
app.post('/api/contratos-locacao', requireContratosLocacao, async (req, res) => {
  try {
    const { erro, dados } = contratosLocacao.normalizar(req.body);
    if (erro) return res.status(400).json({ error: erro });
    const db = await readDB();
    const doc = {
      id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      ...dados,
      criadoPor: req.session?.user?.username || '?',
      criadoEm: new Date().toISOString(),
      atualizadoPor: null, atualizadoEm: null,
    };
    db.contratosLocacao = [...(db.contratosLocacao || []), doc];
    await gravarContratosLocacao(db);
    res.json(doc);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PUT /api/contratos-locacao/:id
app.put('/api/contratos-locacao/:id', requireContratosLocacao, async (req, res) => {
  try {
    const { erro, dados } = contratosLocacao.normalizar(req.body);
    if (erro) return res.status(400).json({ error: erro });
    const db = await readDB();
    const atual = (db.contratosLocacao || []).find(c => c.id === req.params.id);
    if (!atual) return res.status(404).json({ error: 'não encontrado' });
    Object.assign(atual, dados, {
      atualizadoPor: req.session?.user?.username || '?',
      atualizadoEm: new Date().toISOString(),
    });
    await gravarContratosLocacao(db);
    res.json(atual);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/contratos-locacao/:id
app.delete('/api/contratos-locacao/:id', requireContratosLocacao, async (req, res) => {
  try {
    const db = await readDB();
    db.contratosLocacao = (db.contratosLocacao || []).filter(c => c.id !== req.params.id);
    await gravarContratosLocacao(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Start ──────────────────────────────────────────────────────────────────
// ── DRE ─────────────────────────────────────────────────────────────────────

app.get('/api/dre/config/:loja', requireAdmin, async (req, res) => {
  try {
    const cfg = await mongoDb.collection('dre_config').findOne({ loja: req.params.loja });
    res.json(cfg || { loja: req.params.loja });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/dre/config/:loja', requireAdmin, async (req, res) => {
  try {
    const doc = { ...req.body, loja: req.params.loja, updatedAt: new Date() };
    delete doc._id;
    await mongoDb.collection('dre_config').replaceOne({ loja: req.params.loja }, doc, { upsert: true });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/dre/historico/:loja', requireAdmin, async (req, res) => {
  try {
    const docs = await mongoDb.collection('dre_monthly')
      .find({ loja: req.params.loja })
      .sort({ ano: -1, mes: -1 })
      .limit(24)
      .toArray();
    res.json(docs);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/dre/:ano/:mes/:loja', requireAdmin, async (req, res) => {
  try {
    const { ano, mes, loja } = req.params;
    const y = parseInt(ano), m = parseInt(mes);
    const pad = n => String(n).padStart(2, '0');

    const [monthly, config] = await Promise.all([
      mongoDb.collection('dre_monthly').findOne({ loja, ano: y, mes: m }),
      mongoDb.collection('dre_config').findOne({ loja }),
    ]);

    // Fetch receita + CMV from conferência (Microvix) for the full month
    let receita_microvix = null, cmv_microvix = null;
    try {
      const lojas  = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
      const cnpj   = lojas[loja];
      if (cnpj) {
        const chave  = process.env[`MICROVIX_CHAVE_${loja.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
        const dtIni  = `${y}-${pad(m)}-01`;
        const lastDay = new Date(y, m, 0).getDate();
        const dtFin  = `${y}-${pad(m)}-${String(lastDay).padStart(2,'0')}`;
        const { fetchMovimento } = require('./services/microvix');
        const rows = await fetchMovimento(cnpj, dtIni, dtFin, chave);
        const cnpjClean = cnpj.replace(/\D/g, '');
        const parseBR = s => { const t = String(s||'').trim(); return t.includes(',') ? parseFloat(t.replace(/\./g,'').replace(',','.')) || 0 : parseFloat(t) || 0; };
        const seenDocs = new Set();
        let vlrLiquido = 0, vlrCusto = 0;
        for (const r of (Array.isArray(rows) ? rows : [])) {
          if ((r.cnpj_emp||r.cnpj||'').replace(/\D/g,'') !== cnpjClean) continue;
          if (r.cancelado === 'S' || r.cancelado === '1') continue;
          if ((r.soma_relatorio||'S').toUpperCase() === 'N') continue;
          const op = (r.operacao||'').trim().toUpperCase();
          if (op !== 'S' && op !== 'DS') continue;
          const serie = String(r.serie||r.serie_documento||'').trim();
          if (serie === '999') continue;
          if (serie === '4' && op !== 'DS') continue;
          if (serie === 'J') continue;
          const sign = op === 'DS' ? -1 : 1;
          const qty  = parseBR(r.quantidade||'1');
          vlrCusto  += sign * parseBR(r.custo_medio_epoca||r.preco_custo||'0') * qty;
          const doc = String(r.documento||'').trim();
          if (!doc || seenDocs.has(doc)) continue;
          seenDocs.add(doc);
          const vlrLiq = ['total_cartao','total_dinheiro','total_pix','total_cheque',
                          'total_crediario','total_convenio','total_cheque_prazo','total_deposito_bancario']
            .reduce((s, k) => s + parseBR(r[k]||'0'), 0)
            || parseBR(r.valor_total||r.total_liquido||'0');
          vlrLiquido += sign * vlrLiq;
        }
        receita_microvix = Math.round(vlrLiquido * 100) / 100;
        cmv_microvix     = Math.round(vlrCusto   * 100) / 100;
      }
    } catch(e) { console.warn('[DRE/microvix]', e.message); }

    res.json({ monthly: monthly || { loja, ano: y, mes: m }, config: config || { loja }, receita_microvix, cmv_microvix });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.put('/api/dre/:ano/:mes/:loja', requireAdmin, async (req, res) => {
  try {
    const { ano, mes, loja } = req.params;
    const y = parseInt(ano), m = parseInt(mes);
    const doc = { ...req.body, loja, ano: y, mes: m, updatedAt: new Date() };
    delete doc._id;
    await mongoDb.collection('dre_monthly').replaceOne({ loja, ano: y, mes: m }, doc, { upsert: true });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// ════════════════════════════════════════════════════════════════════════════
// PAUTA DE REUNIÃO MENSAL — uma por loja, por mês
// ════════════════════════════════════════════════════════════════════════════
// A reunião roda na última semana do mês, loja a loja. Nada de número digitado:
// performance, RH e pendências saem do que o sistema já tem. O que se escreve
// aqui é o que a conversa produziu — comentário, demanda e ação combinada.
// Ao fechar, cada ação vira item de pauta (meetingItems) da loja, que é onde a
// cobrança do mês seguinte já acontece hoje.

const pautaConf = require('./services/pautaConferencia');
const PAUTA_BOARDS = BOARDS.filter(b => b !== 'admin' && b !== 'escritorio');

function pautaKey(y, m, board) { return `${monthKey(y, m)}-${board}`; }

function pautaMesAnterior(y, m) { return m === 1 ? { y: y - 1, m: 12 } : { y, m: m - 1 }; }

// Datas ancoradas ao meio-dia UTC: imune a fuso e horário de verão.
function pautaAddDias(dateStr, dias) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

function pautaAddMeses(dateStr, meses) {
  const d   = new Date(dateStr + 'T12:00:00Z');
  const dia = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + meses);
  const ultimo = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(dia, ultimo));
  return d.toISOString().slice(0, 10);
}

function pautaDiasEntre(de, ate) {
  return Math.round((Date.parse(ate + 'T12:00:00Z') - Date.parse(de + 'T12:00:00Z')) / 86400000);
}

// Contrato de experiência: o dia da admissão conta como 1º dia do prazo.
function pautaVencContrato(admissao, dias) {
  if (!admissao || !dias) return null;
  return pautaAddDias(admissao, dias - 1);
}

const pautaNorm = s => (s || '').toString().toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();

// Ausência guarda o colaborador como texto livre; funcionário tem nome e apelido.
// Casa por igualdade do nome completo, do apelido, ou por primeiro+último nome.
function pautaMesmaPessoa(colaborador, emp) {
  const c = pautaNorm(colaborador);
  if (!c) return false;
  const nome    = pautaNorm(emp.name);
  const apelido = pautaNorm(emp.apelido);
  if (c === nome || (apelido && c === apelido)) return true;
  const p = nome.split(' ');
  if (p.length > 1 && c === `${p[0]} ${p[p.length - 1]}`) return true;
  return false;
}

// dailySales antigo guardava meta como número solto
function pautaMetaLoja(rec) {
  if (!rec) return 0;
  return typeof rec.meta === 'object' ? (rec.meta?.mensal || 0) : (rec.meta || 0);
}

// Conversão da Lista da Vez (indeva): atendimento marcado como "vendeu"
function pautaAtendimentosIndeva(db, y, m, board) {
  const store = db.indeva?.[board];
  if (!store) return [];
  const prefix = monthKey(y, m) + '-';
  const dias   = { ...(store.historico || {}) };
  if (store.date && store.atendimentos?.length) dias[store.date] = { atendimentos: store.atendimentos };
  const out = [];
  for (const [date, d] of Object.entries(dias)) {
    if (!date.startsWith(prefix)) continue;
    for (const a of (d.atendimentos || [])) out.push(a);
  }
  return out;
}

function pautaConversao(db, y, m, board) {
  const ats = pautaAtendimentosIndeva(db, y, m, board);
  if (!ats.length) return null;
  const conv = ats.filter(a => a.vendeu).length;
  return { total: ats.length, conv, pct: (conv / ats.length) * 100 };
}

function pautaConversaoPorVendedor(db, y, m, board) {
  const out = {};
  for (const a of pautaAtendimentosIndeva(db, y, m, board)) {
    const k = String(a.empId);
    if (!out[k]) out[k] = { total: 0, conv: 0 };
    out[k].total++;
    if (a.vendeu) out[k].conv++;
  }
  return out;
}

// Peso do dia no mês: quanto aquele dia vale do total (a soma do mês é 100).
// Sem peso cadastrado, o mês é linear. Mesma regra da Planilha do Mês.
function pautaPesoDoDia(db, y, m, board) {
  const w = pesosDoMes(db, monthKey(y, m), board);
  const padrao = 100 / new Date(y, m, 0).getDate();
  return ds => (w[ds] ?? padrao);
}

// A reunião acontece com o mês ainda em curso, então o corte é D-1: o dia de
// hoje ainda está sendo vendido e entraria no cálculo pela metade.
function pautaCorte(y, m, hoje) {
  const mk       = monthKey(y, m);
  const primeiro = `${mk}-01`;
  const ultimo   = `${mk}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  const ontem    = pautaAddDias(hoje, -1);
  if (ontem >= ultimo)  return { corte: ultimo, fechado: true };
  if (ontem < primeiro) return { corte: null,   fechado: false };
  return { corte: ontem, fechado: false };
}

// Quem esteve na loja NAQUELE mês — não quem está hoje. "inativo" é a foto de
// agora: quem saiu no dia 20 vendeu 20 dias e tem de aparecer na reunião do mês,
// senão a soma dos vendedores não fecha com o faturamento da loja. Vale a janela
// do vínculo — admitido até o fim do mês e desligado a partir do começo dele —,
// a mesma régua que a folha usa. E quem tem meta ou venda lançada na loja no mês
// entra sempre, inclusive quem foi transferido para outra loja depois.
function pautaEquipeDoMes(db, y, m, board) {
  const mk     = monthKey(y, m);
  const mesIni = `${mk}-01`;
  const mesFim = `${mk}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;

  const comLancamento = new Set();
  for (const [key, vs] of Object.entries(db.vsales || {})) {
    if (!key.startsWith(`${mk}-${board}-`)) continue;
    const temVenda = Object.keys(vs.entries || {}).some(ds => ds.startsWith(mk));
    if (!temVenda && !(vs.meta?.mensal > 0)) continue;
    comLancamento.add(parseInt(key.split('-').at(-1)));
  }

  return (db.employees || []).filter(e => {
    if (comLancamento.has(e.id)) return true;
    // Sem data de desligamento não dá para saber a janela: fica só o lançamento
    if (e.inativo && !e.desligamento) return false;
    return naLojaNoPeriodo(e, board, mesIni, mesFim);
  }).map(e => e.board === board ? e : { ...e, board, boardAtual: e.board });
}

// Quando a meta da loja não está lançada na Planilha do Mês, ela é a soma das
// metas individuais — é assim que a loja é cobrada.
function pautaMetaVendedores(db, y, m, board) {
  const mk = monthKey(y, m);
  let meta = 0;
  for (const emp of pautaEquipeDoMes(db, y, m, board)) {
    meta += db.vsales?.[`${mk}-${board}-${emp.id}`]?.meta?.mensal || 0;
  }
  return meta;
}

// Projeção pelo ritmo: o que já foi vendido dividido pelo peso que já correu.
// Mês fechado não se projeta — o realizado é o número.
function pautaProjetar(valor, pesoAcum, fechado) {
  if (fechado) return valor || null;
  if (!(pesoAcum > 0) || !(valor > 0)) return null;
  return valor * 100 / pesoAcum;
}

function pautaTotaisLoja(db, y, m, board) {
  const mk = monthKey(y, m);
  const { corte, fechado } = pautaCorte(y, m, todayBRT());
  const noCorte = ds => corte ? ds <= corte : false; // mês futuro não tem nada a contar

  // O faturamento da loja é a soma dos vendedores — é o lançamento que existe
  // todo dia. A Planilha do Mês só entra quando não há vsales no período.
  let venda = 0, pecas = 0, atend = 0;
  const porDia = {};
  for (const emp of pautaEquipeDoMes(db, y, m, board)) {
    const vs = db.vsales?.[`${mk}-${board}-${emp.id}`];
    for (const [ds, e] of Object.entries(vs?.entries || {})) {
      if (!noCorte(ds)) continue;
      venda += e.value || 0;
      pecas += e.pecas || 0;
      atend += e.atendimentos || 0;
      porDia[ds] = (porDia[ds] || 0) + (e.value || 0);
    }
  }
  let diasComVenda = Object.values(porDia).filter(v => v > 0).length;
  let fonte = 'vendedores';

  const rec = db.dailySales?.[`${mk}-${board}`];
  let fluxo = 0;
  for (const [ds, e] of Object.entries(rec?.entries || {})) {
    if (noCorte(ds)) fluxo += e.fluxo || 0;
  }
  if (venda === 0) {
    // Sem lançamento por vendedor no período: cai na Planilha do Mês
    let dsVenda = 0, dsPecas = 0, dsDias = 0;
    for (const [ds, e] of Object.entries(rec?.entries || {})) {
      if (!noCorte(ds)) continue;
      dsVenda += e.value || 0;
      dsPecas += e.pecas || 0;
      if ((e.value || 0) > 0) dsDias++;
    }
    if (dsVenda > 0) { venda = dsVenda; pecas = dsPecas; diasComVenda = dsDias; fonte = 'planilha do mês'; }
  }

  // storeFluxo é a contagem de porta feita pela loja — quando existe, manda nela
  const sf = db.storeFluxo?.[`${mk}-${board}`] || {};
  const fluxoPorta = Object.entries(sf)
    .filter(([ds]) => noCorte(ds))
    .reduce((s, [, v]) => s + (Number(v) || 0), 0);
  if (fluxoPorta > 0) fluxo = fluxoPorta;

  const peso = pautaPesoDoDia(db, y, m, board);
  let pesoAcum = 0;
  const totalDias = new Date(y, m, 0).getDate();
  for (let d = 1; d <= totalDias; d++) {
    const ds = `${mk}-${String(d).padStart(2, '0')}`;
    if (!noCorte(ds)) break;
    pesoAcum += peso(ds);
  }

  const projecao  = pautaProjetar(venda, pesoAcum, fechado);
  const projPecas = fechado ? (pecas || null) : (pautaProjetar(pecas, pesoAcum, false) ? Math.round(pautaProjetar(pecas, pesoAcum, false)) : null);
  const meta = pautaMetaLoja(rec) || pautaMetaVendedores(db, y, m, board);
  const conv = pautaConversao(db, y, m, board);

  return {
    meta, venda, pecas, fluxo, atend, diasComVenda, fonte,
    corte, fechado, pesoAcum: Math.round(pesoAcum * 10) / 10,
    projecao, projPecas,
    pct:     meta > 0 && venda > 0 ? (venda / meta) * 100 : null,
    pctProj: meta > 0 && projecao  ? (projecao / meta) * 100 : null,
    pa:   atend > 0 ? pecas / atend : null,
    tm:   atend > 0 ? venda / atend : null,
    conv: conv ? conv.pct : (fluxo > 0 && atend > 0 ? (atend / fluxo) * 100 : null),
    convFonte: conv ? 'lista da vez' : (fluxo > 0 && atend > 0 ? 'atendimentos / fluxo' : null),
  };
}

function pautaVendedores(db, y, m, board, pctLoja) {
  const mk   = monthKey(y, m);
  const conv = pautaConversaoPorVendedor(db, y, m, board);
  const { corte, fechado } = pautaCorte(y, m, todayBRT());
  const noCorte = ds => corte ? ds <= corte : false; // mês futuro não tem nada a contar

  const peso = pautaPesoDoDia(db, y, m, board);
  let pesoAcum = 0;
  const totalDias = new Date(y, m, 0).getDate();
  for (let d = 1; d <= totalDias; d++) {
    const ds = `${mk}-${String(d).padStart(2, '0')}`;
    if (!noCorte(ds)) break;
    pesoAcum += peso(ds);
  }

  const mesIni = `${mk}-01`;
  const mesFim = `${mk}-${String(totalDias).padStart(2, '0')}`;

  return pautaEquipeDoMes(db, y, m, board)
    .map(e => {
      const vs = db.vsales?.[`${mk}-${board}-${e.id}`] || {};
      let venda = 0, pecas = 0, atend = 0, dias = 0;
      for (const [ds, en] of Object.entries(vs.entries || {})) {
        if (!noCorte(ds)) continue;
        venda += en.value || 0; pecas += en.pecas || 0; atend += en.atendimentos || 0;
        if ((en.value || 0) > 0) dias++;
      }
      const meta = vs.meta?.mensal || 0;
      const c    = conv[String(e.id)];
      // Quem esteve de férias no mês vendeu menos por acordo, não por ritmo:
      // a projeção linear puniria duas vezes. Fica registrado para a leitura.
      const projecao = pautaProjetar(venda, pesoAcum, fechado);
      return {
        id: e.id, nome: e.apelido || e.name, nomeCompleto: e.name,
        cargo: e.cargo || '', gerente: e.isVendedor === false,
        meta, venda, pecas, atend, dias, projecao,
        pct:     meta > 0 && venda > 0 ? (venda / meta) * 100 : null,
        pctProj: meta > 0 && projecao  ? (projecao / meta) * 100 : null,
        // Acima do % da loja é quem puxou o mês; abaixo é quem foi carregado
        delta: (meta > 0 && projecao && pctLoja != null) ? ((projecao / meta) * 100) - pctLoja : null,
        pa:   atend > 0 ? pecas / atend : null,
        tm:   atend > 0 ? venda / atend : null,
        conv: c && c.total > 0 ? (c.conv / c.total) * 100 : null,
        diasFerias: (vs.meta?.vacationDays || []).length,
        admissao: e.admissao || '', desligamento: e.desligamento || '',
        // Quem entrou ou saiu no meio do mês não é comparável com quem fez o mês
        // inteiro — a linha precisa dizer isso antes de alguém cobrar ritmo.
        entrouNoMes: !!(e.admissao     && e.admissao     >  mesIni && e.admissao     <= mesFim),
        saiuNoMes:   periodosDoVinculo(e).some(p => p.desligamento && p.desligamento >= mesIni && p.desligamento <= mesFim),
      };
    })
    .sort((a, b) => b.venda - a.venda);
}

// Premiação semanal já ganha no mês, por colaborador da loja. Sai da mesma
// função que a folha usa para pagar — o número que a gerente ouve na reunião é
// o número que caiu no bolso, não uma segunda conta parecida.
function pautaPremiacoes(db, y, m, board) {
  const employees = folhaEmployeesDoMes(db, y, m);
  const r = calcPremiacaoSemanal(db, y, m, employees);
  const porEmp = {};
  for (const e of employees) {
    if (e.board !== board) continue;
    // Quem recebe prêmio de mais de uma loja (supervisor) só entra aqui com o
    // que ganhou por ESTA loja — o resto não é assunto desta reunião.
    const detInd  = r.premiacaoSemanalDetalhe[e.id]    || [];
    const detLoja = (r.premiacaoSemanalGerDetalhe[e.id] || []).filter(x => !x.board || x.board === board);
    const individual = detInd.reduce((a, x) => a + x.valor, 0);
    const daLoja     = detLoja.reduce((a, x) => a + x.valor, 0);
    const porSemana = {};
    for (const x of detInd)  (porSemana[x.label] ??= { label: x.label, individual: 0, loja: 0 }).individual += x.valor;
    for (const x of detLoja) (porSemana[x.label] ??= { label: x.label, individual: 0, loja: 0 }).loja       += x.valor;
    // A semana que abre o mês pode começar no mês anterior (26/07 – 01/08): por
    // rótulo ela cairia no fim da lista, quando é a primeira da conversa.
    const ordem = d => {
      const [dd, mm] = d.label.slice(0, 5).split('/').map(Number);
      return (mm === m ? 100 : 0) + dd;
    };
    porEmp[e.id] = {
      individual, loja: daLoja, total: individual + daLoja,
      semanas: Object.keys(porSemana).length,
      detalhe: Object.values(porSemana).sort((a, b) => ordem(a) - ordem(b)),
    };
  }
  return { semanas: r.semanasAvaliadas.length, porEmp };
}

// Média dos últimos meses fechados contra o mês em curso. A pergunta da reunião
// não é "quanto ele fez", é "melhorou ou piorou": a média tira o mês atípico e o
// delta diz para que lado a agulha andou. Em todos estes indicadores, mais é
// melhor — por isso um único sinal serve para os quatro.
function pautaMedia3M(historico, vendedores, loja, premAtual, meses = 3) {
  const usados = (historico || []).slice(-meses);
  const media  = arr => {
    const v = arr.filter(x => x != null && !Number.isNaN(x));
    return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
  };
  const cmp = (m, a) => ({ media: m, atual: a, delta: m != null && a != null ? a - m : null });

  const emCurso = !loja.fechado;

  const indicadoresDe = (hs, atual) => ({
    pct:  cmp(media(hs.map(h => h.pct)),  atual.pct),
    pa:   cmp(media(hs.map(h => h.pa)),   atual.pa),
    tm:   cmp(media(hs.map(h => h.tm)),   atual.tm),
    conv: cmp(media(hs.map(h => h.conv)), atual.conv),
  });
  // Ruído de ponto flutuante não é melhora, e ficar igual não é piora: o placar
  // separa os três lados para a leitura da reunião não virar 0 de 2 num mês parado.
  const contar = ind => {
    const vs  = Object.values(ind).filter(x => x.delta != null);
    const dir = x => Number(x.delta.toFixed(6));
    return {
      avaliados:  vs.length,
      melhoraram: vs.filter(x => dir(x) > 0).length,
      pioraram:   vs.filter(x => dir(x) < 0).length,
    };
  };

  const hsLoja  = usados.map(h => h.loja);
  const indLoja = indicadoresDe(hsLoja, {
    pct: emCurso ? loja.pctProj : loja.pct, pa: loja.pa, tm: loja.tm, conv: loja.conv,
  });
  const premioLojaAtual = Object.values(premAtual || {}).reduce((a, x) => a + x.total, 0);

  const linhas = (vendedores || []).map(v => {
    const hs  = usados.map(h => h.vendedores.find(x => x.id === v.id)).filter(Boolean);
    const ind = indicadoresDe(hs, {
      pct: emCurso ? v.pctProj : v.pct, pa: v.pa, tm: v.tm, conv: v.conv,
    });
    const pr = premAtual?.[v.id] || { total: 0, semanas: 0 };
    return {
      id: v.id, nome: v.nome, gerente: v.gerente,
      mesesComparados: hs.length,
      ...ind,
      premio: {
        media:   media(hs.map(h => h.premio || 0)),
        total3m: hs.reduce((a, h) => a + (h.premio || 0), 0),
        atual:   pr.total,
        semanas: pr.semanas,
      },
      ...contar(ind),
    };
  });

  return {
    meses: usados.map(h => ({ year: h.year, month: h.month })),
    emCurso,
    loja: {
      ...indLoja,
      premio: {
        media:   media(hsLoja.map(h => h.premio || 0)),
        total3m: hsLoja.reduce((a, h) => a + (h.premio || 0), 0),
        atual:   premioLojaAtual,
      },
      ...contar(indLoja),
    },
    vendedores: linhas,
  };
}
// Histórico dos meses fechados. O que interessa não é só o % do vendedor, é o
// quanto ele ficou acima ou abaixo do % da loja naquele mês: vender 95% num mês
// em que a loja fez 85% é puxar o resultado, e o número absoluto esconde isso.
function pautaHistorico(db, y, m, board, meses) {
  const out  = [];
  let cy = y, cm = m;

  for (let i = 0; i < meses; i++) {
    ({ y: cy, m: cm } = pautaMesAnterior(cy, cm));
    const mk   = monthKey(cy, cm);
    const loja = pautaTotaisLoja(db, cy, cm, board);
    if (!loja.venda) continue; // mês sem lançamento nenhum não entra na conversa
    const emps = pautaEquipeDoMes(db, cy, cm, board);

    // Os mesmos indicadores do mês em curso, para a média dos últimos meses
    // ser comparável linha a linha com o agora — não só o % da meta.
    const convMes = pautaConversaoPorVendedor(db, cy, cm, board);
    const premMes = pautaPremiacoes(db, cy, cm, board).porEmp;

    const vendedores = [];
    for (const e of emps) {
      const vs = db.vsales?.[`${mk}-${board}-${e.id}`];
      if (!vs) continue;
      let venda = 0, pecas = 0, atend = 0;
      for (const en of Object.values(vs.entries || {})) {
        venda += en.value || 0; pecas += en.pecas || 0; atend += en.atendimentos || 0;
      }
      const meta = vs.meta?.mensal || 0;
      if (!venda && !meta) continue; // não estava na loja nesse mês
      const pct = meta > 0 && venda > 0 ? (venda / meta) * 100 : null;
      const c   = convMes[String(e.id)];
      vendedores.push({
        id: e.id, nome: e.apelido || e.name, gerente: e.isVendedor === false,
        meta, venda, pct, pecas, atend,
        // Diferença em pontos percentuais para o % da loja no mesmo mês
        delta: pct != null && loja.pct != null ? pct - loja.pct : null,
        pa:   atend > 0 ? pecas / atend : null,
        tm:   atend > 0 ? venda / atend : null,
        conv: c && c.total > 0 ? (c.conv / c.total) * 100 : null,
        premio: premMes[e.id] ? premMes[e.id].total : 0,
        diasFerias: (vs.meta?.vacationDays || []).length,
      });
    }
    vendedores.sort((a, b) => b.venda - a.venda);
    out.push({
      year: cy, month: cm,
      loja: {
        meta: loja.meta, venda: loja.venda, pct: loja.pct, pecas: loja.pecas,
        atend: loja.atend, pa: loja.pa, tm: loja.tm, conv: loja.conv, fonte: loja.fonte,
        premio: Object.values(premMes).reduce((acc, x) => acc + x.total, 0),
      },
      vendedores,
    });
  }
  return out.reverse(); // do mais antigo para o mais novo
}

// Faturamento de referência: o do próprio sistema quando existe; senão o
// histórico consolidado em perf-hist.js (fonte única, não duplicar números).
function pautaFaturamento(db, y, m, board) {
  const t = pautaTotaisLoja(db, y, m, board);
  if (t.venda > 0) return { venda: t.venda, meta: t.meta, pecas: t.pecas, fonte: 'sistema' };
  const h = PERF_HIST[board]?.[y]?.[m - 1];
  return h ? { venda: h, meta: 0, pecas: 0, fonte: 'histórico' } : { venda: 0, meta: 0, pecas: 0, fonte: null };
}

// Valor do estoque mês a mês. Este número não vem de sistema: é o que a loja e
// o escritório apuraram e deixaram gravado na pauta de cada mês. Um mês isolado
// não diz nada; doze lado a lado mostram estoque subindo enquanto a venda não
// sobe — que é a conversa que interessa.
function pautaEstoqueHistorico(db, y, m, board, meses = 12) {
  const out = [];
  let cy = y, cm = m;
  for (let i = 0; i < meses; i++) {
    const p  = db.pautas?.[pautaKey(cy, cm, board)];
    const e  = p?.estoqueManual  || {};
    const pr = p?.produtosResumo || null;
    const fat = pautaFaturamento(db, cy, cm, board);
    const custo = e.custo || 0, venda = e.venda || 0;
    out.push({
      year: cy, month: cm,
      custo, venda, data: e.data || '', obs: e.obs || '',
      markup: custo > 0 && venda > 0 ? venda / custo : null,
      margem: custo > 0 && venda > 0 ? (1 - custo / venda) * 100 : null,
      // Quantos meses de venda estão parados na loja, no ritmo daquele mês
      cobertura: venda > 0 && fat.venda > 0 ? venda / fat.venda : null,
      faturado: fat.venda || 0,
      // O estoque que o Microvix mostrou quando a pauta daquele mês foi montada
      microvix: pr ? { valor: pr.totalEstoque || 0, pecas: pr.pecasEstoque || 0, em: pr.geradoEm || '' } : null,
    });
    ({ y: cy, m: cm } = pautaMesAnterior(cy, cm));
  }
  return out.reverse(); // do mais antigo para o mais novo
}
function pautaRH(db, board, y, m, hoje) {
  const mk     = monthKey(y, m);
  const iniMes = `${mk}-01`;
  const fimMes = `${mk}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  // quem passou pela loja (inclusive transferido para outra depois)
  const emps   = (db.employees || []).filter(e => passouPelaLoja(e, board));
  const ativos = emps.filter(e => !e.inativo && e.board === board);

  const admissoes = emps.flatMap(e => periodosDoVinculo(e)
    .filter(p => (p.admissao || '').startsWith(mk) && lojaNoDia(e, p.admissao) === board)
    .map(p => ({ nome: e.apelido || e.name, cargo: p.cargo || e.cargo || '', data: p.admissao })));

  const desligamentos = emps.flatMap(e => periodosDoVinculo(e)
    .filter(p => (p.desligamento || '').startsWith(mk) && lojaNoDia(e, p.desligamento) === board)
    .map(p => ({ nome: e.apelido || e.name, cargo: p.cargo || e.cargo || '', data: p.desligamento })));

  // Contrato de experiência: o que vence nos próximos 60 dias ou venceu nos últimos 30
  const contratos = [];
  for (const e of ativos) {
    if (!e.admissao || !(e.contrato1 || e.contrato2)) continue;
    const baseExp = e.admissaoContrato || e.admissao; // experiência conta do contrato
    const venc1 = pautaVencContrato(baseExp, e.contrato1);
    const venc2 = (e.contrato1 && e.contrato2) ? pautaVencContrato(baseExp, e.contrato1 + e.contrato2) : null;
    const d1 = venc1 ? pautaDiasEntre(hoje, venc1) : null;
    const d2 = venc2 ? pautaDiasEntre(hoje, venc2) : null;
    if (![d1, d2].some(d => d !== null && d >= -30 && d <= 60)) continue;
    contratos.push({
      nome: e.apelido || e.name, cargo: e.cargo || '', admissao: baseExp,
      venc1, venc2, dias1: d1, dias2: d2,
      // 1º prazo já venceu e o 2º ainda corre: é a hora de decidir a efetivação
      decisao: d1 !== null && d1 < 0 && d2 !== null && d2 >= 0,
      // sem 2º contrato cadastrado e o 1º vencendo: prorrogar ou desligar
      semSegundo: !venc2,
    });
  }
  contratos.sort((a, b) => {
    const ka = [a.dias1, a.dias2].filter(d => d !== null && d >= 0);
    const kb = [b.dias1, b.dias2].filter(d => d !== null && d >= 0);
    return (ka.length ? Math.min(...ka) : 999) - (kb.length ? Math.min(...kb) : 999);
  });

  // Férias: a cada aniversário da admissão o colaborador ganha 30 dias, e tem
  // os 12 meses seguintes para tirar (período concessivo). As férias lançadas em
  // Ausências abatem o saldo, do período mais antigo para o mais novo. "Zerar"
  // grava feriasZeradoAte = último aniversário completo: dali para trás tudo
  // conta como tirado — é para férias que foram gozadas mas nunca lançadas.
  const feriasAus = (db.ausencias || []).filter(a => a.board === board && a.tipo === 'ferias');
  const ferias = [];
  const feriasZeradas = [];
  for (const e of ativos) {
    if (!e.admissao) continue;
    const zerado  = e.feriasZeradoAte || '';
    const gozos   = feriasAus.filter(a => _ausDoEmp(a, e, () => pautaMesmaPessoa(a.colaborador, e)) && a.dataInicio >= (zerado || e.admissao));
    const futuras = gozos.filter(a => a.dataInicio > hoje).sort((a, b) => a.dataInicio.localeCompare(b.dataInicio));
    const passadas = gozos.filter(a => a.dataInicio <= hoje).sort((a, b) => a.dataFim.localeCompare(b.dataFim));
    const ultimo  = passadas.length ? passadas[passadas.length - 1].dataFim : null;
    // Férias em andamento contam inteiras: o colaborador já está fora.
    let tirados   = passadas.reduce((s, a) => s + pautaDiasEntre(a.dataInicio, a.dataFim) + 1, 0);

    let anos = 0;
    while (pautaAddMeses(e.admissao, 12 * (anos + 1)) <= hoje) anos++;
    const abertos = [];
    for (let k = 1; k <= anos; k++) {
      const aquisitivoFim = pautaAddMeses(e.admissao, 12 * k);
      if (zerado && aquisitivoFim <= zerado) continue;
      const usa = Math.min(30, tirados);
      tirados -= usa;
      if (usa < 30) abertos.push({ aquisitivoFim, limiteGozo: pautaAddMeses(e.admissao, 12 * (k + 1)), saldo: 30 - usa });
    }

    if (zerado && e.feriasZeradoEm)
      feriasZeradas.push({ id: e.id, nome: e.apelido || e.name, ate: zerado, em: e.feriasZeradoEm, por: e.feriasZeradoPor || '' });

    const proxAquis = pautaAddMeses(e.admissao, 12 * (anos + 1));
    const diasAquis = pautaDiasEntre(hoje, proxAquis);
    const base      = abertos[0] || { aquisitivoFim: proxAquis, limiteGozo: pautaAddMeses(e.admissao, 12 * (anos + 2)), saldo: 0 };
    const diasLimite = pautaDiasEntre(hoje, base.limiteGozo);
    let status = null;
    if (abertos.length)       status = diasLimite < 0 ? 'vencida' : 'direito adquirido';
    else if (diasAquis <= 90) status = 'a vencer';
    if (!status && !futuras.length) continue;
    ferias.push({
      id: e.id, nome: e.apelido || e.name, admissao: e.admissao,
      ultimoGozo: ultimo, aquisitivoFim: base.aquisitivoFim, limiteGozo: base.limiteGozo,
      diasParaLimite: diasLimite, status: status || 'agendada',
      saldoDias: abertos.reduce((s, p) => s + p.saldo, 0),
      periodosAbertos: abertos.length,
      podeZerar: abertos.length > 0,
      agendada: futuras.length ? { inicio: futuras[0].dataInicio, fim: futuras[0].dataFim } : null,
    });
  }
  ferias.sort((a, b) => a.diasParaLimite - b.diasParaLimite);

  // Atestados e férias que tocam o mês da reunião
  const ausenciasMes = (db.ausencias || [])
    .filter(a => a.board === board && a.dataInicio <= fimMes && a.dataFim >= iniMes)
    .map(a => ({ tipo: a.tipo, colaborador: a.colaborador, dataInicio: a.dataInicio, dataFim: a.dataFim, observacao: a.observacao || '' }))
    .sort((a, b) => a.dataInicio.localeCompare(b.dataInicio));

  return {
    ativos: ativos.length,
    vendedores: ativos.filter(e => e.isVendedor !== false).length,
    admissoes, desligamentos, contratos, ferias, feriasZeradas, ausenciasMes,
  };
}

function pautaPendencias(db, board) {
  return (db.meetingItems || [])
    .filter(x => x.board === board && !x.archived)
    .map(x => ({
      id: x.id, text: x.text, year: x.year, month: x.month,
      origin: x.origin || 'admin', visibility: x.visibility || 'admin',
      addedBy: x.addedBy || '', addedAt: x.addedAt || '',
    }))
    .sort((a, b) => (a.year - b.year) || (a.month - b.month) || (a.id - b.id));
}

function pautaVazia(y, m, board) {
  return {
    year: y, month: m, board,
    status: 'rascunho',
    realizadaEm: '', participantes: '',
    comentarios: { performance: '', vendedores: '', crm: '', rh: '', produtos: '', balanco: '' },
    vendedorNotas: {},
    rhItens: [], demandas: [], acoes: [], conferencia: [],
    estoqueManual: { custo: 0, venda: 0, data: '', obs: '' },
    metaProximoMes: { valor: 0, obs: '' },
    balanco: { diferenca: 0, data: '', obs: '', imagens: [] },
    produtosResumo: null, roteiro: null, snapshot: null,
    createdAt: null, updatedAt: null, updatedBy: '',
  };
}

function pautaDaLoja(db, y, m, board) {
  const p = db.pautas?.[pautaKey(y, m, board)];
  return p ? { ...pautaVazia(y, m, board), ...p } : pautaVazia(y, m, board);
}

// ── Prints do fechamento de balanço ──────────────────────────────────────────
// O documento principal já carrega a rede inteira e é lido a cada tela: imagem
// nenhuma entra nele. Cada print vira um documento próprio, e a pauta guarda só
// a ficha (id, nome, tamanho). Sem Mongo — desenvolvimento — cai no disco.
const PAUTA_IMG_MAX = 8 * 1024 * 1024; // por print, já decodificado

function pautaImgPath(id) {
  return path.join(UPLOADS_DIR, `pauta-balanco-${id}.bin`);
}

async function pautaImgSalvar(id, mime, buf) {
  if (mongoDb) {
    await mongoDb.collection('pautaImagens').replaceOne(
      { _id: id },
      { _id: id, mime, data: buf, createdAt: new Date().toISOString() },
      { upsert: true }
    );
    return;
  }
  fs.writeFileSync(pautaImgPath(id), buf);
}

async function pautaImgLer(id) {
  if (mongoDb) {
    const doc = await mongoDb.collection('pautaImagens').findOne({ _id: id });
    if (!doc) return null;
    return { mime: doc.mime, buf: doc.data.buffer ? Buffer.from(doc.data.buffer) : Buffer.from(doc.data) };
  }
  const f = pautaImgPath(id);
  if (!fs.existsSync(f)) return null;
  return { mime: null, buf: fs.readFileSync(f) };
}

async function pautaImgApagar(id) {
  if (mongoDb) { await mongoDb.collection('pautaImagens').deleteOne({ _id: id }); return; }
  try { fs.unlinkSync(pautaImgPath(id)); } catch {}
}

// GET /pauta — serve a página
app.get('/pauta', requireEscritorioOrAdmin, (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'pauta.html')));

// ── Prêmios da campanha (KPI % sobre a meta) ──────────────────────────────
// A campanha (modal Campanhas) pode ter prêmios: loja ≥ limiar → gerente e
// caixa; 1º lugar em % da meta individual; vendedor ≥ limiar; loja campeã →
// confraternização. Regras e cálculo em services/premiacaoMensal.js; os números
// de loja e vendedor saem das funções da pauta (pautaTotaisLoja /
// pautaVendedores), então o % é o mesmo da reunião. Só mostra quem ganha:
// NÃO lança nada na folha (decisão do Leonardo, 01/12/2026).
// O cálculo é por mês (meta mensal): a campanha precisa começar e terminar no
// mesmo mês.
function premiosDaCampanha(db, camp) {
  if (camp.kpi !== 'pct_meta' || !camp.premios?.ativo) return null;
  const [y, m] = camp.startDate.split('-').map(Number);
  if (camp.endDate.slice(0, 7) !== camp.startDate.slice(0, 7))
    return { erro: 'Os prêmios são calculados por mês: a campanha precisa começar e terminar no mesmo mês.' };
  const mk     = monthKey(y, m);
  const mesFim = `${mk}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  const { fechado } = pautaCorte(y, m, todayBRT());
  const porId = new Map((db.employees || []).map(e => [e.id, e]));
  const participa = b => participaCampanha(camp, b);

  const lojas = [], pessoas = [];
  for (const board of PAUTA_BOARDS.filter(participa)) {
    const t = pautaTotaisLoja(db, y, m, board);
    lojas.push({ board, label: BOARDS_LABEL[board] || board, meta: t.meta, venda: t.venda,
      projecao: t.projecao, pct: t.pct, pctProj: t.pctProj });
    const vend = new Map(pautaVendedores(db, y, m, board, null).map(v => [v.id, v]));
    for (const e of pautaEquipeDoMes(db, y, m, board)) {
      const orig = porId.get(e.id) || e;
      const v = vend.get(e.id) || {};
      pessoas.push({ id: e.id, nome: e.apelido || e.name, board, cargo: e.cargo || '',
        isVendedor: e.isVendedor, omni: !!e.omniChannel,
        meta: v.meta || 0, venda: v.venda || 0, projecao: v.projecao || null, pct: v.pct ?? null, pctProj: v.pctProj ?? null,
        ativoNoFim: vinculoNoDia(orig, mesFim), naLojaNoFim: lojaNoDia(orig, mesFim) === board });
    }
  }
  return { ...premiacaoMensal.calcular({ lojas, pessoas, fechado, config: camp.premios }), mes: mk };
}

// Tela /premiacoes: o que lançar à mão na folha do mês. Usa a campanha de
// % sobre a meta com prêmios daquele mês; em dezembro/2026, sem campanha
// cadastrada, usa as regras de "Premiações DEZEMBRO 26" (01/12 a 31/12).
const PREMIOS_DEZ_2026 = { id: 0, name: 'Premiações Dezembro 26', kpi: 'pct_meta', scope: 'rede', stores: [],
  startDate: '2026-12-01', endDate: '2026-12-31', premios: { ativo: true, ...premiacaoMensal.PADRAO } };
// Todas as campanhas com prêmios do mês (uma por loja, em dez/2026)
function campanhasDePremiosDoMes(db, mk) {
  const cs = (db.campaigns || []).filter(x => x.kpi === 'pct_meta' && x.premios?.ativo && x.startDate.slice(0, 7) === mk)
    .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
  if (cs.length) return { camps: cs, origem: 'campanha' };
  if (mk === '2026-12') return { camps: [PREMIOS_DEZ_2026], origem: 'padrao' };
  return null;
}

app.get('/premiacoes', requireEscritorioOrAdmin, (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'premiacoes.html')));

app.get('/api/premiacao-mensal/:year/:month', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    if (!(y > 2000) || !(m >= 1 && m <= 12)) return res.status(400).json({ error: 'Mês inválido' });
    const db = await readDB();
    const achou = campanhasDePremiosDoMes(db, monthKey(y, m));
    if (!achou) return res.json({ semCampanha: true, mes: monthKey(y, m) });
    // Junta o resultado de cada campanha (loja que aparece em mais de uma conta uma vez só)
    const junto = { lojas: [], vendedores: [], equipeLoja: [], premios: [], campeas: [], total: 0, fechado: false, config: null };
    const vistas = new Set();
    for (const c of achou.camps) {
      const r = premiosDaCampanha(db, c);
      if (!r || r.erro) continue;
      junto.fechado = r.fechado; junto.config = junto.config || r.config;
      const novas = new Set(r.lojas.map(l => l.board).filter(b => !vistas.has(b)));
      const daqui = x => novas.has(x.board);
      junto.lojas.push(...r.lojas.filter(daqui)); junto.vendedores.push(...r.vendedores.filter(daqui));
      junto.equipeLoja.push(...r.equipeLoja.filter(daqui)); junto.premios.push(...r.premios.filter(daqui));
      junto.campeas.push(...r.campeas.filter(daqui));
      novas.forEach(b => vistas.add(b));
    }
    if (!junto.config) return res.json({ semCampanha: true, erro: 'As campanhas do mês precisam começar e terminar no mesmo mês.', mes: monthKey(y, m) });
    junto.lojas.sort((a, b) => (b.ref ?? -1) - (a.ref ?? -1));
    junto.vendedores.sort((a, b) => (b.ref ?? -1) - (a.ref ?? -1));
    junto.total = Math.round(junto.premios.reduce((s, x) => s + x.valor, 0) * 100) / 100;
    const cs = achou.camps;
    res.json({ ...junto, origem: achou.origem, ativa: true,
      campanha: { nome: cs.length === 1 ? cs[0].name : `${cs.length} campanhas (uma por loja)`,
        inicio: cs.map(c => c.startDate).sort()[0], fim: cs.map(c => c.endDate).sort().pop() } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// % da meta de cada vendedor numa campanha de "% sobre Meta" de um mês só:
// realizado e projetado para o fim do mês (o mesmo da Pauta e dos prêmios).
// O ranking usa o projetado enquanto o mês corre, e o realizado depois.
app.get('/api/campaigns/:id/pct-meta', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    const camp = (db.campaigns || []).find(c => c.id === parseInt(req.params.id));
    if (!camp) return res.status(404).json({ error: 'Campanha não encontrada' });
    const board = req.session.user.board;
    if (board && camp.scope !== 'rede' && !(camp.stores || []).includes(board))
      return res.status(403).json({ error: 'Sem permissão' });
    if (camp.kpi !== 'pct_meta' || camp.startDate.slice(0, 7) !== camp.endDate.slice(0, 7)) return res.json({ naoSeAplica: true });
    const r = premiosDaCampanha(db, { ...camp, premios: { ...(camp.premios || {}), ativo: true } });
    res.json({ fechado: r.fechado, vendedores: r.vendedores.map(v => ({ id: v.id, nome: v.nome, board: v.board,
      meta: v.meta, venda: v.venda, pct: v.pct, pctProj: v.pctProj })) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/campaigns/:id/premios', requireAuth, async (req, res) => {
  try {
    const db = await readDB();
    const camp = (db.campaigns || []).find(c => c.id === parseInt(req.params.id));
    if (!camp) return res.status(404).json({ error: 'Campanha não encontrada' });
    const board = req.session.user.board;
    if (board && camp.scope !== 'rede' && !(camp.stores || []).includes(board))
      return res.status(403).json({ error: 'Sem permissão' });
    res.json(premiosDaCampanha(db, camp) || { semPremios: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/pautas/:year/:month — status de cada loja no mês (para o seletor)
app.get('/api/pautas/:year/:month', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const db = await readDB();
    res.json(PAUTA_BOARDS.map(board => {
      const p = db.pautas?.[pautaKey(y, m, board)];
      return {
        board, label: BOARDS_LABEL[board] || board,
        status: p?.status || 'nova',
        realizadaEm: p?.realizadaEm || '',
        acoes: (p?.acoes || []).length,
        pendencias: pautaPendencias(db, board).length,
      };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/pauta/:year/:month/:board — pauta salva + tudo que o sistema já sabe
app.get('/api/pauta/:year/:month/:board', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const board = req.params.board;
    if (!PAUTA_BOARDS.includes(board)) return res.status(400).json({ error: 'Loja inválida' });

    const db   = await readDB();
    const hoje = todayBRT();
    const { y: py, m: pm } = pautaMesAnterior(y, m);

    const loja     = pautaTotaisLoja(db, y, m, board);
    const anterior = pautaFaturamento(db, py, pm, board);
    const anoAnt   = pautaFaturamento(db, y - 1, m, board);
    // Comparar o parcial do mês em curso com um mês fechado dá sempre queda:
    // a base da comparação é a projeção de fechamento.
    const base     = loja.projecao ?? loja.venda;

    res.json({
      pauta: pautaDaLoja(db, y, m, board),
      label: BOARDS_LABEL[board] || board,
      dados: {
        loja: {
          ...loja,
          anterior:    { ...anterior, year: py,    month: pm },
          anoAnterior: { ...anoAnt,   year: y - 1, month: m  },
          base,
          varAnterior:    anterior.venda > 0 && base ? ((base - anterior.venda) / anterior.venda) * 100 : null,
          varAnoAnterior: anoAnt.venda   > 0 && base ? ((base - anoAnt.venda)   / anoAnt.venda)   * 100 : null,
        },
        ...(() => {
          const vendedores = pautaVendedores(db, y, m, board, loja.fechado ? loja.pct : loja.pctProj);
          const historico  = pautaHistorico(db, y, m, board, 6);
          const premiacoes = pautaPremiacoes(db, y, m, board);
          return {
            vendedores, historico, premiacoes,
            media3m: pautaMedia3M(historico, vendedores, loja, premiacoes.porEmp, 3),
          };
        })(),
        estoqueHistorico: pautaEstoqueHistorico(db, y, m, board, 12),
        rh:              pautaRH(db, board, y, m, hoje),
        pendencias:      pautaPendencias(db, board),
        conferir:        pautaConf.aConferir(db, y, m, board),
        hoje,
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/pauta/:year/:month/:board/crm — números do CRM no mês: cadastro
// nas vendas (venda em cliente real, fora consumidor final), campanhas e
// contatos, da loja e de cada vendedor. Chamada à parte da pauta: o CRM é
// outro serviço e, se demorar ou cair, a pauta abre do mesmo jeito.
app.get('/api/pauta/:year/:month/:board/crm', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const board = req.params.board;
    if (!PAUTA_BOARDS.includes(board)) return res.status(400).json({ error: 'Loja inválida' });
    const microvix = Object.keys(JSON.parse(process.env.MICROVIX_LOJAS || '{}'));
    if (!microvix.includes(board)) return res.json({ semMicrovix: true });
    const mk  = monthKey(y, m);
    const fim = `${mk}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
    const hoje = todayBRT();
    if (`${mk}-01` > hoje) return res.json({ futuro: true });
    const d = await crmDashboard([board], `${mk}-01`, fim < hoje ? fim : hoje);
    const db = await readDB();
    // Nome e cargo do gestão (o CRM só conhece quem tem código no Microvix)
    const emps = Object.fromEntries((db.employees || []).map(e => [e.id, e]));
    res.json({
      de: d.de, ate: d.ate, porMes: (d.porMes || []).filter(x => x.board === board),
      vendedores: (d.vendedores || []).filter(v => v.board === board).map(v => ({
        ...v, nome: emps[v.empId]?.apelido || emps[v.empId]?.name || v.nome,
      })),
      campanhas: d.campanhas || [],
    });
  } catch (e) { res.status(502).json({ error: 'CRM indisponível: ' + e.message }); }
});

// PUT /api/pauta/:year/:month/:board — salva o que foi escrito (autosave)
app.put('/api/pauta/:year/:month/:board', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const board = req.params.board;
    if (!PAUTA_BOARDS.includes(board)) return res.status(400).json({ error: 'Loja inválida' });

    const db = await readDB();
    if (!db.pautas) db.pautas = {};
    const key = pautaKey(y, m, board);
    const p   = { ...pautaVazia(y, m, board), ...(db.pautas[key] || {}) };

    const campos = ['participantes', 'realizadaEm', 'comentarios', 'vendedorNotas',
                    'rhItens', 'demandas', 'acoes', 'estoqueManual', 'metaProximoMes', 'balanco', 'produtosResumo', 'roteiro'];
    for (const c of campos) if (c in req.body) p[c] = req.body[c];
    if ('conferencia' in req.body) p.conferencia = pautaConf.limpar(req.body.conferencia);

    // A lista de prints é do servidor: quem manda nela são as rotas de imagem.
    // Senão um autosave disparado antes do upload voltar apagaria o print.
    if ('balanco' in req.body) {
      p.balanco = { ...p.balanco, ...req.body.balanco, imagens: (db.pautas[key]?.balanco?.imagens) || [] };
    }

    if (!p.createdAt) p.createdAt = new Date().toISOString();
    p.updatedAt = new Date().toISOString();
    p.updatedBy = req.session.user.label || req.session.user.username;
    db.pautas[key] = p;
    await writeDB(db);
    res.json(p);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/pauta/:y/:m/:board/balanco/imagem — recebe o print colado (dataURL)
app.post('/api/pauta/:year/:month/:board/balanco/imagem', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const board = req.params.board;
    if (!PAUTA_BOARDS.includes(board)) return res.status(400).json({ error: 'Loja inválida' });

    const m2 = /^data:(image\/[a-z+.-]+);base64,(.+)$/i.exec(String(req.body?.dataUrl || ''));
    if (!m2) return res.status(400).json({ error: 'Mande uma imagem' });
    const mime = m2[1].toLowerCase();
    const buf  = Buffer.from(m2[2], 'base64');
    if (!buf.length) return res.status(400).json({ error: 'Imagem vazia' });
    if (buf.length > PAUTA_IMG_MAX)
      return res.status(413).json({ error: `Imagem grande demais (${(buf.length / 1048576).toFixed(1)} MB). O limite é 8 MB.` });

    const db = await readDB();
    if (!db.pautas) db.pautas = {};
    const key = pautaKey(y, m, board);
    const p   = { ...pautaVazia(y, m, board), ...(db.pautas[key] || {}) };
    if (!p.balanco) p.balanco = { diferenca: 0, data: '', obs: '', imagens: [] };
    if (!Array.isArray(p.balanco.imagens)) p.balanco.imagens = [];
    if (p.balanco.imagens.length >= 12)
      return res.status(400).json({ error: 'Limite de 12 prints por mês' });

    const id = crypto.randomBytes(8).toString('hex');
    await pautaImgSalvar(id, mime, buf);

    p.balanco.imagens.push({
      id, mime,
      nome: String(req.body?.nome || '').slice(0, 120) || 'print do balanço',
      tamanho: buf.length,
      addedAt: new Date().toISOString(),
      addedBy: req.session.user.label || req.session.user.username,
    });
    if (!p.createdAt) p.createdAt = new Date().toISOString();
    p.updatedAt = new Date().toISOString();
    p.updatedBy = req.session.user.label || req.session.user.username;
    db.pautas[key] = p;
    await writeDB(db);
    res.json({ imagens: p.balanco.imagens, updatedAt: p.updatedAt, updatedBy: p.updatedBy });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/pauta/:y/:m/:board/balanco/imagem/:id — serve o print
app.get('/api/pauta/:year/:month/:board/balanco/imagem/:id', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const board = req.params.board;
    const db = await readDB();
    const p  = db.pautas?.[pautaKey(y, m, board)];
    const ficha = (p?.balanco?.imagens || []).find(x => x.id === req.params.id);
    if (!ficha) return res.status(404).json({ error: 'Print não encontrado' });

    const img = await pautaImgLer(ficha.id);
    if (!img) return res.status(404).json({ error: 'Print não encontrado' });
    res.set('Content-Type', img.mime || ficha.mime || 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=86400');
    res.send(img.buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// DELETE /api/pauta/:y/:m/:board/balanco/imagem/:id
app.delete('/api/pauta/:year/:month/:board/balanco/imagem/:id', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const board = req.params.board;
    const db  = await readDB();
    const key = pautaKey(y, m, board);
    const p   = db.pautas?.[key];
    if (!p?.balanco?.imagens?.length) return res.status(404).json({ error: 'Print não encontrado' });
    if (!p.balanco.imagens.some(x => x.id === req.params.id))
      return res.status(404).json({ error: 'Print não encontrado' });

    p.balanco.imagens = p.balanco.imagens.filter(x => x.id !== req.params.id);
    p.updatedAt = new Date().toISOString();
    p.updatedBy = req.session.user.label || req.session.user.username;
    await writeDB(db);
    await pautaImgApagar(req.params.id);
    res.json({ imagens: p.balanco.imagens, updatedAt: p.updatedAt, updatedBy: p.updatedBy });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/pauta/:year/:month/:board/fechar — congela os números e joga as
// ações na pauta da loja, que é onde a cobrança já acontece
app.post('/api/pauta/:year/:month/:board/fechar', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const board = req.params.board;
    if (!PAUTA_BOARDS.includes(board)) return res.status(400).json({ error: 'Loja inválida' });

    const db = await readDB();
    if (!db.pautas) db.pautas = {};
    if (!db.meetingItems) db.meetingItems = [];
    const key = pautaKey(y, m, board);
    const p   = { ...pautaVazia(y, m, board), ...(db.pautas[key] || {}) };

    const criados = [];
    for (const acao of p.acoes || []) {
      if (!acao.texto?.trim() || acao.meetingItemId) continue;
      const partes = [acao.texto.trim()];
      if (acao.responsavel) partes.push(`(${acao.responsavel})`);
      if (acao.prazo)       partes.push(`— até ${acao.prazo.split('-').reverse().join('/')}`);
      const item = {
        id: nextId(db),
        text: partes.join(' ').slice(0, 200),
        board, year: y, month: m,
        visibility: 'loja',
        origin: 'pauta',
        autoTag: `pauta-${monthKey(y, m)}`,
        checked: false, archived: false,
        addedBy: req.session.user.label || req.session.user.username,
        addedAt: new Date().toISOString(),
      };
      db.meetingItems.push(item);
      acao.meetingItemId = item.id;
      criados.push(item);
    }

    p.status      = 'realizada';
    p.realizadaEm = p.realizadaEm || todayBRT();
    const snapLoja  = pautaTotaisLoja(db, y, m, board);
    const snapVends = pautaVendedores(db, y, m, board, snapLoja.fechado ? snapLoja.pct : snapLoja.pctProj);
    const snapHist  = pautaHistorico(db, y, m, board, 6);
    const snapPrem  = pautaPremiacoes(db, y, m, board);
    p.snapshot    = {
      loja:        snapLoja,
      vendedores:  snapVends,
      rh:          pautaRH(db, board, y, m, todayBRT()),
      produtos:    p.produtosResumo || null,
      estoque:     p.estoqueManual  || null,
      balanco:     p.balanco        || null,
      estoqueHistorico: pautaEstoqueHistorico(db, y, m, board, 12),
      historico:   snapHist,
      premiacoes:  snapPrem,
      media3m:     pautaMedia3M(snapHist, snapVends, snapLoja, snapPrem.porEmp, 3),
      congeladoEm: new Date().toISOString(),
    };
    p.updatedAt = new Date().toISOString();
    p.updatedBy = req.session.user.label || req.session.user.username;
    db.pautas[key] = p;
    await writeDB(db);
    res.json({ pauta: p, criados: criados.length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/pauta/ferias/:empId/zerar — dá as férias vencidas até o último
// aniversário da admissão como tiradas. { desfazer: true } volta ao anterior.
app.post('/api/pauta/ferias/:empId/zerar', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.empId);
    const db = await readDB();
    const e  = (db.employees || []).find(x => x.id === id);
    if (!e) return res.status(404).json({ error: 'Colaborador não encontrado' });
    if (req.body?.desfazer) {
      e.feriasZeradoAte = e.feriasZeradoAnt || '';
      e.feriasZeradoEm  = '';
      e.feriasZeradoPor = '';
      delete e.feriasZeradoAnt;
    } else {
      if (!e.admissao) return res.status(400).json({ error: 'Colaborador sem data de admissão' });
      const hoje = todayBRT();
      let anos = 0;
      while (pautaAddMeses(e.admissao, 12 * (anos + 1)) <= hoje) anos++;
      if (!anos) return res.status(400).json({ error: 'Ainda não completou o primeiro ano' });
      e.feriasZeradoAnt = e.feriasZeradoAte || '';
      e.feriasZeradoAte = pautaAddMeses(e.admissao, 12 * anos);
      e.feriasZeradoEm  = new Date().toISOString();
      e.feriasZeradoPor = req.session.user.label || req.session.user.username;
    }
    await writeDB(db);
    res.json({ ok: true, feriasZeradoAte: e.feriasZeradoAte });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// POST /api/pauta/:year/:month/:board/reabrir — volta para rascunho.
// Os itens de pauta já criados ficam: quem foi cobrado foi cobrado.
app.post('/api/pauta/:year/:month/:board/reabrir', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const board = req.params.board;
    const db  = await readDB();
    const key = pautaKey(y, m, board);
    if (!db.pautas?.[key]) return res.status(404).json({ error: 'Pauta não encontrada' });
    db.pautas[key].status    = 'rascunho';
    db.pautas[key].updatedAt = new Date().toISOString();
    db.pautas[key].updatedBy = req.session.user.label || req.session.user.username;
    await writeDB(db);
    res.json(db.pautas[key]);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/pauta/:year/:month/:board/roteiro — a IA lê os números e devolve
// por onde conduzir a conversa. Não decide nada: levanta pergunta e sugestão.
// Monta o roteiro com a IA e grava na pauta. Roda em segundo plano: o Opus com
// esforço alto passa do tempo que o Render segura uma requisição aberta (502).
async function gerarRoteiroIA(y, m, board, quem, produtos) {
  const db   = await readDB();
  const hoje = todayBRT();
  const p    = pautaDaLoja(db, y, m, board);
  const { y: py, m: pm } = pautaMesAnterior(y, m);
  const loja  = pautaTotaisLoja(db, y, m, board);
  const ant   = pautaFaturamento(db, py, pm, board);
  const anoA  = pautaFaturamento(db, y - 1, m, board);
  const vends = pautaVendedores(db, y, m, board, loja.fechado ? loja.pct : loja.pctProj);
  const rh    = pautaRH(db, board, y, m, hoje);
  const hist  = pautaHistorico(db, y, m, board, 6);
  const prem  = pautaPremiacoes(db, y, m, board);
  const med   = pautaMedia3M(hist, vends, loja, prem.porEmp, 3);

  const n = v => v == null ? null : Math.round(v * 100) / 100;
  const contexto = {
    loja: BOARDS_LABEL[board] || board,
    mes: `${String(m).padStart(2, '0')}/${y}`,
    performance: {
      mesFechado: loja.fechado,
      dadosAte: loja.corte,
      pesoDoMesJaCorrido: loja.pesoAcum,
      projecaoFechamento: n(loja.projecao),
      pctMetaProjetado: n(loja.pctProj),
      meta: loja.meta, faturado: n(loja.venda), pctMeta: n(loja.pct),
      pecas: loja.pecas, atendimentos: loja.atend, fluxoPorta: loja.fluxo,
      pa: n(loja.pa), ticketMedio: n(loja.tm), conversaoPct: n(loja.conv),
      mesAnterior:        { mes: `${String(pm).padStart(2, '0')}/${py}`,    faturado: n(ant.venda)  },
      mesmoMesAnoPassado: { mes: `${String(m).padStart(2, '0')}/${y - 1}`, faturado: n(anoA.venda) },
      obs: loja.fechado
        ? 'Mês fechado: o faturado é o número final.'
        : 'Mês em curso. Compare SEMPRE pela projeção de fechamento, nunca pelo faturado parcial — o mês anterior e o ano passado são meses inteiros.',
    },
    vendedores: vends.map(v => ({
      nome: v.nome, gerente: v.gerente, meta: v.meta, faturado: n(v.venda),
      projecaoFechamento: n(v.projecao), pctMetaProjetado: n(v.pctProj),
      pontosVsLoja: n(v.delta),
      pctMeta: n(v.pct), pa: n(v.pa), ticketMedio: n(v.tm), conversaoPct: n(v.conv),
      pecas: v.pecas, atendimentos: v.atend, diasFerias: v.diasFerias,
    })),
    rh: {
      colaboradoresAtivos: rh.ativos,
      admissoesNoMes: rh.admissoes,
      desligamentosNoMes: rh.desligamentos,
      contratosExperiencia: rh.contratos.map(c => ({
        nome: c.nome, venc1: c.venc1, venc2: c.venc2,
        diasParaVenc1: c.dias1, diasParaVenc2: c.dias2,
        precisaDecidirEfetivacao: c.decisao, semSegundoContrato: c.semSegundo,
      })),
      ferias: rh.ferias,
      ausenciasNoMes: rh.ausenciasMes,
      pendenciasAnotadas: p.rhItens || [],
    },
    historicoMesesFechados: hist.map(h => ({
      mes: `${String(h.month).padStart(2, '0')}/${h.year}`,
      lojaPctMeta: n(h.loja.pct), lojaFaturado: n(h.loja.venda),
      lojaPa: n(h.loja.pa), lojaTicketMedio: n(h.loja.tm), lojaConversaoPct: n(h.loja.conv),
      premiacaoSemanalDaLoja: n(h.loja.premio),
      vendedores: h.vendedores.map(v => ({
        nome: v.nome, pctMeta: n(v.pct), pontosVsLoja: n(v.delta),
        pa: n(v.pa), ticketMedio: n(v.tm), conversaoPct: n(v.conv),
        premiacaoSemanal: n(v.premio),
      })),
    })),
    // Média dos meses fechados contra o mês em curso: é o que diz se melhorou
    mediaUltimosMesesFechados: {
      mesesUsados: med.meses.map(x => `${String(x.month).padStart(2, '0')}/${x.year}`),
      obs: 'media = média dos meses fechados listados; atual = mês em curso (o % da meta usa a projeção); delta = atual − média, positivo é melhora. mesesComparados diz sobre quantos meses fechados aquela média foi tirada.',
      loja: med.loja,
      vendedores: med.vendedores,
    },
    premiacaoSemanalDoMes: {
      obs: 'Prêmio semanal já ganho no mês corrente. individual = prêmio de meta do vendedor; loja = prêmio por a loja bater a semana; semanas = em quantas semanas ele ganhou algo, de semanasEncerradas possíveis.',
      semanasEncerradas: prem.semanas,
      porVendedor: vends.map(v => ({ nome: v.nome, ...(prem.porEmp[v.id] || { individual: 0, loja: 0, total: 0, semanas: 0 }) })),
      totalDaLoja: Object.values(prem.porEmp).reduce((a, x) => a + x.total, 0),
    },
    produtosXEstoque: produtos || p.produtosResumo || null,
    estoqueDeclarado: (p.estoqueManual && (p.estoqueManual.custo || p.estoqueManual.venda)) ? p.estoqueManual : null,
    estoqueUltimos12Meses: {
      obs: 'Valor do estoque apurado pela loja/escritório em cada mês. custo e venda em R$; cobertura = quantos meses de venda daquele mês estão parados na loja; microvix = estoque que o sistema mostrava quando a pauta do mês foi montada. Mês sem apuração vem zerado — isso é falta de dado, não estoque zero.',
      meses: pautaEstoqueHistorico(db, y, m, board, 12).map(x => ({
        mes: `${String(x.month).padStart(2, '0')}/${x.year}`,
        custo: n(x.custo), venda: n(x.venda), markup: n(x.markup),
        coberturaMeses: n(x.cobertura), faturadoNoMes: n(x.faturado),
        estoqueMicrovixRS: x.microvix ? n(x.microvix.valor) : null,
      })),
    },
    fechamentoDeBalanco: (p.balanco && (p.balanco.diferenca || p.balanco.data || (p.balanco.imagens || []).length))
      ? {
          obs: 'Diferença total apurada no fechamento do balanço da loja, em R$. Negativo é falta de mercadoria contra o sistema; positivo é sobra. prints = quantas telas do fechamento foram anexadas na pauta (você não as vê).',
          diferencaRS: n(p.balanco.diferenca),
          balancoEm: p.balanco.data || null,
          observacao: p.balanco.obs || '',
          prints: (p.balanco.imagens || []).length,
          percentualDoEstoqueACusto: (p.estoqueManual?.custo > 0 && p.balanco.diferenca)
            ? n((Math.abs(p.balanco.diferenca) / p.estoqueManual.custo) * 100) : null,
        }
      : null,
    pendenciasAbertas: pautaPendencias(db, board).map(x => x.text),
    solicitadoNaReuniaoAnterior: pautaConf.aConferir(db, y, m, board).map(i => ({ secao: i.campo, texto: i.texto, mes: `${i.month}/${i.year}`,
      situacao: (p.conferencia || []).find(c => c.ch === i.ch)?.estado || (i.feitoNaLoja ? 'feito' : 'a conferir') })),
    demandasAnotadas: p.demandas || [],
    comentariosDoGestor: p.comentarios || {},
  };

  const systemPrompt = `Você prepara a reunião mensal de resultado de uma rede de lojas de surf/streetwear em Belo Horizonte. A reunião é individual com cada loja, na última semana do mês, entre o dono/administração e a gerente da loja.

Você recebe os números fechados do mês e a situação de RH e de estoque. Sua função é dar ao dono o roteiro da conversa: o que reconhecer, o que cobrar, que pergunta fazer para a gerente e que ação combinar.

Regras:
- Português do Brasil, direto, sem jargão de consultoria e sem elogio vazio.
- Toda observação cita o número que a sustenta (ex: "PA 1,42 contra 1,68 no mês passado").
- Dado zerado ou ausente não vira conclusão: aponte como dado que falta.
- PA = peças por atendimento. Ticket médio = faturado por atendimento. Conversão = atendimentos que viraram venda.
- A reunião é na última semana, com o mês ainda aberto. Avalie o mês pela projeção de fechamento (faturado ÷ peso do mês já corrido), e diga "projeção" quando citar esse número. O faturado parcial só serve para dizer até onde os dados vão.
- Quem esteve de férias no mês tem a projeção linear distorcida para baixo: não cobre ritmo de quem faltou por acordo.
- O que separa vendedor bom de ruim é "pontosVsLoja": quanto o % da meta dele ficou acima (bom) ou abaixo (ruim) do % da loja no mesmo mês. Num mês fraco da loja, 85% do vendedor pode ser um bom resultado; num mês forte, 100% pode ser fraco. Use o histórico para dizer se é oscilação de um mês ou tendência.
- "mediaUltimosMesesFechados" é o que separa oscilação de tendência: compare o mês em curso com a média dos meses fechados e diga, por vendedor, se melhorou ou piorou e em quais indicadores. Quem tem mesesComparados 1 ou 2 ainda não tem base — diga isso em vez de concluir.
- Melhora só conta com o número ao lado (ex: "PA 1,42 contra média de 1,25 nos 3 meses fechados"). Melhorar de base fraca continua sendo base fraca: reconheça o movimento sem dizer que o indicador está bom.
- Prêmio semanal é resultado, não benefício: quem ganhou pouco ou nada ganhou é quem não bateu as semanas. Use o valor para mostrar quanto ficou na mesa, sem transformar a reunião em conversa de salário.
- Em "estoqueUltimos12Meses", o que acusa problema é o estoque crescer sem a venda crescer, ou a cobertura passar de uns 3 meses. Mês com custo e venda zerados é mês que ninguém apurou: cobre a apuração, não conclua que o estoque sumiu.
- Em "fechamentoDeBalanco", diferença negativa é mercadoria que faltou no balanço. Cite o valor e, quando houver, o quanto ele representa do estoque a custo; falta relevante vira pergunta sobre causa (furto, erro de entrada, transferência não baixada) e ação, não acusação. Sem fechamento lançado, cobre o lançamento.
- Pergunta boa é aberta e sobre causa ("o que aconteceu com...?"), não sobre culpa.
- Ação combinada tem verbo, dono e prazo. No máximo 5.
- Quem está marcado como gerente não é cobrado por meta individual do mesmo jeito que vendedor.
- Contrato de experiência vencendo é decisão que não pode ficar para depois da reunião.

Responda no formato JSON pedido:
{
"resumo": "2 a 3 frases sobre como o mês foi",
"pontosFortes": ["..."],
"pontosAtencao": [{"tema":"...","evidencia":"...","pergunta":"..."}],
"vendedores": [{"nome":"...","leitura":"...","pergunta":"..."}],
"rh": [{"tema":"...","evidencia":"...","encaminhamento":"..."}],
"produtos": [{"tema":"...","evidencia":"...","pergunta":"..."}],
"acoesSugeridas": [{"texto":"...","responsavel":"...","prazoSugerido":"..."}]
}`;

  const { default: Anthropic } = require('@anthropic-ai/sdk');
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

  // Saída estruturada: a API garante o JSON neste formato. O modelo pensa
  // antes de responder (o 1º bloco da resposta é o raciocínio, vazio), então
  // o texto é o bloco "text", e o max_tokens tem folga para pensar e escrever.
  const lista = props => ({ type: 'array', items: { type: 'object', additionalProperties: false,
    properties: Object.fromEntries(props.map(k => [k, { type: 'string' }])), required: props } });
  const SCHEMA = {
    type: 'object', additionalProperties: false,
    properties: {
      resumo:         { type: 'string' },
      pontosFortes:   { type: 'array', items: { type: 'string' } },
      pontosAtencao:  lista(['tema', 'evidencia', 'pergunta']),
      vendedores:     lista(['nome', 'leitura', 'pergunta']),
      rh:             lista(['tema', 'evidencia', 'encaminhamento']),
      produtos:       lista(['tema', 'evidencia', 'pergunta']),
      acoesSugeridas: lista(['texto', 'responsavel', 'prazoSugerido']),
    },
    required: ['resumo', 'pontosFortes', 'pontosAtencao', 'vendedores', 'rh', 'produtos', 'acoesSugeridas'],
  };
  const corpo = {
    max_tokens: 16000, system: systemPrompt,
    output_config: { effort: 'high', format: { type: 'json_schema', schema: SCHEMA } },
    messages: [{ role: 'user', content: `Dados da reunião:\n${JSON.stringify(contexto, null, 1)}` }],
  };

  // Opus 5.5 (análise e julgamento). Se o filtro de segurança recusar, a
  // própria API refaz no modelo recomendado (fallbacks "default"); se o
  // Opus estiver fora do ar, cai para o Sonnet 5.5.
  let response;
  try {
    response = await client.beta.messages.create({
      ...corpo, model: 'claude-opus-5-5',
      betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    });
  } catch (e) {
    console.warn('[Pauta IA] opus indisponível, caindo para sonnet:', e.message);
    response = await client.messages.create({ ...corpo, model: 'claude-sonnet-5-5' });
  }

  if (response.stop_reason === 'refusal')
    throw new Error('A IA recusou montar o roteiro. Tente de novo.');
  if (response.stop_reason === 'max_tokens')
    throw new Error('A resposta da IA veio cortada (passou do limite de tamanho). Tente de novo.');
  const txt = response.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
  let roteiro;
  try { roteiro = JSON.parse(txt); }
  catch (e) {
    console.error('[Pauta IA] JSON inválido', response.stop_reason, JSON.stringify(response.content.map(b => b.type)), txt.slice(0, 300));
    throw new Error(`IA devolveu JSON inválido: ${e.message}`);
  }

  roteiro.geradoEm  = new Date().toISOString();
  roteiro.geradoPor = quem;

  const dbw = await readDB();
  if (!dbw.pautas) dbw.pautas = {};
  const key = pautaKey(y, m, board);
  dbw.pautas[key] = { ...pautaVazia(y, m, board), ...(dbw.pautas[key] || {}), roteiro, updatedAt: new Date().toISOString() };
  await writeDB(dbw);

  return roteiro;
}

// Geração em andamento ou terminada, por pauta (memória do processo: um
// deploy no meio perde o pedido, e o botão pede de novo)
const _roteiroJobs = new Map();

// POST — começa a gerar e responde na hora; a página consulta o GET abaixo
app.post('/api/pauta/:year/:month/:board/roteiro', requireEscritorioOrAdmin, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY)
    return res.status(400).json({ error: 'ANTHROPIC_API_KEY não configurada no servidor' });
  const y = parseInt(req.params.year), m = parseInt(req.params.month);
  const board = req.params.board;
  if (!PAUTA_BOARDS.includes(board)) return res.status(400).json({ error: 'Loja inválida' });
  const key = pautaKey(y, m, board);
  const atual = _roteiroJobs.get(key);
  if (atual?.status === 'gerando') return res.status(202).json({ status: 'gerando' });
  const job = { status: 'gerando', inicio: Date.now() };
  _roteiroJobs.set(key, job);
  const quem = req.session.user.label || req.session.user.username;
  gerarRoteiroIA(y, m, board, quem, req.body?.produtos)
    .then(roteiro => Object.assign(job, { status: 'ok', roteiro, fim: Date.now() }))
    .catch(e => {
      console.error('[Pauta IA]', e.message);
      Object.assign(job, { status: 'erro', erro: e.message, fim: Date.now() });
    });
  res.status(202).json({ status: 'gerando' });
});

// GET — situação da geração (gerando / ok com o roteiro / erro)
app.get('/api/pauta/:year/:month/:board/roteiro', requireEscritorioOrAdmin, (req, res) => {
  const y = parseInt(req.params.year), m = parseInt(req.params.month);
  const job = _roteiroJobs.get(pautaKey(y, m, req.params.board));
  if (!job) return res.json({ status: 'nenhum' });
  res.json({ status: job.status, roteiro: job.roteiro || null, erro: job.erro || null, segundos: Math.round(((job.fim || Date.now()) - job.inicio) / 1000) });
});


// ── POST /api/seed-weights-tmp (TEMPORÁRIO — remover após uso) ────────────────
// Exemplo: POST /api/seed-weights-tmp?secret=GL2026SEED  body: { year, month, weights }
app.post('/api/seed-weights-tmp', async (req, res) => {
  if (req.query.secret !== 'GL2026SEED') return res.status(403).json({ error: 'Forbidden' });
  try {
    const { year, month, weights } = req.body;
    if (!year || !month || !weights) return res.status(400).json({ error: 'year, month e weights obrigatórios' });
    const key = monthKey(parseInt(year), parseInt(month));
    const db  = await readDB();
    if (!db.globalWeights) db.globalWeights = {};
    db.globalWeights[key] = weights;
    await writeDB(db);
    res.json({ ok: true, key, qtd: Object.keys(weights).length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ══════════════════════════════════════════════════════════════════════════
// VALE-TRANSPORTE
// Substitui a planilha "VALE TRANSPORTE <ano>.xlsx". O recorte é o mesmo dela,
// porque é assim que as operadoras cobram: um bloco por CNPJ pagador e, dentro
// dele, um cartão por colaborador. O único número que vem de fora é o SALDO,
// lido no portal da BHBUS ou da Ótimo; todo o resto é conta.
//
// A conta é a da planilha, letra por letra, para o valor não mudar na virada:
// compra-se em dias inteiros até o cartão cobrir os dias de trabalho do mês
// mais uma reserva. Quem falta, tira férias ou se afasta não é calculado aqui
// — a linha é marcada para não recarregar, que é como o escritório já faz.
//
// O cartão é o cadastro central, não a pessoa: todos os cartões da casa ficam
// aqui, com dono ou na gaveta, e é o cartão que se perde, se bloqueia e se
// substitui. O saldo de um cartão perdido não evapora e não volta sozinho —
// só é dado como recuperado quando alguém marca que fez o procedimento na
// operadora, e aí o valor é creditado no cartão que entrou no lugar.
// ══════════════════════════════════════════════════════════════════════════

// Os dias de trabalho saem da escala do mês (db.folgas): dias do mês menos as
// folgas marcadas para a pessoa. O 26 continua existindo como rede — é o que
// vale quando a escala daquela pessoa ainda não foi feita, e nesse caso a
// linha avisa. 4 dias de reserva é o colchão que a planilha somava (a coluna
// "≠", que era sempre valor do dia × 4).
// minFolgas é o que define "escala preenchida": ninguém trabalha o mês inteiro,
// então quem está com menos de 4 folgas marcadas é escala por fazer, não gente
// que folgou pouco.
const VT_DEFAULTS = { diasMes: 26, diasReserva: 4, usarEscala: true, minFolgas: 4 };
// NENHUMA é a empresa sem cartão VT: existe só para ligar a ajuda de custo de
// quem é dela (a LF, por exemplo), sem obrigar a escolher uma pagadora errada.
const VT_OPERADORAS = ['BHBUS', 'OTIMO', 'NENHUMA'];

// Quem não quer vale-transporte recebe ajuda de custo em dinheiro, num valor
// fixo por faixa de distância. As quatro faixas abaixo são as que a casa já
// usa; ficam editáveis, e só entram uma vez, na primeira carga.
const VT_FAIXAS_SEED = [
  { nome: 'Faixa 1', valor: 200, ateKm: 300 },
  { nome: 'Faixa 2', valor: 250, ateKm: 400 },
  { nome: 'Faixa 3', valor: 300, ateKm: 500 },
  { nome: 'Faixa 4', valor: 400, ateKm: null },   // acima de 500
];
const VT_ESTADOS = ['uso', 'gaveta', 'perdido', 'bloqueado', 'substituido'];

// nextId vive em outro ponto do arquivo; aqui só um apelido para deixar claro
// que a semente das faixas consome a mesma sequência de ids de todo o resto.
const nextIdSeq = db => nextId(db);

function vtRoot(db) {
  if (!db.vt) db.vt = {};
  const vt = db.vt;
  if (!vt.config) vt.config = {};
  if (typeof vt.config.diasMes     !== 'number') vt.config.diasMes     = VT_DEFAULTS.diasMes;
  if (typeof vt.config.diasReserva !== 'number') vt.config.diasReserva = VT_DEFAULTS.diasReserva;
  if (typeof vt.config.usarEscala  !== 'boolean') vt.config.usarEscala = VT_DEFAULTS.usarEscala;
  if (typeof vt.config.minFolgas   !== 'number') vt.config.minFolgas   = VT_DEFAULTS.minFolgas;
  if (!Array.isArray(vt.config.empresas)) vt.config.empresas = [];
  if (!Array.isArray(vt.config.linhas))   vt.config.linhas   = [];
  if (!Array.isArray(vt.config.faixas) || !vt.config.faixas.length) {
    vt.config.faixas = VT_FAIXAS_SEED.map(f => ({ id: nextIdSeq(db), ...f }));
  }
  if (!Array.isArray(vt.ajudas)) vt.ajudas = [];
  if (!Array.isArray(vt.cartoes))         vt.cartoes = [];
  if (!vt.meses)                          vt.meses = {};
  // Quem não recebe nada de propósito (mora perto, vem de carro). Sem essa
  // marca a pessoa fica para sempre como pendência na tela de colaboradores.
  if (!vt.dispensas || typeof vt.dispensas !== 'object') vt.dispensas = {};
  return vt;
}

// O valor da ajuda: o digitado na pessoa manda; sem ele, o da faixa do km.
const vtTemValorFixo = a => a.valorFixo != null && Number(a.valorFixo) > 0;

// A tarifa de uma linha muda com o tempo, e mês fechado não pode mudar junto:
// cada alta entra como uma vigência nova ("desde 2026-03"), e o mês usa a que
// valia nele. Sem isso, subir a tarifa reescreveria a recarga de janeiro.
function vtTarifaEm(linha, mk) {
  const hist = (linha?.tarifas || []).filter(t => t.desde <= mk).sort((a, b) => a.desde.localeCompare(b.desde));
  return hist.length ? Number(hist[hist.length - 1].valor) || 0 : 0;
}

// O valor do dia de um cartão: tarifa da linha × passagens do dia. O campo
// digitado continua existindo para a exceção — cartão sem linha cadastrada —
// e é o que segura o que veio da planilha antes de as linhas existirem.
function vtValorDia(cartao, linhas, mk) {
  const linha = cartao.linhaId ? (linhas || []).find(l => l.id === cartao.linhaId) : null;
  if (!linha) return { valor: vt2(cartao.valorDia), origem: 'proprio', linha: null, tarifa: null };
  const tarifa = vtTarifaEm(linha, mk);
  const pass = Math.max(1, Number(cartao.passagensDia) || 2);
  return { valor: vt2(tarifa * pass), origem: 'linha', linha: linha.nome, tarifa };
}

const vtLinhaPublica = (l, mk) => ({
  id: l.id, nome: l.nome, obs: l.obs || '',
  tarifas: [...(l.tarifas || [])].sort((a, b) => a.desde.localeCompare(b.desde)),
  tarifaAtual: vtTarifaEm(l, mk || vtMesKeyDeHoje()),
});

// ROUNDUP(((valorDia*reserva) + (valorDia*diasMes) - saldo) / valorDia) — o
// épsilon existe porque uma divisão que dá 18 exato em decimal pode dar
// 18.000000000000004 em ponto flutuante, e aí o teto compraria um dia a mais.
function vtCalcula(valorDia, saldo, diasMes, diasReserva) {
  const vd = Number(valorDia) || 0;
  if (vd <= 0) return { dias: 0, recarga: 0 };
  const alvo = (Number(diasMes) + Number(diasReserva)) * vd;
  const dias = Math.max(0, Math.ceil((alvo - (Number(saldo) || 0)) / vd - 1e-9));
  return { dias, recarga: Math.round(dias * vd * 100) / 100 };
}

// A faixa de uma distância: a primeira que ainda cobre o km. A última, sem
// teto, é a de cima de tudo — é ela que pega quem mora longe demais.
function vtFaixaPara(km, faixas) {
  const q = Number(km) || 0;
  const ordenadas = [...(faixas || [])].sort((a, b) => {
    if (a.ateKm == null) return 1;
    if (b.ateKm == null) return -1;
    return a.ateKm - b.ateKm;
  });
  return ordenadas.find(f => f.ateKm != null && q <= f.ateKm)
      || ordenadas.find(f => f.ateKm == null)
      || null;
}

const vtFaixaPublica = f => ({ id: f.id, nome: f.nome, valor: vt2(f.valor), ateKm: f.ateKm ?? null });

const vtMesKey = (y, m) => `${y}-${String(m).padStart(2, '0')}`;
const vtMesKeyDeHoje = () => vtHojeISO().slice(0, 7);
const vtDiasNoMes = (y, m) => new Date(y, m, 0).getDate();

// A recarga é sempre na primeira terça do mês — é quando o escritório senta
// para fazer. Serve de prazo: a escala precisa estar pronta antes disso.
function vtPrimeiraTerca(y, m) {
  const d = new Date(y, m - 1, 1);
  while (d.getDay() !== 2) d.setDate(d.getDate() + 1);
  return `${y}-${String(m).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const vtHojeISO = () => {
  const s = new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const [d, m, y] = s.split('/');
  return `${y}-${m}-${d}`;
};

// Os dias de cada um que não são de trabalho no mês, por data: as folgas da
// escala (tela de Folgas) e as férias. Férias vêm de dois lugares, e os dois
// valem: o Part% do Fechamento Diário (vsales …meta.vacationDays, por loja) e
// o calendário de ausências (por nome). Por data, para que folga marcada no
// meio das férias não seja descontada duas vezes.
const vtNormNome = s => (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').trim();

function vtFolgasPorEmp(db, y, m) {
  const prefixo = vtMesKey(y, m);
  const mapa = new Map();
  const de = id => {
    if (!mapa.has(id)) mapa.set(id, { folgas: new Set(), ferias: new Set() });
    return mapa.get(id);
  };
  for (const f of (db.folgas || [])) {
    if (!f.date || !f.date.startsWith(prefixo)) continue;
    de(f.employeeId).folgas.add(f.date);
  }

  // Part%: a chave é "AAAA-MM-loja-empId"; a pessoa pode ter passado por mais
  // de uma loja no mês, então junta todas.
  for (const [k, vs] of Object.entries(db.vsales || {})) {
    if (!k.startsWith(prefixo + '-')) continue;
    const empId = parseInt(k.slice(k.lastIndexOf('-') + 1));
    if (!empId) continue;
    for (const d of (vs?.meta?.vacationDays || []))
      if (typeof d === 'string' && d.startsWith(prefixo)) de(empId).ferias.add(d);
  }

  // Férias da escala (aba Férias da tela de Folgas): lançadas por nome, com
  // início e fim. A loja gravada é a de quem lançou, que nem sempre é a do
  // cadastro — por isso ela só desempata quando dois têm o mesmo nome.
  const ini = `${prefixo}-01`, fim = `${prefixo}-${String(vtDiasNoMes(y, m)).padStart(2, '0')}`;
  const ferias = (db.ausencias || []).filter(a =>
    a.tipo === 'ferias' && a.dataInicio && a.dataFim && a.dataInicio <= fim && a.dataFim >= ini);
  if (ferias.length) {
    const ativos = (db.employees || []).filter(e => !e.inativo);
    const nomesDe = e => new Set([vtNormNome(e.apelido), vtNormNome(e.name)].filter(Boolean));
    for (const e of ativos) {
      const nomes = nomesDe(e);
      for (const a of ferias) {
        const nome = vtNormNome(a.colaborador);
        const xaras = ativos.filter(o => nomesDe(o).has(nome));
        if (!_ausDoEmp(a, e, () => nomes.has(nome) && !(xaras.length > 1 && a.board && a.board !== e.board))) continue;
        const cur = new Date((a.dataInicio < ini ? ini : a.dataInicio) + 'T12:00:00');
        const ate = a.dataFim > fim ? fim : a.dataFim;
        while (true) {
          const ds = `${cur.getFullYear()}-${String(cur.getMonth() + 1).padStart(2, '0')}-${String(cur.getDate()).padStart(2, '0')}`;
          if (ds > ate) break;
          de(e.id).ferias.add(ds);
          cur.setDate(cur.getDate() + 1);
        }
      }
    }
  }
  return mapa;
}
const vt2 = v => Math.round((Number(v) || 0) * 100) / 100;

// Colaborador ativo no mês: já tinha sido admitido e ainda não foi desligado.
// Quem sai no meio do mês continua aparecendo — a recarga dele já foi feita.
function vtAtivoNoMes(emp, y, m) {
  const ini = `${y}-${String(m).padStart(2, '0')}-01`;
  const fim = `${y}-${String(m).padStart(2, '0')}-31`;
  return vinculoNoPeriodo(emp, ini, fim);
}

// A empresa nunca sai da listagem com a senha dentro: ela só vem por /senha,
// uma de cada vez e a pedido. A planilha trazia as dez juntas em cima da aba.
const vtConfigPublica = vt => ({
  diasMes: vt.config.diasMes, diasReserva: vt.config.diasReserva,
  usarEscala: vt.config.usarEscala, minFolgas: vt.config.minFolgas,
  linhas: (vt.config.linhas || []).map(l => vtLinhaPublica(l)),
  faixas: (vt.config.faixas || []).map(vtFaixaPublica),
});

const vtEmpresaPublica = e => ({
  id: e.id, nome: e.nome, cnpj: e.cnpj || '', operadora: e.operadora || 'BHBUS',
  login: e.login || '', obs: e.obs || '', temSenha: !!e.senha,
});

function vtCartaoPublico(c) {
  return {
    id: c.id, numero: c.numero, empresaId: c.empresaId, empId: c.empId || null,
    valorDia: vt2(c.valorDia), passagensDia: Number(c.passagensDia) || 2,
    linhaId: c.linhaId || null,
    estado: c.estado || (c.empId ? 'uso' : 'gaveta'), obs: c.obs || '',
    nomePlanilha: c.nomePlanilha || '',
    perdidoEm: c.perdidoEm || null,
    saldoNaPerda: c.saldoNaPerda == null ? null : vt2(c.saldoNaPerda),
    saldoRecuperado: !!c.saldoRecuperado,
    saldoRecuperadoEm: c.saldoRecuperadoEm || null,
    saldoGaveta: c.saldoGaveta == null ? null : vt2(c.saldoGaveta),
    saldoGavetaEm: c.saldoGavetaEm || null,
    substituidoPor: c.substituidoPor || null,
    substituiDe: c.substituiDe || null,
  };
}

function vtRegistra(cartao, quem, texto) {
  if (!Array.isArray(cartao.historico)) cartao.historico = [];
  cartao.historico.push({ em: new Date().toISOString(), quem, texto });
}

// Saldo de cartão parado na gaveta: quando ele sai para alguém, o valor vira o
// saldo do mês em que foi entregue — senão a primeira recarga sai cheia por
// cima de um dinheiro que já está no cartão. Se o mês já tem saldo lido, vale
// a leitura, que é mais nova.
function vtLevaSaldoGaveta(vt, c, y, m, quem) {
  if (c.saldoGaveta == null) return;
  const valor = vt2(c.saldoGaveta);
  if (!y || !m) { const h = vtHojeISO(); y = parseInt(h.slice(0, 4)); m = parseInt(h.slice(5, 7)); }
  const mk = vtMesKey(y, m);
  if (!vt.meses[mk]) vt.meses[mk] = { linhas: {} };
  const mes = vt.meses[mk];
  if (!mes.linhas) mes.linhas = {};
  const l = mes.linhas[String(c.id)] || (mes.linhas[String(c.id)] = {});
  if (l.saldo == null || l.saldo === '') {
    l.saldo = valor;
    mes.atualizadoEm  = new Date().toISOString();
    mes.atualizadoPor = quem;
    vtRegistra(c, quem, `Saldo da gaveta (R$ ${valor.toFixed(2)}) lançado em ${mk}`);
  }
  c.saldoGaveta = null;
  c.saldoGavetaEm = null;
}

function vtLinhaDoMes(mes, cartaoId) {
  return (mes.linhas || {})[String(cartaoId)] || {};
}

// Monta o mês inteiro já calculado. É o servidor que faz a conta para a tela e
// o Excel nunca discordarem — na planilha isso já rendeu linha com fórmula e
// linha com número fixo lado a lado.
function vtMontaMes(vt, employees, y, m, folgasPorEmp) {
  const mk  = vtMesKey(y, m);
  const mes = vt.meses[mk] || { linhas: {} };
  const cfg = vt.config;
  const empById = new Map((employees || []).map(e => [e.id, e]));
  const folgas  = folgasPorEmp || new Map();
  const diasNoMes = vtDiasNoMes(y, m);

  // Dias de trabalho de uma pessoa: o mês menos as folgas dela. Sem escala
  // feita, cai no número fixo — e a linha diz que caiu, porque comprar
  // passagem por um palpite é errar para os dois lados.
  //
  // Férias saem antes de tudo: férias no mês inteiro é zero dias e não pede
  // escala; férias em parte do mês tiram esses dias da escala ou, sem escala,
  // encolhem o número fixo na mesma proporção.
  const diasDe = empId => {
    const reg = folgas.get(empId) || { folgas: new Set(), ferias: new Set() };
    const nFerias = reg.ferias.size;
    const folgasFora = [...reg.folgas].filter(d => !reg.ferias.has(d)).length;
    const qtd = reg.folgas.size;
    const base = { folgas: qtd, ferias: nFerias };
    if (nFerias >= diasNoMes) return { ...base, dias: 0, escalaOk: true, origem: 'ferias' };

    const fracao = (diasNoMes - nFerias) / diasNoMes;
    const temEscala = folgasFora >= Math.ceil(cfg.minFolgas * fracao);
    if (!cfg.usarEscala || !temEscala) {
      return { ...base, dias: Math.max(1, Math.ceil(cfg.diasMes * fracao)), escalaOk: false, origem: cfg.usarEscala ? 'padrao' : 'fixo' };
    }
    return { ...base, dias: Math.max(1, diasNoMes - nFerias - folgasFora), escalaOk: true, origem: 'escala' };
  };

  // Ajuda de custo: mesma lógica de linha do mês (pular, valor à mão, pago),
  // mas o valor não sai de conta nenhuma — é o da faixa, fixo no mês.
  const ajudasDoMes = mes.ajudas || {};
  const montaAjudas = empresaId => vt.ajudas
    .filter(a => a.ativo !== false && a.empresaId === empresaId)
    .map(a => {
      const am    = ajudasDoMes[String(a.id)] || {};
      const pes   = empById.get(a.empId) || null;
      const fixo  = vtTemValorFixo(a);
      const faixa = fixo ? null
        : a.faixaId ? (cfg.faixas || []).find(f => f.id === a.faixaId) : vtFaixaPara(a.km, cfg.faixas);
      const base  = fixo ? vt2(a.valorFixo) : faixa ? vt2(faixa.valor) : 0;
      const manual = am.valorManual != null && am.valorManual !== '';
      return {
        ajudaId: a.id, empId: a.empId,
        nome:  pes ? (pes.apelido || pes.name) : '— sem vínculo —',
        board: pes ? pes.board : null,
        semCadastro: !pes,
        km: Number(a.km) || 0,
        faixa: fixo ? 'valor fixo' : faixa ? faixa.nome : '—',
        faixaFixada: !fixo && !!a.faixaId,
        valorFixo: fixo,
        valorFaixa: base,
        valor: am.pular ? 0 : (manual ? vt2(am.valorManual) : base),
        manual, valorManual: manual ? vt2(am.valorManual) : null,
        pular: !!am.pular, motivo: am.motivo || '',
        pago: !!am.pago, pagoEm: am.pagoEm || null,
        obs: a.obs || '',
        // A ajuda é valor fechado e não muda sozinha com as férias — mas a tela
        // mostra, para quem paga decidir se marca "não pagar".
        feriasNoMes: folgas.get(a.empId)?.ferias.size || 0,
        feriasMesTodo: (folgas.get(a.empId)?.ferias.size || 0) >= diasNoMes,
      };
    })
    .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));

  const grupos = vt.config.empresas.map(emp => {
    const cartoes = vt.cartoes.filter(c => c.empresaId === emp.id && c.empId);
    const linhas  = cartoes.map(c => {
      const l    = vtLinhaDoMes(mes, c.id);
      const pes  = empById.get(c.empId) || null;
      const esc  = diasDe(c.empId);
      const vd   = vtValorDia(c, cfg.linhas, mk);
      // Férias no mês inteiro: nada a recarregar, nem a reserva — o saldo que
      // está no cartão espera a volta.
      const calc = esc.origem === 'ferias' ? { dias: 0, recarga: 0 }
        : vtCalcula(vd.valor, l.saldo, esc.dias, cfg.diasReserva);
      const manual = l.recargaManual != null && l.recargaManual !== '';
      const recarga = l.pular ? 0 : (manual ? vt2(l.recargaManual) : calc.recarga);
      return {
        cartaoId: c.id, numero: c.numero, empId: c.empId,
        nome:  pes ? (pes.apelido || pes.name) : (c.nomePlanilha || '— sem vínculo —'),
        board: pes ? pes.board : null,
        semCadastro: !pes,
        valorDia: vd.valor, origemValor: vd.origem,
        linha: vd.linha, tarifa: vd.tarifa,
        passagensDia: Number(c.passagensDia) || 2,
        diasTrabalho: esc.dias, folgasNoMes: esc.folgas, feriasNoMes: esc.ferias,
        escalaOk: esc.escalaOk, origemDias: esc.origem,
        saldo: l.saldo == null || l.saldo === '' ? null : vt2(l.saldo),
        temSaldo: l.saldo != null && l.saldo !== '',
        dias: l.pular ? 0 : calc.dias,
        recarga,
        calculado: calc.recarga,
        manual, recargaManual: manual ? vt2(l.recargaManual) : null,
        pular: !!l.pular, motivo: l.motivo || '',
        pago: !!l.pago, pagoEm: l.pagoEm || null,
        // Cartão que entrou no lugar de outro carrega o aviso junto, para
        // ninguém recarregar por cima de um saldo que ainda está preso.
        substituiDe: c.substituiDe || null,
      };
    }).sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR'));

    const ajudas = montaAjudas(emp.id);
    return {
      empresa: vtEmpresaPublica(emp),
      linhas, ajudas,
      total:     vt2(linhas.reduce((s, l) => s + l.recarga, 0)),
      totalPago: vt2(linhas.filter(l => l.pago).reduce((s, l) => s + l.recarga, 0)),
      totalAjuda:     vt2(ajudas.reduce((s, a) => s + a.valor, 0)),
      totalAjudaPago: vt2(ajudas.filter(a => a.pago).reduce((s, a) => s + a.valor, 0)),
      semSaldo:  linhas.filter(l => !l.temSaldo && !l.pular).length,
    };
  });

  // Cartão sem dono é a gaveta. Na planilha ele era um número solto numa linha
  // vazia e não dava para saber se estava livre, perdido ou esquecido.
  const gaveta = vt.cartoes.filter(c => !c.empId).map(vtCartaoPublico);

  // Dinheiro parado: saldo de cartão perdido que ainda não voltou. É o número
  // que a planilha não tinha como mostrar, porque cartão perdido era só uma
  // linha que parava de aparecer.
  const presos = vt.cartoes.filter(c => c.estado === 'perdido' && !c.saldoRecuperado && Number(c.saldoNaPerda) > 0);

  const linhasTodas = grupos.flatMap(g => g.linhas);
  const ajudasTodas = grupos.flatMap(g => g.ajudas);

  // A ajuda é paga pela empresa, mas o dinheiro sai em sangria do caixa da
  // loja da pessoa: o total por loja é o quanto cada uma precisa retirar.
  const lojasAjuda = [];
  for (const a of ajudasTodas) {
    const k = a.board || '';
    let g = lojasAjuda.find(x => x.board === k);
    if (!g) lojasAjuda.push(g = { board: k, pessoas: 0, total: 0, pago: 0 });
    if (!a.pular) g.pessoas++;
    g.total = vt2(g.total + a.valor);
    if (a.pago) g.pago = vt2(g.pago + a.valor);
  }

  // A escala é pré-requisito: sem ela a conta usa o número fixo e passa a ser
  // chute. Por isso o mês diz, em número e em nome, quem ainda falta.
  // A ajuda de custo é valor fechado do mês: não depende de escala, então quem
  // está nela não entra nessa conferência.
  const semEscala = linhasTodas.filter(l => !l.escalaOk);
  const diaRecarga = vtPrimeiraTerca(y, m);
  const hoje = vtHojeISO();

  return {
    mes: mk, ano: y, numMes: m,
    config: {
      diasMes: cfg.diasMes, diasReserva: cfg.diasReserva,
      usarEscala: cfg.usarEscala, minFolgas: cfg.minFolgas, diasNoMes,
    },
    escala: {
      usando: cfg.usarEscala,
      completa: cfg.usarEscala && semEscala.length === 0 && linhasTodas.length > 0,
      pendentes: semEscala.map(l => ({ nome: l.nome, board: l.board, folgas: l.folgasNoMes })),
    },
    recarga: {
      dia: diaRecarga,
      hoje: hoje === diaRecarga,
      passou: hoje > diaRecarga,
      diasAte: Math.round((new Date(diaRecarga + 'T12:00:00') - new Date(hoje + 'T12:00:00')) / 86400000),
    },
    grupos, gaveta, lojasAjuda,
    saldoPreso: {
      valor: vt2(presos.reduce((s, c) => s + Number(c.saldoNaPerda || 0), 0)),
      cartoes: presos.map(vtCartaoPublico),
    },
    totais: {
      recarga:  vt2(linhasTodas.reduce((s, l) => s + l.recarga, 0)),
      pago:     vt2(linhasTodas.filter(l => l.pago).reduce((s, l) => s + l.recarga, 0)),
      ajuda:     vt2(ajudasTodas.reduce((s, a) => s + a.valor, 0)),
      ajudaPaga: vt2(ajudasTodas.filter(a => a.pago).reduce((s, a) => s + a.valor, 0)),
      naAjuda:   ajudasTodas.length,
      pessoas:  linhasTodas.length,
      semSaldo: linhasTodas.filter(l => !l.temSaldo && !l.pular).length,
      pulados:  linhasTodas.filter(l => l.pular).length,
      naGaveta: gaveta.filter(c => (c.estado || 'gaveta') === 'gaveta').length,
      saldoGaveta: vt2(gaveta.reduce((s, c) => s + (c.saldoGaveta || 0), 0)),
      perdidos: vt.cartoes.filter(c => c.estado === 'perdido').length,
    },
    atualizadoEm:  mes.atualizadoEm  || null,
    atualizadoPor: mes.atualizadoPor || null,
  };
}

async function vtResponde(res, db, vt, y, m) {
  const emps = (db.employees || []).filter(e => vtAtivoNoMes(e, y, m));
  res.json(vtMontaMes(vt, emps, y, m, vtFolgasPorEmp(db, y, m)));
}

// ── A página ────────────────────────────────────────────────────────────────
app.get('/vale-transporte', requireEscritorioOrAdmin, (req, res) =>
  res.sendFile(path.join(__dirname, 'public', 'vale-transporte.html')));

// ── GET /api/vt/base — empresas, cartões e colaboradores para os cadastros ──
app.get('/api/vt/base', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    res.json({
      config: vtConfigPublica(vt),
      operadoras: VT_OPERADORAS,
      empresas: vt.config.empresas.map(vtEmpresaPublica),
      cartoes: vt.cartoes.map(vtCartaoPublico),
      ajudas: (vt.ajudas || []).map(a => ({
        id: a.id, empId: a.empId, empresaId: a.empresaId, km: Number(a.km) || 0,
        faixaId: a.faixaId || null, obs: a.obs || '', ativo: a.ativo !== false,
        valorFixo: vtTemValorFixo(a) ? vt2(a.valorFixo) : null,
      })),
      colaboradores: (db.employees || [])
        .filter(e => !e.inativo)
        .map(e => ({
          id: e.id, nome: e.apelido || e.name, board: e.board,
          cargo: e.cargo || '', admissao: e.admissao || null,
        }))
        .sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')),
      dispensas: vt.dispensas,
      // Quem saiu da empresa e ainda segura cartão ou ajuda: o cartão continua
      // sendo recarregado e a ajuda continua saindo até alguém recolher.
      desligados: (db.employees || [])
        .filter(e => e.inativo)
        .map(e => ({
          id: e.id, nome: e.apelido || e.name, board: e.board,
          desligamento: e.desligamento || null,
          cartao: (vt.cartoes.find(c => c.empId === e.id) || {}).numero || null,
          ajudaId: (vt.ajudas.find(a => a.empId === e.id && a.ativo !== false) || {}).id || null,
        }))
        .filter(e => e.cartao || e.ajudaId),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/config — parâmetros do cálculo e empresas pagadoras ────────
app.post('/api/vt/config', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const { diasMes, diasReserva, usarEscala, minFolgas, empresa, removerEmpresa } = req.body;

    if (diasMes     != null) vt.config.diasMes     = Math.max(1, parseInt(diasMes)     || VT_DEFAULTS.diasMes);
    if (diasReserva != null) vt.config.diasReserva = Math.max(0, parseInt(diasReserva) || 0);
    if (usarEscala  != null) vt.config.usarEscala  = !!usarEscala;
    if (minFolgas   != null) vt.config.minFolgas   = Math.max(1, parseInt(minFolgas)   || VT_DEFAULTS.minFolgas);

    if (removerEmpresa) {
      const id = parseInt(removerEmpresa);
      if (vt.cartoes.some(c => c.empresaId === id))
        return res.status(400).json({ error: 'Ainda há cartão nesta empresa' });
      vt.config.empresas = vt.config.empresas.filter(e => e.id !== id);
    }

    if (empresa) {
      const nome = String(empresa.nome || '').trim();
      if (!nome) return res.status(400).json({ error: 'Nome da empresa é obrigatório' });
      const op = VT_OPERADORAS.includes(empresa.operadora) ? empresa.operadora : 'BHBUS';
      const alvo = empresa.id ? vt.config.empresas.find(e => e.id === parseInt(empresa.id)) : null;
      if (alvo) {
        alvo.nome = nome; alvo.cnpj = String(empresa.cnpj || '').trim();
        alvo.operadora = op; alvo.login = String(empresa.login || '').trim();
        alvo.obs = String(empresa.obs || '').trim();
        // Senha em branco não apaga a que está lá: o campo volta vazio da tela.
        if (empresa.senha)      alvo.senha = String(empresa.senha);
        if (empresa.limparSenha) alvo.senha = '';
      } else {
        vt.config.empresas.push({
          id: nextId(db), nome, cnpj: String(empresa.cnpj || '').trim(), operadora: op,
          login: String(empresa.login || '').trim(), senha: String(empresa.senha || ''),
          obs: String(empresa.obs || '').trim(),
        });
      }
    }

    await writeDB(db);
    res.json({ ok: true, empresas: vt.config.empresas.map(vtEmpresaPublica), config: vtConfigPublica(vt) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/linha — as linhas e suas tarifas ──────────────────────────
// Uma linha, uma tarifa por vigência. Subir a tarifa é acrescentar vigência,
// nunca editar a anterior: os meses já fechados continuam com o valor deles.
app.post('/api/vt/linha', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const { id, nome, obs, tarifa, desde, remover, removerTarifa } = req.body;

    if (remover) {
      const lid = parseInt(remover);
      const usando = vt.cartoes.filter(c => c.linhaId === lid);
      if (usando.length)
        return res.status(400).json({ error: `${usando.length} cartão(ões) ainda usam esta linha` });
      vt.config.linhas = vt.config.linhas.filter(l => l.id !== lid);
      await writeDB(db);
      return res.json({ ok: true, config: vtConfigPublica(vt) });
    }

    let alvo = id ? vt.config.linhas.find(l => l.id === parseInt(id)) : null;
    if (!alvo) {
      const n = String(nome || '').trim();
      if (!n) return res.status(400).json({ error: 'Nome da linha é obrigatório' });
      if (vt.config.linhas.some(l => l.nome.toLowerCase() === n.toLowerCase()))
        return res.status(400).json({ error: 'Já existe uma linha com este nome' });
      alvo = { id: nextId(db), nome: n, obs: '', tarifas: [] };
      vt.config.linhas.push(alvo);
    } else {
      if (nome != null && String(nome).trim()) alvo.nome = String(nome).trim();
    }
    if (obs != null) alvo.obs = String(obs).trim();

    if (removerTarifa) {
      alvo.tarifas = (alvo.tarifas || []).filter(t => t.desde !== String(removerTarifa));
    }

    if (tarifa != null && tarifa !== '') {
      const valor = vt2(tarifa);
      if (valor <= 0) return res.status(400).json({ error: 'Tarifa precisa ser maior que zero' });
      // Sem mês informado, vale desde sempre — é o caso do primeiro cadastro,
      // que precisa alcançar os meses que já estão no sistema.
      const mk = /^\d{4}-\d{2}$/.test(String(desde || '')) ? String(desde) : '2000-01';
      if (!Array.isArray(alvo.tarifas)) alvo.tarifas = [];
      const existente = alvo.tarifas.find(t => t.desde === mk);
      if (existente) existente.valor = valor;
      else alvo.tarifas.push({ desde: mk, valor });
      alvo.tarifas.sort((a, b) => a.desde.localeCompare(b.desde));
    }

    await writeDB(db);
    res.json({ ok: true, config: vtConfigPublica(vt) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/vt/empresa/:id/senha — uma senha, a pedido ─────────────────────
// Na planilha as dez ficavam à mostra em cima das tabelas e o arquivo inteiro
// circulava com elas. Aqui sai uma de cada vez, e fica registrado quem pediu.
app.get('/api/vt/empresa/:id/senha', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const emp = vt.config.empresas.find(e => e.id === parseInt(req.params.id));
    if (!emp) return res.status(404).json({ error: 'Empresa não encontrada' });
    console.log(`[vt] senha de "${emp.nome}" vista por ${req.session.user.username}`);
    res.json({ login: emp.login || '', senha: emp.senha || '' });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/cartao — cadastra, edita, entrega e recolhe ───────────────
// Todo cartão da casa entra aqui, com dono ou sem. Sem dono ele fica na gaveta
// e continua existindo — é a diferença entre "cartão livre" e "cartão sumido".
app.post('/api/vt/cartao', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const { id, numero, empresaId, empId, valorDia, passagensDia, estado, obs, linhaId, remover } = req.body;

    if (remover) {
      const cid = parseInt(remover);
      const usado = Object.values(vt.meses).some(mes => {
        const l = (mes.linhas || {})[String(cid)];
        return l && (l.saldo != null || l.pago);
      });
      if (usado) return res.status(400).json({ error: 'Cartão já tem histórico; recolha para a gaveta em vez de apagar' });
      if (vt.cartoes.some(c => c.substituiDe === cid || c.substituidoPor === cid))
        return res.status(400).json({ error: 'Cartão faz parte de uma substituição; não pode ser apagado' });
      vt.cartoes = vt.cartoes.filter(c => c.id !== cid);
      await writeDB(db);
      return res.json({ ok: true });
    }

    const num = String(numero || '').trim();
    if (!num) return res.status(400).json({ error: 'Número do cartão é obrigatório' });
    const eid = parseInt(empresaId);
    const empCartao = vt.config.empresas.find(e => e.id === eid);
    if (!empCartao)
      return res.status(400).json({ error: 'Empresa pagadora inválida' });
    if (empCartao.operadora === 'NENHUMA')
      return res.status(400).json({ error: empCartao.nome + ' não tem cartão VT; escolha outra empresa' });

    const meuId = parseInt(id || 0) || null;
    const repetido = vt.cartoes.find(c => c.numero === num && c.id !== meuId);
    if (repetido) return res.status(400).json({ error: 'Já existe um cartão com este número' });

    const dono = empId ? parseInt(empId) : null;
    // Uma pessoa, um cartão: dois cartões no mesmo nome viram duas recargas.
    const jaTem = vt.cartoes.find(c => dono && c.empId === dono && c.id !== meuId);
    if (jaTem) return res.status(400).json({ error: 'Este colaborador já está com o cartão ' + jaTem.numero });
    // Ou cartão, ou dinheiro. Os dois juntos seria pagar o benefício duas vezes.
    if (dono && (vt.ajudas || []).some(a => a.empId === dono && a.ativo !== false))
      return res.status(400).json({ error: 'Este colaborador recebe ajuda de custo; encerre a ajuda antes de dar um cartão' });

    const alvo = meuId ? vt.cartoes.find(c => c.id === meuId) : null;
    if (alvo && ['perdido', 'substituido'].includes(alvo.estado) && dono)
      return res.status(400).json({ error: 'Cartão perdido ou substituído não volta para uso; cadastre o novo' });

    const est = dono ? 'uso'
      : (VT_ESTADOS.includes(estado) && estado !== 'uso' ? estado : 'gaveta');
    const lid = linhaId ? parseInt(linhaId) : null;
    if (lid && !vt.config.linhas.some(l => l.id === lid))
      return res.status(400).json({ error: 'Linha inválida' });

    const dados = {
      numero: num, empresaId: eid, empId: dono,
      linhaId: lid,
      // Com linha escolhida o valor do dia passa a ser calculado; o campo
      // digitado fica guardado para o caso de a linha ser desfeita depois.
      valorDia: vt2(valorDia),
      passagensDia: Math.max(1, parseInt(passagensDia) || 2),
      estado: est,
      obs: String(obs || '').trim(),
    };

    if (alvo) {
      const antes = alvo.empId;
      Object.assign(alvo, dados);
      if (antes !== dono) vtRegistra(alvo, req.session.user.username,
        dono ? 'Entregue ao colaborador #' + dono : 'Recolhido para a gaveta');
      if (dono) vtLevaSaldoGaveta(vt, alvo, parseInt(req.body.ano), parseInt(req.body.mes), req.session.user.username);
    } else {
      const novo = { id: nextId(db), nomePlanilha: '', historico: [], ...dados };
      vtRegistra(novo, req.session.user.username, 'Cartão cadastrado');
      vt.cartoes.push(novo);
    }
    if (dono) delete vt.dispensas[String(dono)];

    await writeDB(db);
    res.json({ ok: true, cartoes: vt.cartoes.map(vtCartaoPublico) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/cartao/perda — o cartão sumiu ─────────────────────────────
// O saldo declarado aqui não some junto: fica como dinheiro preso até alguém
// marcar que a operadora devolveu. Sem esse passo o valor não volta — é a
// regra da operadora, e a tela passa a cobrar.
app.post('/api/vt/cartao/perda', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const c = vt.cartoes.find(x => x.id === parseInt(req.body.cartaoId));
    if (!c) return res.status(404).json({ error: 'Cartão não encontrado' });
    if (c.estado === 'perdido') return res.status(400).json({ error: 'Cartão já está marcado como perdido' });

    c.estado          = 'perdido';
    c.empId           = null;
    c.perdidoEm       = new Date().toISOString();
    c.perdidoPor      = req.session.user.username;
    c.saldoNaPerda    = vt2(req.body.saldo);
    c.saldoRecuperado = false;
    c.saldoGaveta     = null;
    c.saldoGavetaEm   = null;
    if (req.body.obs) c.obs = String(req.body.obs).trim();
    vtRegistra(c, req.session.user.username,
      `Perda registrada com saldo de R$ ${c.saldoNaPerda.toFixed(2)}`);

    await writeDB(db);
    res.json({ ok: true, cartoes: vt.cartoes.map(vtCartaoPublico) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/cartao/saldo-gaveta — saldo do cartão que está sem dono ───
// Lido no portal como os outros, mas fica no cartão e não num mês: só passa a
// contar para a recarga quando o cartão for entregue a alguém.
app.post('/api/vt/cartao/saldo-gaveta', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const c = vt.cartoes.find(x => x.id === parseInt(req.body.cartaoId));
    if (!c) return res.status(404).json({ error: 'Cartão não encontrado' });
    if (c.empId) return res.status(400).json({ error: 'Cartão em uso: o saldo é digitado na recarga do mês' });
    if (['perdido', 'substituido'].includes(c.estado))
      return res.status(400).json({ error: 'Cartão perdido ou substituído não tem saldo de gaveta' });

    const vazio = req.body.saldo === '' || req.body.saldo == null;
    const novo = vazio ? null : vt2(req.body.saldo);
    if (novo !== null && novo < 0) return res.status(400).json({ error: 'Saldo não pode ser negativo' });
    if (novo !== (c.saldoGaveta == null ? null : vt2(c.saldoGaveta))) {
      c.saldoGaveta   = novo;
      c.saldoGavetaEm = novo === null ? null : new Date().toISOString();
      vtRegistra(c, req.session.user.username,
        novo === null ? 'Saldo da gaveta apagado' : `Saldo na gaveta: R$ ${novo.toFixed(2)}`);
      await writeDB(db);
    }

    const y = parseInt(req.body.ano), m = parseInt(req.body.mes);
    if (y && m) return vtResponde(res, db, vt, y, m);
    res.json({ ok: true, cartoes: vt.cartoes.map(vtCartaoPublico) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/cartao/substituir — quem entra no lugar ───────────────────
// Pode ser um cartão que já está na gaveta ou um número novo. O colaborador do
// cartão antigo passa para o novo, e os dois ficam ligados pelos dois lados.
app.post('/api/vt/cartao/substituir', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const velho = vt.cartoes.find(x => x.id === parseInt(req.body.cartaoId));
    if (!velho) return res.status(404).json({ error: 'Cartão antigo não encontrado' });

    const empId = req.body.empId ? parseInt(req.body.empId) : (velho.empId || null);
    if (!empId) return res.status(400).json({ error: 'Diga de quem é o cartão novo' });

    let novo = null;
    if (req.body.novoCartaoId) {
      novo = vt.cartoes.find(x => x.id === parseInt(req.body.novoCartaoId));
      if (!novo) return res.status(404).json({ error: 'Cartão novo não encontrado' });
      if (novo.empId) return res.status(400).json({ error: 'O cartão escolhido já tem dono' });
      if (novo.id === velho.id) return res.status(400).json({ error: 'Escolha um cartão diferente' });
    } else {
      const num = String(req.body.novoNumero || '').trim();
      if (!num) return res.status(400).json({ error: 'Informe o cartão novo' });
      if (vt.cartoes.some(c => c.numero === num))
        return res.status(400).json({ error: 'Já existe um cartão com este número' });
      novo = { id: nextId(db), numero: num, nomePlanilha: '', historico: [] };
      vt.cartoes.push(novo);
    }

    const outroDoDono = vt.cartoes.find(c => c.empId === empId && c.id !== novo.id);
    if (outroDoDono) return res.status(400).json({ error: 'Este colaborador já está com o cartão ' + outroDoDono.numero });

    novo.empresaId    = parseInt(req.body.empresaId) || novo.empresaId || velho.empresaId;
    novo.empId        = empId;
    novo.estado       = 'uso';
    novo.valorDia     = req.body.valorDia != null ? vt2(req.body.valorDia) : vt2(velho.valorDia);
    novo.passagensDia = Number(velho.passagensDia) || 2;
    novo.linhaId      = req.body.linhaId ? parseInt(req.body.linhaId) : (velho.linhaId || null);
    novo.substituiDe  = velho.id;

    vtLevaSaldoGaveta(vt, novo, parseInt(req.body.ano), parseInt(req.body.mes), req.session.user.username);

    velho.empId          = null;
    velho.substituidoPor = novo.id;
    if (velho.estado !== 'perdido') velho.estado = 'substituido';

    vtRegistra(novo,  req.session.user.username, `Entrou no lugar do cartão ${velho.numero}`);
    vtRegistra(velho, req.session.user.username, `Substituído pelo cartão ${novo.numero}`);

    await writeDB(db);
    res.json({ ok: true, novoCartaoId: novo.id, cartoes: vt.cartoes.map(vtCartaoPublico) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/cartao/recuperar — a operadora devolveu o saldo ───────────
// Aqui o dinheiro volta a existir: marca o cartão perdido como resolvido e,
// se for o caso, lança o valor como saldo do cartão que entrou no lugar — que
// é o que faz a recarga do mês já sair descontada.
app.post('/api/vt/cartao/recuperar', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const c = vt.cartoes.find(x => x.id === parseInt(req.body.cartaoId));
    if (!c) return res.status(404).json({ error: 'Cartão não encontrado' });
    if (c.estado !== 'perdido') return res.status(400).json({ error: 'Só cartão perdido tem saldo a recuperar' });

    const valor = req.body.valor != null ? vt2(req.body.valor) : vt2(c.saldoNaPerda);
    c.saldoRecuperado   = true;
    c.saldoRecuperadoEm = new Date().toISOString();
    c.saldoRecuperadoValor = valor;
    vtRegistra(c, req.session.user.username, `Saldo de R$ ${valor.toFixed(2)} recuperado na operadora`);

    // Crédito no cartão novo, no mês pedido
    const destino = req.body.creditarEm ? parseInt(req.body.creditarEm) : c.substituidoPor;
    const y = parseInt(req.body.ano), m = parseInt(req.body.mes);
    if (destino && y && m) {
      const mk = vtMesKey(y, m);
      if (!vt.meses[mk]) vt.meses[mk] = { linhas: {} };
      if (!vt.meses[mk].linhas) vt.meses[mk].linhas = {};
      const l = vt.meses[mk].linhas[String(destino)] || (vt.meses[mk].linhas[String(destino)] = {});
      l.saldo = vt2((Number(l.saldo) || 0) + valor);
      vt.meses[mk].atualizadoEm  = new Date().toISOString();
      vt.meses[mk].atualizadoPor = req.session.user.username;
    }

    await writeDB(db);
    if (y && m) return vtResponde(res, db, vt, y, m);
    res.json({ ok: true, cartoes: vt.cartoes.map(vtCartaoPublico) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/vt/cartao/:id/historico — a vida do cartão ────────────────────
app.get('/api/vt/cartao/:id/historico', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const c = vt.cartoes.find(x => x.id === parseInt(req.params.id));
    if (!c) return res.status(404).json({ error: 'Cartão não encontrado' });
    res.json({ cartao: vtCartaoPublico(c), historico: c.historico || [] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/importar — a planilha antiga entrando de uma vez ──────────
// Roda pelo scripts/importar-vt.js. Repetir não duplica: empresa casa pelo
// nome, cartão pelo número, e o vínculo com o colaborador nunca é tocado —
// quem liga cartão a pessoa é a tela, porque a planilha escrevia o nome à mão
// e em três formatos diferentes.
app.post('/api/vt/importar', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { blocos, ano, mes } = req.body;
    if (!Array.isArray(blocos)) return res.status(400).json({ error: 'blocos é obrigatório' });

    const db = await readDB();
    const vt = vtRoot(db);
    const chave = s => String(s || '').trim().toLowerCase();
    const conta = { empresasNovas: 0, empresasAtualizadas: 0, cartoesNovos: 0, cartoesAtualizados: 0, saldos: 0 };

    const mk = (ano && mes) ? vtMesKey(parseInt(ano), parseInt(mes)) : null;
    if (mk && !vt.meses[mk]) vt.meses[mk] = { linhas: {} };
    if (mk && !vt.meses[mk].linhas) vt.meses[mk].linhas = {};

    for (const b of blocos) {
      const nome = String(b.nome || '').trim();
      if (!nome) continue;
      let emp = vt.config.empresas.find(e => chave(e.nome) === chave(nome));
      if (!emp) {
        emp = { id: nextId(db), nome, cnpj: '', operadora: 'BHBUS', login: '', senha: '', obs: '' };
        vt.config.empresas.push(emp);
        conta.empresasNovas++;
      } else conta.empresasAtualizadas++;
      if (b.cnpj)      emp.cnpj = String(b.cnpj);
      if (b.operadora && VT_OPERADORAS.includes(b.operadora)) emp.operadora = b.operadora;
      if (b.login)     emp.login = String(b.login);
      if (b.senha)     emp.senha = String(b.senha);

      for (const c of (b.cartoes || [])) {
        const numero = String(c.numero || '').trim();
        if (!numero) continue;
        let cart = vt.cartoes.find(x => String(x.numero).trim() === numero);
        if (!cart) {
          cart = {
            id: nextId(db), numero, empresaId: emp.id, empId: null,
            valorDia: vt2(c.valorDia), passagensDia: Math.max(1, parseInt(c.passagensDia) || 2),
            estado: 'gaveta', obs: '', nomePlanilha: String(c.nomePlanilha || '').trim(),
            historico: [],
          };
          vtRegistra(cart, req.session.user.username, 'Importado da planilha');
          vt.cartoes.push(cart);
          conta.cartoesNovos++;
        } else {
          cart.empresaId = emp.id;
          if (c.valorDia) cart.valorDia = vt2(c.valorDia);
          if (c.nomePlanilha) cart.nomePlanilha = String(c.nomePlanilha).trim();
          conta.cartoesAtualizados++;
        }

        if (mk && c.saldo != null) {
          const l = vt.meses[mk].linhas[String(cart.id)] || (vt.meses[mk].linhas[String(cart.id)] = {});
          l.saldo = vt2(c.saldo);
          conta.saldos++;
        }
      }
    }

    if (mk) {
      vt.meses[mk].atualizadoEm  = new Date().toISOString();
      vt.meses[mk].atualizadoPor = req.session.user.username;
    }

    await writeDB(db);
    res.json({
      ok: true, ...conta,
      semVinculo: vt.cartoes.filter(c => !c.empId && c.nomePlanilha).length,
      aviso: 'Cartão nenhum foi vinculado a colaborador: ligue cada um na tela, em Cartões.',
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/vt/alerta — o que o painel precisa saber sem abrir a tela ─────
// Vira o aviso do topo: a recarga é na primeira terça, e ela só pode ser feita
// com a escala do mês pronta.
app.get('/api/vt/alerta', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const hoje = vtHojeISO();
    const [y, m] = hoje.split('-').map(Number);
    const db = await readDB();
    const vt = vtRoot(db);
    const emps = (db.employees || []).filter(e => vtAtivoNoMes(e, y, m));
    const d = vtMontaMes(vt, emps, y, m, vtFolgasPorEmp(db, y, m));
    const falta = vt2((d.totais.recarga - d.totais.pago) + (d.totais.ajuda - d.totais.ajudaPaga));

    // Aparece na semana que antecede a terça (para dar tempo de fechar a
    // escala) e continua aparecendo depois dela enquanto sobrar recarga.
    // "Já fiz" marcado para esta recarga cala o aviso até a do mês seguinte,
    // mesmo que a conta ainda veja falta (saldo de cartão que ninguém leu).
    const feita = (vt.recargasFeitas || {})[d.recarga.dia] || null;
    const mostrar = !feita && (d.totais.pessoas + d.totais.naAjuda) > 0 && (
      (d.recarga.diasAte <= 6 && d.recarga.diasAte >= 0) ||
      (d.recarga.passou && falta > 0));

    res.json({
      mostrar, dia: d.recarga.dia, hoje: d.recarga.hoje, passou: d.recarga.passou,
      diasAte: d.recarga.diasAte, falta,
      escalaCompleta: d.escala.completa,
      escalaPendentes: d.escala.pendentes.length,
      semSaldo: d.totais.semSaldo,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/alerta/feito — marca a recarga do dia como feita ──────────
app.post('/api/vt/alerta/feito', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const dia = String(req.body?.dia || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) return res.status(400).json({ error: 'dia inválido' });
    const db = await readDB();
    const vt = vtRoot(db);
    if (!vt.recargasFeitas) vt.recargasFeitas = {};
    const u = req.session.user;
    vt.recargasFeitas[dia] = { em: new Date().toISOString(), por: u.label || u.username };
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/faixa — as faixas da ajuda de custo ───────────────────────
app.post('/api/vt/faixa', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const { id, nome, valor, ateKm, remover } = req.body;

    if (remover) {
      const fid = parseInt(remover);
      if ((vt.ajudas || []).some(a => a.faixaId === fid))
        return res.status(400).json({ error: 'Há ajuda de custo presa nesta faixa' });
      if (vt.config.faixas.length <= 1)
        return res.status(400).json({ error: 'Precisa sobrar ao menos uma faixa' });
      vt.config.faixas = vt.config.faixas.filter(f => f.id !== fid);
      await writeDB(db);
      return res.json({ ok: true, config: vtConfigPublica(vt) });
    }

    const alvo = id ? vt.config.faixas.find(f => f.id === parseInt(id)) : null;
    const dados = {
      nome: String(nome || '').trim() || 'Faixa',
      valor: vt2(valor),
      // Faixa sem teto é a de cima: "acima de tudo o que as outras cobrem".
      ateKm: ateKm === '' || ateKm == null ? null : Math.max(1, parseInt(ateKm) || 0),
    };
    if (dados.valor <= 0) return res.status(400).json({ error: 'Valor da faixa precisa ser maior que zero' });

    if (alvo) Object.assign(alvo, dados);
    else vt.config.faixas.push({ id: nextId(db), ...dados });

    await writeDB(db);
    res.json({ ok: true, config: vtConfigPublica(vt) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/ajuda — quem recebe em dinheiro no lugar do cartão ────────
// A ajuda substitui o vale: não tem cartão, não tem saldo para ler e não
// depende da escala. O que define o valor é a faixa de distância.
app.post('/api/vt/ajuda', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const { id, empId, empresaId, km, faixaId, obs, ativo, remover } = req.body;

    if (remover) {
      const aid = parseInt(remover);
      const usada = Object.values(vt.meses).some(mes => {
        const a = (mes.ajudas || {})[String(aid)];
        return a && a.pago;
      });
      if (usada) return res.status(400).json({ error: 'Ajuda já tem pagamento registrado; encerre em vez de apagar' });
      vt.ajudas = vt.ajudas.filter(a => a.id !== aid);
      await writeDB(db);
      return res.json({ ok: true });
    }

    const meuId = parseInt(id || 0) || null;
    const alvo = meuId ? vt.ajudas.find(a => a.id === meuId) : null;

    if (ativo === false && alvo) {
      alvo.ativo = false;
      alvo.encerradaEm = new Date().toISOString();
      await writeDB(db);
      return res.json({ ok: true });
    }

    const dono = parseInt(empId);
    if (!dono) return res.status(400).json({ error: 'Escolha o colaborador' });
    const eid = parseInt(empresaId);
    if (!vt.config.empresas.some(e => e.id === eid))
      return res.status(400).json({ error: 'Empresa pagadora inválida' });

    const comCartao = vt.cartoes.find(c => c.empId === dono);
    if (comCartao) return res.status(400).json({ error: 'Este colaborador está com o cartão ' + comCartao.numero + '; recolha o cartão antes' });
    const outra = vt.ajudas.find(a => a.empId === dono && a.ativo !== false && a.id !== meuId);
    if (outra) return res.status(400).json({ error: 'Este colaborador já recebe ajuda de custo' });

    const fid = faixaId ? parseInt(faixaId) : null;
    if (fid && !vt.config.faixas.some(f => f.id === fid))
      return res.status(400).json({ error: 'Faixa inválida' });

    const dados = {
      empId: dono, empresaId: eid,
      km: Math.max(0, Number(km) || 0),
      // Sem faixa escolhida, ela sai do km — mas dá para fixar quando o caso
      // fugir da tabela.
      faixaId: fid,
      obs: String(obs || '').trim(),
      ativo: true,
    };
    // Valor digitado na pessoa: passa por cima da faixa. Só mexe quando vem
    // no pedido — o cadastro antigo (km/faixa) salva sem ele e não pode apagar.
    if ('valor' in req.body) {
      const v = req.body.valor === '' || req.body.valor == null ? null : vt2(req.body.valor);
      if (v != null && v < 0) return res.status(400).json({ error: 'Valor inválido' });
      dados.valorFixo = v || null;
    }
    if (alvo) Object.assign(alvo, dados);
    else vt.ajudas.push({ id: nextId(db), criadaEm: new Date().toISOString(), valorFixo: null, ...dados });
    delete vt.dispensas[String(dono)];

    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/dispensa — quem não recebe nem cartão nem ajuda ───────────
// É uma decisão, não um esquecimento: marcada, a pessoa sai da lista de
// pendências da tela de colaboradores.
app.post('/api/vt/dispensa', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const db = await readDB();
    const vt = vtRoot(db);
    const dono = parseInt(req.body.empId);
    if (!dono) return res.status(400).json({ error: 'Colaborador inválido' });

    if (req.body.remover) {
      delete vt.dispensas[String(dono)];
    } else {
      const comCartao = vt.cartoes.find(c => c.empId === dono);
      if (comCartao) return res.status(400).json({ error: 'Este colaborador está com o cartão ' + comCartao.numero + '; recolha o cartão antes' });
      if (vt.ajudas.some(a => a.empId === dono && a.ativo !== false))
        return res.status(400).json({ error: 'Este colaborador recebe ajuda de custo; encerre a ajuda antes' });
      vt.dispensas[String(dono)] = {
        motivo: String(req.body.motivo || '').trim().slice(0, 120),
        em: new Date().toISOString(),
        por: req.session.user.username,
      };
    }

    await writeDB(db);
    res.json({ ok: true, dispensas: vt.dispensas });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/vt/:year/:month — o mês inteiro, já calculado ─────────────────
app.get('/api/vt/:year/:month', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    if (!y || !m || m < 1 || m > 12) return res.status(400).json({ error: 'Mês inválido' });
    const db = await readDB();
    await vtResponde(res, db, vtRoot(db), y, m);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/:year/:month/linha — o saldo lido e as marcações ──────────
app.post('/api/vt/:year/:month/linha', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const mk = vtMesKey(y, m);
    const cartaoId = String(parseInt(req.body.cartaoId) || 0);
    if (cartaoId === '0') return res.status(400).json({ error: 'Cartão inválido' });

    const db = await readDB();
    const vt = vtRoot(db);
    if (!vt.meses[mk]) vt.meses[mk] = { linhas: {} };
    const mes = vt.meses[mk];
    if (!mes.linhas) mes.linhas = {};
    const l = mes.linhas[cartaoId] || (mes.linhas[cartaoId] = {});

    const b = req.body;
    if ('saldo'         in b) l.saldo         = b.saldo === '' || b.saldo == null ? null : vt2(b.saldo);
    if ('recargaManual' in b) l.recargaManual = b.recargaManual === '' || b.recargaManual == null ? null : vt2(b.recargaManual);
    if ('pular'         in b) { l.pular = !!b.pular; if (!l.pular) l.motivo = ''; }
    if ('motivo'        in b) l.motivo = String(b.motivo || '').slice(0, 120);
    if ('pago'          in b) { l.pago = !!b.pago; l.pagoEm = l.pago ? new Date().toISOString() : null; }

    mes.atualizadoEm  = new Date().toISOString();
    mes.atualizadoPor = req.session.user.username;
    await writeDB(db);
    await vtResponde(res, db, vt, y, m);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/vt/:year/:month/ajuda — pagar, pular ou ajustar o valor ──────
app.post('/api/vt/:year/:month/ajuda', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const mk = vtMesKey(y, m);
    const ajudaId = String(parseInt(req.body.ajudaId) || 0);
    if (ajudaId === '0') return res.status(400).json({ error: 'Ajuda inválida' });

    const db = await readDB();
    const vt = vtRoot(db);
    if (!vt.meses[mk]) vt.meses[mk] = { linhas: {} };
    const mes = vt.meses[mk];
    if (!mes.ajudas) mes.ajudas = {};
    const a = mes.ajudas[ajudaId] || (mes.ajudas[ajudaId] = {});

    const b = req.body;
    if ('valorManual' in b) a.valorManual = b.valorManual === '' || b.valorManual == null ? null : vt2(b.valorManual);
    if ('pular'       in b) { a.pular = !!b.pular; if (!a.pular) a.motivo = ''; }
    if ('motivo'      in b) a.motivo = String(b.motivo || '').slice(0, 120);
    if ('pago'        in b) { a.pago = !!b.pago; a.pagoEm = a.pago ? new Date().toISOString() : null; }

    mes.atualizadoEm  = new Date().toISOString();
    mes.atualizadoPor = req.session.user.username;
    await writeDB(db);
    await vtResponde(res, db, vt, y, m);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/vt/:year/:month/export — a planilha do mês, para o pagamento ──
app.get('/api/vt/:year/:month/export', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const y = parseInt(req.params.year), m = parseInt(req.params.month);
    const db = await readDB();
    const vt = vtRoot(db);
    const emps = (db.employees || []).filter(e => vtAtivoNoMes(e, y, m));
    const dados = vtMontaMes(vt, emps, y, m, vtFolgasPorEmp(db, y, m));

    const MESES_PT = ['Janeiro','Fevereiro','Março','Abril','Maio','Junho',
                      'Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'];
    const fBRLx = v => (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const wb = new ExcelJS.Workbook();
    wb.creator = 'Gestão Lojas';
    const ws = wb.addWorksheet(`${MESES_PT[m-1]} ${y}`);
    ws.columns = [
      { header: 'Empresa',     key: 'empresa',  width: 26 },
      { header: 'Operadora',   key: 'oper',     width: 11 },
      { header: 'Colaborador', key: 'nome',     width: 24 },
      { header: 'Cartão',      key: 'cartao',   width: 22 },
      { header: 'Linha',       key: 'linha',    width: 18 },
      { header: 'Valor dia',   key: 'valorDia', width: 11 },
      { header: 'Saldo',       key: 'saldo',    width: 11 },
      { header: 'Dias trab.',  key: 'diasTrab', width: 10 },
      { header: 'Dias',        key: 'dias',     width:  7 },
      { header: 'Recarga',     key: 'recarga',  width: 12 },
      { header: 'Situação',    key: 'sit',      width: 26 },
    ];
    ws.getRow(1).font = { bold: true };

    for (const g of dados.grupos) {
      for (const l of g.linhas) {
        ws.addRow({
          empresa: g.empresa.nome, oper: g.empresa.operadora,
          nome: l.nome, cartao: l.numero,
          linha: l.linha ? `${l.linha} (${l.passagensDia}×${fBRLx(l.tarifa)})` : '—',
          valorDia: l.valorDia, saldo: l.saldo,
          diasTrab: l.diasTrabalho, dias: l.dias, recarga: l.recarga,
          sit: l.pular ? ('Não recarregar' + (l.motivo ? ' — ' + l.motivo : ''))
             : l.manual ? 'Valor ajustado à mão'
             : !l.escalaOk ? 'Escala do mês não preenchida — usou ' + dados.config.diasMes + ' dias'
             : l.pago ? 'Recarregado' : '',
        });
      }
      if (!g.linhas.length) continue;
      const tot = ws.addRow({ nome: 'Total ' + g.empresa.nome, recarga: g.total });
      tot.font = { bold: true };
      ws.addRow({});
    }
    const geral = ws.addRow({ nome: 'TOTAL EM RECARGA', recarga: dados.totais.recarga });
    geral.font = { bold: true };

    // Ajuda de custo é dinheiro, não recarga: sai num bloco à parte para não se
    // misturar com o que se paga na operadora.
    if (dados.totais.naAjuda > 0) {
      ws.addRow({});
      const h = ws.addRow({ empresa: 'AJUDA DE CUSTO (dinheiro)' });
      h.font = { bold: true };
      ws.addRow({ empresa: 'Empresa', nome: 'Colaborador', linha: 'Faixa', saldo: 'Km', recarga: 'Valor', sit: 'Situação' }).font = { bold: true };
      for (const g of dados.grupos) {
        for (const a of g.ajudas) {
          ws.addRow({
            empresa: g.empresa.nome, nome: a.nome, linha: a.faixa, saldo: a.km, recarga: a.valor,
            sit: a.pular ? ('Não pagar' + (a.motivo ? ' — ' + a.motivo : ''))
               : a.manual ? 'Valor ajustado à mão'
               : a.pago ? 'Pago' : '',
          });
        }
      }
      const ta = ws.addRow({ nome: 'TOTAL EM AJUDA', recarga: dados.totais.ajuda });
      ta.font = { bold: true };
      ws.addRow({});
      const tg = ws.addRow({ nome: 'TOTAL DO MÊS', recarga: vt2(dados.totais.recarga + dados.totais.ajuda) });
      tg.font = { bold: true };
    }

    if (dados.saldoPreso.valor > 0) {
      ws.addRow({});
      const t = ws.addRow({ nome: 'Saldo preso em cartão perdido', recarga: dados.saldoPreso.valor });
      t.font = { bold: true };
      for (const c of dados.saldoPreso.cartoes)
        ws.addRow({ cartao: c.numero, saldo: c.saldoNaPerda, sit: 'Aguardando recuperação na operadora' });
    }

    for (const col of ['F', 'G', 'J']) ws.getColumn(col).numFmt = '#,##0.00';

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="vale-transporte-${vtMesKey(y, m)}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ══════════════════════════════════════════════════════════════════════════
// MÓDULO: FICHA DE ADMISSÃO
// O escritório manda a ficha para a loja; a loja imprime para o candidato
// preencher à mão e digita aqui o que ele escreveu; quando termina, devolve ao
// escritório, que confere e dá baixa. O papel continua existindo — é ele que o
// novo colaborador assina — mas o que vai para o e-Social sai daqui, digitado
// uma vez só e sem depender de foto de WhatsApp.
//
// Ciclo:  enviada ──(loja)──▶ preenchida ──(escritório)──▶ recebida
//            ▲                    │
//            └──── devolver ──────┘   (escritório pede correção)
// ══════════════════════════════════════════════════════════════════════════

const FICHA_LOJAS = ['delrey', 'minas', 'contagem', 'estacao', 'tommy', 'lez'];
const FICHA_LOJA_NOME = {
  delrey: 'Del Rey', minas: 'Minas', contagem: 'Contagem',
  estacao: 'Estação', tommy: 'Tommy', lez: 'Lez a Lez',
};
// Empresa que costuma registrar quem trabalha em cada loja. O escritório pode
// trocar na hora de enviar — a filial da LMJ, por exemplo — mas o comum é este.
const FICHA_EMPRESA_DA_LOJA = {
  delrey: '28519094000129', minas: '32473768000179', contagem: '35041602000171',
  estacao: '11106478000206', tommy: '60509746000157', lez: '44602345000190',
};

// Os campos do papel, na ordem em que aparecem. Tudo vai como texto: o
// servidor guarda o que a loja digitou e quem lança no e-Social — com o
// documento original na mão — é quem valida CPF, data e o resto.
const FICHA_CAMPOS = [
  'nome', 'rg', 'cpf', 'nascimento', 'cidadeNascimento', 'pai', 'mae',
  'celular', 'email', 'grauInstrucao', 'estadoCivil', 'racaCor',
  'deficiencia', 'reabilitado',
  'rua', 'numero', 'cep', 'bairro', 'cidade',
  'dataAdmissao', 'funcao', 'salario', 'adiantamentoPct',
  'valeTransporte', 'vtValor', 'vtQuant', 'contratoExp', 'horarioInicio', 'horarioFim',
];
const FICHA_DEPENDENTES_MAX = 4;

function fichaRoot(db) {
  if (!Array.isArray(db.fichasAdmissao)) db.fichasAdmissao = [];
  return db.fichasAdmissao;
}

// Escritório = quem não é loja: admin, supervisor e o login "escritorio".
function fichaEhEscritorio(u) { return !u.board || u.board === 'escritorio'; }
function fichaPodeVer(u, f)   { return fichaEhEscritorio(u) || f.board === u.board; }

function fichaLimparDados(bruto) {
  const src = bruto && typeof bruto === 'object' ? bruto : {};
  const dados = {};
  for (const k of FICHA_CAMPOS) dados[k] = String(src[k] ?? '').trim().slice(0, 200);
  dados.dependentes = (Array.isArray(src.dependentes) ? src.dependentes : [])
    .slice(0, FICHA_DEPENDENTES_MAX)
    .map(d => ({
      nome:       String(d?.nome ?? '').trim().slice(0, 120),
      cpf:        String(d?.cpf ?? '').trim().slice(0, 20),
      nascimento: String(d?.nascimento ?? '').trim().slice(0, 12),
    }))
    .filter(d => d.nome || d.cpf || d.nascimento);
  return dados;
}

// O mínimo para a ficha sair da loja: quem é a pessoa e o que foi combinado.
// Adiantamento fica de fora (zero é resposta válida); valor e quantidade do
// VT só contam quando a pessoa vai receber vale.
const FICHA_OBRIGATORIOS = [
  ['nome', 'nome'], ['cpf', 'CPF'], ['nascimento', 'data de nascimento'],
  ['dataAdmissao', 'data de admissão'], ['funcao', 'função'], ['salario', 'salário'],
  ['contratoExp', 'contrato de experiência'], ['valeTransporte', 'vale-transporte (sim/não)'],
  ['horarioInicio', 'horário de entrada'], ['horarioFim', 'horário de saída'],
];
function fichaCamposFaltando(d = {}) {
  const faltam = FICHA_OBRIGATORIOS.filter(([k]) => !d[k]).map(([, rotulo]) => rotulo);
  if (d.valeTransporte === 'Sim') {
    if (!d.vtValor) faltam.push('valor do VT');
    if (!d.vtQuant) faltam.push('quantidade de VT');
  }
  return faltam;
}

function fichaEmpresaPublica(cnpj) {
  const { buscarEmpresa, formatarCnpj } = require('./services/empresas');
  const e = buscarEmpresa(cnpj);
  return {
    cnpj, cnpjFmt: formatarCnpj(cnpj),
    razaoSocial: e?.razaoSocial || '', nomeFantasia: e?.nomeFantasia || '',
    apelido: e?.apelido || cnpj,
  };
}

function fichaPublica(f) {
  return {
    id: f.id, board: f.board, loja: FICHA_LOJA_NOME[f.board] || f.board,
    empresa: fichaEmpresaPublica(f.cnpj),
    status: f.status, observacao: f.observacao || '',
    devolucao: f.devolucao || null,
    empId: f.empId || null,
    dados: f.dados || fichaLimparDados({}),
    criadoEm: f.criadoEm, criadoPor: f.criadoPor,
    atualizadoEm: f.atualizadoEm || null, atualizadoPor: f.atualizadoPor || null,
    preenchidaEm: f.preenchidaEm || null, recebidaEm: f.recebidaEm || null,
    historico: f.historico || [],
  };
}

function fichaRegistra(f, req, evento) {
  if (!Array.isArray(f.historico)) f.historico = [];
  f.historico.push({ em: new Date().toISOString(), por: req.session.user.username, evento });
}

async function fichaBuscar(req, res) {
  const db = await readDB();
  const f = fichaRoot(db).find(x => x.id === parseInt(req.params.id));
  if (!f) { res.status(404).json({ error: 'Ficha não encontrada' }); return null; }
  if (!fichaPodeVer(req.session.user, f)) { res.status(403).json({ error: 'Essa ficha é de outra loja' }); return null; }
  return { db, f };
}

// GET /ficha-admissao — a página, para loja e escritório
app.get('/ficha-admissao', (req, res) => {
  if (!req.session?.user) return res.redirect('/');
  res.sendFile(path.join(__dirname, 'public', 'ficha-admissao.html'));
});

// ── GET /api/fichas-admissao — as fichas que o usuário pode ver ─────────────
app.get('/api/fichas-admissao', requireAuth, async (req, res) => {
  try {
    const u  = req.session.user;
    const db = await readDB();
    const { EMPRESAS, formatarCnpj } = require('./services/empresas');
    const fichas = fichaRoot(db)
      .filter(f => fichaPodeVer(u, f))
      .sort((a, b) => (b.criadoEm || '').localeCompare(a.criadoEm || ''))
      .map(fichaPublica);
    res.json({
      escritorio: fichaEhEscritorio(u),
      // Cadastrar colaborador é tela de admin (mesma regra do botão Colaboradores).
      admin: !u.board && !(u.lojas && u.lojas.length),
      board: u.board || null,
      lojas: FICHA_LOJAS.map(b => ({ board: b, nome: FICHA_LOJA_NOME[b], cnpj: FICHA_EMPRESA_DA_LOJA[b] })),
      empresas: EMPRESAS.filter(e => e.ativa).map(e => ({
        cnpj: e.cnpj, cnpjFmt: formatarCnpj(e.cnpj), razaoSocial: e.razaoSocial,
        nomeFantasia: e.nomeFantasia || '', apelido: e.apelido,
      })),
      fichas,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── GET /api/fichas-admissao/alerta — o que o painel avisa no topo ──────────
// Para a loja: quantas fichas estão esperando ela digitar. Para o escritório:
// quantas a loja já devolveu e ninguém conferiu.
app.get('/api/fichas-admissao/alerta', requireAuth, async (req, res) => {
  try {
    const u  = req.session.user;
    const db = await readDB();
    const minhas = fichaRoot(db).filter(f => fichaPodeVer(u, f));
    if (fichaEhEscritorio(u))
      return res.json({ papel: 'escritorio', pendentes: minhas.filter(f => f.status === 'preenchida').length });
    res.json({ papel: 'loja', pendentes: minhas.filter(f => f.status === 'enviada').length });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/fichas-admissao — o escritório manda uma ficha para a loja ─────
app.post('/api/fichas-admissao', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const { buscarEmpresa } = require('./services/empresas');
    const board = String(req.body?.board || '');
    if (!FICHA_LOJAS.includes(board)) return res.status(400).json({ error: 'Escolha a loja' });
    const cnpj = String(req.body?.cnpj || FICHA_EMPRESA_DA_LOJA[board]).replace(/\D/g, '');
    const emp = buscarEmpresa(cnpj);
    if (!emp || !emp.ativa) return res.status(400).json({ error: 'Empresa não cadastrada ou inativa' });
    const db = await readDB();
    const f = {
      id: nextId(db), board, cnpj, status: 'enviada',
      observacao: String(req.body?.observacao || '').trim().slice(0, 300),
      dados: fichaLimparDados({ funcao: req.body?.funcao }),
      criadoEm: new Date().toISOString(), criadoPor: req.session.user.username,
      historico: [],
    };
    fichaRegistra(f, req, `Enviada para ${FICHA_LOJA_NOME[board]}`);
    fichaRoot(db).push(f);
    await writeDB(db);
    res.json(fichaPublica(f));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── PUT /api/fichas-admissao/:id — a loja digita (o escritório também pode) ─
// Salva a cada pausa na digitação, então a resposta é só o carimbo de hora.
app.put('/api/fichas-admissao/:id', requireAuth, async (req, res) => {
  try {
    const r = await fichaBuscar(req, res);
    if (!r) return;
    const { db, f } = r;
    if (f.status === 'recebida')
      return res.status(409).json({ error: 'Ficha já recebida pelo escritório — peça para reabrir antes de alterar' });
    f.dados = fichaLimparDados(req.body?.dados);
    f.atualizadoEm = new Date().toISOString();
    f.atualizadoPor = req.session.user.username;
    await writeDB(db);
    res.json({ ok: true, atualizadoEm: f.atualizadoEm, atualizadoPor: f.atualizadoPor });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/fichas-admissao/:id/status — as transições do ciclo ──────────
app.post('/api/fichas-admissao/:id/status', requireAuth, async (req, res) => {
  try {
    const r = await fichaBuscar(req, res);
    if (!r) return;
    const { db, f } = r;
    const u = req.session.user;
    const acao = String(req.body?.acao || '');
    const agora = new Date().toISOString();

    if (acao === 'enviar') {
      // A loja terminou de digitar. Os dados profissionais são dela — é a
      // loja que sabe o que foi combinado — e sem eles a contabilidade não
      // registra; a ficha não sai daqui faltando isso.
      if (f.status !== 'enviada') return res.status(409).json({ error: 'Essa ficha não está com a loja' });
      const faltam = fichaCamposFaltando(f.dados);
      if (faltam.length) return res.status(400).json({ error: `Falta preencher: ${faltam.join(', ')}` });
      f.status = 'preenchida'; f.preenchidaEm = agora; f.devolucao = null;
      fichaRegistra(f, req, 'Preenchida e enviada ao escritório');
    } else if (acao === 'receber') {
      if (!fichaEhEscritorio(u)) return res.status(403).json({ error: 'Só o escritório dá baixa' });
      if (f.status === 'recebida') return res.status(409).json({ error: 'Já recebida' });
      f.status = 'recebida'; f.recebidaEm = agora;
      fichaRegistra(f, req, 'Recebida pelo escritório');
    } else if (acao === 'devolver') {
      // Volta para a loja com o motivo: é ele que a gerente vai ler no topo da ficha.
      if (!fichaEhEscritorio(u)) return res.status(403).json({ error: 'Só o escritório devolve' });
      if (f.status === 'enviada') return res.status(409).json({ error: 'A ficha já está com a loja' });
      const motivo = String(req.body?.motivo || '').trim().slice(0, 300);
      if (!motivo) return res.status(400).json({ error: 'Diga à loja o que precisa corrigir' });
      f.status = 'enviada'; f.recebidaEm = null;
      f.devolucao = { motivo, em: agora, por: u.username };
      fichaRegistra(f, req, `Devolvida à loja: ${motivo}`);
    } else if (acao === 'reabrir') {
      if (!fichaEhEscritorio(u)) return res.status(403).json({ error: 'Só o escritório reabre' });
      if (f.status !== 'recebida') return res.status(409).json({ error: 'A ficha não está fechada' });
      f.status = 'preenchida'; f.recebidaEm = null;
      fichaRegistra(f, req, 'Reaberta pelo escritório');
    } else {
      return res.status(400).json({ error: 'Ação desconhecida' });
    }
    await writeDB(db);
    res.json(fichaPublica(f));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── POST /api/fichas-admissao/:id/colaborador — virou cadastro ─────────────
// O painel abre o formulário de Colaboradores já preenchido com a ficha
// (/?ficha=ID) e, ao salvar, avisa aqui qual cadastro nasceu dela. A ficha
// guarda o vínculo para ninguém cadastrar a mesma pessoa duas vezes.
app.post('/api/fichas-admissao/:id/colaborador', requireAdmin, async (req, res) => {
  try {
    const r = await fichaBuscar(req, res);
    if (!r) return;
    const { db, f } = r;
    const empId = parseInt(req.body?.empId);
    const emp = (db.employees || []).find(e => e.id === empId);
    if (!emp) return res.status(404).json({ error: 'Colaborador não encontrado' });
    f.empId = empId;
    fichaRegistra(f, req, `Cadastrada como colaborador: ${emp.name}`);
    await writeDB(db);
    res.json(fichaPublica(f));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── DELETE /api/fichas-admissao/:id — enviada por engano ────────────────────
// Ficha recebida não se apaga: virou registro de admissão.
app.delete('/api/fichas-admissao/:id', requireEscritorioOrAdmin, async (req, res) => {
  try {
    const r = await fichaBuscar(req, res);
    if (!r) return;
    const { db, f } = r;
    if (f.status === 'recebida') return res.status(409).json({ error: 'Ficha recebida não pode ser excluída — reabra se precisar alterar' });
    db.fichasAdmissao = fichaRoot(db).filter(x => x.id !== f.id);
    await writeDB(db);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// Porta abre imediatamente — MongoDB conecta em background para não bloquear o health check do Render
const _server = app.listen(PORT, () => {
  console.log(`\n✅  Gestão de Lojas → http://localhost:${PORT}\n`);
});
// Timeout global: qualquer request que demore mais de 55s recebe erro
// (Microvix tem 45s max, então 55s cobre o pior caso + overhead)
_server.timeout      = 55_000;
_server.keepAliveTimeout = 65_000;

initMongo()
  .then(() => {

    // ── Cron: fechamento de caixa — diário 08:00 Brasília, sincroniza d-1 ──
    if (process.env.MICROVIX_CHAVE && process.env.MICROVIX_LOJAS) {
      cron.schedule('0 8 * * *', async () => {
        // Computa ontem em horário de Brasília via offset fixo UTC-3
        const now  = new Date();
        const brt  = new Date(now.getTime() - 3 * 60 * 60 * 1000);
        const yesterday = new Date(brt);
        yesterday.setUTCDate(yesterday.getUTCDate() - 1);
        const syncYear  = yesterday.getUTCFullYear();
        const syncMonth = yesterday.getUTCMonth() + 1;
        const syncDay   = yesterday.getUTCDate();

        const lojas  = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
        const boards = Object.keys(lojas);
        const pad2   = n => String(n).padStart(2, '0');
        console.log(`[caixa-cron] Sync d-1 (${syncDay}/${pad2(syncMonth)}/${syncYear}) para ${boards.length} loja(s)`);
        for (const board of boards) {
          try {
            const r = await syncCaixaBoard(board, syncYear, syncMonth, syncDay);
            console.log(`[caixa-cron] ${board}: ${r.skipped || `dia ${syncDay} sincronizado`}`);
          } catch (e) {
            console.error(`[caixa-cron] ${board}: ${e.message}`);
          }
        }
        console.log('[caixa-cron] Concluído');
      }, { timezone: 'America/Sao_Paulo' });
      console.log('[caixa-cron] Agendado para 08:00 America/Sao_Paulo');
    }

    // Remove contasPagar do documento store (migrado para coleção cpFaturas)
    if (mongoDb) {
      mongoDb.collection('store').updateOne(
        { _id: 'main', contasPagar: { $exists: true } },
        { $unset: { contasPagar: '' } }
      ).then(r => { if (r.modifiedCount) console.log('[migrate] contasPagar removido do store'); }).catch(() => {});
    }

    // Restaura lastSync do banco para o botão mostrar verde imediatamente após deploy
    readDB().then(db => { if (db.microvixLastSync) setLastSync(db.microvixLastSync); }).catch(() => {});

    // Warm-up do catálogo a partir do MongoDB (evita build pesado durante o primeiro auto-sync)
    if (mongoDb && process.env.MICROVIX_LOJAS) {
      _loadCatalogMongo().then(loaded => {
        if (loaded && Object.keys(loaded.map).length > 0) {
          _catalogCache   = loaded.map;
          _catalogCacheAt = loaded.updatedAt ? new Date(loaded.updatedAt).getTime() : Date.now();
          console.log(`[Catalog] Warm-up do MongoDB: ${Object.keys(_catalogCache).length} entradas`);
        } else {
          console.log('[Catalog] MongoDB vazio — catálogo será construído na primeira requisição');
        }
      }).catch(e => console.warn('[Catalog] Warm-up falhou:', e.message));
    }

    // Pré-aquece cache de marcas em background (startup + cron diário)
    async function _prewarmMarcasCache() {
      if (!process.env.MICROVIX_CHAVE || !process.env.MICROVIX_LOJAS) return;
      const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
      const SURFERS = ['delrey', 'minas', 'contagem', 'estacao'];
      const targetBoards = SURFERS.filter(b => lojas[b]);
      if (!targetBoards.length) return;
      const today = new Date().toISOString().slice(0, 10);
      // Mês atual: 1º dia até hoje
      const mesIni = today.slice(0, 8) + '01';
      // Últimos 90 dias
      const d90 = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const ini90 = d90.toISOString().slice(0, 10);

      // Verifica se já está em cache antes de disparar
      const cKeyHoje = _marcasCacheKey(targetBoards, today, today);
      const cKeyMes  = _marcasCacheKey(targetBoards, mesIni, today);
      const cKey90   = _marcasCacheKey(targetBoards, ini90, today);
      const { fetchMovimento, parseBrNum } = require('./services/microvix');
      const catalog = await _getCatalog(lojas).catch(() => ({}));

      async function _buildMarcasPayload(dtIni, dtFin) {
        const boardResults = await Promise.all(
          targetBoards.map(async b => {
            const cnpj  = (lojas[b] || '').replace(/\D/g, '');
            if (!cnpj) return [];
            const chave = process.env[`MICROVIX_CHAVE_${b.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
            try { return await fetchMovimento(cnpj, dtIni, dtFin, chave); }
            catch (e) { console.warn(`[prewarm/${b}] ${e.message}`); return []; }
          })
        );
        const byMarca = {};
        for (const rows of boardResults) {
          for (const row of rows) {
            if (row.cancelado === 'S' || row.cancelado === '1') continue;
            if (row.excluido  === 'S') continue;
            if (row.soma_relatorio === 'N') continue;
            const op = (row.operacao || '').toUpperCase();
            if (op !== 'S' && op !== 'DS') continue;
            // Mesmos cortes de /api/marcas — sem eles o cache pré-aquecido divergia da tela
            const serie = String(row.serie || row.serie_documento || row.num_serie || '').trim();
            if (serie === '999') continue;
            if (serie === '4' && op !== 'DS') continue;
            if (serie === 'J') continue;
            const sign = op === 'DS' ? -1 : 1;
            const cod  = String(row.cod_produto || '').replace(/\.0+$/, '').trim();
            const barra = String(row.cod_barra || '').replace(/\.0+$/, '').trim();
            if (!cod) continue;
            const prodInfo = catalog[cod] || catalog[barra] || {};
            const marca = ((prodInfo.marca || row.desc_marca || row.marca || '').trim()) || '(sem marca)';
            const setor = ((prodInfo.setor || row.desc_setor || row.setor || '').trim()) || '(sem setor)';
            const nome  = (prodInfo.nomeBase || row.nome_produto || row.nome || row.descricao || cod).trim();
            const qtd   = sign * parseBrNum(row.quantidade  || '0');
            const valor = sign * parseBrNum(row.valor_total || '0');
            const mKey  = marca.toUpperCase();
            if (!byMarca[mKey]) byMarca[mKey] = { marca, qtd: 0, valor: 0, setores: {} };
            byMarca[mKey].qtd   += qtd;
            byMarca[mKey].valor += valor;
            const sKey = setor.toUpperCase();
            if (!byMarca[mKey].setores[sKey]) byMarca[mKey].setores[sKey] = { setor, qtd: 0, valor: 0, produtos: {} };
            byMarca[mKey].setores[sKey].qtd   += qtd;
            byMarca[mKey].setores[sKey].valor += valor;
            const rKey = (prodInfo.referencia || cod).toUpperCase();
            const cor  = prodInfo.desc_cor || '';
            const produtos = byMarca[mKey].setores[sKey].produtos;
            if (!produtos[rKey]) produtos[rKey] = { ref: prodInfo.referencia || cod, nome: prodInfo.nomeBase || nome, qtd: 0, valor: 0, cores: {} };
            produtos[rKey].qtd   += qtd;
            produtos[rKey].valor += valor;
            const cKey2 = cor.toUpperCase() || '__SEM_COR__';
            if (!produtos[rKey].cores[cKey2]) produtos[rKey].cores[cKey2] = { cor: cor || '—', qtd: 0, valor: 0 };
            produtos[rKey].cores[cKey2].qtd   += qtd;
            produtos[rKey].cores[cKey2].valor += valor;
          }
        }
        const result = Object.values(byMarca)
          .map(m => ({
            marca: m.marca, qtd: m.qtd, valor: parseFloat(m.valor.toFixed(2)),
            setores: Object.values(m.setores).map(s => ({
              setor: s.setor, qtd: s.qtd, valor: parseFloat(s.valor.toFixed(2)),
              produtos: Object.values(s.produtos).sort((a, b) => b.valor - a.valor).map(p => ({
                ref: p.ref, nome: p.nome, qtd: p.qtd, valor: parseFloat(p.valor.toFixed(2)),
                cores: Object.values(p.cores).sort((a, b) => b.valor - a.valor).map(c => ({ ...c, valor: parseFloat(c.valor.toFixed(2)) })),
              })),
            })).sort((a, b) => b.valor - a.valor),
          })).sort((a, b) => b.valor - a.valor);
        return { dtIni, dtFin, boards: targetBoards, total: result.length, marcas: result };
      }

      // Hoje
      if (!_marcasCache[cKeyHoje] || Date.now() - _marcasCache[cKeyHoje].at > 5 * 60 * 1000) {
        console.log('[prewarm] Pré-aquecendo cache de marcas — hoje');
        _buildMarcasPayload(today, today).then(p => {
          _marcasCache[cKeyHoje] = { data: p, at: Date.now() };
          console.log(`[prewarm] Cache de hoje pronto (${p.total} marcas)`);
        }).catch(e => console.warn('[prewarm/hoje]', e.message));
      }
      // Mês atual (lançado 5s depois para não disputar a API ao mesmo tempo)
      setTimeout(() => {
        if (!_marcasCache[cKeyMes] || Date.now() - _marcasCache[cKeyMes].at > 30 * 60 * 1000) {
          console.log('[prewarm] Pré-aquecendo cache de marcas — mês atual');
          _buildMarcasPayload(mesIni, today).then(p => {
            _marcasCache[cKeyMes] = { data: p, at: Date.now() };
            console.log(`[prewarm] Cache do mês pronto (${p.total} marcas)`);
          }).catch(e => console.warn('[prewarm/mes]', e.message));
        }
      }, 5000);
      // Últimos 90 dias (lançado 10s depois)
      setTimeout(() => {
        if (!_marcasCache[cKey90] || Date.now() - _marcasCache[cKey90].at > 60 * 60 * 1000) {
          console.log('[prewarm] Pré-aquecendo cache de marcas — últimos 90 dias');
          _buildMarcasPayload(ini90, today).then(p => {
            _marcasCache[cKey90] = { data: p, at: Date.now() };
            console.log(`[prewarm] Cache 90 dias pronto (${p.total} marcas)`);
          }).catch(e => console.warn('[prewarm/90d]', e.message));
        }
      }, 10_000);
    }

    // ── Cron: estoque da empresa 6 (SITE) tem que estar zerado ───────────
    // 1 requisição por checagem; 09:30 (depois do catálogo) e 17:30.
    if (process.env.MICROVIX_CHAVE && process.env.MICROVIX_LOJAS) {
      cron.schedule('30 9,17 * * *', () => {
        checarEstoqueSite()
          .then(r => console.log('[estoque-site]', JSON.stringify(r)))
          .catch(e => console.warn('[estoque-site]', e.message));
      }, { timezone: 'America/Sao_Paulo' });
    }

    // ── Cron: foto da Margem por Loja — diário 08:00 Brasília, até ontem ────
    if (process.env.MICROVIX_CHAVE && process.env.MICROVIX_LOJAS) {
      cron.schedule('0 8 * * *', () => { gerarMargemSnapshot(); }, { timezone: 'America/Sao_Paulo' });
      // Reinício depois das 08:00 (deploy) sem a foto de hoje: gera uma vez,
      // com folga para o catálogo e o prewarm assentarem primeiro.
      setTimeout(async () => {
        const horaBRT = new Date(Date.now() - 3 * 60 * 60 * 1000).getUTCHours();
        const foto = (await readDB().catch(() => ({}))).margemSnapshot;
        if (horaBRT >= 8 && foto?.dtFin !== _ontemBRT()) gerarMargemSnapshot();
      }, 90_000);
    }

    // Dispara prewarm 10s após startup (catálogo precisa estar carregado primeiro)
    if (process.env.MICROVIX_CHAVE && process.env.MICROVIX_LOJAS) {
      setTimeout(() => _prewarmMarcasCache().catch(e => console.warn('[prewarm]', e.message)), 10_000);
      // Cron: re-aquece às 08:15 todo dia (após cron de fechamento às 08:00)
      cron.schedule('15 8 * * *', () => {
        console.log('[prewarm] Cron 08:15 — re-aquecendo cache de marcas');
        _prewarmMarcasCache().catch(e => console.warn('[prewarm cron]', e.message));
      }, { timezone: 'America/Sao_Paulo' });
      // Cron: rebuild do catálogo de produtos às 09:00 (TTL=24h, só uma vez por dia)
      cron.schedule('0 9 * * *', () => {
        console.log('[Catalog] Cron 09:00 — forçando rebuild do catálogo');
        const lojas = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
        _catalogCache = null; _catalogCacheAt = 0; // invalida cache
        _getCatalog(lojas).catch(e => console.warn('[Catalog cron]', e.message));
      }, { timezone: 'America/Sao_Paulo' });
    }

    // Auto-sync Microvix if credentials are set
    if (process.env.MICROVIX_CHAVE && process.env.MICROVIX_LOJAS) {
      console.log(`[Microvix] Auto-sync: dia corrente a cada ${MX_INTERVAL_MS / 60000} min, d-1 a cada ${MX_INTERVAL_D1_MS / 60000} min`);

      const doSync    = () => runSync(readDB, writeDB).catch(e => console.error('[Microvix]', e.message));
      const doHoje    = () => runSyncHoje(readDB, writeDB).catch(e => console.error('[Microvix/hoje]', e.message));
      const do30d     = () => runSync30Dias(readDB, writeDB).catch(e => console.error('[Microvix/30d]', e.message));

      setTimeout(do30d, MX_INTERVAL_30D_MS);
      console.log('[Microvix/30d] Conferência 30 dias agendada — 1× por dia');

      // Consumo do dia gravado a cada 2 min (e no shutdown) — sem isso o
      // contador zeraria a cada restart e nunca fecharia o total do dia
      setInterval(() => _flushUsoMicrovix().catch(e => console.warn('[Microvix/uso]', e.message)), 120_000);
      for (const sinal of ['SIGTERM', 'SIGINT']) {
        process.on(sinal, () => {
          _flushUsoMicrovix()
            .catch(e => console.warn('[Microvix/uso] flush final:', e.message))
            .finally(() => process.exit(0));
        });
      }

      setInterval(doSync, MX_INTERVAL_D1_MS);
      // doHoje defasado por metade do intervalo para nunca colidir com doSync
      setTimeout(() => setInterval(doHoje, MX_INTERVAL_MS), Math.floor(MX_INTERVAL_MS / 2));
      setInterval(do30d,  MX_INTERVAL_30D_MS);       // 30d: 1× por dia
    } else {
      console.log('[Microvix] Credenciais não configuradas — sync desativado');
    }

    if (mongoDb) {

      // Feed do app CRM: vendas com cliente vão de carona no sync do Microvix;
      // o cadastro de clientes é lido por timestamp, de 2 em 2 horas no horário de loja.
      crmFeed.ensureIndexes(mongoDb).catch(e => console.error('[CRM feed] índices:', e.message));
      setSalesSink((board, dtIni, dtFin, rows, vendMap, employees) =>
        crmFeed.salvarVendas(mongoDb, board, dtIni, dtFin, rows, vendMap, employees));
      if (process.env.MICROVIX_CHAVE && process.env.MICROVIX_LOJAS) {
        cron.schedule('15 7-23/2 * * *', () => {
          crmFeed.syncClientes(mongoDb).catch(e => console.error('[CRM feed] clientes:', e.message));
        }, { timezone: 'America/Sao_Paulo' });
      }
      cron.schedule('40 4 * * *', () => {
        crmFeed.podarFeed(mongoDb).catch(e => console.error('[CRM feed] poda:', e.message));
      }, { timezone: 'America/Sao_Paulo' });
    }

    // ── Cron: contas a pagar — LinxFaturas diário 07:00 Brasília ─────────
    if (process.env.MICROVIX_CHAVE && process.env.MICROVIX_LOJAS) {
      cron.schedule('0 7 * * *', async () => {
        const today  = new Date().toISOString().slice(0, 10);
        const dtIni  = '2020-01-01';
        const lojas  = JSON.parse(process.env.MICROVIX_LOJAS || '{}');
        const boards = Object.entries(lojas);
        const dtFin  = `${+today.slice(0, 4) + 1}-12-31`; // emissão futura: programação do ano seguinte
        console.log(`[ContasPagar] Sync diário ${dtIni} → ${dtFin} (${boards.length} loja(s))`);
        let total = 0;
        const errors = [];
        for (const [board, cnpj] of boards) {
          const chave = process.env[`MICROVIX_CHAVE_${board.toUpperCase()}`] || process.env.MICROVIX_CHAVE;
          try {
            const { rows, erro, futuras } = await syncFaturasLoja(board, cnpj, chave, today);
            total += rows.length;
            if (erro) errors.push({ board, error: erro });
            console.log(`[ContasPagar] ${board}: ${rows.length} faturas (${futuras ?? '?'} com emissão futura)${erro ? ' — ' + erro : ''}`);
          } catch (e) {
            errors.push({ board, error: e.message });
            console.error(`[ContasPagar] ${board}:`, e.message);
          }
        }
        await writeContasPagarMeta({ syncedAt: new Date().toISOString(), dtIni, dtFin, errors });
        console.log(`[ContasPagar] Sync OK — ${total} faturas a pagar`);
      }, { timezone: 'America/Sao_Paulo' });
      console.log('[ContasPagar] Cron agendado para 07:00 America/Sao_Paulo');
    }

    // ── Cron: pendência de adiantamento — todo dia 17 às 08:00 Brasília ──
    {
      const ADI_STORES = ['delrey', 'estacao', 'contagem', 'minas', 'tommy'];
      const ADI_TAG    = 'adiantamento-mensal';
      const ADI_TEXT   = 'Adiantamento de funcionários';

      async function ensureAdiantamentoReminders() {
        const brt   = new Date(Date.now() - 3 * 60 * 60 * 1000);
        const year  = brt.getUTCFullYear();
        const month = brt.getUTCMonth() + 1;
        const day   = brt.getUTCDate();
        if (day < 17) return;
        const db = await readDB();
        if (!db.meetingItems) db.meetingItems = [];
        let changed = false;
        for (const board of ADI_STORES) {
          const exists = db.meetingItems.some(x =>
            x.board === board && x.year === year && x.month === month && x.autoTag === ADI_TAG
          );
          if (!exists) {
            db.meetingItems.push({
              id:         nextId(db),
              text:       ADI_TEXT,
              board,
              year,
              month,
              visibility: 'loja',
              origin:     'auto',
              autoTag:    ADI_TAG,
              checked:    false,
              archived:   false,
              addedBy:    'Sistema',
              addedAt:    new Date().toISOString(),
            });
            changed = true;
          }
        }
        if (changed) await writeDB(db);
      }

      cron.schedule('0 8 17 * *', () => {
        ensureAdiantamentoReminders().catch(e => console.error('[adi-cron]', e.message));
      }, { timezone: 'America/Sao_Paulo' });
      console.log('[adi-cron] Agendado para dia 17 de cada mês às 08:00 America/Sao_Paulo');

      // Garante criação ao iniciar (para meses onde o server reiniciou após o dia 17)
      ensureAdiantamentoReminders().catch(e => console.error('[adi-startup]', e.message));
    }
  })
  .catch(err => {
    console.error('Falha ao conectar MongoDB:', err.message);
    // Não encerra o processo — servidor já está ouvindo na porta
  });
