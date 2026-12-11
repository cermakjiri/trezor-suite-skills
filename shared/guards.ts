/**
 * The checks every reader of outside data in shared/ starts from: JSON files other processes wrote, CDP messages,
 * what a page or `gh` answered. The skills carry no npm dependencies, so a reader builds its guard from these.
 */
export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
export const isStr = (v: unknown): v is string => typeof v === 'string';
export const isStrs = (v: unknown): v is string[] => Array.isArray(v) && v.every(isStr);
export const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
