// Ambient error metadata extensions used consistently across Role OS CLI & runtime modules.
interface Error {
  exitCode?: number;
  code?: string;
  hint?: string;
  errors?: string[];
  blockingFindings?: unknown[];
  exitConditionResult?: unknown;
}
