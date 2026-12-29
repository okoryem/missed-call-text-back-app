import type { Trade } from "./types.ts";

export const plumber: Trade = {
  label: "plumbing",
  emergencies: [
    { pattern: /\bburst(ed|ing)?\b/i },
    { pattern: /\b(flooding|flooded)\b/i },
    { pattern: /\bwater (is )?(everywhere|all over|gushing|pouring|spraying)\b/i },
    { pattern: /\b(gushing|spraying) (water|everywhere)\b/i },
    { pattern: /\bsewage (is )?(backing|backed|coming) up\b/i },
    { pattern: /\b(no heat|heat(ing)? (is |went )?out|without heat)\b/i, winterOnly: true },
  ],
  emergencyExamples: "a burst pipe, flooding or water that won't stop, sewage backing up, or no heat in winter",
  problemHint: "what is leaking, clogged or broken, and where in the home it is",
};
