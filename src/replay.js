'use strict';
// V7: проверка старого журнала по правилам V7. Берёт CSV-экспорт журнала (или записи журнала)
// и показывает, какие сигналы V7 не выдал бы и почему. Цены для пересчёта стопа в журнале нет,
// поэтому исход сделок с новым, более широким стопом здесь НЕ считается — только фильтры.

const A = require('./analysis');
const { RULES } = require('./planner');
const { recommendLeverage } = require('./money');
const MIN_EXCHANGES = Number(process.env.MIN_EXCHANGES || 2);

const num = x => {
  if (x === null || x === undefined || x === '') return NaN;
  const n = Number(String(x).replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
};

// CSV с кавычками; разделитель «,» или «;» (экспорт для Excel — с десятичной запятой).
function parseCsv(text) {
  const src = String(text || '').replace(/^\ufeff/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] || '';
  const sep = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (q) {
      if (ch === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some(c => c !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); if (row.some(c => c !== '')) rows.push(row); }
  if (!rows.length) return [];
  const head = rows[0].map(h => h.trim());
  return rows.slice(1).map(r => Object.fromEntries(head.map((h, i) => [h, r[i] === undefined ? '' : r[i]])));
}

// Запись журнала → строка в формате CSV (для проверки прямо из программы).
function rowFromEntry(e) {
  const f = e.features || {};
  return {
    id: e.id, lock_id: e.lockId || '', bot_leverage: e.leverage || '', created_at: e.createdAt, symbol: e.symbol, exchange: e.exchange, market: e.market, direction: e.direction, verdict: e.verdict,
    seen_count: e.seenCount, risk_pct: e.riskPct, imbalance_pct: f.imbalancePct, change_5m: f.change5m, change_20bars: f.change20bars,
    ext_atr: f.extAtr, run15_atr: f.runAtr, status: e.status, result_r: e.resultR, mae_r: e.maeR, mfe_r: e.mfeR, closed_at: e.closedAt,
    minutes_to_outcome: e.outcomeAt ? Math.round((Date.parse(e.outcomeAt) - Date.parse(e.filledAt || e.createdAt)) / 60000) : ''
  };
}

const REASON_RU = {
  book: 'стакан против сделки или перевес меньше 12%',
  chase: 'вход после движения (погоня)',
  confirm: 'сигнал мелькнул один раз и не подтвердился',
  counter: 'рывок против сделки больше 2 ATR (например, SHORT в разгар роста)',
  single: 'сигнал подтверждён меньше чем на 2 биржах',
  duplicate: 'по этой монете уже был открытый сигнал (дубль на другой бирже или повтор)',
  cooldown: 'пауза после стопа по этой монете'
};

// Приближение для старых журналов без ext_atr/run15_atr: рост за последние 20 свечей 5m (≈100 мин) ≥ 0.5%
// или за текущую свечу ≥ 0.25% в сторону сделки считаем «погоней».
const PROXY = { change20: 0.5, change5: 0.25 };

function replayJournal(rows, { cooldownLossMin = 30, proxy = PROXY, money = { amountUsd: 100, maxLeverage: 10 }, minExchanges = MIN_EXCHANGES } = {}) {
  const list = (rows || []).filter(r => r.created_at && (r.direction === 'LONG' || r.direction === 'SHORT'))
    .map(r => ({ ...r, t: Date.parse(r.created_at) })).sort((a, b) => a.t - b.t);
  const enters = list.filter(r => (r.verdict || 'ENTER') === 'ENTER');
  const kept = [], filtered = [];
  const reasonCount = Object.fromEntries(Object.keys(REASON_RU).map(k => [k, 0]));
  let usedProxy = false;
  const FINAL_ST = new Set(['win', 'loss', 'expired', 'not_filled', 'missed']);
  const endOf = r => {
    const closed = Date.parse(r.closed_at);
    if (Number.isFinite(closed)) return closed;
    const outcome = Date.parse(r.outcome_at);                            // журнал считает сигнал завершённым по первому исходу
    if (FINAL_ST.has(r.status) && Number.isFinite(outcome)) return outcome;
    return Infinity;                                                     // не завершён — считаем открытым до конца журнала
  };

  for (const r of enters) {
    const d = r.direction === 'LONG' ? 1 : -1;
    const coinKey = `${A.baseOf(r.symbol)}:${r.direction}`;
    const reasons = [];
    const imb = num(r.imbalance_pct);
    if (!(imb * d >= RULES.bookMin * 100)) reasons.push('book');
    const ext = num(r.ext_atr), run = num(r.run15_atr);
    if (Number.isFinite(ext) || Number.isFinite(run)) {
      if (ext > RULES.chaseExtAtr || run > RULES.chaseRunAtr) reasons.push('chase');
      // разворотная свеча в журнале не записана — для проверки считаем, что её не было
      if (-ext > RULES.counterExtAtr || -run > RULES.counterRunAtr) reasons.push('counter');
    } else {
      usedProxy = true;
      if (num(r.change_20bars) * d >= proxy.change20 || num(r.change_5m) * d >= proxy.change5) reasons.push('chase');
    }
    const agreeN = num(r.exchanges_agree);
    if (Number.isFinite(agreeN) && agreeN < minExchanges) reasons.push('single');
    const seen = num(r.seen_count);
    // в журнале V7 закреплённый сигнал (lock_id) уже прошёл подтверждение
    if (!r.lock_id && Number.isFinite(seen) && seen < 2) reasons.push('confirm');
    if (!reasons.length) {
      if (kept.some(k => k.coinKey === coinKey && endOf(k) > r.t)) reasons.push('duplicate');
      else if (kept.some(k => k.coinKey === coinKey && k.status === 'loss' && endOf(k) <= r.t && r.t - endOf(k) < cooldownLossMin * 60e3)) reasons.push('cooldown');
    }
    const item = { ...r, coinKey, reasons };
    for (const x of reasons) reasonCount[x]++;
    (reasons.length ? filtered : kept).push(item);
  }

  const sumR = arr => Number(arr.reduce((s, r) => s + (Number.isFinite(num(r.result_r)) ? num(r.result_r) : 0), 0).toFixed(2));
  // плюс/минус в USDT и % от суммы сделки: движение цены = result_r × risk_pct, позиция = сумма × плечо
  const pnlOf = r => {
    const rr = num(r.result_r), rp = num(r.risk_pct);
    if (!Number.isFinite(rr) || !Number.isFinite(rp)) return null;
    const botLev = num(r.bot_leverage);                                 // V7.3: плечо, которое выбрал бот
    const lev = r.market !== 'swap' ? 1 : (botLev >= 1 ? Math.min(botLev, money.maxLeverage) : recommendLeverage(rp, r.market, money.maxLeverage));
    return (money.amountUsd * lev * rr * rp) / 100;
  };
  const sumUsd = arr => Number(arr.reduce((s, r) => s + (pnlOf(r) ?? 0), 0).toFixed(2));
  const byStatus = arr => arr.reduce((m, r) => { m[r.status || '—'] = (m[r.status || '—'] || 0) + 1; return m; }, {});
  const firstReason = Object.fromEntries(Object.keys(REASON_RU).map(k => [k, filtered.filter(f => f.reasons[0] === k).length]));

  // дубли «в одну минуту»: одна монета и направление на разных биржах
  const perMinute = new Map();
  for (const r of enters) {
    const k = `${A.baseOf(r.symbol)}:${r.direction}:${String(r.created_at).slice(0, 16)}`;
    perMinute.set(k, (perMinute.get(k) || 0) + 1);
  }
  const sameMinuteDup = [...perMinute.values()].filter(n => n > 1).reduce((s, n) => s + n, 0);

  // Что известно про оставшиеся сигналы при более широком стопе V7 (минимум — комиссионный).
  const keptDetail = kept.map(r => {
    const fee = A.feePctFor(r.market);
    const v7MinStop = (2 * fee) / RULES.maxFeeShare;                 // % от цены
    const v6Risk = num(r.risk_pct);
    const adverse = Math.abs(Math.min(0, num(r.mae_r))) * v6Risk;     // насколько цена уходила против входа, %
    let v7 = 'неизвестно';
    if (r.lock_id) v7 = 'журнал V7 — стоп тот же';
    else if (r.status === 'loss' && Number.isFinite(adverse)) v7 = adverse >= v7MinStop ? 'стоп и в V7' : 'стоп V7 не задет, дальше неизвестно';
    else if (r.status === 'win') v7 = Number.isFinite(adverse) && adverse >= v7MinStop ? 'стоп и в V7' : 'цель V7 дальше, исход неизвестен';
    return { id: r.id, created_at: r.created_at, symbol: r.symbol, exchange: r.exchange, market: r.market, direction: r.direction, v6Status: r.status, v6R: num(r.result_r), usd: pnlOf(r) === null ? null : Number(pnlOf(r).toFixed(2)), v7journal: Boolean(r.lock_id), v6RiskPct: v6Risk, v7MinStopPct: v7MinStop, adversePct: Number.isFinite(adverse) ? Number(adverse.toFixed(3)) : null, v7 };
  });

  return {
    total: list.length, enters: enters.length,
    v6: { byStatus: byStatus(enters), sumR: sumR(enters), sumUsd: sumUsd(enters), wins: enters.filter(r => r.status === 'win').length, losses: enters.filter(r => r.status === 'loss').length },
    filtered: filtered.length, kept: kept.length,
    filteredByStatus: byStatus(filtered), keptByStatus: byStatus(kept),
    avoidedR: sumR(filtered), keptR: sumR(kept),
    money, totalUsd: sumUsd(enters), avoidedUsd: sumUsd(filtered), keptUsd: sumUsd(kept),
    reasonCount, firstReason, sameMinuteDup, usedProxy, proxy,
    keptDetail,
    filteredDetail: filtered.map(r => ({ id: r.id, created_at: r.created_at, symbol: r.symbol, exchange: r.exchange, market: r.market, status: r.status, resultR: num(r.result_r), usd: pnlOf(r) === null ? null : Number(pnlOf(r).toFixed(2)), reasons: r.reasons }))
  };
}

const STATUS_RU = { win: 'цель', loss: 'стоп', open: 'в позиции', pending: 'ждёт входа', missed: 'ушла без входа', not_filled: 'не исполнен', expired: 'время вышло' };
const stRu = m => Object.entries(m).map(([k, v]) => `${STATUS_RU[k] || k} ${v}`).join(', ') || '—';

function formatReport(r) {
  const L = [];
  const amt = r.money.amountUsd;
  const usd = v => `${v > 0 ? '+' : ''}${v} USDT (${v > 0 ? '+' : ''}${Number(((v / amt) * 100).toFixed(1))}% от суммы)`;
  L.push(`Суммы — при сумме сделки ${amt} USDT; на фьючерсах с плечом, которое выбрал бот (для старых записей — по запасу до ликвидации), не выше ×${r.money.maxLeverage}.`);
  L.push(`Сигналов ENTER в журнале: ${r.enters}. Итог по журналу: ${stRu(r.v6.byStatus)}; ${usd(r.totalUsd)}.`);
  L.push(`Новые правила не выдали бы ${r.filtered} из ${r.enters} (${stRu(r.filteredByStatus)}). Результат этих сигналов: ${usd(r.avoidedUsd)}.`);
  L.push(`Осталось бы ${r.kept}: ${stRu(r.keptByStatus)}; по записанным исходам это ${usd(r.keptUsd)}.`);
  L.push('');
  L.push('Почему отсеяны (у сигнала может быть несколько причин):');
  for (const [k, n] of Object.entries(r.reasonCount)) if (n) L.push(`- ${REASON_RU[k]}: ${n}`);
  if (r.sameMinuteDup) L.push(`Одна монета в одну минуту на разных биржах: ${r.sameMinuteDup} сигналов.`);
  if (r.usedProxy) L.push(`Важно: в журнале нет данных о «погоне» в ATR (они появились в V7), поэтому для неё взято приближение: рост ≥ ${r.proxy.change20}% за 20 свечей 5m или ≥ ${r.proxy.change5}% за текущую свечу в сторону сделки.`);
  if (r.reasonCount.counter) L.push('Разворотная свеча в журнале не записана, поэтому рывок против сделки здесь отсеивается целиком; в программе такой вход разрешён после закрытия 5m-свечи в сторону сделки.');
  L.push('');
  L.push('Оставшиеся сигналы:');
  for (const k of r.keptDetail) {
    const res = k.usd !== null ? ` ${usd(k.usd)}` : '';
    L.push(`- ${k.created_at.slice(0, 16).replace('T', ' ')} ${k.direction} ${k.symbol} ${k.exchange}/${k.market}: «${STATUS_RU[k.v6Status] || k.v6Status}»${res}${k.v7journal ? '' : `; стоп V6 ${k.v6RiskPct}% → V7 не меньше ${k.v7MinStopPct.toFixed(2)}%, ${k.v7}`}.`);
  }
  if (r.keptDetail.some(k => !k.v7journal)) {
    L.push('');
    L.push('Для журнала V6 исход с новым стопом посчитать нельзя: журнал перестаёт следить за сделкой на старом стопе. Это покажет только проверка на бумаге.');
  }
  return L.join('\n');
}

module.exports = { parseCsv, rowFromEntry, replayJournal, formatReport, REASON_RU, PROXY };
