// See types/transparent-compact.d.ts for why this surface is declared locally.
export interface Preferences {
  compactionMethod: "verbatim" | "summary";
  capMode: "on" | "off" | "warn";
  capBudget: { unit: "chars" | "tokens" | "percent"; value: number };
  lookupModel: string;
  lookupTurns: number;
  lookupMaxCalls: number;
  mainAgentLookup: boolean;
}

export function sessionPreferences(settings: unknown, entries: readonly any[]): Preferences;