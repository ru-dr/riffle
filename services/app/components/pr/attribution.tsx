"use client";
// The attribution graph of the PR page (ADR 0035): every input the model read, on the outer ring and
// grouped by feature family, feeding the group hubs, the three outcomes and, at the centre, the rank.
// Edge width is how hard a part pushed; green raised the rank, red lowered it. The largest inputs are
// labelled outside the ring with leader lines. A client component only for the hover and focus
// tooltips: the numbers are also in the table under "Show the numbers", which needs no pointer.
import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import {
  arc,
  arcReversed,
  curve,
  GROUP_SHORT,
  GROUP_TAG,
  OUTCOME_LABEL,
  OUTCOMES,
  radialLayout,
  RADIAL,
  signed,
  width,
  wrap,
  type Attribution,
  type GroupId,
  type Outcome,
  type Point,
} from "@/lib/attribution";

// ------------------------------------------------------------------ theme (light and dark)

const STYLE = `
.rf-attr{--a-bg0:#eef0ff;--a-bg1:var(--color-surface);--a-ring:rgba(39,24,126,.13);--a-ink:#16171d;--a-muted:#4a4552;
--a-up:#0f7a4f;--a-down:#b4232c;--a-halo:#ffffff;--a-glow:rgba(76,94,224,.0);--a-core0:#5d6cf0;--a-core1:#27187E;
--g-size:#3f4fcf;--g-tests:#0b7f79;--g-history:#5b5fc7;--g-author:#8a3fd1;--g-checks:#a8540f;--g-text:#3d63b8;--g-other:#6f6877;
--o-clean:#0f7a4f;--o-rework:#9a6a12;--o-nowhere:#7d7787}
@media (prefers-color-scheme:dark){.rf-attr{--a-bg0:#1b1d42;--a-bg1:var(--color-surface);--a-ring:rgba(174,184,254,.14);--a-ink:#f4f4fb;
--a-muted:rgba(242,241,244,.74);--a-up:#4fd18f;--a-down:#ff7a70;--a-halo:#15161d;--a-glow:rgba(117,139,253,.55);--a-core0:#9aa6ff;--a-core1:#27187E;
--g-size:#8b9bff;--g-tests:#43d3cb;--g-history:#b7c0ff;--g-author:#cf9bff;--g-checks:#f2a861;--g-text:#7fa2ff;--g-other:#a3a1ab;
--o-clean:#4fbf84;--o-rework:#e3b04b;--o-nowhere:#9c99a8}}
.rf-attr .halo{paint-order:stroke;stroke:var(--a-halo);stroke-width:5px;stroke-linejoin:round}
.rf-attr .glow{filter:drop-shadow(0 0 3px var(--a-glow))}
.rf-attr .flow{stroke-dasharray:1.5 13;animation:rf-flow 1.8s linear infinite}
@keyframes rf-flow{to{stroke-dashoffset:-14.5}}
@media (prefers-reduced-motion:reduce){.rf-attr .flow{animation:none;display:none}}
.rf-attr [data-tip]:focus-visible{outline:2px solid var(--a-ink);outline-offset:2px}
`;

const G = (g: GroupId) => `var(--g-${g})`;
const O = (o: Outcome) => `var(--o-${o === "p_lands_clean" ? "clean" : o === "p_lands_after_rework" ? "rework" : "nowhere"})`;
const UP = "var(--a-up)";
const DOWN = "var(--a-down)";

// ------------------------------------------------------------------ tooltip

function useTip() {
  const ref = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ x: number; y: number; content: ReactNode } | null>(null);
  const show = useCallback((e: React.MouseEvent | React.FocusEvent, content: ReactNode) => {
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    if ("clientX" in e && e.clientX) {
      setTip({ x: e.clientX - box.left, y: e.clientY - box.top, content });
    } else {
      const r = (e.currentTarget as Element).getBoundingClientRect();
      setTip({ x: r.left + r.width / 2 - box.left, y: r.bottom - box.top, content });
    }
  }, []);
  const hide = useCallback(() => setTip(null), []);
  const width = ref.current?.clientWidth ?? 800;
  const layer = tip ? (
    <div
      role="presentation"
      className="pointer-events-none absolute z-20 w-max max-w-[20rem] rounded-md border bg-raised px-3 py-2 text-[12.5px] leading-5 text-nickel shadow-pop"
      style={{ left: Math.max(8, Math.min(tip.x + 14, width - 330)), top: tip.y + 16 }}
    >
      {tip.content}
    </div>
  ) : null;
  const bind = (content: ReactNode, focusable = true) => ({
    onMouseMove: (e: React.MouseEvent) => show(e, content),
    onMouseLeave: hide,
    ...(focusable ? { onFocus: (e: React.FocusEvent) => show(e, content), onBlur: hide, tabIndex: 0, "data-tip": "" } : {}),
  });
  return { ref, layer, bind };
}

const pp = (v: number) => `${signed(v * 100, 1)} pp`;

function Title({ children, sub }: { children: ReactNode; sub?: ReactNode }) {
  return (
    <p className="font-medium text-ink">
      {children}
      {sub ? <span className="font-normal text-grey"> · {sub}</span> : null}
    </p>
  );
}

function Parts({ p }: { p: Point }) {
  return (
    <dl className="mt-1 grid grid-cols-[auto_auto] gap-x-3 tabular">
      {OUTCOMES.map((o) => (
        <div key={o} className="contents">
          <dt className="flex items-center gap-1.5 text-grey">
            <span className="h-2 w-2 rounded-full" style={{ background: O(o) }} aria-hidden />
            {OUTCOME_LABEL[o]}
          </dt>
          <dd className="text-right text-ink">{pp(p[o])}</dd>
        </div>
      ))}
    </dl>
  );
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

// ------------------------------------------------------------------ the graph

export function AttributionGraph({ a, modelVersion }: { a: Attribution; modelVersion: string }) {
  const tip = useTip();
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");
  const L = radialLayout(a);
  const S = RADIAL;
  const moved = a.final.rank - a.base.rank;
  const hubOf = new Map(L.hubs.map((h) => [h.group, h]));
  const maxShift = Math.max(1e-9, ...a.groups.flatMap((g) => OUTCOMES.map((o) => Math.abs(g[o]))));
  const W = 525;
  const H = 322;

  return (
    <div ref={tip.ref} className="rf-attr relative">
      <style>{STYLE}</style>
      {tip.layer}

      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 text-[13px] text-nickel">
        <p>
          A typical PR starts at <b className="font-mono font-semibold text-ink tabular">{a.base.rank.toFixed(2)}</b>; this one
          ends at <b className="font-mono font-semibold text-ink tabular">{a.final.rank.toFixed(2)}</b> (
          <span className="font-mono tabular" style={{ color: moved >= 0 ? UP : DOWN }}>
            {signed(moved, 2)}
          </span>
          ).
        </p>
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-grey">
          <span className="flex items-center gap-1.5">
            <span className="h-[3px] w-5 rounded-full" style={{ background: UP }} aria-hidden /> raised the rank
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-[3px] w-5 rounded-full" style={{ background: DOWN }} aria-hidden /> lowered it
          </span>
          <span>width: how hard it pushed</span>
        </p>
      </div>

      <div
        className="mt-3 overflow-x-auto rounded-lg border"
        style={{ background: "radial-gradient(ellipse at center, var(--a-bg0) 0%, var(--a-bg1) 62%)" }}
      >
        <svg
          viewBox={`${-W} ${-H} ${W * 2} ${H * 2}`}
          className="block w-full min-w-[44rem]"
          role="img"
          aria-labelledby={`t-${uid}`}
          style={{ fontFamily: "var(--font-sans)" }}
        >
          <title id={`t-${uid}`}>
            {`Attribution graph: ${a.n_features} inputs in ${L.hubs.length} groups, through three outcomes, to the rank ${a.final.rank.toFixed(2)}. The table below has the numbers.`}
          </title>
          <defs>
            <radialGradient id={`core-${uid}`}>
              <stop offset="0%" stopColor="var(--a-core0)" />
              <stop offset="100%" stopColor="var(--a-core1)" />
            </radialGradient>
            <radialGradient id={`halo-${uid}`}>
              <stop offset="55%" stopColor="var(--a-core0)" stopOpacity="0.35" />
              <stop offset="100%" stopColor="var(--a-core0)" stopOpacity="0" />
            </radialGradient>
            <path id={`fx-${uid}`} d={arcReversed(S.core + 27, Math.PI * 0.08, Math.PI * 0.92)} />
          </defs>

          {/* Rings */}
          {[S.ring, S.hub, S.inner + 34].map((r, i) => (
            <circle key={r} r={r} fill="none" stroke="var(--a-ring)" strokeDasharray={i ? "2 7" : "1 4"} />
          ))}

          {/* Group bands on the outer ring */}
          {L.hubs.map((h) => (
            <path key={`band-${h.group}`} d={arc(S.ring + 12, h.a0, h.a1)} stroke={G(h.group)} strokeWidth={4} strokeLinecap="round" fill="none" opacity={0.9} />
          ))}

          {/* Inputs -> group hubs: faint ones first, the labelled ones on top */}
          <g>
            {L.nodes
              .filter((n) => !n.named)
              .map((n) => {
                const h = hubOf.get(n.group)!;
                const strength = Math.sqrt(Math.abs(n.rank) / L.maxAbs);
                return (
                  <path
                    key={`e-${n.feature}`}
                    d={curve(n.x, n.y, h.x, h.y, 0.72)}
                    stroke={n.rank >= 0 ? UP : DOWN}
                    strokeWidth={width(n.rank, L.maxAbs, 7, 0.45)}
                    strokeOpacity={0.1 + strength * 0.55}
                    fill="none"
                    {...tip.bind(
                      <>
                        <Title sub={GROUP_SHORT[n.group]}>
                          <code className="font-mono text-[12px]">{n.feature}</code>
                        </Title>
                        <p className="tabular">Rank {signed(n.rank)}</p>
                      </>,
                      false,
                    )}
                  />
                );
              })}
          </g>
          <g className="glow">
            {L.nodes
              .filter((n) => n.named)
              .map((n) => {
                const h = hubOf.get(n.group)!;
                const d = curve(n.x, n.y, h.x, h.y, 0.72);
                return (
                  <g key={`e-${n.feature}`}>
                    <path d={d} stroke={n.rank >= 0 ? UP : DOWN} strokeWidth={width(n.rank, L.maxAbs, 7, 0.45)} strokeOpacity={0.88} fill="none" strokeLinecap="round" />
                    <path d={d} stroke="var(--a-halo)" strokeWidth={1.6} strokeOpacity={0.85} fill="none" className="flow" strokeLinecap="round" />
                  </g>
                );
              })}
          </g>

          {/* Group hubs -> outcomes */}
          <g className="glow">
            {a.groups.flatMap((g) => {
              const h = hubOf.get(g.group);
              if (!h) return [];
              return L.outcomes
                .filter((o) => Math.abs(g[o.outcome]) > 1e-6)
                .map((o) => {
                  const v = g[o.outcome];
                  const toward = v > 0;
                  const d = curve(h.x, h.y, o.x, o.y, 0.6);
                  return (
                    <path
                      key={`h-${g.group}-${o.outcome}`}
                      d={d}
                      stroke={O(o.outcome)}
                      strokeWidth={0.6 + Math.sqrt(Math.abs(v) / maxShift) * 7}
                      strokeOpacity={toward ? 0.62 : 0.32}
                      strokeDasharray={toward ? undefined : "3 4"}
                      fill="none"
                      {...tip.bind(
                        <>
                          <Title>
                            {GROUP_SHORT[g.group]} → {OUTCOME_LABEL[o.outcome]}
                          </Title>
                          <p className="tabular">
                            Moved {pp(Math.abs(v)).slice(1)} {toward ? "toward" : "away from"} {OUTCOME_LABEL[o.outcome].toLowerCase()}
                          </p>
                        </>,
                        false,
                      )}
                    />
                  );
                });
            })}
          </g>

          {/* Outcomes -> core */}
          <g className="glow">
            {L.outcomes.map((o) => (
              <g key={`c-${o.outcome}`}>
                <line x1={o.x} y1={o.y} x2={0} y2={0} stroke={O(o.outcome)} strokeWidth={2 + o.p * 16} strokeOpacity={o.outcome === "p_goes_nowhere" ? 0.18 : 0.5} strokeLinecap="round" />
                {o.outcome !== "p_goes_nowhere" && <line x1={o.x} y1={o.y} x2={0} y2={0} stroke="var(--a-halo)" strokeWidth={1.4} className="flow" />}
              </g>
            ))}
          </g>

          {/* Input nodes */}
          {L.nodes.map((n) =>
            n.named ? (
              <circle
                key={`n-${n.feature}`}
                cx={n.x}
                cy={n.y}
                r={5.5}
                fill={n.rank >= 0 ? UP : DOWN}
                stroke="var(--a-halo)"
                strokeWidth={2}
                aria-label={`${n.named.label}: ${n.named.display}, rank ${signed(n.rank)}`}
                {...tip.bind(
                  <>
                    <Title sub={GROUP_SHORT[n.group]}>{n.named.label}</Title>
                    <p>
                      Value <span className="font-medium text-ink">{n.named.display}</span>{" "}
                      <code className="ml-1 font-mono text-[11px] text-grey">{n.feature}</code>
                    </p>
                    <p className="tabular">Rank {signed(n.rank)}</p>
                    <Parts p={n.named} />
                  </>,
                )}
              />
            ) : (
              <circle key={`n-${n.feature}`} cx={n.x} cy={n.y} r={1.9} fill={G(n.group)} opacity={0.8} />
            ),
          )}

          {/* Hubs and their group names */}
          {L.hubs.map((h) => {
            const net = h.part?.rank ?? 0;
            return (
              <g key={`hub-${h.group}`}>
                <circle
                  cx={h.x}
                  cy={h.y}
                  r={9}
                  fill="var(--a-halo)"
                  stroke={G(h.group)}
                  strokeWidth={3.5}
                  aria-label={`${h.label}: ${h.count} inputs, rank ${signed(net)}`}
                  {...tip.bind(
                    <>
                      <Title sub={`${h.count} inputs`}>{h.part?.label ?? h.label}</Title>
                      <p className="tabular">Rank {signed(net)}</p>
                      {h.part && <Parts p={h.part} />}
                    </>,
                  )}
                />
              </g>
            );
          })}

          {/* Outcomes */}
          {L.outcomes.map((o) => {
            const below = o.outcome === "p_goes_nowhere";
            const tx = o.x;
            const ty = below ? o.y + o.r + 22 : o.y - o.r - 9;
            return (
              <g key={`o-${o.outcome}`}>
                <circle
                  cx={o.x}
                  cy={o.y}
                  r={o.r}
                  fill="var(--a-halo)"
                  stroke={O(o.outcome)}
                  strokeWidth={4}
                  aria-label={`${OUTCOME_LABEL[o.outcome]}: ${Math.round(o.p * 100)}%`}
                  {...tip.bind(
                    <>
                      <Title>{OUTCOME_LABEL[o.outcome]}</Title>
                      <p className="tabular">
                        {Math.round(a.base[o.outcome] * 100)}% for a typical PR, {Math.round(o.p * 100)}% for this one. It counts{" "}
                        {o.outcome === "p_lands_clean" ? "fully" : o.outcome === "p_lands_after_rework" ? "60%" : "nothing"} in the rank.
                      </p>
                    </>,
                  )}
                />
                <text x={tx} y={ty} textAnchor="middle" className="halo" style={{ fontSize: 18, fontWeight: 650, fill: O(o.outcome) }}>
                  {OUTCOME_LABEL[o.outcome]}{" "}
                  <tspan style={{ fontFamily: "var(--font-mono)", fill: "var(--a-ink)" }}>{Math.round(o.p * 100)}%</tspan>
                </text>
              </g>
            );
          })}

          {/* Core */}
          <circle r={S.core + 34} fill={`url(#halo-${uid})`} />
          <circle
            r={S.core}
            fill={`url(#core-${uid})`}
            stroke="var(--a-core0)"
            strokeWidth={1.5}
            aria-label={`Rank ${a.final.rank.toFixed(2)}`}
            {...tip.bind(
              <>
                <Title>Rank {a.final.rank.toFixed(3)}</Title>
                <p className="tabular">
                  = p(clean) + 0.6 · p(rework) = {a.final.p_lands_clean.toFixed(3)} + 0.6 · {a.final.p_lands_after_rework.toFixed(3)}
                </p>
                <p className="text-grey">A typical PR: {a.base.rank.toFixed(3)}.</p>
              </>,
            )}
          />
          <circle r={S.core - 7} fill="none" stroke="#ffffff" strokeOpacity={0.25} strokeDasharray="2 4" pointerEvents="none" />
          <text y={-21} textAnchor="middle" pointerEvents="none" style={{ fontSize: 13, fontWeight: 600, letterSpacing: "0.16em", fill: "#e3e6ff" }}>
            RANK
          </text>
          <text y={21} textAnchor="middle" pointerEvents="none" style={{ fontSize: 46, fontWeight: 700, fill: "#ffffff", fontFamily: "var(--font-mono)", letterSpacing: "-0.02em" }}>
            {a.final.rank.toFixed(2)}
          </text>
          <text pointerEvents="none" style={{ fontSize: 15, fontWeight: 500, fill: "var(--a-ink)", letterSpacing: "0.02em" }} className="halo">
            <textPath href={`#fx-${uid}`} startOffset="50%" textAnchor="middle">
              p(clean) + 0.6 · p(rework)
            </textPath>
          </text>

          {/* Labels of the largest inputs, outside the ring, with leaders */}
          {L.labels.map((l) => {
            const n = l.node;
            const f = n.named!;
            const right = l.side === "right";
            const textX = l.x + (right ? 8 : -8);
            const lines = wrap(f.label, 24);
            return (
              <g key={`l-${n.feature}`} pointerEvents="none">
                <polyline
                  points={`${n.x.toFixed(1)},${n.y.toFixed(1)} ${l.elbowX.toFixed(1)},${l.elbowY.toFixed(1)} ${l.x.toFixed(1)},${l.y.toFixed(1)}`}
                  fill="none"
                  stroke="var(--a-muted)"
                  strokeOpacity={0.55}
                  strokeWidth={1}
                />
                <circle cx={l.x} cy={l.y} r={2} fill="var(--a-muted)" />
                <text x={textX} y={l.y} textAnchor={right ? "start" : "end"} className="halo">
                  <tspan x={textX} dy={lines[1] ? "-0.75em" : "-0.25em"} style={{ fontSize: 19, fontWeight: 550, fill: "var(--a-ink)" }}>
                    {lines[0]}
                  </tspan>
                  {lines[1] && (
                    <tspan x={textX} dy="1.1em" style={{ fontSize: 19, fontWeight: 550, fill: "var(--a-ink)" }}>
                      {lines[1]}
                    </tspan>
                  )}
                  <tspan x={textX} dy="1.15em" style={{ fontSize: 17, fontFamily: "var(--font-mono)" }}>
                    <tspan style={{ fill: "var(--a-muted)" }}>{clip(f.display, 12)} </tspan>
                    <tspan style={{ fill: n.rank >= 0 ? UP : DOWN, fontWeight: 600 }}>{signed(n.rank)}</tspan>
                  </tspan>
                </text>
              </g>
            );
          })}
          {/* Group names along their arcs, over the leaders (their halo masks the crossings) */}
          {L.hubs.map((h) => {
            const lower = Math.sin(h.angle) > 0.05;
            const r = lower ? S.ring + 36 : S.ring + 22;
            const net = h.part?.rank ?? 0;
            return (
              <g key={`gl-${h.group}`} pointerEvents="none">
                <path id={`gp-${uid}-${h.group}`} d={lower ? arcReversed(r, h.a0 - 0.3, h.a1 + 0.3) : arc(r, h.a0 - 0.3, h.a1 + 0.3)} fill="none" />
                <text className="halo" style={{ fontSize: 16, fontWeight: 700, letterSpacing: "0.08em", fill: G(h.group) }}>
                  <textPath href={`#gp-${uid}-${h.group}`} startOffset="50%" textAnchor="middle">
                    {GROUP_TAG[h.group]}
                    <tspan style={{ fontFamily: "var(--font-mono)", fontWeight: 600, letterSpacing: 0, fill: net >= 0 ? UP : DOWN }}> {signed(net)}</tspan>
                  </textPath>
                </text>
              </g>
            );
          })}
        </svg>
      </div>
      <p className="mt-2 text-[12px] leading-5 text-grey">
        Outer ring: all {a.n_features} inputs of <code className="font-mono text-[11.5px]">{modelVersion}</code>, by group; the{" "}
        {L.labels.length} that moved the rank most are named. Middle: the groups, and how they moved probability toward
        (solid) or away from (dashed) each outcome. Centre: the rank. Measured on the model&apos;s LightGBM part; the
        other members and the calibration add {signed(a.blend.rank)}.
      </p>

      <details className="mt-3 rounded-md border">
        <summary className="flex cursor-pointer select-none items-center gap-2 px-3 py-2 text-[13px] text-nickel hover:text-ink">
          <svg viewBox="0 0 16 16" className="chev h-3 w-3 text-grey transition-transform" aria-hidden>
            <path d="M6 3l5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.6" />
          </svg>
          Show the numbers
        </summary>
        <NumbersTable a={a} />
      </details>
    </div>
  );
}

function NumbersTable({ a }: { a: Attribution }) {
  const row = (key: string, label: ReactNode, value: string, p: Point, total = false) => (
    <tr key={key} className={total ? "font-medium text-ink" : ""}>
      <th scope="row" className="py-1.5 pr-3 text-left font-normal">
        {label}
        {value && <span className="ml-1.5 font-mono text-[11px] text-grey">{value}</span>}
      </th>
      <td className="px-2 text-right">{total ? p.rank.toFixed(3) : signed(p.rank)}</td>
      {OUTCOMES.map((o) => (
        <td key={o} className="px-2 text-right">
          {total ? `${(p[o] * 100).toFixed(1)}%` : pp(p[o])}
        </td>
      ))}
    </tr>
  );
  return (
    <div className="overflow-x-auto border-t px-3 py-2">
      <table className="w-full min-w-[36rem] text-[12px] text-nickel tabular">
        <caption className="sr-only">Every part of this PR&apos;s rank and outcome probabilities; they add up to the final row</caption>
        <thead className="text-grey">
          <tr>
            <th scope="col" className="py-1.5 text-left font-normal">
              Part
            </th>
            <th scope="col" className="px-2 text-right font-normal">
              Rank
            </th>
            {OUTCOMES.map((o) => (
              <th key={o} scope="col" className="px-2 text-right font-normal">
                {OUTCOME_LABEL[o]}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y">
          {row("base", "A typical PR", "", a.base, true)}
          {a.features.map((f) => row(f.feature, f.label, f.display, f))}
          {row("other", `${a.other.count} other inputs together`, "", a.other)}
          {row("blend", "Rest of the blend and calibration", "", a.blend)}
          {row("final", "This PR", "", a.final, true)}
        </tbody>
      </table>
    </div>
  );
}
