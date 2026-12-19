import { useState } from "react";
import { usePersons } from "./hooks/usePersons.js";
import { projectFund, recentPace, currentBondYield, forecastHorizons } from "./forecast.js";

// «Що буде через 5, 10, 20 років» з повзунками, які можна підкрутити.
// Стартові значення беруться з фактичного темпу — щоб перше, що бачиш,
// було «якщо нічого не міняти», а не чиясь фантазія.

const fmt = (n) => (n == null || !isFinite(n) ? "—" : "₴" + Math.round(n).toLocaleString("uk-UA"));
const short = (n) => {
  if (n == null || !isFinite(n)) return "—";
  if (Math.abs(n) >= 1e6) return "₴" + (n / 1e6).toLocaleString("uk-UA", { maximumFractionDigits: 2 }) + " млн";
  return fmt(n);
};
const round = (n, step) => Math.round(n / step) * step;

const STORE = "df_forecast_";
function load(key) {
  try { return JSON.parse(localStorage.getItem(STORE + key) || "null"); } catch { return null; }
}
function save(key, v) {
  try { localStorage.setItem(STORE + key, JSON.stringify(v)); } catch { /* без пам'яті теж працює */ }
}

function Slider({ label, value, onChange, min, max, step, show, hint }) {
  return (
    <label className="fc-slider">
      <span className="fc-slider-head">
        <span>{label}</span>
        <strong>{show(value)}</strong>
      </span>
      <input type="range" min={min} max={max} step={step} value={value}
        onChange={e => onChange(Number(e.target.value))} />
      {hint && <span className="fc-hint">{hint}</span>}
    </label>
  );
}

export function ForecastCard({ start, transactions, lots, bondsByIsin, pocket, todayIso }) {
  const { list: persons = [] } = usePersons();

  const pace = recentPace({ transactions, asOf: todayIso });
  const bondYield = currentBondYield({ lots, bondsByIsin, asOf: todayIso });
  const defaults = {
    monthly: round(pace.monthly, 500),
    cryptoShare: round(pace.cryptoShare * 100, 5),
    bondRate: bondYield != null ? round(bondYield, 0.5) : 15,
    cryptoRate: 0,
    inflation: 8,
  };
  const key = pocket?.id || "all";
  const [p, setP] = useState(() => ({ ...defaults, ...(load(key) || {}) }));
  const set = (k) => (v) => setP(s => { const n = { ...s, [k]: v }; save(key, n); return n; });
  const reset = () => { setP(defaults); save(key, null); };
  const changed = Object.keys(defaults).some(k => p[k] !== defaults[k]);

  const members = pocket ? new Set(Object.keys(pocket.memberWeights || {})) : null;
  const kids = persons.filter(x => !members || members.has(x.id));
  const horizons = forecastHorizons({ persons: kids, asOf: todayIso });

  const base = {
    bonds: (start.bonds || 0) + (start.cash || 0), crypto: start.crypto || 0,
    monthly: p.monthly, cryptoShare: p.cryptoShare / 100,
    bondRatePct: p.bondRate, cryptoRatePct: p.cryptoRate, inflationPct: p.inflation,
  };
  const rows = horizons.map(h => {
    const pts = projectFund({ ...base, years: h.years });
    const last = pts[pts.length - 1];
    // Скільки дає +1000 ₴ на місяць до цього ж горизонту — щоб було видно
    // ціну кожної тисячі, не рухаючи повзунок туди-сюди.
    const plus = projectFund({ ...base, monthly: p.monthly + 1000, years: h.years });
    return { ...h, ...last, plus1000: plus[plus.length - 1].value - last.value };
  });

  return (
    <section className="an-card forecast">
      <span className="strip-label">Прогноз</span>
      <div className="an-sub">
        Зараз у фонді {fmt(base.bonds + base.crypto)}. Повзунки стоять на фактичному темпі
        останніх шести місяців — рухай, щоб побачити інший сценарій.
      </div>

      <div className="fc-sliders">
        <Slider label="Внесок на місяць" value={p.monthly} onChange={set("monthly")}
          min={0} max={50000} step={500} show={fmt}
          hint={`фактично: ${fmt(pace.monthly)} на місяць`} />
        <Slider label="З нього в крипту" value={p.cryptoShare} onChange={set("cryptoShare")}
          min={0} max={100} step={5} show={v => v + "%"} />
        <Slider label="Дохідність облігацій, річних" value={p.bondRate} onChange={set("bondRate")}
          min={0} max={25} step={0.5} show={v => v + "%"}
          hint={bondYield != null
            ? `твої папери зараз дають ~${bondYield.toFixed(1)}% після податку; коли погасяться, нові можуть бути дешевші`
            : null} />
        <Slider label="Дохідність крипти, річних" value={p.cryptoRate} onChange={set("cryptoRate")}
          min={-30} max={60} step={1} show={v => (v > 0 ? "+" : "") + v + "%"}
          hint="у крипти немає очікуваної дохідності — це твій сценарій, не прогноз" />
        <Slider label="Інфляція" value={p.inflation} onChange={set("inflation")}
          min={0} max={20} step={0.5} show={v => v + "%"}
          hint="щоб перевести майбутні гривні в сьогоднішні" />
      </div>
      {changed && <button className="ghost-action" onClick={reset}>Повернути фактичний темп</button>}

      <div className="fc-table">
        <div className="fc-th"><span /><span>вкладеш</span><span>буде</span><span>у сьогоднішніх</span></div>
        {rows.map(r => (
          <div key={r.label} className={`fc-tr ${r.person ? "person" : ""}`}>
            <span className="fc-when">{r.label}{r.when && <small>{r.when}</small>}</span>
            <span className="mono">{short(r.contributed + base.bonds + base.crypto)}</span>
            <span className="mono strong">{short(r.value)}</span>
            <span className="mono">{short(r.real)}</span>
            <span className="fc-plus">+1000 ₴/міс → ще {short(r.plus1000)}</span>
          </div>
        ))}
      </div>
      <p className="an-sub">
        «Вкладеш» — те, що вже є, плюс майбутні внески. «У сьогоднішніх» — скільки це
        буде коштувати в нинішніх цінах. Прогноз простий: ставки сталі, внесок
        не росте, податок з корпоративних купонів уже враховано в дохідності облігацій.
      </p>
    </section>
  );
}
