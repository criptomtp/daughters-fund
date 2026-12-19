import { lotCurrentValue } from "./calculations.js";

// Відновлення історії портфеля.
//
// Знімки вартості застосунок робить лише коли його відкривають, а відкривають
// його раз на місяць — тому будувати криву зі знімків марно. Натомість історію
// рахуємо заново на будь-яку дату:
//
//   облігації — детерміновані: амортизована вартість + НКД на дату
//   готівка   — сума транзакцій до дати
//   крипта    — монети на дату × ціна BTC × курс долара на ту саму дату
//
// Ціни біткоїна беремо в CoinGecko (щоденні, рік назад), курс — у НБУ
// (щомісячні опорні точки з лінійною інтерполяцією між ними: гривня рухається
// плавно, тому щоденна точність тут нічого не додає, а 250 запитів — додають).

const DAY = 86400000;

// Операції, якими гроші заходять у фонд (кишеню) або виходять з нього.
// Сума вже зі знаком: зняття і переказ назовні — від'ємні.
const FLOW_KINDS = new Set(["deposit", "withdrawal", "pocket_in", "pocket_out"]);
const CACHE_KEY = "df_price_history";
const CACHE_TTL = 12 * 60 * 60 * 1000;

const iso = (t) => new Date(t).toISOString().slice(0, 10);
const ts = (d) => Date.parse(String(d).slice(0, 10) + "T00:00:00Z");

function readCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const { at, btc, fx } = JSON.parse(raw);
    if (!at || Date.now() - at > CACHE_TTL) return null;
    return { btc, fx };
  } catch { return null; }
}

/**
 * Тягне історію цін. Повертає { btc: {дата: ціна USD}, fx: {дата: ₴/$} }.
 * Кидає Error з людським текстом — виклик має показати його, а не мовчати.
 */
export async function fetchPriceHistory(fromDate) {
  const cached = readCache();
  if (cached) return cached;

  const btc = {};
  const res = await fetch(
    "https://api.coingecko.com/api/v3/coins/bitcoin/market_chart?vs_currency=usd&days=365&interval=daily"
  ).catch(() => null);
  if (!res || !res.ok) throw new Error("Не вдалося завантажити історію ціни біткоїна.");
  const data = await res.json();
  for (const [t, price] of data.prices || []) btc[iso(t)] = price;

  // Опорні точки курсу: перше число кожного місяця від початку історії
  const fx = {};
  const start = ts(fromDate);
  const anchors = [];
  const d = new Date(start);
  d.setUTCDate(1);
  while (d.getTime() <= Date.now() + DAY) {
    anchors.push(iso(d.getTime()));
    d.setUTCMonth(d.getUTCMonth() + 1);
  }
  anchors.push(iso(Date.now()));

  await Promise.all(anchors.map(async (day) => {
    const r = await fetch(
      `https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange?valcode=usd&date=${day.replace(/-/g, "")}&json`
    ).catch(() => null);
    if (!r || !r.ok) return;
    const arr = await r.json().catch(() => null);
    const rate = Number(arr?.[0]?.rate);
    if (Number.isFinite(rate) && rate > 0) fx[day] = rate;
  }));

  if (Object.keys(fx).length === 0) throw new Error("Не вдалося завантажити історію курсу НБУ.");

  try { localStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), btc, fx })); }
  catch { /* квота — переживемо, просто тягнутимемо щоразу */ }

  return { btc, fx };
}

/** Значення з розрідженої серії на дату: остання відома, інакше найближча пізніша. */
function lookup(series, day) {
  if (series[day] != null) return series[day];
  const keys = Object.keys(series).sort();
  if (keys.length === 0) return null;
  let prev = null;
  for (const k of keys) {
    if (k <= day) prev = k; else break;
  }
  if (prev) return series[prev];
  return series[keys[0]];
}

/** Лінійна інтерполяція між опорними точками — для курсу. */
function interp(series, day) {
  if (series[day] != null) return series[day];
  const keys = Object.keys(series).sort();
  if (keys.length === 0) return null;
  let lo = null, hi = null;
  for (const k of keys) {
    if (k <= day) lo = k;
    if (k >= day && hi == null) hi = k;
  }
  if (lo && hi && lo !== hi) {
    const f = (ts(day) - ts(lo)) / (ts(hi) - ts(lo));
    return series[lo] + (series[hi] - series[lo]) * f;
  }
  return series[lo || hi];
}

// Стейблкоїни коштують долар — окрема історія цін для них не потрібна.
const STABLE = new Set(["USDT", "USDC"]);

/**
 * Скільки яких монет було на біржі на кожну дату.
 *
 * Купівля додає монети, обмін переносить їх з однієї в іншу. Якщо кількість
 * монет у записі збережена — це факт. Для старих записів з лише гривневою
 * сумою кількість BTC оцінюємо за ціною того дня і масштабуємо ЛИШЕ ці
 * оцінки так, щоб кінець збігся з фактичним залишком.
 *
 * Раніше будь-яка купівля вважалась купівлею BTC: поповнення на 125 USDT
 * ставало «125 біткоїнами», масштаб стискав усі справжні покупки в тисячі
 * разів, і крипта на графіку провалювалась майже в нуль — звідси −99%.
 */
function coinLedger(txs, exchangeIds, holdingsBTC, btc, fx) {
  const events = txs
    .filter(t => exchangeIds.has(t.accountId) && (t.kind === "crypto_buy" || t.kind === "crypto_swap"))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));

  const steps = [];
  let exactBTC = 0, estBTC = 0;
  for (const t of events) {
    const day = String(t.date).slice(0, 10);
    const to = String(t.coinTicker || "BTC").toUpperCase();
    let coins = Number(t.coinAmount) || 0;
    let estimated = false;
    if (t.kind === "crypto_buy" && !coins) {
      const uah = Math.abs(Number(t.amount) || 0);
      const rate = interp(fx, day);
      const usd = rate ? uah / rate : 0;
      if (to === "BTC") {
        const price = lookup(btc, day);
        coins = price ? usd / price : 0;
        estimated = true;
      } else if (STABLE.has(to)) coins = usd;
    }
    const delta = { [to]: coins };
    if (t.kind === "crypto_swap") {
      const from = String(t.fromTicker || "").toUpperCase();
      if (from) delta[from] = (delta[from] || 0) - (Number(t.fromAmount) || 0);
    }
    if (delta.BTC) {
      if (estimated) estBTC += delta.BTC; else exactBTC += delta.BTC;
    }
    steps.push({ day, delta, estimated });
  }

  // Масштабуємо тільки оцінки: точні кількості з записів не чіпаємо.
  const scale = estBTC > 0 && holdingsBTC > exactBTC ? (holdingsBTC - exactBTC) / estBTC : 1;

  const running = {};
  const byDay = new Map();
  for (const s of steps) {
    for (const [tk, n] of Object.entries(s.delta)) {
      const k = tk === "BTC" && s.estimated ? scale : 1;
      running[tk] = Math.max(0, (running[tk] || 0) + n * k);
    }
    byDay.set(s.day, { ...running });
  }
  return { byDay, days: [...byDay.keys()] };
}

/** Гривнева вартість набору монет на дату. Невідомі монети не рахуємо. */
function coinsValue(coins, price, rate) {
  if (!coins || !rate) return 0;
  let usd = 0;
  for (const [tk, n] of Object.entries(coins)) {
    if (tk === "BTC") usd += price ? n * price : 0;
    else if (STABLE.has(tk)) usd += n;
  }
  return usd * rate;
}

/**
 * Щоденна серія вартості фонду.
 * Повертає [{ day, bonds, cash, crypto, total, contributed }].
 */
/**
 * Відновлює вартість портфеля по днях.
 *
 * Крок навмисно не параметризується: раніше довгі періоди будувались через
 * день-два, і дохідність залежала від кроку більше, ніж від ринку — те саме
 * портфоліо давало від −0,4% до +7,5% лише через частоту вибірки. Причина в
 * тому, що метод умовного паю бере вартість «перед внеском» як total мінус
 * сам внесок: на кроці в кілька днів у цю різницю потрапляє ще й рух ринку,
 * і помилка накопичується через кількість паїв. Для графіка серію проріджує
 * той, хто малює, — на підсумки це вже не впливає.
 */
export function buildSeries({
  lots = [], bondsByIsin = new Map(), transactions = [], accounts = [],
  btc = {}, fx = {}, from, to = iso(Date.now()), pocketId = null,
}) {
  const stepDays = 1;
  const exchangeIds = new Set(accounts.filter(a => a.kind === "exchange").map(a => a.id));

  // Монети мають власника прямо в даних, тож беремо частку кишені, а не
  // вгадуємо її пропорцією витрат: сторони заходили за різною ціною, і
  // гривня, поділена навпіл, монети навпіл не ділить.
  const coinsOf = (acc) => {
    const byPocket = acc.holdingsByPocket || {};
    if (pocketId) return Number(byPocket[pocketId]?.BTC) || 0;
    let s = 0;
    for (const coins of Object.values(byPocket)) s += Number(coins?.BTC) || 0;
    return s;
  };

  const holdingsBTC = accounts
    .filter(a => a.kind === "exchange")
    .reduce((s, a) => s + coinsOf(a), 0);

  if (pocketId) {
    lots = lots.filter(l => l.pocketId === pocketId);
    transactions = transactions.filter(t => t.pocketId === pocketId);
  }

  const { byDay: coinsByDay, days: buyDays } = coinLedger(transactions, exchangeIds, holdingsBTC, btc, fx);

  const sortedTx = [...transactions].sort((a, b) => String(a.date).localeCompare(String(b.date)));
  // Починаємо за день до першої операції, щоб базою був нуль: інакше перший
  // внесок опиняється всередині стартової точки й випадає з «внесено за період».
  const firstTxDay = sortedTx[0] ? String(sortedTx[0].date).slice(0, 10) : to;
  const firstDay = from || iso(ts(firstTxDay) - DAY);

  const points = [];
  for (let t = ts(firstDay); t <= ts(to); t += stepDays * DAY) {
    const day = iso(t);

    let bonds = 0;
    for (const lot of lots) {
      if (String(lot.purchaseDate).slice(0, 10) > day) continue;
      const bond = bondsByIsin.get(lot.isin);
      if (bond) bonds += lotCurrentValue(bond, lot, day);
    }

    let cash = 0, contributed = 0, intoBonds = 0, intoCrypto = 0;
    for (const tx of sortedTx) {
      const d = String(tx.date).slice(0, 10);
      if (d > day) break;
      const amt = Number(tx.amount) || 0;
      // Гроші на біржі теж лежать у фонді, поки не перетворились на монети.
      // Раніше біржові рахунки випадали з готівки цілком: у день поповнення
      // вартість не росла, зате росла сума внесків — і метод паю приписував
      // цю розбіжність збитку.
      cash += amt;
      // Внесок — усе, що перетинає межу фонду (чи кишені): поповнення,
      // зняття і перекази між кишенями. Раніше рахувалось лише поповнення,
      // і будь-яке зняття чи переказ іншій кишені читалось як збиток.
      if (FLOW_KINDS.has(tx.kind)) contributed += amt;

      // Скільки грошей зайшло в кожен клас активів окремо. Купон і погашення
      // з нього виходять — інакше отримані гроші читались би як збиток
      // облігацій, адже вартість паперу на них зменшується.
      if (tx.kind === "lot_purchase") intoBonds += Math.abs(amt);
      else if (tx.kind === "coupon_received" || tx.kind === "lot_redemption" || tx.kind === "lot_sale") {
        intoBonds -= amt;
      } else if (tx.kind === "crypto_buy") intoCrypto += Math.abs(amt);
    }

    // Монети на дату: остання купівля, що вже відбулась
    let coins = null;
    for (const bd of buyDays) { if (bd <= day) coins = coinsByDay.get(bd) || coins; else break; }
    const crypto = coinsValue(coins, lookup(btc, day), interp(fx, day));

    points.push({
      day, bonds, cash, crypto, total: bonds + cash + crypto,
      contributed, contributedBonds: intoBonds, contributedCrypto: intoCrypto,
    });
  }
  return points;
}

/**
 * Показники за період.
 *
 * Просадку рахуємо не по загальній сумі, а по вартості умовного паю: інакше
 * кожне поповнення виглядало б як зростання, а виведення — як просадка.
 * Пай додається на кожен внесок за ціною того дня — це стандартний спосіб
 * відокремити результат вкладень від руху грошей.
 */
/**
 * @param points  денна серія з buildSeries
 * @param valueKey    що вважати вартістю: "total", "bonds" чи "crypto"
 * @param contribKey  що вважати внеском у цю частину портфеля
 */
export function seriesMetrics(points, valueKey = "total", contribKey = "contributed") {
  if (!points || points.length < 2) return null;

  // Вартість паю можна рахувати лише з моменту, коли в фонді щось з'явилось.
  // До того будь-яке ділення на кількість паїв безглузде.
  const val = (p) => Number(p[valueKey]) || 0;
  const con = (p) => Number(p[contribKey]) || 0;

  const startIdx = points.findIndex(p => val(p) > 0);
  if (startIdx === -1) return null;
  const live = points.slice(startIdx);

  let units = 1;
  let nav = val(live[0]);
  let prevContrib = con(live[0]);
  const navSeries = [];

  for (const p of live) {
    const inflow = con(p) - prevContrib;
    prevContrib = con(p);
    const before = val(p) - inflow;
    // Відплив теж рухає паї: для окремого класу активів це звичайна річ —
    // купон виходить з облігацій у готівку, і без цього кроку виплата
    // виглядала б як падіння вартості паперів.
    if (inflow !== 0 && units > 0 && before > 0) {
      const navBefore = before / units;
      const nextUnits = units + inflow / navBefore;
      if (nextUnits > 1e-9) units = nextUnits;
    }
    nav = units > 0 ? val(p) / units : nav;
    navSeries.push({ day: p.day, nav });
  }

  let peak = navSeries[0].nav, maxDD = 0, ddFrom = null, ddTo = null, curPeakDay = navSeries[0].day;
  for (const n of navSeries) {
    if (n.nav > peak) { peak = n.nav; curPeakDay = n.day; }
    const dd = peak > 0 ? (n.nav - peak) / peak : 0;
    if (dd < maxDD) { maxDD = dd; ddFrom = curPeakDay; ddTo = n.day; }
  }

  const first = points[0], last = points[points.length - 1];   // «внесено» — за весь обраний період
  const contributedInPeriod = con(last) - con(first);
  const gain = val(last) - val(first) - contributedInPeriod;
  const twr = navSeries[0].nav > 0 ? (navSeries[navSeries.length - 1].nav / navSeries[0].nav - 1) : null;
  const years = (ts(last.day) - ts(first.day)) / (365.25 * DAY);
  // У річний вимір переводимо лише період від року. Місячний мінус 12%,
  // «розтягнутий» на рік складним відсотком, дає −79%, а мінус 25% крипти —
  // −97%: число формально правильне, але описує не портфель, а один
  // поганий місяць. Так само роблять фонди (стандарт GIPS).
  const annualized = twr != null && years >= 0.999 ? Math.pow(1 + twr, 1 / years) - 1 : null;

  const currentNav = navSeries[navSeries.length - 1].nav;
  const fromPeak = peak > 0 ? currentNav / peak - 1 : 0;

  return {
    startValue: val(first), endValue: val(last),
    contributed: contributedInPeriod, gain,
    twr, annualized,
    maxDrawdown: maxDD, drawdownFrom: ddFrom, drawdownTo: ddTo,
    fromPeak,
    navSeries,
  };
}

/** Помісячна розбивка: скільки внесено і скільки зароблено за кожен місяць. */
export function monthlyBreakdown(points) {
  if (!points || points.length < 2) return [];
  const byMonth = new Map();
  for (const p of points) byMonth.set(p.day.slice(0, 7), p);   // останній день місяця
  const months = [...byMonth.keys()].sort();
  const out = [];
  let prev = points[0];
  for (const m of months) {
    const end = byMonth.get(m);
    const contributed = end.contributed - prev.contributed;
    out.push({
      month: m,
      endValue: end.total,
      contributed,
      gain: end.total - prev.total - contributed,
    });
    prev = end;
  }
  return out;
}

/**
 * Та сама серія, перерахована в долари за курсом кожного дня.
 *
 * Гривнева дохідність 18% і доларова — це той самий портфель; різницю з'їдає
 * девальвація. На горизонті 12 років саме доларова цифра відповідає на питання
 * «ми справді багатіємо чи наздоганяємо курс».
 *
 * Рахуємо саме так, а не через XIRR у доларах: на 8-місячній історії з
 * нерівномірними внесками XIRR стрибає на 15 пунктів від зміни вартості на
 * чотири відсотки — таке число показувати не можна.
 */
export function toUSD(points, fx) {
  // Внески переводимо в долари за курсом дня, коли вони зайшли, і накопичуємо.
  // Ділити накопичену гривневу суму на сьогоднішній курс не можна: тоді
  // «внесено» щодня гуляє разом з курсом, і метод паю читає це як рух грошей.
  const out = [];
  const keys = ["contributed", "contributedBonds", "contributedCrypto"];
  const prevUAH = { contributed: 0, contributedBonds: 0, contributedCrypto: 0 };
  const accUSD = { contributed: 0, contributedBonds: 0, contributedCrypto: 0 };
  let started = false;
  for (const p of points) {
    const rate = interp(fx, p.day);
    if (!rate) continue;
    for (const k of keys) {
      const cur = Number(p[k]) || 0;
      // Перша точка — база: те, що внесено до неї, переводимо за її курсом.
      accUSD[k] += (cur - (started ? prevUAH[k] : 0)) / rate;
      prevUAH[k] = cur;
    }
    started = true;
    out.push({
      day: p.day,
      bonds: p.bonds / rate,
      cash: p.cash / rate,
      crypto: p.crypto / rate,
      total: p.total / rate,
      contributed: accUSD.contributed,
      contributedBonds: accUSD.contributedBonds,
      contributedCrypto: accUSD.contributedCrypto,
    });
  }
  return out;
}

/** Скільки ще надійде: купони й погашення тіла окремо. */
export function futurePayments(coupons, lots, bondsByIsin, asOfDate) {
  const today = String(asOfDate).slice(0, 10);
  const lotById = new Map(lots.map(l => [l.id, l]));
  let couponsAhead = 0, redemptionsAhead = 0;
  for (const c of coupons) {
    if (c.status === "received") continue;
    if (String(c.scheduledDate).slice(0, 10) < today) continue;
    const lot = lotById.get(c.lotId);
    const bond = lot && bondsByIsin.get(lot.isin);
    if (!bond) continue;
    const principal = (c.kind === "redemption" || c.kind === "coupon+redemption")
      ? (bond.faceValue || 0) * lot.quantity : 0;
    redemptionsAhead += principal;
    couponsAhead += Math.max(0, (Number(c.amountNet) || 0) - principal);
  }
  return { couponsAhead, redemptionsAhead };
}

/**
 * Скільки монет дала кожна купівля — для ціни входу.
 *
 * Купівлі, імпортовані з виписки біржі, записані лише сумою в гривні, без
 * кількості монет. Відновлюємо її з ринкової ціни дня (CoinGecko × курс НБУ),
 * а потім масштабуємо так, щоб разом із точно записаними купівлями вийшов
 * реальний залишок на біржі. Це оцінка, і повертаємо її з позначкою — у
 * базу як факт вона не пишеться.
 */
export function estimateCoinBuys({ txs = [], coinsTotal = 0, ticker = "BTC", btc = {}, fx = {} }) {
  const out = new Map();
  let recorded = 0;
  const guesses = [];
  for (const t of txs) {
    if (t.kind === "crypto_swap" && String(t.coinTicker).toUpperCase() === ticker) {
      recorded += Number(t.coinAmount) || 0;
      continue;
    }
    if (t.kind !== "crypto_buy") continue;
    const tk = t.coinTicker ? String(t.coinTicker).toUpperCase() : ticker;
    if (tk !== ticker) continue;
    // Частина старих записів має кількість лише в примітці («Куплено 0.001567 BTC») —
    // це факт з біржі, а не оцінка, тож беремо його звідти.
    const fromNote = /([\d.]+)\s*BTC/i.exec(String(t.notes || ""));
    const coins = Number(t.coinAmount) || (fromNote ? Number(fromNote[1]) : 0) || 0;
    if (coins > 0) { out.set(t.id, { coins, estimated: false }); recorded += coins; continue; }
    const d = String(t.date).slice(0, 10);
    const price = lookup(btc, d);
    const rate = interp(fx, d);
    const guess = price && rate ? Math.abs(Number(t.amount) || 0) / (price * rate) : 0;
    if (guess > 0) guesses.push({ id: t.id, guess });
  }
  const guessed = guesses.reduce((s, g) => s + g.guess, 0);
  const left = coinsTotal - recorded;
  const scale = guessed > 0 && left > 0 ? left / guessed : 1;
  for (const g of guesses) out.set(g.id, { coins: g.guess * scale, estimated: true });
  return out;
}

/** Курс гривні до долара на дату — інтерпольований між опорними точками НБУ. */
export function fxOn(fx, day) {
  return interp(fx || {}, String(day).slice(0, 10));
}
