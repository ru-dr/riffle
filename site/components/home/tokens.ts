// The landing page palette. Set in Geist Sans and Geist Mono only; the shine
// and the accents run in Riffle's own green.
export const T = {
  paper: "#ffffff",
  beige: "#ffffff", // page surface: plain white
  ink: "#16171d",
  inkDeep: "#14121a", // near-black, for the darkest pills
  grey: "#867e8e",
  stroke: "#e5e4e7",
  nickel: "#3b3440",
  // Status green is a signalling colour, not a brand mark — same role and
  // same family as Riffle's mint, which is too pale to survive on white.
  live: "#00b442",
  // Riffle's mint taken down to where it can sit beside #16171d and carry
  // the headline shine.
  accent: "#0f7a4f",
  accentSoft: "rgba(0,180,66,0.1)",

  // Full-bleed dark blocks, in Riffle's own warm near-black.
  darkBg: "#16171d",
  darkInk: "#fbfaf7",
  darkNickel: "rgba(251,250,247,0.66)",
  darkGrey: "rgba(251,250,247,0.42)",
  darkStroke: "rgba(251,250,247,0.11)",
  mint: "#7dd3a0", // Riffle's accent, which only works on the dark blocks
} as const;
