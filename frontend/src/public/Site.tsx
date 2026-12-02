import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, NavLink, Route, Routes, useNavigate, useParams } from "react-router-dom";
import { money } from "../api.ts";
import {
  BRAND, CLAIM_CHECKLIST, CLAIM_STEPS, CODE_BY_SLUG, COVERAGE_EXPLAINERS, FACTOR_EXPLAINERS, FAQS, GLOSSARY, HOW_IT_WORKS,
  PRODUCT_COPY, SLUG_BY_CODE, type ProductSlug,
} from "../content.ts";
import { ArrowIcon, CheckIcon, ClaimIcon, ClockIcon, Logo, PRODUCT_ICON, ShieldIcon, SparkIcon, XIcon } from "../icons.tsx";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Product = Record<string, any>;
type Estimate = { totalPremium: number; monthlyEquivalent: number; annualPremium: number; breakdown: { item: string; value: number }[] };

const PENDING_QUOTE_KEY = "tidewell:pending-quote";
const pct = (f: number) => (f === 1 ? "no change" : `${f > 1 ? "+" : "−"}${Math.round(Math.abs(f - 1) * 100)}%`);

async function getJson<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.detail ?? res.statusText), { problem: data });
  return data as T;
}

function useProducts() {
  const [state, setState] = useState<{ items?: Product[]; error?: string }>({});
  useEffect(() => {
    getJson<{ items: Product[] }>("/customers/v1/public/products").then((d) => setState({ items: d.items })).catch((e) => setState({ error: String(e.message ?? e) }));
  }, []);
  return state;
}

const bySlug = (items: Product[] | undefined, slug: ProductSlug) => items?.find((p) => p.code === CODE_BY_SLUG[slug]);

// ------------------------------------------------------------------------------------------------ estimator
interface Inputs {
  coverageCodes: string[];
  sumInsured: number;
  termMonths: number;
  age: number;
  risk: Record<string, string>;
}

function defaultsFor(p: Product): Inputs {
  const b = p.bounds;
  const mid = Math.round((b.minSumInsured + Math.min(b.maxSumInsured, b.minSumInsured * 8)) / 2 / 100_000) * 100_000;
  return {
    coverageCodes: p.coverages.filter((c: Product) => c.required).map((c: Product) => c.code),
    sumInsured: Math.max(b.minSumInsured, mid),
    termMonths: b.allowedTermMonths.includes(12) ? 12 : b.allowedTermMonths[0],
    age: Math.min(Math.max(35, b.minAge), b.maxAge),
    risk: Object.fromEntries(Object.entries(p.pricing.riskFactors).map(([k, v]) => [k, Object.keys(v as object)[0]!])),
  };
}

export function Estimator({ products, initial = "home", compact = false }: { products: Product[]; initial?: ProductSlug; compact?: boolean }) {
  const [slug, setSlug] = useState<ProductSlug>(initial);
  const product = bySlug(products, slug);
  const [inputs, setInputs] = useState<Inputs | null>(null);
  const [est, setEst] = useState<{ value?: Estimate; error?: string; loading: boolean }>({ loading: true });
  const [showBreakdown, setShowBreakdown] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    if (product) setInputs(defaultsFor(product));
  }, [product]);

  useEffect(() => {
    if (!product || !inputs) return;
    setEst((s) => ({ ...s, loading: true }));
    const t = setTimeout(() => {
      getJson<Estimate>("/policies/v1/public/quote-estimates", { productId: product.id, ...inputs })
        .then((value) => setEst({ value, loading: false }))
        .catch((e) => setEst({ error: e.problem?.errors?.[0]?.message ?? e.message, loading: false }));
    }, 250);
    return () => clearTimeout(t);
  }, [product, inputs]);

  if (!product || !inputs) return <div className="estimator skeleton" aria-busy="true">Loading prices…</div>;
  const b = product.bounds;
  const set = (patch: Partial<Inputs>) => setInputs({ ...inputs, ...patch });
  const proceed = () => {
    try {
      sessionStorage.setItem(PENDING_QUOTE_KEY, JSON.stringify({ productId: product.id, ...inputs }));
    } catch {
      /* storage unavailable: the quote form simply starts empty */
    }
    window.location.assign("/auth/login");
  };

  return (
    <div className={`estimator${compact ? " compact" : ""}`}>
      <div className="tabs" role="tablist" aria-label="Insurance type">
        {(["home", "auto", "life"] as ProductSlug[]).filter((s) => bySlug(products, s)).map((s) => {
          const Icon = PRODUCT_ICON[s];
          return (
            <button key={s} role="tab" aria-selected={slug === s} className={slug === s ? "tab active" : "tab"} onClick={() => setSlug(s)}>
              <Icon size={18} /> {s === "home" ? "Home" : s === "auto" ? "Car" : "Life"}
            </button>
          );
        })}
      </div>

      <div className="est-body">
        <div className="est-fields">
          <label>
            <span className="row-between"><span>{slug === "life" ? "Cover amount" : slug === "auto" ? "Car value" : "Rebuild value"}</span><strong>{money(inputs.sumInsured)}</strong></span>
            <input type="range" min={b.minSumInsured} max={Math.min(b.maxSumInsured, b.minSumInsured * 20)} step={Math.max(100_000, Math.round(b.minSumInsured / 50 / 100_000) * 100_000)} value={inputs.sumInsured} onChange={(e) => set({ sumInsured: Number(e.target.value) })} />
          </label>
          <div className="two">
            <label>Your age
              <input type="number" min={b.minAge} max={b.maxAge} value={inputs.age} onChange={(e) => set({ age: Number(e.target.value) })} />
            </label>
            <label>Term
              <select value={inputs.termMonths} onChange={(e) => set({ termMonths: Number(e.target.value) })}>
                {b.allowedTermMonths.map((t: number) => <option key={t} value={t}>{t >= 24 && t % 12 === 0 ? `${t / 12} years` : `${t} months`}</option>)}
              </select>
            </label>
          </div>
          {Object.entries(product.pricing.riskFactors).map(([k, v]) => (
            <label key={k}>{FACTOR_EXPLAINERS[k]?.label ?? k}
              <select value={inputs.risk[k]} onChange={(e) => set({ risk: { ...inputs.risk, [k]: e.target.value } })}>
                {Object.keys(v as object).map((val) => <option key={val} value={val}>{FACTOR_EXPLAINERS[k]?.values?.[val] ?? val}</option>)}
              </select>
            </label>
          ))}
          {!compact && (
            <fieldset className="chips">
              <legend>Coverage</legend>
              {product.coverages.map((c: Product) => (
                <label key={c.code} className={`chip${inputs.coverageCodes.includes(c.code) ? " on" : ""}${c.required ? " locked" : ""}`} title={COVERAGE_EXPLAINERS[c.code] ?? c.description ?? ""}>
                  <input type="checkbox" disabled={c.required} checked={inputs.coverageCodes.includes(c.code)} onChange={(e) => set({ coverageCodes: e.target.checked ? [...inputs.coverageCodes, c.code] : inputs.coverageCodes.filter((x) => x !== c.code) })} />
                  {c.name}{c.required ? " · included" : c.premium ? ` · +${money(c.premium)}/yr` : ""}
                </label>
              ))}
            </fieldset>
          )}
        </div>

        <div className="est-result" aria-live="polite">
          {est.error ? (
            <p className="state error" role="alert">{est.error}</p>
          ) : (
            <>
              <div className="muted small">Estimated price</div>
              <div className={`price${est.loading ? " dim" : ""}`}>
                {est.value ? money(est.value.monthlyEquivalent) : "—"}<span>/month</span>
              </div>
              <div className="muted small">{est.value ? `${money(est.value.totalPremium)} for ${inputs.termMonths} months` : " "}</div>
              <button className="cta" onClick={proceed}>Get my exact quote <ArrowIcon size={18} /></button>
              <button className="link small" onClick={() => setShowBreakdown((v) => !v)}>{showBreakdown ? "Hide" : "See"} how this is calculated</button>
              {showBreakdown && est.value && (
                <table className="breakdown">
                  <tbody>
                    {est.value.breakdown.map((l) => (
                      <tr key={l.item}>
                        <td>{l.item.replace(/^coverage:/, "+ ").replace(/^risk:/, "× ").replace(/=/, ": ")}</td>
                        <td>{/Factor|^risk:/.test(l.item) ? `× ${l.value}` : money(l.value)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {compact && <button className="link small" onClick={() => navigate(`/insurance/${slug}`)}>Customize coverage</button>}
            </>
          )}
        </div>
      </div>
      <p className="fineprint">Estimate only, based on the details above. Your final price is confirmed in your quote and is subject to underwriting.</p>
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ layout
function Header() {
  return (
    <header className="site-header">
      <div className="wrap row-between">
        <Link to="/" className="brand-link"><Logo /> <span>{BRAND.name}</span></Link>
        <nav aria-label="Main">
          <NavLink to="/insurance/home">Home</NavLink>
          <NavLink to="/insurance/auto">Car</NavLink>
          <NavLink to="/insurance/life">Life</NavLink>
          <NavLink to="/claims">Claims</NavLink>
          <NavLink to="/help">Help</NavLink>
        </nav>
        <div className="actions">
          <a className="button ghost" href="/auth/login">Sign in</a>
          <Link className="button" to="/register">Get started</Link>
        </div>
      </div>
    </header>
  );
}

function Footer() {
  return (
    <footer className="site-footer">
      <div className="wrap footer-grid">
        <div>
          <div className="brand-link"><Logo size={22} /> <span>{BRAND.name}</span></div>
          <p className="muted small">{BRAND.tagline}.</p>
          <p className="muted small">Demonstration application. {BRAND.name} is a fictional insurer, and no real cover is provided.</p>
        </div>
        <div><h4>Insurance</h4><Link to="/insurance/home">Home</Link><Link to="/insurance/auto">Car</Link><Link to="/insurance/life">Life</Link></div>
        <div><h4>Support</h4><Link to="/claims">Making a claim</Link><Link to="/help">Help centre</Link><Link to="/help#glossary">Glossary</Link></div>
        <div><h4>Account</h4><a href="/auth/login">Sign in</a><Link to="/register">Create an account</Link></div>
      </div>
    </footer>
  );
}

function Section({ title, kicker, children, tone }: { title: string; kicker?: string; children: ReactNode; tone?: "sand" | "ink" }) {
  return (
    <section className={`band${tone ? ` ${tone}` : ""}`}>
      <div className="wrap">
        {kicker && <div className="kicker">{kicker}</div>}
        <h2 className="display">{title}</h2>
        {children}
      </div>
    </section>
  );
}

function Faq({ items }: { items: typeof FAQS }) {
  return (
    <div className="faq">
      {items.map((f) => (
        <details key={f.q}>
          <summary>{f.q}</summary>
          <p>{f.a}</p>
        </details>
      ))}
    </div>
  );
}

function ClaimTimeline() {
  return (
    <ol className="timeline">
      {CLAIM_STEPS.map((s, i) => (
        <li key={s.title}>
          <span className="dot">{i + 1}</span>
          <div>
            <h3>{s.title}</h3>
            <p>{s.body}</p>
            <span className="muted small"><ClockIcon size={14} /> {s.time}</span>
          </div>
        </li>
      ))}
    </ol>
  );
}

// ------------------------------------------------------------------------------------------------ pages
function HomePage() {
  const { items, error } = useProducts();
  return (
    <>
      <section className="hero">
        <div className="wrap hero-grid">
          <div>
            <div className="kicker">Home · Car · Life</div>
            <h1 className="display">Insurance that explains itself.</h1>
            <p className="lede">See your price change as you choose your cover, read exactly what's included, and follow every claim from your phone.</p>
            <ul className="ticks">
              <li><CheckIcon size={18} /> Every quote shows how its price was calculated</li>
              <li><CheckIcon size={18} /> Track claims step by step, with a claims assistant to help you file</li>
              <li><CheckIcon size={18} /> One payment, one charge, even if you click twice</li>
            </ul>
          </div>
          {error ? <div className="state error">Prices are unavailable right now. Please try again shortly.</div> : items ? <Estimator products={items} compact /> : <div className="estimator skeleton" aria-busy="true">Loading prices…</div>}
        </div>
      </section>

      <Section title="Choose your cover" kicker="Products">
        <div className="product-grid">
          {(["home", "auto", "life"] as ProductSlug[]).map((slug) => {
            const p = bySlug(items, slug);
            const Icon = PRODUCT_ICON[slug];
            return (
              <Link key={slug} to={`/insurance/${slug}`} className="product-card">
                <span className="icon-badge"><Icon size={26} /></span>
                <h3>{p?.name ?? "…"}</h3>
                <p>{PRODUCT_COPY[slug].lede}</p>
                {p && <p className="muted small">Cover from {money(p.bounds.minSumInsured)} to {money(p.bounds.maxSumInsured)}</p>}
                <span className="more">Explore cover <ArrowIcon size={16} /></span>
              </Link>
            );
          })}
        </div>
      </Section>

      <Section title="How it works" kicker="Three steps" tone="sand">
        <div className="steps">
          {HOW_IT_WORKS.map((s, i) => (
            <div key={s.title} className="step"><span className="num">{i + 1}</span><h3>{s.title}</h3><p>{s.body}</p></div>
          ))}
        </div>
      </Section>

      <Section title="When something goes wrong" kicker="Claims">
        <div className="split">
          <ClaimTimeline />
          <div className="callout">
            <SparkIcon size={28} />
            <h3>Not sure what to say? Ask the claims assistant.</h3>
            <p>Describe what happened in your own words. The assistant asks for anything missing and fills in the claim form for you to check and submit. An assessor makes every decision.</p>
            <Link to="/claims" className="button ghost">How claims work</Link>
          </div>
        </div>
      </Section>

      <Section title="Questions, answered" kicker="Help centre" tone="sand">
        <Faq items={FAQS.filter((_, i) => i % 3 === 0)} />
        <p><Link to="/help" className="more">All questions <ArrowIcon size={16} /></Link></p>
      </Section>

      <section className="cta-band">
        <div className="wrap row-between">
          <h2 className="display">Ready when you are.</h2>
          <Link className="button light" to="/register">Create your account</Link>
        </div>
      </section>
    </>
  );
}

function ProductPage() {
  const { slug = "home" } = useParams();
  const s = (["home", "auto", "life"].includes(slug) ? slug : "home") as ProductSlug;
  const { items, error } = useProducts();
  const p = bySlug(items, s);
  const copy = PRODUCT_COPY[s];
  const Icon = PRODUCT_ICON[s];
  const ages = useMemo(() => (p ? (p.pricing.ageBands as { minAge: number; maxAge: number; factor: number }[]) : []), [p]);
  const maxFactor = Math.max(...ages.map((a) => a.factor), 1);

  if (error) return <div className="wrap"><div className="state error">Product information is unavailable right now.</div></div>;
  if (!p) return <div className="wrap"><div className="state loading" aria-busy="true">Loading…</div></div>;
  return (
    <>
      <section className="hero slim">
        <div className="wrap hero-grid">
          <div>
            <div className="kicker"><Icon size={16} /> {p.name}</div>
            <h1 className="display">{copy.headline}</h1>
            <p className="lede">{copy.lede}</p>
            <p className="muted">Who it's for: {copy.who}</p>
          </div>
          <Estimator key={s} products={items!} initial={s} />
        </div>
      </section>

      <Section title="What's covered" kicker="Coverage">
        <div className="cover-grid">
          {p.coverages.map((c: Product) => (
            <div key={c.code} className="cover-card">
              <div className="row-between">
                <h3>{c.name}</h3>
                <span className={`pill ${c.required ? "inc" : "opt"}`}>{c.required ? "Included" : `Optional · +${money(c.premium)}/yr`}</span>
              </div>
              <p>{COVERAGE_EXPLAINERS[c.code] ?? c.description}</p>
            </div>
          ))}
        </div>
        <div className="not-covered">
          <h3><XIcon size={18} /> Not covered</h3>
          <ul>{copy.notCovered.map((n) => <li key={n}>{n}</li>)}</ul>
        </div>
      </Section>

      <Section title="What affects your price" kicker="Transparent pricing" tone="sand">
        <p className="lede">Your price starts at <strong>{money(p.pricing.baseRatePerThousand * 100)}</strong> a year for every {money(100_000)} of cover. These factors then adjust it:</p>
        <div className="factor-grid">
          <div className="factor">
            <h3>Age</h3>
            {ages.map((a) => (
              <div key={a.minAge} className="bar-row">
                <span>{a.minAge}–{a.maxAge}</span>
                <span className="bar"><span style={{ width: `${(a.factor / maxFactor) * 100}%` }} /></span>
                <span className="muted small">{pct(a.factor)}</span>
              </div>
            ))}
          </div>
          {Object.entries(p.pricing.riskFactors as Record<string, Record<string, number>>).map(([k, values]) => (
            <div key={k} className="factor">
              <h3>{FACTOR_EXPLAINERS[k]?.label ?? k}</h3>
              <p className="muted small">{FACTOR_EXPLAINERS[k]?.why}</p>
              {Object.entries(values).map(([v, f]) => (
                <div key={v} className="row-between"><span>{FACTOR_EXPLAINERS[k]?.values?.[v] ?? v}</span><strong>{pct(f)}</strong></div>
              ))}
            </div>
          ))}
          <div className="factor">
            <h3>Term length</h3>
            {Object.entries(p.pricing.termFactors as Record<string, number>).map(([t, f]) => (
              <div key={t} className="row-between"><span>{Number(t) >= 24 ? `${Number(t) / 12} years` : `${t} months`}</span><strong>{pct(f)}</strong></div>
            ))}
          </div>
        </div>
      </Section>

      <Section title="Limits at a glance" kicker="The fine print, up front">
        <dl className="facts">
          <div><dt>Cover amount</dt><dd>{money(p.bounds.minSumInsured)} – {money(p.bounds.maxSumInsured)}</dd></div>
          <div><dt>Applicant age</dt><dd>{p.bounds.minAge} – {p.bounds.maxAge}</dd></div>
          <div><dt>Terms</dt><dd>{p.bounds.allowedTermMonths.map((t: number) => (t >= 24 ? `${t / 12} yrs` : `${t} mo`)).join(" · ")}</dd></div>
          <div><dt>Quote valid for</dt><dd>30 days</dd></div>
        </dl>
      </Section>

      <section className="cta-band">
        <div className="wrap row-between">
          <h2 className="display">Get your {p.name} quote.</h2>
          <Link className="button light" to="/register">Create your account</Link>
        </div>
      </section>
    </>
  );
}

function ClaimsPage() {
  return (
    <>
      <section className="hero slim">
        <div className="wrap">
          <div className="kicker"><ClaimIcon size={16} /> Claims</div>
          <h1 className="display">Making a claim, step by step.</h1>
          <p className="lede">File online in minutes and follow your claim at every stage. If you have an agent, they can file and follow it for you.</p>
          <a className="button" href="/auth/login">Sign in to start a claim</a>
        </div>
      </section>
      <Section title="What happens next" kicker="The process">
        <ClaimTimeline />
      </Section>
      <Section title="Have these ready" kicker="Checklist" tone="sand">
        <ul className="checklist">{CLAIM_CHECKLIST.map((c) => <li key={c}><CheckIcon size={18} /> {c}</li>)}</ul>
      </Section>
      <Section title="Claims questions" kicker="Help">
        <Faq items={FAQS.filter((f) => f.topic === "claims")} />
      </Section>
    </>
  );
}

function HelpPage() {
  const [topic, setTopic] = useState<"all" | (typeof FAQS)[number]["topic"]>("all");
  return (
    <>
      <section className="hero slim">
        <div className="wrap">
          <div className="kicker">Help centre</div>
          <h1 className="display">How can we help?</h1>
          <div className="tabs" role="tablist" aria-label="Topic">
            {(["all", "buying", "claims", "billing", "account"] as const).map((t) => (
              <button key={t} role="tab" aria-selected={topic === t} className={topic === t ? "tab active" : "tab"} onClick={() => setTopic(t)}>{t[0]!.toUpperCase() + t.slice(1)}</button>
            ))}
          </div>
        </div>
      </section>
      <Section title={topic === "all" ? "Frequently asked questions" : `${topic[0]!.toUpperCase() + topic.slice(1)} questions`}>
        <Faq items={FAQS.filter((f) => topic === "all" || f.topic === topic)} />
      </Section>
      <section className="band sand" id="glossary">
        <div className="wrap">
          <h2 className="display">Glossary</h2>
          <dl className="facts">{GLOSSARY.map((g) => <div key={g.term}><dt>{g.term}</dt><dd>{g.def}</dd></div>)}</dl>
        </div>
      </section>
    </>
  );
}

function RegisterPage() {
  const [form, setForm] = useState({ displayName: "", email: "", password: "" });
  const [state, setState] = useState<{ busy?: boolean; error?: any; done?: boolean }>({});
  const submit = async () => {
    setState({ busy: true });
    try {
      await getJson("/identity/v1/registrations", form);
      setState({ done: true });
    } catch (e: any) {
      setState({ error: e.problem ?? { detail: e.message } });
    }
  };
  return (
    <section className="hero slim">
      <div className="wrap narrow">
        <div className="auth-card">
          <ShieldIcon size={32} />
          {state.done ? (
            <>
              <h1 className="display">You're all set.</h1>
              <p>Your account for <strong>{form.email}</strong> is ready. Sign in to get your first quote.</p>
              <a className="button" href="/auth/login">Sign in</a>
            </>
          ) : (
            <>
              <h1 className="display">Create your account</h1>
              <p className="muted">Quotes, policies and claims in one place.</p>
              <form className="form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
                <label>Full name<input required maxLength={120} autoComplete="name" value={form.displayName} onChange={(e) => setForm({ ...form, displayName: e.target.value })} /></label>
                <label>Email<input required type="email" autoComplete="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
                <label>Password<input required type="password" minLength={12} autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
                  <span className="muted small">At least 12 characters, with letters and numbers.</span>
                </label>
                {state.error && (
                  <div className="state error" role="alert">
                    {state.error.code === "CONFLICT" ? "An account with this email already exists. Try signing in." : state.error.detail}
                    {state.error.errors?.length ? <ul>{state.error.errors.map((x: any) => <li key={x.message}>{x.message}</li>)}</ul> : null}
                  </div>
                )}
                <button disabled={state.busy}>{state.busy ? "Creating…" : "Create account"}</button>
              </form>
              <p className="muted small">Already have an account? <a href="/auth/login">Sign in</a></p>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

export function PublicSite() {
  return (
    <div className="site">
      <Header />
      <main>
        <Routes>
          <Route path="/" element={<HomePage />} />
          <Route path="/insurance/:slug" element={<ProductPage />} />
          <Route path="/claims" element={<ClaimsPage />} />
          <Route path="/help" element={<HelpPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="*" element={<HomePage />} />
        </Routes>
      </main>
      <Footer />
    </div>
  );
}

/** Reads (once) the selections a visitor made in the public estimator, to prefill their first quote after sign-in. */
export function takePendingQuote(): (Inputs & { productId: string }) | null {
  try {
    const raw = sessionStorage.getItem(PENDING_QUOTE_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(PENDING_QUOTE_KEY);
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export { SLUG_BY_CODE };
