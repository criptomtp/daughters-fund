import { lotInvested, lotYTM } from "./calculations.js";
import { getTaxRule } from "./taxRules.js";

// Прогноз фонду на роки вперед.
//
// Облігації й крипта ростуть окремо, кожна під свою ставку: змішувати їх
// в одну «середню» не можна — крипта не має очікуваної дохідності, а
// облігації мають, і саме тому сценарій для крипти людина ставить сама.
// Готівку вважаємо реінвестованою в облігації: вона там і опиняється.

const DAY = 86400000;
const MONTH = 30.44 * DAY;

/**
 * Помісячна симуляція. Внесок — наприкінці місяця, ділиться між
 * облігаціями й криптою у частці cryptoShare.
 *
 * @returns {Array<{ year, value, bonds, crypto, contributed, real }>}
 *   точка на кінець кожного року (і на останній місяць); contributed — внесено від сьогодні,
 *   real — вартість у сьогоднішніх гривнях (з поправкою на інфляцію).
 */
export function projectFund({
  bonds = 0, crypto = 0, monthly = 0, cryptoShare = 0,
  bondRatePct = 0, cryptoRatePct = 0, inflationPct = 0, years = 20,
}) {
  const mb = Math.pow(1 + bondRatePct / 100, 1 / 12) - 1;
  const mc = Math.pow(1 + cryptoRatePct / 100, 1 / 12) - 1;
  const share = Math.min(1, Math.max(0, cryptoShare));
  let b = Math.max(0, bonds), c = Math.max(0, crypto), contributed = 0;
  const out = [];
  const total = Math.round(years * 12);
  for (let m = 1; m <= total; m++) {
    b = b * (1 + mb) + monthly * (1 - share);
    c = c * (1 + mc) + monthly * share;
    contributed += monthly;
    if (m % 12 === 0 || m === total) {
      const year = m / 12;
      const value = b + c;
      out.push({
        year, value, bonds: b, crypto: c, contributed,
        real: value / Math.pow(1 + inflationPct / 100, year),
      });
    }
  }
  return out;
}

/**
 * Фактичний темп за останні `months` місяців: скільки в середньому
 * вносилось на місяць і яка частка з купівель пішла в крипту.
 */
export function recentPace({ transactions = [], asOf, months = 6 }) {
  const cutoff = new Date(Date.parse(asOf) - months * MONTH).toISOString().slice(0, 10);
  let flows = 0, intoCrypto = 0, intoBonds = 0;
  for (const t of transactions) {
    const d = String(t.date).slice(0, 10);
    if (d < cutoff || d > asOf) continue;
    const amt = Number(t.amount) || 0;
    if (t.kind === "deposit" || t.kind === "withdrawal") flows += amt;
    else if (t.kind === "crypto_buy") intoCrypto += Math.abs(amt);
    else if (t.kind === "lot_purchase") intoBonds += Math.abs(amt);
  }
  const spent = intoCrypto + intoBonds;
  return {
    monthly: Math.max(0, flows / months),
    cryptoShare: spent > 0 ? intoCrypto / spent : 0,
  };
}

/**
 * Середня дохідність облігацій, які зараз у портфелі, після податку,
 * зважена на вкладені гроші. Це не обіцянка на 20 років — ставки
 * зміняться, коли папери погасяться, — а чесна відправна точка.
 */
export function currentBondYield({ lots = [], bondsByIsin = new Map(), asOf }) {
  let w = 0, sum = 0;
  for (const lot of lots) {
    if (lot.closedAt) continue;
    const bond = bondsByIsin.get(lot.isin);
    if (!bond || String(bond.maturityDate).slice(0, 10) <= asOf) continue;
    const y = lotYTM(bond, lot);
    if (y == null || !isFinite(y)) continue;
    const r = getTaxRule(bond.type, "coupon");
    const net = y * (1 - r.pdfo - r.militaryTax);
    const inv = lotInvested(lot);
    if (!(inv > 0)) continue;
    w += inv; sum += net * inv;
  }
  return w > 0 ? sum / w : null;
}

/**
 * Роки, на які варто подивитись: рівні 5/10/15/20 і повноліття
 * кожної дитини з кишені (якщо воно ще попереду).
 */
export function forecastHorizons({ persons = [], asOf, maxYears = 25 }) {
  const rows = [5, 10, 15, 20].map(y => ({ years: y, label: `через ${y} років` }));
  const now = Date.parse(asOf);
  for (const p of persons) {
    if (!p.birthDate || p.type !== "child") continue;
    const b = new Date(p.birthDate);
    const at18 = Date.UTC(b.getUTCFullYear() + 18, b.getUTCMonth(), b.getUTCDate());
    const years = Math.round((at18 - now) / MONTH) / 12;
    if (years < 1 || years > maxYears) continue;
    const when = new Date(at18).toLocaleDateString("uk-UA", { month: "long", year: "numeric", timeZone: "UTC" });
    rows.push({ years, label: `${p.name} — 18 років`, when, person: true });
  }
  return rows.sort((a, b) => a.years - b.years || (a.person ? 1 : -1));
}
