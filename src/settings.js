'use strict';
// V7: настройки, которые меняются в панели и переживают перезапуск (data/settings.json).
// amountUsd — сумма сделки (твои USDT в сделке, маржа). maxLeverage — максимальное плечо для фьючерсов.
// Журнал, проверка и карточки показывают плюс/минус в USDT и % от этой суммы.
const fs = require('fs');
const path = require('path');

const envNum = (k, def) => (Number(process.env[k]) > 0 ? Number(process.env[k]) : def);
// maxRiskPct — сколько % суммы сделки бот может потерять на стопе в самой сильной сделке (V7.3, выбор плеча)
const DEFAULTS = { amountUsd: envNum('TRADE_AMOUNT_USD', 100), maxLeverage: envNum('MAX_LEVERAGE', 10), maxRiskPct: envNum('MAX_RISK_PCT', 5) };
const LIMITS = { amountUsd: [1, 1e7], maxLeverage: [1, 125], maxRiskPct: [0.5, 20] };
const ERR = { amountUsd: 'Сумма сделки должна быть от 1 USDT.', maxLeverage: 'Плечо должно быть от 1 до 125.', maxRiskPct: 'Макс. риск должен быть от 0.5 до 20% суммы.' };

class Settings {
  constructor({ file } = {}) {
    this.file = file || process.env.SETTINGS_FILE || path.join(__dirname, '..', 'data', 'settings.json');
    this.values = { ...DEFAULTS };
    try {
      if (fs.existsSync(this.file)) {
        const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        for (const k of Object.keys(DEFAULTS)) if (Number(raw[k]) >= LIMITS[k][0] && Number(raw[k]) <= LIMITS[k][1]) this.values[k] = Number(raw[k]);
      }
    } catch (_) { /* повреждённый файл — остаются значения по умолчанию */ }
  }

  get amountUsd() { return this.values.amountUsd; }
  get maxLeverage() { return this.values.maxLeverage; }
  get maxRiskPct() { return this.values.maxRiskPct; }
  money() { return { amountUsd: this.values.amountUsd, maxLeverage: this.values.maxLeverage, maxRiskPct: this.values.maxRiskPct }; }

  update(input = {}) {
    const next = { ...this.values };
    for (const k of Object.keys(DEFAULTS)) {
      if (input[k] === undefined) continue;
      const v = Number(input[k]);
      if (!(v >= LIMITS[k][0] && v <= LIMITS[k][1])) throw new Error(ERR[k]);
      next[k] = k === 'maxLeverage' ? Math.floor(v) : Number(v.toFixed(2));
    }
    this.values = next;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.values, null, 2));
    fs.renameSync(tmp, this.file);
    return { ...this.values };
  }

  toJSON() { return { ...this.values, defaults: { ...DEFAULTS } }; }
}

module.exports = { Settings, DEFAULTS };
