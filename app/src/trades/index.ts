import { plumber } from "./plumber.ts";
import type { Trade } from "./types.ts";

export const trades: Record<string, Trade> = { plumber };
export type { Trade };
