import { useMemo, useState } from "react";
import { useAccounts } from "./hooks/useAccounts.js";
import { useBonds } from "./hooks/useBonds.js";
import { useLots } from "./hooks/useLots.js";
import { useCoupons } from "./hooks/useCoupons.js";
import { useCashBalance } from "./hooks/useTransactions.js";
import { accruedFromSchedule, groupCouponEvents, pocketCoins } from "./calculations.js";
import { transactions as txRepo, lots as lotsRepo, coupons as couponsRepo, bonds as bondsRepo } from "./repository.js";
import { lookupBond } from "./nbuRegistry.js";
import { coinPriceUAH, COINS } from "./useMarket.js";

// Лист запису — єдине місце, де щось вноситься руками.
// Три сегменти в порядку частоти: внесок+купівля (12/рік), купон (4/рік),
// переказ (2-5/рік). Найчастіша дія відкрита одразу, без зайвого тапу.

const SYM = { UAH: "₴", USD: "$", EUR: "€" };
const PREFS = "df_record_prefs";
const money = (n, c = "UAH") =>
  n == null || !isFinite(n) ? "—" : (SYM[c] || "") + (Math.round(n * 100) / 100).toLocaleString("uk-UA");
const money0 = (n, c = "UAH") =>
  n == null || !isFinite(n) ? "—" : (SYM[c] || "") + Math.round(n).toLocaleString("uk-UA");
const today = () => new Date().toISOString().slice(0, 10);

const loadPrefs = () => { try { return JSON.parse(localStorage.getItem(PREFS)) || {}; } catch { return {}; } };
const savePrefs = (p) => { try { localStorage.setItem(PREFS, JSON.stringify({ ...loadPrefs(), ...p })); } catch { /* ignore */ } };

export function RecordSheet({ open, onClose, initialTab = "buy", market, pocket, pockets = [] }) {
  const [tab, setTab] = useState(initialTab);
  const [pocketId, setPocketId] = useState(null);
  if (!open) return null;

  // За замовчуванням записуємо в той простір, у якому ти зараз. Міняти
  // доводиться рідко, тож вибір показуємо лише коли кишень більше однієї.
  const activeId = pocketId || pocket?.id || pockets[0]?.id || null;

  return (
    <div className="sheet-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="Запис">
      <div className="sheet" onClick={e => e.stopPropagation()}>
        <button className="sheet-grabber" onClick={onClose} aria-label="Закрити" />
        <div className="seg" role="tablist">
          {[["buy", "Внесок і купівля"], ["coupon", "Купон"], ["transfer", "Переказ"]].map(([id, label]) => (
            <button key={id} role="tab" aria-selected={tab === id}
              className={`seg-btn ${tab === id ? "active" : ""}`} onClick={() => setTab(id)}>
              {label}
            </button>
          ))}
        </div>
        {pockets.length > 1 && (
          <label className="form-field pocket-pick">
            <span className="form-label">Чиї гроші</span>
            <div className="ph-pick">
              {pockets.map(pk => (
                <button key={pk.id} type="button"
                  className={`seg-btn ${pk.id === activeId ? "active" : ""}`}
                  onClick={() => setPocketId(pk.id)}>
                  {pk.emoji} {pk.name}
                </button>
              ))}
            </div>
          </label>
        )}
        <div className="sheet-body">
          {tab === "buy" && <BuyForm onDone={onClose} market={market} pocketId={activeId} />}
          {tab === "coupon" && <CouponForm onDone={onClose} />}
          {tab === "transfer" && <TransferForm onDone={onClose} pocketId={activeId} pockets={pockets} />}
        </div>
      </div>
    </div>
  );
}

// ── Внесок і купівля ───────────────────────────────────────────────────────

const NEW_BOND = "__new__";

function BuyForm({ onDone, market, pocketId }) {
  const { list: allAccounts } = useAccounts();
  // Показуємо лише рахунки, якими цій кишені дозволено користуватися.
  // Інакше у просторі «Я» пропонувалось купувати на рахунок доньок.
  const accounts = allAccounts.filter(a => !a.pocketIds?.length || a.pocketIds.includes(pocketId));
  const { list: bonds } = useBonds();
  const prefs = useMemo(() => loadPrefs(), []);

  const [accountId, setAccountId] = useState(prefs.accountId || "");
  // null = ще не обирали (беремо дефолт), "" = свідомо «без покупки»
  const [isin, setIsin] = useState(prefs.isin ?? null);
  const [date, setDate] = useState(today);
  // Поле поповнення завжди порожнє. Раніше воно підставляло суму з минулого
  // запису, і якщо поповнення вже було внесене окремо, купівля облігації
  // мовчки записувала його вдруге. Минула сума лишається підказкою в полі.
  const [deposit, setDeposit] = useState("");
  const [exMode, setExMode] = useState(null);   // null = вибрати самому
  const [payWith, setPayWith] = useState(null);  // null = вибрати самому; "UAH" або тікер монети
  const [price, setPrice] = useState("");
  const [coin, setCoin] = useState("BTC");
  const [coinAmount, setCoinAmount] = useState("");
  const [paidUsd, setPaidUsd] = useState("");
  const [newIsin, setNewIsin] = useState("");
  const [nbu, setNbu] = useState({ busy: false, msg: null, bad: false });
  const [qtyOverride, setQtyOverride] = useState(null);
  const [showContext, setShowContext] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const effAccountId = accountId || accounts[0]?.id || "";
  const effIsin = isin === null ? (bonds[0]?.isin || "") : isin;

  // Новий папір додається прямо звідси: ISIN → реєстр НБУ → довідник. Раніше
  // список пропонував лише те, що вже є в довіднику, і щойно куплену
  // облігацію доводилось спершу заводити на іншому екрані.
  const addFromNbu = async () => {
    setNbu({ busy: true, msg: null, bad: false });
    try {
      const known = bonds.find(b => b.isin === newIsin);
      if (known) { setIsin(known.isin); setNbu({ busy: false, msg: "Цей папір уже є в списку — вибрав його.", bad: false }); return; }
      const found = await lookupBond(newIsin);
      if (!found) {
        setNbu({ busy: false, bad: true,
          msg: `ISIN ${newIsin} у реєстрі НБУ немає. Реєстр веде лише ОВДП — корпоративний папір додай у «Деталі → Облігації» вручну.` });
        return;
      }
      const ticker = found.ticker || `ОВДП-${found.maturityDate.slice(0, 7)}`;
      await bondsRepo.add({ ...found, ticker });
      setIsin(found.isin); setQtyOverride(null);
      setNbu({ busy: false, bad: false,
        msg: `Додано ${ticker}: купон ${found.couponRate}%, погашення ${found.maturityDate}.` });
    } catch (e) {
      setNbu({ busy: false, bad: true, msg: e.message || "Не вдалося звернутися до реєстру НБУ." });
    }
  };
  const account = accounts.find(a => a.id === effAccountId);
  // Біржовий рахунок ведеться інакше: облігацій там немає, є монети,
  // і заводяться туди долари, а не гривня.
  const isExchange = account?.kind === "exchange";
  const isExchangeInput = isExchange;
  const bond = isExchange ? null : bonds.find(b => b.isin === effIsin);
  const cur = bond?.currency || account?.primaryCurrency || "UAH";

  const balances = useCashBalance(effAccountId, pocketId);
  // Округлюємо до копійки: сума плаваючих чисел дає «−0», яке на екрані
  // читається як борг.
  const cashNow = Math.round((balances[cur] || 0) * 100) / 100 || 0;

  // На біржу заходять долари. Внутрішній облік фонду ведеться в гривні, тому
  // одразу переводимо за поточним курсом НБУ — так само, як зроблено для
  // історичних поповнень (кожне записане в гривні за курсом своєї дати).
  // На біржі дві різні дії: завести гроші й обміняти вже заведені на монети.
  // Коли вони жили в одній формі, поле поповнення підставляло минулу суму —
  // і «купити за ті $125, що вже лежать» означало або поповнити вдруге, або
  // здогадатись стерти поле. Тепер дія вибирається явно, а за замовчуванням —
  // обмін, якщо на біржі є вільні гроші.
  const swapMode = isExchange && (exMode ?? (cashNow > 1 ? "swap" : "deposit")) === "swap";
  const depRaw = swapMode ? 0 : Math.max(0, Number(deposit) || 0);
  const fxRate = Number(market?.uahPerUSD) || 0;
  const dep = isExchangeInput ? Math.round(depRaw * fxRate * 100) / 100 : depRaw;
  const dirty = Number(price) || 0;
  const available = cashNow + dep;
  const maxQty = dirty > 0 ? Math.floor(available / dirty) : 0;
  const qty = qtyOverride != null ? Math.max(0, Math.min(qtyOverride, maxQty)) : maxQty;
  const spend = qty * dirty;
  const leftover = available - spend;

  const accrued = bond ? accruedFromSchedule(bond, date) : 0;
  const clean = Math.max(0, dirty - accrued);

  const schedule = Array.isArray(bond?.customSchedule) ? bond.customSchedule : [];
  const nextPay = schedule
    .filter(r => r?.date && r.date.slice(0, 10) > date)
    .sort((a, b) => a.date.localeCompare(b.date))[0] || null;

  const coins = Number(coinAmount) || 0;
  const coinPrice = isExchange ? coinPriceUAH(coin, market) : null;

  // Скільки заплачено за монети — окремо від поповнення. Поповнення й купівля
  // часто записуються різними днями: спершу завів долари, потім купив. Якщо
  // поле порожнє, беремо суму поповнення з цього ж запису, а без нього —
  // весь вільний залишок кишені на біржі.
  const freeUah = isExchange ? cashNow + dep : 0;
  const paidRaw = paidUsd === "" ? null : Math.max(0, Number(paidUsd) || 0);
  const paidUah = !isExchange || coins <= 0 ? 0
    : paidRaw == null
      ? (dep > 0 ? dep : Math.max(0, cashNow))
      : (fxRate > 0 && Math.abs(paidRaw * fxRate - freeUah) < fxRate * 0.01
          ? freeUah                                  // «увесь залишок» — без копійок від курсу
          : Math.round(paidRaw * fxRate * 100) / 100);
  // Чим платиш при обміні: гривнею з балансу біржі або монетою, яка вже лежить
  // у кишені (найчастіше USDT, куплений при поповненні).
  const heldCoins = isExchange ? pocketCoins(account, pocketId) : {};
  const sourceCoins = Object.keys(heldCoins).filter(t => t !== coin && Number(heldCoins[t]) > 0);
  const effPayWith = !swapMode ? "UAH"
    : payWith && (payWith === "UAH" || sourceCoins.includes(payWith)) ? payWith
    : (cashNow > 1 || sourceCoins.length === 0 ? "UAH" : sourceCoins[0]);
  const payCoin = swapMode && effPayWith !== "UAH" ? effPayWith : null;
  const payCoinHave = payCoin ? Number(heldCoins[payCoin]) || 0 : 0;
  const payCoinGive = payCoin ? (paidUsd === "" ? payCoinHave : Math.max(0, Number(paidUsd) || 0)) : 0;
  const payCoinOver = payCoin && payCoinGive > payCoinHave + 1e-9;

  const overspend = isExchange && coins > 0 && !payCoin && paidUah > freeUah + 0.01;

  // Внесок без покупки — теж повноцінний запис. Саме цього не вміла стара форма.
  const canSubmit = !!account && !busy &&
    (isExchange
      ? (payCoin
          ? coins > 0 && payCoinGive > 0 && !payCoinOver
          : (dep > 0 || coins > 0) && !(coins > 0 && (paidUah <= 0 || overspend)))
      : (dep > 0 || qty > 0));

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true); setErr(null);
    try {
      if (dep > 0) {
        await txRepo.deposit({
          accountId: effAccountId, pocketId, amount: dep, currency: cur, date,
          notes: isExchange ? `Поповнення біржі $${depRaw.toFixed(2)} (курс ${fxRate})` : "Внесок",
        });
      }
      if (payCoin) {
        await txRepo.cryptoSwap({
          accountId: effAccountId, pocketId, fromTicker: payCoin, fromAmount: payCoinGive,
          toTicker: coin, toAmount: coins, date,
        });
      } else if (isExchange && coins > 0) {
        await txRepo.cryptoBuy({
          accountId: effAccountId, pocketId, amount: paidUah, ticker: coin,
          coinAmount: coins, currency: cur, date,
        });
      }
      if (!isExchange && qty > 0 && bond) {
        await lotsRepo.add({
          isin: effIsin, accountId: effAccountId, pocketId, purchaseDate: date, quantity: qty,
          purchasePrice: Math.round(clean * 100) / 100,
          accruedInterestPerPiece: Math.round(accrued * 100) / 100,
          commission: 0, notes: "",
        });
      }
      savePrefs({ accountId: effAccountId, isin: effIsin === NEW_BOND ? null : effIsin, deposit: depRaw });
      onDone?.();
    } catch (e) {
      setErr(e.message || "Не вдалося записати");
      setBusy(false);
    }
  };

  if (accounts.length === 0) {
    return (
      <p className="sheet-empty">
        У цій кишені ще немає жодного рахунку. Додай його в «Деталі → Рахунки»
        або познач там наявний рахунок як доступний цій кишені.
      </p>
    );
  }

  return (
    <>
      <button className="context-row" onClick={() => setShowContext(v => !v)} aria-expanded={showContext}>
        <span>{account?.name || "рахунок"} · {isExchange ? coin : (bond ? (bond.ticker || bond.isin) : "без покупки")} · {date === today() ? "сьогодні" : date}</span>
        <span className="context-chev">{showContext ? "▾" : "▸"}</span>
      </button>

      {showContext && (
        <div className="context-fields">
          <label className="form-field">
            <span className="form-label">Рахунок</span>
            <select className="form-input" value={effAccountId} onChange={e => setAccountId(e.target.value)}>
              {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          </label>
          {!isExchange && (
            <label className="form-field">
              <span className="form-label">Облігація</span>
              <select className="form-input" value={effIsin} onChange={e => { setIsin(e.target.value); setQtyOverride(null); setNbu({ busy: false, msg: null, bad: false }); }}>
                <option value="">— лише поповнення, без покупки —</option>
                {bonds.map(b => <option key={b.isin} value={b.isin}>{b.isin} · {b.ticker || ""}</option>)}
                <option value={NEW_BOND}>＋ інший папір — ввести ISIN</option>
              </select>
            </label>
          )}
          {!isExchange && effIsin === NEW_BOND && (
            <div className="form-field">
              <span className="form-label">ISIN нового паперу</span>
              <input className="form-input" value={newIsin} maxLength={12} placeholder="UA4000..."
                autoCapitalize="characters" onChange={e => setNewIsin(e.target.value.trim().toUpperCase())} />
              <button type="button" className="ghost-action" disabled={newIsin.length !== 12 || nbu.busy}
                onClick={addFromNbu}>
                {nbu.busy ? "Тягну з НБУ…" : "↓ Додати з реєстру НБУ"}
              </button>
              {nbu.msg && <span className={nbu.bad ? "form-error" : "form-hint"}>{nbu.msg}</span>}
            </div>
          )}
          <label className="form-field">
            <span className="form-label">Дата</span>
            <input type="date" className="form-input" value={date} onChange={e => setDate(e.target.value)} />
          </label>
        </div>
      )}

      {isExchange && (
        <div className="seg ex-mode" role="tablist">
          {[["deposit", "Поповнити біржу"], ["swap", "Обміняти на монети"]].map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={(swapMode ? "swap" : "deposit") === id}
              className={`seg-btn ${(swapMode ? "swap" : "deposit") === id ? "active" : ""}`}
              onClick={() => { setExMode(id); setPaidUsd(""); }}>
              {label}
            </button>
          ))}
        </div>
      )}

      {swapMode && (
        <p className="an-sub">
          Вільно на біржі: <strong>{money(cashNow, "UAH")}</strong>
          {fxRate > 0 && <> ≈ ${(cashNow / fxRate).toFixed(2)}</>}. Вкажи, скільки монет
          отримав і скільки за них віддав — гривня спишеться з цього залишку.
        </p>
      )}

      {!swapMode && (
      <label className="big-field">
        <span className="big-label">{isExchange ? "Поповнення біржі, доларів" : "Поповнення"}</span>
        <div className="big-input-row">
          <span className="big-cur">{isExchange ? "$" : SYM[cur]}</span>
          <input type="number" inputMode="decimal" step={isExchange ? "0.01" : "1"} min="0" className="big-input"
            value={deposit} placeholder={prefs.deposit ? String(prefs.deposit) : "0"}
            onChange={e => setDeposit(e.target.value)} />
        </div>
        <span className="big-hint">
          {isExchange
            ? (fxRate > 0
                ? `${money(dep, "UAH")} за курсом ${fxRate} ₴/$${date !== today() ? " — курс сьогоднішній" : ""}`
                : "курс ще не завантажився")
            : `на рахунку вже ${money(cashNow, cur)}`}
        </span>
      </label>
      )}

      {isExchange && (
        <label className="big-field">
          <span className="big-label">Куплено монет</span>
          <div className="big-input-row">
            <select className="coin-select" value={coin} onChange={e => setCoin(e.target.value)}>
              {COINS.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
            <input type="number" inputMode="decimal" step="any" min="0" className="big-input"
              value={coinAmount} onChange={e => setCoinAmount(e.target.value)} placeholder="0.00185" />
          </div>
          <span className="big-hint">
            зараз у цій кишені {Number(pocketCoins(account, pocketId)[coin] || 0).toFixed(8)} {coin}
          </span>
        </label>
      )}

      {swapMode && (sourceCoins.length > 0 || cashNow > 1) && (
        <div className="form-field">
          <span className="form-label">Чим платиш</span>
          <div className="ph-pick pay-with">
            {[...(cashNow > 1 ? ["UAH"] : []), ...sourceCoins].map(t => (
              <button key={t} type="button"
                className={`seg-btn ${effPayWith === t ? "active" : ""}`}
                onClick={() => { setPayWith(t); setPaidUsd(""); }}>
                {t === "UAH" ? `Гривня з балансу` : `${t} · є ${heldCoins[t]}`}
              </button>
            ))}
          </div>
        </div>
      )}

      {payCoin && coins > 0 && (
        <label className="big-field">
          <span className="big-label">Віддано {payCoin}</span>
          <div className="big-input-row">
            <input type="number" inputMode="decimal" step="any" min="0" className="big-input"
              value={paidUsd} placeholder={String(payCoinHave)}
              onChange={e => setPaidUsd(e.target.value)} />
          </div>
          <span className={payCoinOver ? "big-hint calc-warn" : "big-hint"}>
            {payCoinOver
              ? `у кишені лише ${payCoinHave} ${payCoin}`
              : `у кишені ${payCoinHave} ${payCoin} · після обміну лишиться ${Math.max(0, Math.round((payCoinHave - payCoinGive) * 1e8) / 1e8)}`}
          </span>
        </label>
      )}

      {isExchange && coins > 0 && !payCoin && (
        <label className="big-field">
          <span className="big-label">Заплачено за монети, доларів</span>
          <div className="big-input-row">
            <span className="big-cur">$</span>
            <input type="number" inputMode="decimal" step="0.01" min="0" className="big-input"
              value={paidUsd}
              placeholder={fxRate > 0 ? (paidUah / fxRate).toFixed(2) : ""}
              onChange={e => setPaidUsd(e.target.value)} />
          </div>
          <span className={overspend ? "big-hint calc-warn" : "big-hint"}>
            {overspend
              ? `на біржі вільно лише ${money(freeUah, "UAH")} — стільки не заплатиш`
              : `спишеться ${money(paidUah, "UAH")} · вільно на біржі ${money(freeUah, "UAH")}`}
          </span>
        </label>
      )}

      {bond && (
        <label className="big-field">
          <span className="big-label">Ціна за штуку — як показує брокер</span>
          <div className="big-input-row">
            <span className="big-cur">{SYM[cur]}</span>
            <input type="number" inputMode="decimal" step="0.01" min="0" className="big-input"
              autoFocus value={price} onChange={e => { setPrice(e.target.value); setQtyOverride(null); }}
              placeholder="1007.87" />
          </div>
        </label>
      )}

      <div className="calc-box">
        {isExchange ? (
          coins > 0 || dep > 0 ? (
            <>
              <div className="calc-line">
                {swapMode
                  ? (payCoin ? <>віддаєш <strong>{payCoinGive} {payCoin}</strong></> : <>з балансу спишеться <strong>{money(paidUah, "UAH")}</strong></>)
                  : <>на біржу заходить <strong>${depRaw.toFixed(2)}</strong> ({money(dep, "UAH")})</>}
                {coins > 0 && <> · залишок стане{" "}
                  <strong>{(Number(pocketCoins(account, pocketId)[coin] || 0) + coins).toFixed(8)} {coin}</strong></>}
              </div>
              {coins > 0 && coinPrice && (
                <div className="calc-sub">
                  за курсом сьогодні це {money(coinPrice * coins, "UAH")}
                  {payCoin
                    ? <> · ціна входу {Math.round(payCoinGive / coins).toLocaleString("uk-UA")} {payCoin} за {coin}</>
                    : paidUah > 0 && fxRate > 0 && <> · ціна входу ${Math.round(paidUah / fxRate / coins).toLocaleString("uk-UA")} за {coin}</>}
                </div>
              )}
            </>
          ) : (
            <span className="calc-hint">Введи суму поповнення і скільки монет куплено.</span>
          )
        ) : !bond ? (
          <span className="calc-hint">Записується лише поповнення {money(dep, cur)}.</span>
        ) : dirty <= 0 ? (
          <span className="calc-hint">Доступно {money(available, cur)}. Введи ціну — покажу, скільки влізе.</span>
        ) : maxQty === 0 ? (
          <span className="calc-warn">{money(available, cur)} не вистачає навіть на одну облігацію.</span>
        ) : (
          <>
            <div className="calc-qty">
              <button className="qty-btn" onClick={() => setQtyOverride(Math.max(0, qty - 1))} disabled={qty <= 0}>−</button>
              <span className="qty-value">{qty} шт</span>
              <button className="qty-btn" onClick={() => setQtyOverride(Math.min(maxQty, qty + 1))} disabled={qty >= maxQty}>+</button>
            </div>
            <div className="calc-line">
              доступно {money(available, cur)} → спишеться <strong>{money(spend, cur)}</strong>, залишок {money(leftover, cur)}
            </div>
            <div className="calc-sub">
              чиста {money(clean, cur)} + НКД {money(accrued, cur)}
              {nextPay && <> · {nextPay.date.slice(0, 10)} надійде {money((Number(nextPay.amountPerPiece) || 0) * qty, cur)}</>}
            </div>
          </>
        )}
      </div>

      {err && <div className="portfolio-error">⚠ {err}</div>}

      <button className="primary-action" onClick={submit} disabled={!canSubmit}>
        {busy ? "Записую…" : "Записати"}
      </button>
    </>
  );
}

// ── Купон ──────────────────────────────────────────────────────────────────

function CouponForm({ onDone }) {
  const { list: lots } = useLots({});
  const { list: coupons } = useCoupons({});
  const { list: accounts } = useAccounts();
  const { list: bonds } = useBonds();
  const [busyKey, setBusyKey] = useState(null);
  const [err, setErr] = useState(null);
  const [editing, setEditing] = useState(null);

  const pending = useMemo(() => {
    const t = today();
    return groupCouponEvents(coupons, lots)
      .filter(e => e.status !== "received" && e.scheduledDate <= t)
      .reverse();
  }, [coupons, lots]);

  const upcoming = useMemo(() => {
    const t = today();
    return groupCouponEvents(coupons, lots).filter(e => e.status !== "received" && e.scheduledDate > t).slice(0, 3);
  }, [coupons, lots]);

  // Розклад — це прогноз, а не факт. Емітент може заплатити на кілька днів
  // раніше: УЛФ заплатив 15.09 за подію, поставлену на 18.09. Досі майбутню
  // виплату можна було тільки побачити, тож записати реальні гроші не було
  // чим. Тепер підтвердити можна будь-яку заплановану подію.
  const rows = useMemo(() => [
    ...pending.map(ev => ({ ev, early: false })),
    ...upcoming.map(ev => ({ ev, early: true })),
  ], [pending, upcoming]);

  // Останні підтверджені — щоб суму можна було виправити пізніше,
  // коли з'ясується, що надійшло не рівно стільки, скільки планувалось.
  const done = useMemo(
    () => groupCouponEvents(coupons, lots).filter(e => e.status === "received").slice(-3).reverse(),
    [coupons, lots]
  );

  const confirm = async (ev, override) => {
    setBusyKey(ev.key); setErr(null);
    try {
      await couponsRepo.markGroupReceived(ev.couponIds, {
        actualDate: override?.date || ev.scheduledDate,
        actualAmount: override?.amount != null ? Number(override.amount) : undefined,
        accountId: override?.accountId || undefined,
      });
      setEditing(null);
      if (pending.length <= 1) onDone?.();
    } catch (e) { setErr(e.message || "Не вдалося записати"); }
    finally { setBusyKey(null); }
  };

  // Скасувати підтвердження — щоб перезаписати з правильною сумою.
  const undo = async (ev) => {
    setBusyKey(ev.key); setErr(null);
    try { await couponsRepo.markGroupScheduled(ev.couponIds); }
    catch (e) { setErr(e.message || "Не вдалося скасувати"); }
    finally { setBusyKey(null); }
  };

  const label = (ev) => {
    const b = bonds.find(x => x.isin === ev.isin);
    const a = accounts.find(x => x.id === ev.accountId);
    const cur = b?.currency || "UAH";
    return { cur, text: `${b?.ticker || ev.isin} · ${a?.name || ""}` };
  };

  return (
    <>
      {err && <div className="portfolio-error">⚠ {err}</div>}

      {rows.length === 0 && (
        <p className="sheet-empty">Немає виплат, які чекають підтвердження.</p>
      )}
      {pending.length === 0 && upcoming.length > 0 && (
        <p className="an-sub">
          За розкладом ще нічого не настало. Якщо гроші вже прийшли — підтверди
          найближчу виплату нижче й вкажи справжню дату.
        </p>
      )}

      {done.length > 0 && (
        <section className="done-list">
          <span className="strip-label">Підтверджені</span>
          {done.map(ev => {
            const { cur, text } = label(ev);
            return (
              <div key={ev.key} className="done-row">
                <span className="done-meta">{ev.actualDate || ev.scheduledDate} · {text}</span>
                <span className="done-amount">{money(ev.actualAmount || ev.amountNet, cur)}</span>
                <button className="ghost-action" onClick={() => undo(ev)} disabled={busyKey === ev.key}>
                  Виправити
                </button>
              </div>
            );
          })}
        </section>
      )}

      {rows.map(({ ev, early }) => {
        const { cur, text } = label(ev);
        const isEditing = editing?.key === ev.key;
        return (
          <div key={ev.key} className={`coupon-card ${early ? "early" : ""}`}>
            {early && (
              <p className="coupon-early">
                За розкладом {ev.scheduledDate}. Емітент часто платить раніше й
                рахує за фактичними днями — постав справжню дату й суму з виписки.
              </p>
            )}
            <div className="coupon-head">
              <span className="coupon-date">{ev.scheduledDate}</span>
              <span className="coupon-kind">{ev.kind === "coupon" ? "купон" : ev.kind === "redemption" ? "погашення" : "купон + погашення"}</span>
            </div>
            <div className="coupon-amount">{money(ev.amountNet, cur)}</div>
            <div className="coupon-meta">{text} · {ev.quantity} шт{ev.couponIds.length > 1 && ` · ${ev.couponIds.length} лоти`}</div>

            {isEditing ? (
              <div className="coupon-edit">
                <label className="form-field">
                  <span className="form-label">Фактична сума</span>
                  <input type="number" inputMode="decimal" step="0.01" className="form-input"
                    value={editing.amount} onChange={e => setEditing(s => ({ ...s, amount: e.target.value }))} />
                </label>
                <label className="form-field">
                  <span className="form-label">Дата надходження</span>
                  <input type="date" className="form-input"
                    value={editing.date} onChange={e => setEditing(s => ({ ...s, date: e.target.value }))} />
                </label>
                <label className="form-field">
                  <span className="form-label">Надійшло на рахунок</span>
                  <select className="form-input" value={editing.accountId}
                    onChange={e => setEditing(s => ({ ...s, accountId: e.target.value }))}>
                    {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select>
                  <span className="form-hint">за замовчуванням — рахунок, де лежить папір</span>
                </label>
                <div className="coupon-actions">
                  <button className="primary-action" onClick={() => confirm(ev, editing)} disabled={busyKey === ev.key}>Зберегти</button>
                  <button className="ghost-action" onClick={() => setEditing(null)}>Скасувати</button>
                </div>
              </div>
            ) : (
              <div className="coupon-actions">
                <button className="primary-action" onClick={() => confirm(ev)} disabled={busyKey === ev.key}>
                  {busyKey === ev.key ? "…" : "Так, надійшов"}
                </button>
                <button className="ghost-action"
                  onClick={() => setEditing({
                    key: ev.key,
                    amount: Math.round(ev.amountNet * 100) / 100,
                    // Для дострокової виплати дата за розкладом завідомо
                    // неправильна — підставляємо сьогодні, це майже завжди
                    // саме той день, коли гроші побачили на рахунку.
                    date: early ? today() : ev.scheduledDate,
                    accountId: ev.accountId,
                  })}>
                  Змінити
                </button>
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

// ── Переказ ────────────────────────────────────────────────────────────────

function TransferForm({ onDone, pocketId }) {
  const { list: allAccounts } = useAccounts();
  const accounts = allAccounts.filter(a => !a.pocketIds?.length || a.pocketIds.includes(pocketId));
  const prefs = useMemo(() => loadPrefs(), []);
  const [fromId, setFromId] = useState(prefs.transferFrom || "");
  const [toId, setToId] = useState(prefs.transferTo || "");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(today);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);

  const effFrom = fromId || accounts[0]?.id || "";
  const effTo = toId || accounts.find(a => a.id !== effFrom)?.id || "";
  const from = accounts.find(a => a.id === effFrom);
  const to = accounts.find(a => a.id === effTo);
  const cur = from?.primaryCurrency || "UAH";
  const balances = useCashBalance(effFrom, pocketId);

  const amt = Number(amount) || 0;
  const canSubmit = from && to && effFrom !== effTo && amt > 0 && !busy;

  const swap = () => { setFromId(effTo); setToId(effFrom); };

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true); setErr(null);
    try {
      await txRepo.transfer({ fromAccountId: effFrom, toAccountId: effTo, pocketId, amount: amt, currency: cur, date, notes: "" });
      savePrefs({ transferFrom: effFrom, transferTo: effTo });
      onDone?.();
    } catch (e) { setErr(e.message || "Не вдалося записати"); setBusy(false); }
  };

  if (accounts.length < 2) {
    return <p className="sheet-empty">Переказ потребує двох рахунків. Додай другий у Деталі → Рахунки.</p>;
  }

  return (
    <>
      <div className="transfer-row">
        <select className="form-input" value={effFrom} onChange={e => setFromId(e.target.value)}>
          {accounts.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
        <button className="swap-btn" onClick={swap} title="Змінити напрямок" aria-label="Змінити напрямок">⇄</button>
        <select className="form-input" value={effTo} onChange={e => setToId(e.target.value)}>
          {accounts.filter(a => a.id !== effFrom).map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </div>

      <label className="big-field">
        <span className="big-label">Сума</span>
        <div className="big-input-row">
          <span className="big-cur">{SYM[cur]}</span>
          <input type="number" inputMode="decimal" step="1" min="0" className="big-input"
            autoFocus value={amount} onChange={e => setAmount(e.target.value)} />
        </div>
        <span className="big-hint">на {from?.name}: {money0(balances[cur] || 0, cur)}</span>
      </label>

      <label className="form-field">
        <span className="form-label">Дата</span>
        <input type="date" className="form-input" value={date} onChange={e => setDate(e.target.value)} />
      </label>

      {err && <div className="portfolio-error">⚠ {err}</div>}
      <button className="primary-action" onClick={submit} disabled={!canSubmit}>
        {busy ? "Записую…" : "Записати"}
      </button>
    </>
  );
}
