/**
 * Pure helpers for the UI Kit surfaces, kept apart from the components so they can be unit tested.
 * The browser only collects inputs; the resolver validates them and computes every score.
 */

export interface Option {
  label: string;
  value: string;
}

export const IMPACT_OPTIONS: Option[] = [
  { label: '3 · massive', value: '3' },
  { label: '2 · high', value: '2' },
  { label: '1 · medium', value: '1' },
  { label: '0.5 · low', value: '0.5' },
  { label: '0.25 · minimal', value: '0.25' },
];

export const CONFIDENCE_OPTIONS: Option[] = [
  { label: '100% · high', value: '1' },
  { label: '80% · medium', value: '0.8' },
  { label: '50% · low', value: '0.5' },
  { label: '20% · a guess', value: '0.2' },
];

export const FIB_OPTIONS: Option[] = [1, 2, 3, 5, 8, 13, 20].map((n) => ({
  label: String(n),
  value: String(n),
}));

export interface FormState {
  reach: string;
  impact: string;
  confidence: string;
  effort: string;
  businessValue: string;
  timeCriticality: string;
  riskReductionOpportunity: string;
  jobSize: string;
}

export const EMPTY_FORM: FormState = {
  reach: '',
  impact: '',
  confidence: '',
  effort: '',
  businessValue: '',
  timeCriticality: '',
  riskReductionOpportunity: '',
  jobSize: '',
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- resolver payloads are plain JSON
type Json = any;

/** Fills the form from stored scores (resolver getScores). */
export function formFrom(scores: Json): FormState {
  const s = (v: unknown) => (v === undefined || v === null ? '' : String(v));
  return {
    reach: s(scores?.rice?.reach),
    impact: s(scores?.rice?.impact),
    confidence: s(scores?.rice?.confidence),
    effort: s(scores?.rice?.effort),
    businessValue: s(scores?.wsjf?.businessValue),
    timeCriticality: s(scores?.wsjf?.timeCriticality),
    riskReductionOpportunity: s(scores?.wsjf?.riskReductionOpportunity),
    jobSize: s(scores?.wsjf?.jobSize),
  };
}

const anySet = (values: string[]) => values.some((v) => v.trim() !== '');

/** The saveScores payload: only the methods with at least one field filled in. */
export function payloadFrom(form: FormState): {
  rice?: Record<string, string>;
  wsjf?: Record<string, string>;
} {
  const rice = { reach: form.reach, impact: form.impact, confidence: form.confidence, effort: form.effort };
  const wsjf = {
    businessValue: form.businessValue,
    timeCriticality: form.timeCriticality,
    riskReductionOpportunity: form.riskReductionOpportunity,
    jobSize: form.jobSize,
  };
  return {
    ...(anySet(Object.values(rice)) ? { rice } : {}),
    ...(anySet(Object.values(wsjf)) ? { wsjf } : {}),
  };
}

export const optionFor = (options: Option[], value: string): Option | undefined =>
  options.find((o) => Number(o.value) === Number(value) && value !== '');

/** Lozenge colour for a health check status from core: ok, warn, risk. */
export function statusAppearance(status: string): 'success' | 'moved' | 'removed' | 'default' {
  if (status === 'ok') return 'success';
  if (status === 'warn') return 'moved';
  if (status === 'critical' || status === 'risk') return 'removed';
  return 'default';
}

/** Readable text for a resolver error body. */
export function errorText(error: Json): string {
  const message = typeof error?.message === 'string' ? error.message : 'Something went wrong.';
  return typeof error?.hint === 'string' ? `${message} ${error.hint}` : message;
}

/** Plain text from a value core may wrap as UntrustedText ({ text, untrusted }). */
export function plain(v: Json): string {
  if (v && typeof v === 'object' && typeof v.text === 'string') return v.text;
  return v === undefined || v === null ? '' : String(v);
}

/** Readable names for core's sprint health check ids. */
export const CHECK_LABELS: Record<string, string> = {
  BURNDOWN_LAG: 'Burndown lag',
  SCOPE_CREEP: 'Scope change',
  BLOCKERS: 'Blockers',
  WIP_OVERLOAD: 'Work in progress',
  CYCLE_TIME_REGRESSION: 'Cycle time vs baseline',
  ESTIMATION_GAPS: 'Unestimated work',
  CARRY_OVER: 'Carry-over',
};
