import type { TestStep } from './bridge/types';

/** A service a test can name. `web`: answers on TCP, so a PC can open it; null while it is off and we can't tell. */
export interface Pickable { key: string; name: string; limit: number | null; web: boolean | null }

/** What a service's endpoints say about opening it: none listed means it is off. */
export const webOf = (endpoints: { transport?: unknown }[]): boolean | null =>
  (endpoints.length ? endpoints.some((each) => each.transport === 'tcp') : null);

/** The services a PC can open, best first: on and web, then off ones that may be. A DNS is left out. */
export const pagesOf = <T extends Pickable>(services: T[]): T[] =>
  [...services.filter((s) => s.web === true), ...services.filter((s) => s.web === null)];

/** A load climbs over the test's time; with no time to keep it up it ends at 0:00. */
export const withTime = (steps: TestStep[]): TestStep[] =>
  (steps.some((step) => step.kind === 'load') && !steps.some((step) => step.kind === 'keep') ? [...steps, { kind: 'keep', seconds: 120 }] : steps);
