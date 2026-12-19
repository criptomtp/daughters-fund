import { describe, it, expect } from "vitest";
import { projectFund, recentPace, forecastHorizons, currentBondYield } from "../src/portfolio/forecast.js";
import { buildSeries, seriesMetrics, toUSD } from "../src/portfolio/history.js";

describe("projectFund", () => {
  it("без дохідності — просто сума внесків", () => {
    const pts = projectFund({ bonds: 1000, monthly: 100, years: 2 });
    expect(pts).toHaveLength(2);
    expect(pts[1].value).toBeCloseTo(1000 + 2400, 6);
    expect(pts[1].contributed).toBe(2400);
  });

  it("складний відсоток: 10% річних на 1000 без внесків = 1100 за рік", () => {
    const [y1] = projectFund({ bonds: 1000, bondRatePct: 10, years: 1 });
    expect(y1.value).toBeCloseTo(1100, 6);
  });

  it("крипта і облігації ростуть кожна під свою ставку", () => {
    const [y1] = projectFund({ bonds: 1000, crypto: 1000, bondRatePct: 10, cryptoRatePct: -50, years: 1 });
    expect(y1.bonds).toBeCloseTo(1100, 6);
    expect(y1.crypto).toBeCloseTo(500, 6);
  });

  it("інфляція переводить у сьогоднішні гроші", () => {
    const [y1] = projectFund({ bonds: 1100, inflationPct: 10, years: 1 });
    expect(y1.real).toBeCloseTo(1000, 6);
  });

  it("дробовий горизонт дає точку на останній місяць", () => {
    const pts = projectFund({ monthly: 100, years: 1.5 });
    expect(pts[pts.length - 1].year).toBe(1.5);
    expect(pts[pts.length - 1].value).toBeCloseTo(1800, 6);
  });
});

describe("recentPace", () => {
  it("середній внесок і частка крипти за пів року", () => {
    const tx = [
      { date: "2026-10-01", kind: "deposit", amount: 6000 },
      { date: "2026-11-01", kind: "deposit", amount: 6000 },
      { date: "2026-11-02", kind: "withdrawal", amount: -600 },
      { date: "2026-11-03", kind: "crypto_buy", amount: -2500 },
      { date: "2026-11-04", kind: "lot_purchase", amount: -7500 },
      { date: "2025-01-01", kind: "deposit", amount: 999999 },
    ];
    const p = recentPace({ transactions: tx, asOf: "2026-12-19" });
    expect(p.monthly).toBeCloseTo(11400 / 6, 6);
    expect(p.cryptoShare).toBeCloseTo(0.25, 6);
  });
});

describe("forecastHorizons", () => {
  it("додає повноліття дітей, сортує за часом", () => {
    const rows = forecastHorizons({
      persons: [{ name: "Ніколь", type: "child", birthDate: "2020-09-22T00:00:00.000Z" }, { name: "Я", type: "parent" }],
      asOf: "2026-12-19",
    });
    const kid = rows.find(r => r.person);
    expect(kid.years).toBeGreaterThan(11.5);
    expect(kid.years).toBeLessThan(12);
    expect(rows.map(r => r.years)).toEqual([...rows.map(r => r.years)].sort((a, b) => a - b));
  });
});

describe("currentBondYield", () => {
  it("корпоративні — після 23% податку, ОВДП — без", () => {
    const bonds = new Map([
      ["OV", { isin: "OV", type: "ovdp", faceValue: 1000, couponRate: 16, maturityDate: "2030-01-01" }],
      ["CO", { isin: "CO", type: "corporate", faceValue: 1000, couponRate: 20, maturityDate: "2030-01-01" }],
    ]);
    const lot = (isin) => ({ isin, quantity: 1, purchasePrice: 1000, accruedInterestPerPiece: 0, purchaseDate: "2026-01-01" });
    expect(currentBondYield({ lots: [lot("OV")], bondsByIsin: bonds, asOf: "2026-12-19" })).toBeCloseTo(16, 6);
    expect(currentBondYield({ lots: [lot("CO")], bondsByIsin: bonds, asOf: "2026-12-19" })).toBeCloseTo(15.4, 6);
  });
});

describe("аналітика: виправлення −99%", () => {
  const acc = [{ id: "ex", kind: "exchange", holdingsByPocket: { k: { BTC: 0.002 } } }];
  const btc = { "2026-01-01": 50000, "2026-03-01": 50000, "2026-06-01": 50000 };
  const fx = { "2026-01-01": 40, "2026-06-01": 40 };

  it("купівля USDT не вважається купівлею біткоїна", () => {
    const tx = [
      { date: "2026-01-01", accountId: "ex", pocketId: "k", kind: "deposit", amount: 4000 },
      { date: "2026-01-01", accountId: "ex", pocketId: "k", kind: "crypto_buy", amount: -4000, coinTicker: "BTC", coinAmount: 0.002 },
      { date: "2026-03-01", accountId: "ex", pocketId: "k", kind: "deposit", amount: 4000 },
      { date: "2026-03-01", accountId: "ex", pocketId: "k", kind: "crypto_buy", amount: -4000, coinTicker: "USDT", coinAmount: 100 },
    ];
    const accs = [{ id: "ex", kind: "exchange", holdingsByPocket: { k: { BTC: 0.002, USDT: 100 } } }];
    const pts = buildSeries({ transactions: tx, accounts: accs, btc, fx, from: "2025-12-31", to: "2026-06-01" });
    const last = pts[pts.length - 1];
    expect(last.crypto).toBeCloseTo(0.002 * 50000 * 40 + 100 * 40, 6);
    expect(seriesMetrics(pts).twr).toBeCloseTo(0, 6);
  });

  it("обмін USDT → BTC переносить вартість, а не губить її", () => {
    const tx = [
      { date: "2026-01-01", accountId: "ex", pocketId: "k", kind: "deposit", amount: 4000 },
      { date: "2026-01-01", accountId: "ex", pocketId: "k", kind: "crypto_buy", amount: -4000, coinTicker: "USDT", coinAmount: 100 },
      { date: "2026-03-01", accountId: "ex", pocketId: "k", kind: "crypto_swap", amount: 0, fromTicker: "USDT", fromAmount: 100, coinTicker: "BTC", coinAmount: 0.002 },
    ];
    const pts = buildSeries({ transactions: tx, accounts: acc, btc, fx, from: "2025-12-31", to: "2026-06-01" });
    const m = seriesMetrics(pts);
    expect(m.twr).toBeCloseTo(0, 6);
    expect(m.maxDrawdown).toBeCloseTo(0, 6);
  });

  it("зняття — не збиток", () => {
    const tx = [
      { date: "2026-01-01", accountId: "a", pocketId: "k", kind: "deposit", amount: 10000 },
      { date: "2026-03-01", accountId: "a", pocketId: "k", kind: "withdrawal", amount: -4000 },
    ];
    const m = seriesMetrics(buildSeries({ transactions: tx, accounts: [], btc, fx, from: "2025-12-31", to: "2026-06-01" }));
    expect(m.twr).toBeCloseTo(0, 6);
    expect(m.gain).toBeCloseTo(0, 6);
  });

  it("період коротший за рік не розтягується в річний вимір", () => {
    const pts = [
      { day: "2026-01-01", total: 100, contributed: 100 },
      { day: "2026-02-01", total: 88, contributed: 100 },
    ];
    const m = seriesMetrics(pts);
    expect(m.twr).toBeCloseTo(-0.12, 6);
    expect(m.annualized).toBeNull();
  });

  it("у доларах внески за курсом дня внеску, а не сьогоднішнім", () => {
    const pts = [
      { day: "2026-01-01", bonds: 0, cash: 0, crypto: 0, total: 0, contributed: 0 },
      { day: "2026-01-02", bonds: 0, cash: 4000, crypto: 0, total: 4000, contributed: 4000, contributedBonds: 0 },
      { day: "2026-06-01", bonds: 0, cash: 4000, crypto: 0, total: 4000, contributed: 4000, contributedBonds: 0 },
    ];
    const usd = toUSD(pts, { "2026-01-01": 40, "2026-06-01": 50 });
    expect(usd[2].contributed).toBeCloseTo(usd[1].contributed, 9);
    expect(usd[2].contributedBonds).toBe(0);
  });
});
