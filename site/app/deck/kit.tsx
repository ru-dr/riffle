import type { CSSProperties, ReactNode } from "react";
import { Lockup, Mark } from "@/components/brand";
import { StatusTag } from "@/components/home/sections";
import { T } from "@/components/home/tokens";
import type { CodeLine, TokenKind } from "@/components/home/data";

// Building blocks for the pipeline walkthrough deck (app/deck). Every colour
// and class comes from the site itself: tokens.ts, the rf-* primitives in
// globals.css, the brand marks and the home page's StatusTag. A slide is a
// fixed 1280 x 720 box; the print rules in page.tsx turn each into one page.

export const LINE = "border-[color:var(--rf-stroke)]";
export const H = "font-geist font-medium tracking-[-0.03em] leading-[1.08]";
export const LABEL = "font-mono text-[11px] uppercase tracking-[0.06em]";
export const NAV = ["Overview", "Miner", "Airflow", "Monitoring", "Versioning", "Bias"] as const;

const TOKEN: Record<TokenKind, CSSProperties> = {
  cmd: { color: "#ffffff", fontWeight: 600 },
  key: { color: "#e7e6ea" },
  dim: { color: "#8b8993" },
  val: { color: "#8ab4ff" },
  str: { color: "#6ee7d8" },
  ok: { color: "#3fb950" },
  warn: { color: "#f0b35a" },
};

export function Slide({
  dark = false,
  n,
  total,
  active = 0,
  presenter,
  numberInFooter = false,
  numberOnArt = false,
  children,
}: {
  dark?: boolean;
  numberInFooter?: boolean;
  /** The number sits on the streak texture: white, with a soft shadow. */
  numberOnArt?: boolean;
  n: number;
  total: number;
  active?: number;
  presenter?: number;
  children: ReactNode;
}) {
  const ink = dark ? T.darkInk : T.ink;
  const grey = dark ? T.darkGrey : T.grey;
  return (
    <section
      data-riffle-light={dark ? undefined : ""}
      data-surface={dark ? "dark" : undefined}
      className="slide relative font-geist"
      style={
        {
          width: 1280,
          height: 720,
          backgroundColor: dark ? T.darkBg : T.paper,
          color: ink,
          "--rf-stroke": dark ? T.nickel : T.stroke,
        } as CSSProperties
      }
    >
      <div className={`relative mx-4 flex h-full flex-col border-x ${LINE}`}>
        <header className="flex h-16 shrink-0 items-center gap-10 px-8">
          <Lockup aria-hidden="true" className="h-[26px] w-auto" style={{ color: ink }} />
          <nav className="flex gap-8 text-[14px]">
            {NAV.map((item, i) => (
              <span key={item} style={{ color: i + 1 === active ? ink : grey, fontWeight: i + 1 === active ? 500 : 400 }}>
                {item}
              </span>
            ))}
          </nav>
          {presenter ? (
            <span
              className="ml-auto rounded px-3 py-1.5 font-mono text-[11px] tracking-[0.06em] uppercase"
              style={{ outline: `1px solid ${dark ? T.nickel : T.stroke}`, color: ink }}
            >
              Presenter {presenter}
            </span>
          ) : null}
        </header>
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        {numberInFooter ? null : (
          <span className="absolute right-5 bottom-[21px] text-[13px] leading-none font-medium tabular-nums" style={{ color: numberOnArt ? "rgba(255,255,255,0.92)" : grey, textShadow: numberOnArt ? "0 1px 6px rgba(0,0,0,0.35)" : undefined }}>
            {String(n).padStart(2, "0")} / {total}
          </span>
        )}
      </div>
    </section>
  );
}

/** A ruled band: a top rule with the wrapper's ticks. */
export function Band({
  children,
  className = "",
  style,
}: {
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <div className={`rf-ticks border-t ${LINE} ${className}`} style={style}>
      {children}
    </div>
  );
}

/** Title plus one plain-language sentence saying what the slide shows. */
export function Head({
  title,
  lede,
  dark = false,
  right,
  size = 40,
}: {
  title: ReactNode;
  lede?: ReactNode;
  dark?: boolean;
  right?: ReactNode;
  size?: number;
}) {
  return (
    <Band className="flex items-end justify-between gap-10 px-10 pt-7 pb-6">
      <div>
        <Title dark={dark} size={size}>{title}</Title>
        {lede ? (
          <p className="mt-3 max-w-[56rem] text-[16px] leading-[1.5]" style={{ color: dark ? T.darkNickel : T.nickel }}>
            {lede}
          </p>
        ) : null}
      </div>
      {right ? <div className="flex shrink-0 flex-col items-end gap-2 pb-1">{right}</div> : null}
    </Band>
  );
}

export function Title({ children, dark = false, size = 44 }: { children: ReactNode; dark?: boolean; size?: number }) {
  return (
    <h2 className={H} style={{ fontSize: size, color: dark ? "#fff" : T.ink }}>
      {children}
    </h2>
  );
}

export function Cell({ num, head, children, dark = false }: { num: string; head: string; children: ReactNode; dark?: boolean }) {
  return (
    <div className="flex flex-col gap-3 p-8">
      <span className="font-mono text-[11px]" style={{ color: dark ? T.darkGrey : T.grey }}>
        {num}
      </span>
      <p className="text-[19px] font-medium tracking-[-0.01em]" style={{ color: dark ? "#fff" : T.ink }}>
        {head}
      </p>
      <p className="text-[14.5px] leading-[1.5]" style={{ color: dark ? T.darkNickel : T.grey }}>
        {children}
      </p>
    </div>
  );
}

export function Big({ value, size = 64, dark = false }: { value: string; size?: number; dark?: boolean }) {
  return (
    <p className="leading-none font-medium tracking-[-0.04em] whitespace-nowrap" style={{ fontSize: size, color: dark ? "#fff" : T.ink }}>
      {value}
    </p>
  );
}

export function Mono({ children, dark = false, className = "" }: { children: ReactNode; dark?: boolean; className?: string }) {
  return (
    <span className={`${LABEL} ${className}`} style={{ color: dark ? T.darkGrey : T.grey }}>
      {children}
    </span>
  );
}

export function Tag({ children, dark = false, done = false }: { children: string; dark?: boolean; done?: boolean }) {
  if (done)
    return (
      <span
        className="rounded px-1.5 py-0.5 font-mono text-[10.5px] tracking-[0.06em] uppercase"
        style={{ backgroundColor: "#e7f6ee", outline: "1px solid #b5ebc9", color: T.accent }}
      >
        {children}
      </span>
    );
  if (dark)
    return (
      <span
        className="rounded px-1.5 py-0.5 font-mono text-[10.5px] tracking-[0.06em] uppercase"
        style={{ outline: `1px solid ${T.nickel}`, color: T.darkGrey }}
      >
        {children}
      </span>
    );
  return <StatusTag status={children} />;
}

export function Pill({
  children,
  live = false,
  dashed = false,
  accent = false,
}: {
  children: ReactNode;
  live?: boolean;
  dashed?: boolean;
  accent?: boolean;
}) {
  return (
    <span
      className="inline-flex items-center justify-center rounded-full px-4 py-[7px] font-mono text-[12px] tracking-[0.04em] whitespace-nowrap"
      style={{
        backgroundColor: live ? T.ink : T.paper,
        color: live ? "#fff" : dashed ? T.grey : T.nickel,
        border: `1px ${dashed ? "dashed" : "solid"} ${live ? T.ink : accent ? T.live : dashed ? "#b9b3bf" : T.stroke}`,
        fontWeight: live ? 600 : 400,
      }}
    >
      {children}
    </span>
  );
}

export function Arrow({ tone = T.grey }: { tone?: string }) {
  return (
    <svg width="22" height="10" viewBox="0 0 22 10" fill="none" aria-hidden="true">
      <path d="M0 5h20M16 1l4 4-4 4" stroke={tone} strokeWidth="1.2" />
    </svg>
  );
}

/** The home page's category bar, static: segments in order, legend under. */
export function StackBar({
  segs,
  height = 56,
}: {
  segs: { v: number; color: string; name: string; share: string; ink?: boolean; inside?: string }[];
  height?: number;
}) {
  const total = segs.reduce((a, b) => a + b.v, 0);
  return (
    <div>
      <div className="flex gap-[3px]" style={{ height }}>
        {segs.map((g) => (
          <div
            key={g.name}
            className="flex items-center overflow-hidden rounded-[3px] px-2.5 font-mono text-[11px] whitespace-nowrap"
            style={{ width: `${(g.v / total) * 100}%`, backgroundColor: g.color, color: g.ink ? T.ink : "#fff", minWidth: 4 }}
          >
            {g.inside}
          </div>
        ))}
      </div>
      <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1">
        {segs.map((g) => (
          <span key={g.name} className="inline-flex items-center gap-2 font-mono text-[11px]" style={{ color: T.nickel }}>
            <i className="inline-block size-2.5 rounded-[2px]" style={{ backgroundColor: g.color }} />
            {g.name}&nbsp;&nbsp;{g.share}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Right-hand texture with the dark terminal card, as on the home page. The
 *  card is centred with flexbox, not an absolute + translate: a transformed
 *  box that crosses a print fragmentation line is split in two by Chromium. */
export function ArtPanel({
  art,
  tone,
  lines,
  className = "",
  size = 14,
  leading = 1.95,
}: {
  art: string;
  tone: string;
  lines: readonly CodeLine[];
  className?: string;
  size?: number;
  leading?: number;
}) {
  return (
    <div
      className={`relative flex items-center overflow-hidden ${className}`}
      style={{ backgroundColor: tone, backgroundImage: `url(${art})`, backgroundSize: "cover", backgroundPosition: "center" }}
    >
      <div
        className="ml-10 min-w-0 flex-1 rounded-l-[9px] py-px pl-px"
        style={{
          breakInside: "avoid",
          border: "1px solid rgba(255,255,255,0.55)",
          borderRight: "none",
          boxShadow: "0 0 14px rgba(255,255,255,0.22), 0 24px 50px -20px rgba(0,0,0,0.6)",
        }}
      >
        <div className="rounded-l-[7px] px-7 py-7" style={{ backgroundColor: "#1a1b20", breakInside: "avoid" }}>
          <pre className="overflow-hidden font-mono" style={{ fontSize: size, lineHeight: leading, breakInside: "avoid" }}>
            {lines.map((line, i) => (
              <div key={i} style={{ breakInside: "avoid" }}>
                {line.length === 0
                  ? "\u00a0"
                  : line.map(([text, kind], j) => (
                      <span key={j} style={TOKEN[kind]}>
                        {text}
                      </span>
                    ))}
              </div>
            ))}
          </pre>
        </div>
      </div>
    </div>
  );
}

/* ----------------------------------------------------------------------- */
/* The home page hero stack (components/home/stack.tsx), frozen on one frame:
   the same slab geometry, Box looks (solid, ghost, live), textures, lift,
   leader lines and rf-pill pills. Only the layers are this pipeline's, and
   nothing animates, so every print is the same picture.                    */

type Pt = [number, number];
const CX = 500;
const W = 200;
const TAN30 = Math.tan(Math.PI / 6);
const D = 30;
const STEP = 46;
const TOP = 176;
const R = 26;
const LIFT = 28;
const LEAD = 150;
const VH = 540;

function roundedDiamond(cx: number, y: number, w: number, r: number) {
  const h = w * TAN30;
  const V: Pt[] = [[cx - w, y], [cx, y - h], [cx + w, y], [cx, y + h]];
  const t = r / Math.hypot(w, h);
  const SAMPLES = 10;
  const pts: Pt[] = [];
  const mids: number[] = [];
  for (let i = 0; i < 4; i++) {
    const v = V[i];
    const prev = V[(i + 3) % 4];
    const next = V[(i + 1) % 4];
    const a: Pt = [v[0] + (prev[0] - v[0]) * t, v[1] + (prev[1] - v[1]) * t];
    const b: Pt = [v[0] + (next[0] - v[0]) * t, v[1] + (next[1] - v[1]) * t];
    for (let s = 0; s <= SAMPLES; s++) {
      const u = s / SAMPLES;
      if (s === SAMPLES / 2) mids.push(pts.length);
      pts.push([
        (1 - u) ** 2 * a[0] + 2 * (1 - u) * u * v[0] + u ** 2 * b[0],
        (1 - u) ** 2 * a[1] + 2 * (1 - u) * u * v[1] + u ** 2 * b[1],
      ]);
    }
  }
  return { pts, leftMid: mids[0], rightMid: mids[2] };
}

const path = (pts: Pt[], close = false) =>
  pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ") + (close ? " Z" : "");

function lowerHalf(cx: number, y: number, w: number, r: number): Pt[] {
  const { pts, leftMid, rightMid } = roundedDiamond(cx, y, w, r);
  return [...pts.slice(rightMid), ...pts.slice(0, leftMid + 1)];
}

function Box({ y, id, art, edge, live, ghost }: { y: number; id: string; art: string; edge: string; live: boolean; ghost: boolean }) {
  const top = roundedDiamond(CX, y, W, R);
  const upper = lowerHalf(CX, y, W, R);
  const lower = lowerHalf(CX, y + D, W, R);
  const [lx] = upper[upper.length - 1];
  const [rx] = upper[0];
  const sides = path([...upper, ...[...lower].reverse()], true);
  const outline = (props: React.SVGProps<SVGGElement>) => (
    <g fill="none" strokeLinejoin="round" {...props}>
      <path d={path(lower)} />
      <line x1={lx} y1={y} x2={lx} y2={y + D} />
      <line x1={rx} y1={y} x2={rx} y2={y + D} />
      <path d={path(top.pts, true)} />
    </g>
  );
  return (
    <>
      {!ghost && (
        <g>
          <path d={sides} fill="#ffffff" />
          {live && (
            <>
              {/* A clipped image, not a pattern fill: PDF viewers tile pattern
                  fills across the whole page. */}
              <clipPath id={`clip-${id}`}>
                <path d={sides} />
              </clipPath>
              <image
                href={art}
                x={CX - W - 44}
                y={y - W * TAN30 - 4}
                width={2 * W + 88}
                height={2 * W * TAN30 + D + 8}
                preserveAspectRatio="xMidYMid slice"
                clipPath={`url(#clip-${id})`}
              />
            </>
          )}
          <path d={path(top.pts, true)} fill="#ffffff" />
        </g>
      )}
      {!ghost && !live && outline({ stroke: T.ink, strokeWidth: 1.4 })}
      {ghost && outline({ stroke: T.grey, strokeWidth: 1, strokeDasharray: "2 3", strokeOpacity: 0.7 })}
      {live && outline({ stroke: edge, strokeWidth: 2.2 })}
    </>
  );
}

const LAYERS = [
  { key: "frames.py", side: "left", tone: ["#e0a45e", "#8a5326"], art: "/art/streak-orange.webp" },
  { key: "dvc", side: "right", tone: ["#c4b5fd", "#6d4fb8"], art: "/art/streak-violet.webp" },
  { key: "check", side: "left", tone: ["#a5b4fc", "#4453b5"], art: "/art/streak-indigo.webp" },
  { key: "miner", side: "right", tone: ["#7dd3a0", "#2f6f52"], art: "/art/streak-green.webp" },
  { key: "contracts", side: "left", tone: ["#6ee7d8", "#1f7a70"], art: "/art/streak-teal.webp" },
] as const;

export function IsoStack({ width = 640, active = 3 }: { width?: number; active?: number }) {
  const offset = (i: number) => (i <= active ? -LIFT : 0);
  const restY = (i: number) => TOP + i * STEP;
  const edgeY = (i: number) => restY(i) + offset(i) + D / 2;
  return (
    <div className="rf-stack relative mx-auto w-full shrink-0" style={{ maxWidth: width }}>
      <svg viewBox={`0 0 1000 ${VH}`} className="rf-stack-svg absolute overflow-visible" role="img" aria-label="Pipeline layers: contracts, miner, check, DVC and frames.py.">
        <g>
          {LAYERS.map((l, i) => {
            const live = i === active;
            const left = l.side === "left";
            const x1 = left ? LEAD : 1000 - LEAD;
            const x2 = left ? CX - W - 8 : CX + W + 8;
            return live ? (
              <line key={l.key} x1={x1} x2={x2} y1={edgeY(i)} y2={edgeY(i)} stroke={l.tone[1]} strokeWidth="1.4" strokeLinecap="round" />
            ) : (
              <line key={l.key} x1={x1} x2={x2} y1={edgeY(i)} y2={edgeY(i)} stroke={T.grey} strokeWidth="1" strokeDasharray="1.5 4" strokeLinecap="round" opacity="0.55" />
            );
          })}
          {[...LAYERS.keys()].reverse().map((i) => {
            const l = LAYERS[i];
            const live = i === active;
            return (
              <g key={l.key} transform={`translate(0 ${offset(i)})`}>
                <Box y={restY(i)} id={l.key.replace(/\W/g, "")} art={l.art} edge={l.tone[1] === "#2f6f52" ? T.live : l.tone[1]} live={live} ghost={i < active} />
                <text
                  transform={`matrix(0.866 0.5 -0.866 0.5 ${CX} ${restY(i)})`}
                  textAnchor="middle"
                  dominantBaseline="middle"
                  className="font-mono"
                  fontSize="20"
                  letterSpacing="1"
                  fill={live ? l.tone[1] : T.grey}
                  style={{ opacity: live ? 1 : 0 }}
                >
                  {l.key}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
      {LAYERS.map((l, i) => {
        const live = i === active;
        const left = l.side === "left";
        return (
          <div key={l.key} className="pointer-events-none absolute inset-0" style={{ transform: `translateY(${(offset(i) / VH) * 100}%)` }}>
            <div
              className="absolute"
              style={{
                left: `${(left ? LEAD - 6 : 1000 - LEAD + 6) / 10}%`,
                top: `${((restY(i) + D / 2) / VH) * 100}%`,
                transform: left ? "translate(-100%, -50%)" : "translate(0, -50%)",
              }}
            >
              <span
                className="rf-pill relative inline-flex w-max items-center rounded-full font-mono leading-none tracking-[0.1em] whitespace-nowrap uppercase"
                style={{
                  backgroundColor: live ? T.inkDeep : "#ffffff",
                  outline: `${live ? 1.5 : 1}px solid ${live ? l.tone[1] : T.stroke}`,
                  boxShadow: live ? `0 4px 14px -4px ${l.tone[1]}` : "none",
                  color: live ? "#ffffff" : T.grey,
                }}
              >
                <span className="rf-pill-label">{l.key}</span>
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export { Mark };
