import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { call, on } from './bridge/client';
import type { EnvironmentPartView, EnvironmentView } from './bridge/types';
import { t } from './i18n';

/** Which Environment the rail and its pages are about, kept across launches. */
const CHOSEN = 'beatbox.environment.chosen';
const listeners = new Set<() => void>();

function remembered(): string {
  try {
    return window.localStorage.getItem(CHOSEN) ?? '';
  } catch {
    return '';
  }
}

export function rememberEnvironment(id: string) {
  if (id === remembered()) return;
  try {
    window.localStorage.setItem(CHOSEN, id);
  } catch {
    // No storage: next launch opens on the first one.
  }
  for (const listener of listeners) listener();
}

// Making or deleting one sends no event, so the page that did it says so here.
const reloaders = new Set<() => void>();
export function environmentsChanged() {
  for (const reload of reloaders) reload();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const turning = (lifecycle: string) => lifecycle === 'running' || lifecycle === 'paused';

/**
 * A Server keeps "running" while its machine is off, only waiting for it.
 * Shown as on it would be a lie, so it reads as waiting, as in the switcher.
 */
function settle(view: EnvironmentView): EnvironmentView {
  const byId = new Map(view.parts.map((part) => [part.id, part]));
  return {
    ...view,
    // An engine from before points or limits sends none of these.
    points: view.points ?? [],
    steps: view.steps ?? [],
    tests: view.tests ?? [],
    limits: view.limits ?? { memory: null, cpu: null, storage: null, computerMemory: null, computerCores: 1 },
    parts: view.parts.map((sent) => {
      const part = { ...sent, storage: sent.storage ?? 0 };
      const off = turning(part.lifecycle) ? part.drivenBy.map((id) => byId.get(id)).find((each) => each && !turning(each.lifecycle)) : undefined;
      return off ? { ...part, lifecycle: off.type === 'network' ? 'waiting_network' : 'waiting_host' } : part;
    }),
  };
}

/** Every Environment and the chosen one, followed live. */
export function useEnvironments() {
  const id = useSyncExternalStore(subscribe, remembered, () => '');
  const [list, setList] = useState<EnvironmentView[] | null>(null);
  // An engine from before Environments doesn't know the action. Saying "none"
  // then would be a lie, so the page says why instead.
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    try {
      setList((await call('environment.list')).map(settle));
      setFailed(false);
    } catch {
      setList(null);
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
    // A step of starting arrives whole; a sandbox changing elsewhere changes
    // a part's state, so both reload.
    const offEnv = on('environment', (view) => setList((all) => all?.map((each) => (each.id === view.id ? settle(view) : each)) ?? all));
    const offSandbox = on('sandbox', (event) => {
      if (event.name.startsWith('sandbox.') && event.name !== 'sandbox.action') void load();
    });
    const reload = () => void load();
    reloaders.add(reload);
    return () => { offEnv(); offSandbox(); reloaders.delete(reload); };
  }, [load]);

  const chosen = list?.find((each) => each.id === id) ?? list?.[0] ?? null;
  return {
    list,
    failed,
    chosen,
    choose: rememberEnvironment,
    reload: load,
  };
}

/** The parts on now that stand on `id`, however far down: they stop with it. */
export function standingOn(env: EnvironmentView, id: string): EnvironmentPartView[] {
  const down = new Set([id]);
  for (let grew = true; grew;) {
    grew = false;
    for (const part of env.parts) {
      if (!down.has(part.id) && part.drivenBy.some((driver) => down.has(driver))) {
        down.add(part.id);
        grew = true;
      }
    }
  }
  return env.parts.filter((part) => part.id !== id && down.has(part.id) && (part.lifecycle === 'running' || part.lifecycle === 'paused'));
}

/** Says which Environments the parts among `ids` would leave, or ''. */
export function useLeaving(): (ids: string[]) => string {
  const { list } = useEnvironments();
  return (ids) => {
    const names = [...new Set((list ?? []).filter((env) => env.parts.some((part) => ids.includes(part.id))).map((env) => env.name))];
    return names.length ? t('beatbox.environment.leaves', { names: names.join(', ') }) : '';
  };
}
