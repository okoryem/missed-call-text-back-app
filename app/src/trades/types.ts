/** Everything that differs between trades. Add a trade by adding one of these. */
export interface Trade {
  /** How the AI describes the business, e.g. "plumbing". */
  label: string;
  /** Wakes the owner right away. */
  emergencies: { pattern: RegExp; winterOnly?: boolean }[];
  /** The same emergencies in words, for the AI. */
  emergencyExamples: string;
  /** What makes a problem description useful to this trade. */
  problemHint: string;
}
