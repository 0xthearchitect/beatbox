import { Fragment, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ChevronRight } from 'lucide-react';
import { Button, Card, Icon, Info, RenameTitle, Usage, type Tone } from '../components';
import { toneInk } from '../components/primitives';
import { call } from '../bridge/client';
import type { EnvironmentCheckView, EnvironmentPartView, EnvironmentView, ReasonView, SandboxSummary, SandboxView } from '../bridge/types';
import { cableOf } from '../cable';
import { remember, type Kind } from '../chosen';
import { environmentsChanged, rememberEnvironment, useEnvironments } from '../environments';
import { activeLanguage, fault, say, t, runtimeText } from '../i18n';
import { navigate, useRouteParams } from '../router';
import { cableLine } from './Network';
import { NeedsPrograms, ReadyCards, ReadySetup, useDisks } from './EnvironmentReady';
import { coresText, nowText, useMachinesNow } from './EnvironmentLimits';
import { when } from './EnvironmentPoints';
import { act as serverAct, rows } from './Server';
import { outcome, useChangedSince } from './testWords';
import { READY, makeReady, type ReadyId } from '../ready';

const KINDS: Record<string, Kind> = { host: 'host', network: 'network', server: 'server' };
const PAGE: Record<Kind, string> = { host: 'host/machine', network: 'network/overview', server: 'server/services' };

const clockOf = (at: string) =>
  new Date(at).toLocaleTimeString(activeLanguage().replace('_', '-'), { hour: '2-digit', minute: '2-digit', hour12: false });
const gb = (mb: number) => String(Math.round((mb / 1024) * 10) / 10);
const on = (part: EnvironmentPartView) => part.lifecycle === 'running' || part.lifecycle === 'paused';

/** What a part's colour means: mint on, amber in the middle of something, rose fallen. */
function toneOf(part: EnvironmentPartView, busy: boolean): Tone {
  const note = part.note?.code ?? '';
  if (note.startsWith('environment.note.')) return note === 'environment.note.queued' || note === 'environment.note.last' ? 'neutral' : 'amber';
  // A saved state is a way to stop, not a fault.
  if (note === 'host.state_saved') return 'neutral';
  if (part.lifecycle === 'failed' || (!on(part) && part.note && !busy)) return 'rose';
  return on(part) ? 'mint' : 'neutral';
}

export function EnvironmentOverview() {
  const envs = useEnvironments();
  const making = useRouteParams().get('new') === '1';
  if (envs.failed) {
    return (
      <div className="bb-srv-new">
        <h1 className="bb-t-title" style={{ margin: 0 }}>{t('beatbox.nav.environment')}</h1>
        <p className="bb-sbx-no" style={{ margin: 0 }}>{t('beatbox.environment.old_daemon')}</p>
      </div>
    );
  }
  if (making || (envs.list && !envs.list.length)) {
    // With none yet there is nowhere to go back to.
    return <PartsScreen onCancel={envs.list?.length ? () => navigate('environment/overview') : undefined} />;
  }
  if (!envs.chosen) return null;
  return <Overview key={envs.chosen.id} env={envs.chosen} />;
}

function Overview({ env }: { env: EnvironmentView }) {
  const [told, setTold] = useState<ReasonView | string | null>(null);
  // "One you have" on Add a part opens the parts straight away.
  const asked = useRouteParams().get('parts') === '1';
  const [editing, setEditing] = useState(asked);
  const [asking, setAsking] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const lights = useLights(env.parts);
  const busy = env.busy !== '';
  const count = env.parts.length;
  const running = env.parts.filter(on).length;
  // Forget a refusal once something moves: it was about the moment it was said.
  useEffect(() => setTold(null), [env.id, running]);

  async function act(run: () => Promise<unknown>) {
    setAsking(true);
    setTold(null);
    try {
      await run();
    } catch (error) {
      const reason = (error as { reason?: ReasonView | null }).reason;
      setTold(reason ?? fault(error));
    }
    setAsking(false);
  }
  const start = (leaveOff: string[] = []) => act(() => call('environment.start', { id: env.id, leaveOff }));
  const stop = () => act(() => call('environment.stop', { id: env.id, part: null, switchOff: null }));
  const answer = (part: string, switchOff: boolean) =>
    act(() => call('environment.stop', { id: env.id, part, switchOff }));
  const slow = env.parts.find((part) => part.note?.code === 'environment.note.slow');

  const fell = !busy ? env.parts.filter((part) => !on(part) && part.note?.code === 'environment.stopped_with') : [];
  const fellFrom = String(bagOf(fell[0]?.note?.values).driver ?? '');
  const fellFirst = env.parts.find((part) => part.name === fellFrom && KINDS[part.type]);
  const noRoom = typeof told === 'object' && told !== null && /^environment\.(no_room|over_)/.test(told.code);
  const overLimit = noRoom && typeof told === 'object' && told !== null && told.code.startsWith('environment.over_');
  // "Start without X": the part the engine found leaves room for the rest.
  const spare = noRoom ? env.parts.find((part) => part.note?.code === 'environment.note.no_fit') : undefined;
  const overMemory = noRoom && typeof told === 'object' && told?.code === 'environment.over_memory';

  const pickedPart = [...env.parts, ...lights].find((part) => part.id === picked);
  if (editing) {
    return <PartsScreen env={env} onCancel={() => { setEditing(false); if (asked) navigate('environment/overview'); }} />;
  }
  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <div className="bb-srv-toptext">
          <div className="bb-srv-topname">
            <h1 className="bb-t-title bb-srv-title">
              <RenameTitle name={env.name} onRename={(name) => call('environment.rename', { id: env.id, name })} />
            </h1>
            <span className={`bb-srv-blkstate is-${busy ? 'slow' : running === count ? 'ok' : 'stopped'}`}>
              {busy ? t(`beatbox.environment.${env.busy === 'starting' ? 'starting' : env.busy === 'saving' ? 'saving' : env.busy === 'going_back' ? 'going_back' : env.busy === 'testing' ? 'testing' : 'stopping'}`)
                : t('beatbox.environment.on_count', { on: running, count })}
            </span>
          </div>
          {typeof told === 'string' ? <small className="bb-sbx-no">{told}</small> : null}
          {told && typeof told === 'object' && !noRoom ? <small className="bb-sbx-no">{say(told)}</small> : null}
        </div>
        <div className="bb-srv-topacts">
          <Button icon="flag" disabled={busy || !running} onClick={() => navigate('environment/points')}>{t('beatbox.environment.points.save')}</Button>
          <Button icon="plus" disabled={busy} onClick={() => navigate('environment/add')}>{t('beatbox.environment.add_part')}</Button>
          {/* Stop also ends a start half way, e.g. while a machine takes long to answer. */}
          {running || env.busy === 'starting' ? (
            <Button icon="stop" disabled={(busy && env.busy !== 'starting') || asking} onClick={() => void stop()}>{t('beatbox.environment.stop')}</Button>
          ) : null}
          {running < count && !busy ? (
            <Button variant="primary" icon="play" disabled={asking} onClick={() => void start()}>{t('beatbox.environment.start')}</Button>
          ) : null}
        </div>
      </header>

      <Meters env={env} overMemory={overMemory} />

      {fell.length ? (
        <Card tone="rose" title={t('beatbox.environment.went_title')}>
          <div className="bb-env-problem">
            <span>{fell.map((part) => `${part.name}: ${say(part.note)}`).join(' · ')}</span>
            <div className="bb-env-problemacts">
              <Button disabled={asking} onClick={() => void start()}>{t('beatbox.environment.again')}</Button>
              {/* The part that went first: its own page says why. */}
              {fellFirst ? (
                <Button onClick={() => { remember(KINDS[fellFirst.type]!, fellFirst.id); navigate(PAGE[KINDS[fellFirst.type]!]); }}>
                  {t('beatbox.environment.why_stopped')}
                </Button>
              ) : null}
            </div>
          </div>
        </Card>
      ) : null}

      {slow ? (
        <Card tone="amber" title={t('beatbox.environment.slow_title', { name: slow.name })}>
          <div className="bb-env-problem is-stack">
            <span>{t('beatbox.environment.slow_text', { minutes: minutesSince(slow) })}</span>
            <div className="bb-env-problemacts">
              <Button disabled={asking} onClick={() => void answer(slow.id, false)}>{t('beatbox.environment.wait_longer')}</Button>
              <Button onClick={() => { remember('host', slow.id); navigate('host/machine'); }}>{t('beatbox.environment.open_screen')}</Button>
              <span className="bb-env-off">
                <Button disabled={asking} onClick={() => void answer(slow.id, true)}>{t('beatbox.environment.switch_off')}</Button>
                <Info text={t('beatbox.environment.switch_off_info')} />
              </span>
            </div>
          </div>
        </Card>
      ) : null}

      <NeedsPrograms env={env} />

      <div className="bb-env-body">
        <Card title={t('beatbox.environment.parts')}
              action={<Button size="sm" disabled={busy} onClick={() => setEditing(true)}>{t('beatbox.environment.add_remove')}</Button>}>
          <Tree env={env} lights={lights} picked={picked} onPick={setPicked}
                onStart={busy || asking ? undefined : (part) => void start(leaveOffBut(env, part))} />
        </Card>
        {/* A start that did not fit, then a picked part's details, take the place of Lately. */}
        {noRoom && told && typeof told === 'object' ? (
          <Card tone="amber" title={t(overLimit ? 'beatbox.environment.doesnt_fit' : 'beatbox.environment.no_room_title')}>
            <div className="bb-env-problem is-stack">
              <span>{say(told)} {t('beatbox.environment.nothing_started')}</span>
              <div className="bb-env-problemacts">
                {spare ? (
                  <Button variant="primary" disabled={asking} onClick={() => void start([spare.id])}>{t('beatbox.environment.without', { name: spare.name })}</Button>
                ) : null}
                {overLimit ? <Button onClick={() => navigate('environment/limits')}>{t('beatbox.environment.change_limit')}</Button> : null}
              </div>
            </div>
          </Card>
        ) : pickedPart ? <Detail env={env} part={pickedPart} onClose={() => setPicked(null)} /> : (
        <div className="bb-tst-col">
        {env.busy === 'starting' && env.checked ? <MemoryCheck env={env} checked={env.checked} /> : null}
        {env.tests.length ? <TestsCard env={env} /> : null}
        {env.points.length ? (
          <Card title={t('beatbox.nav.points')}>
            <ul className="bb-env-points">
              {[...env.points].sort((a, b) => b.atMs - a.atMs).slice(0, 3).map((point) => (
                <li key={point.id}>
                  <span><span>{point.name || when(point.atMs)}</span>{point.name ? <small className="bb-faint">{when(point.atMs)}</small> : null}</span>
                  <Button size="sm" disabled={busy} onClick={() => navigate('environment/points', { back: point.id })}>{t('beatbox.environment.points.back')}</Button>
                </li>
              ))}
            </ul>
          </Card>
        ) : null}
        <Card title={t('beatbox.environment.lately')}>
          {env.lately.length ? (
            <ul className="bb-env-lately">
              {env.lately.map((line, index) => (
                <li key={`${line.at}-${index}`}>
                  <time className="bb-mono bb-faint">{clockOf(line.at)}</time>
                  <span>{say(line.reason)}</span>
                </li>
              ))}
            </ul>
          ) : <p className="bb-faint" style={{ margin: 0 }}>{t('beatbox.environment.lately_none')}</p>}
        </Card>
        </div>
        )}
      </div>

    </div>
  );
}

/** How the tests did, and whether the Environment changed since. */
function TestsCard({ env }: { env: EnvironmentView }) {
  const changed = useChangedSince(env);
  const ran = env.tests.filter((test) => test.last && test.last.state !== 'running');
  const passed = ran.filter((test) => outcome(test.last).tone === 'mint').length;
  return (
    <Card title={t('beatbox.nav.tests')}>
      <div className="bb-tst-card">
        {ran.length ? <span className="bb-faint">{t('beatbox.environment.tests.pass_count', { passed, count: ran.length })}</span> : null}
        {changed.length ? (
          <div className="bb-tst-stale">
            <span>{t('beatbox.environment.tests.changed_since_ran')}</span>
            <span className="bb-faint">{changed.map((each) => (each.now ? `${each.label}, ${each.was} → ${each.now}` : each.label)).join(' · ')}</span>
          </div>
        ) : null}
        <div className="bb-tst-runs">
          {env.tests.map((test) => {
            const said = outcome(test.last);
            return (
              <div key={test.id} className="bb-tst-runrow">
                <i className={`bb-tst-dot is-${said.tone}`} aria-hidden="true" />
                <span>{test.name}</span>
                <span className={`bb-tst-verdict is-${said.tone}`}>{said.label}</span>
              </div>
            );
          })}
        </div>
        <div className="bb-env-problemacts">
          <Button variant="primary" disabled={env.busy !== ''} onClick={() => void call('environment.test.run_all', { id: env.id }).catch(() => undefined)}>
            {t('beatbox.environment.tests.run_all')}
          </Button>
          <Button onClick={() => navigate('environment/tests')}>{t('beatbox.environment.tests.open')}</Button>
        </div>
      </div>
    </Card>
  );
}

/* ── the parts, as a tree ─────────────────────────────────────────────── */

interface Linked { id: string; drivenBy: string[] }

/**
 * Each part under the nearest of its drivers: a Server under its machine
 * rather than the machine's network. Nearest is the deepest one.
 */
function shape<T extends Linked>(parts: T[]) {
  const byId = new Map(parts.map((part) => [part.id, part]));
  const depth = (id: string, seen = new Set<string>()): number => {
    if (seen.has(id)) return 0;
    seen.add(id);
    const drivers = byId.get(id)?.drivenBy.filter((each) => byId.has(each)) ?? [];
    return drivers.length ? 1 + Math.max(...drivers.map((each) => depth(each, seen))) : 0;
  };
  const parent = new Map<string, string>();
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const part of parts) {
    const drivers = part.drivenBy.filter((id) => byId.has(id));
    const above = drivers.sort((a, b) => depth(b) - depth(a))[0];
    if (above) {
      parent.set(part.id, above);
      children.set(above, [...(children.get(above) ?? []), part]);
    } else {
      roots.push(part);
    }
  }
  return { roots, children, parent };
}

/** The branch to the part that needs looking at is lit in that part's colour; with everything fine, none is. */
function Tree({ env, lights, picked, onPick, onStart }: {
  env: EnvironmentView; lights: EnvironmentPartView[]; picked: string | null; onPick: (id: string) => void;
  /** Start one part that is off; none while something is under way. */
  onStart?: (part: EnvironmentPartView) => void;
}) {
  const busy = env.busy !== '';
  const lines = usePartLines(env.parts);
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const parts = useMemo(() => [...env.parts, ...lights], [env.parts, lights]);
  const { roots, children, parent } = useMemo(() => shape(parts), [parts]);

  const tones = new Map(parts.map((part) => [part.id, toneOf(part, busy)]));
  const attention = parts.find((part) => tones.get(part.id) === 'rose')
    ?? parts.find((part) => tones.get(part.id) === 'amber');
  const lit = new Set<string>();
  for (let id = attention?.id; id; id = parent.get(id)) lit.add(id);
  const style = attention ? ({ ['--bb-env-lit' as string]: toneInk(tones.get(attention.id)!) } as CSSProperties) : undefined;

  const row = (part: EnvironmentPartView) => (
    <Row part={part} tone={tones.get(part.id)!} on={picked === part.id} onPick={() => onPick(part.id)}
         line={lines[part.id]} onStart={onStart && startable(part) ? () => onStart(part) : undefined} />
  );
  const branch = (parts: EnvironmentPartView[], folded: EnvironmentPartView[] = [], owner = '') => {
    const litAt = parts.findIndex((part) => lit.has(part.id));
    const open = unfolded.has(owner);
    const toggle = () => setUnfolded((was) => {
      const next = new Set(was);
      if (!next.delete(owner)) next.add(owner);
      return next;
    });
    return [
      ...parts.map((part, index) => {
        const kids = children.get(part.id) ?? [];
        // Light PCs can be many; they fold into one row under their network.
        const plain = kids.filter((kid) => kid.type !== 'light');
        const light = kids.filter((kid) => kid.type === 'light');
        const cls = [lit.has(part.id) ? 'is-lit' : '', index < litAt ? 'is-pass' : ''].filter(Boolean).join(' ');
        return (
          <li key={part.id} className={cls || undefined}>
            {row(part)}
            {kids.length ? <ul className={kids.some((kid) => lit.has(kid.id)) ? 'is-lit' : undefined}>{branch(plain, light, part.id)}</ul> : null}
          </li>
        );
      }),
      ...(folded.length ? [
        <li key={`${owner}-lights`}>
          <button type="button" className="bb-env-row bb-env-fold-row" aria-expanded={open} onClick={toggle}>
            <ChevronRight className="size-4" style={open ? { transform: 'rotate(90deg)' } : undefined} />
            <span>{t(folded.length === 1 ? 'beatbox.environment.lights_one' : 'beatbox.environment.lights', { count: folded.length })}</span>
          </button>
        </li>,
        ...(open ? folded.map((part) => <li key={part.id}>{row(part)}</li>) : []),
      ] : []),
    ];
  };
  return <ul className="bb-env-tree" style={style}>{branch(roots)}</ul>;
}

/**
 * The light PCs inside the Environment's networks, as rows under their network.
 * They are not sandboxes: they live and stop with the network.
 */
function useLights(parts: EnvironmentPartView[]) {
  const [lights, setLights] = useState<EnvironmentPartView[]>([]);
  const networks = parts.filter((part) => part.type === 'network');
  const key = networks.map((part) => `${part.id}:${part.lifecycle}`).join(' ');
  useEffect(() => {
    let live = true;
    void Promise.all(networks.map(async (network) => {
      const view = await call('sandbox.view', { id: network.id }).catch(() => null);
      const nodes = (view?.state.facts as { nodes?: { node: string; light?: { kind?: string } | null }[] } | undefined)?.nodes ?? [];
      return nodes.filter((node) => node.light?.kind).map((node): EnvironmentPartView => ({
        id: `${network.id}/${node.node}`, name: node.node, type: 'light', lifecycle: network.lifecycle,
        memory: 0, cpu: 0, storage: 0, note: null, drivenBy: [network.id],
      }));
    })).then((each) => { if (live) setLights(each.flat()); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` names what `networks` holds.
  }, [key]);
  return lights;
}

export const kindOf = (type: string, memory: number) => {
  const kind = KINDS[type];
  return [kind ? t(`beatbox.nav.${kind}`) : type === 'light' ? t('beatbox.environment.light_pc') : type, memory ? `${gb(memory)} GB` : ''].filter(Boolean).join(' · ');
};

/**
 * The whole Environment now: memory and processor as its machines use them,
 * disk as its parts hold it. Against the limit when there is one.
 */
function Meters({ env, overMemory }: { env: EnvironmentView; overMemory: boolean }) {
  const machines = env.parts.filter((part) => part.type === 'host');
  const now = useMachinesNow(machines);
  const total = env.parts.reduce((sum, part) => sum + part.memory, 0);
  // A machine not read yet counts what it may use, so the bar never starts low and jumps.
  const memory = env.parts.filter(on).reduce((sum, part) => sum + (now[part.id]?.memory ?? part.memory), 0);
  const memoryOf = env.limits.memory ?? total;
  const cores = Object.values(now).reduce((sum, each) => sum + (each.cores ?? 0), 0);
  const coresOf = env.limits.cpu ?? env.limits.computerCores;
  const disk = env.parts.reduce((sum, part) => sum + part.storage, 0);
  return (
    <section className="bb-card bb-env-meters">
      {/* Refused by the limit: what everything would need against it, in amber. */}
      <Usage label={<>{t('beatbox.environment.memory')} <Info text={t('beatbox.environment.memory_info')} /></>}
             value={overMemory ? `${gb(total)} GB` : nowText(memory)}
             of={t('beatbox.environment.memory_of', { total: gb(memoryOf) })}
             ratio={overMemory ? 1 : memoryOf ? memory / memoryOf : 0} tone={overMemory ? 'amber' : undefined} />
      <Usage label={t('beatbox.environment.limits.cpu')} value={`${Math.round((cores / Math.max(1, coresOf)) * 100)}%`}
             of={t('beatbox.environment.limits.of', { limit: coresText(coresOf) })} ratio={cores / Math.max(1, coresOf)} />
      <Usage label={t('beatbox.environment.limits.storage')} value={`${gb(disk)} GB`}
             of={env.limits.storage == null ? t('beatbox.environment.limits.used') : t('beatbox.environment.limits.of', { limit: `${gb(env.limits.storage)} GB` })}
             ratio={env.limits.storage ? disk / env.limits.storage : 0} />
    </section>
  );
}

/** The memory sum the start passed, while it starts. */
function MemoryCheck({ env, checked }: { env: EnvironmentView; checked: EnvironmentCheckView }) {
  return (
    <Card title={t('beatbox.environment.check.title')}>
      <dl className="bb-env-facts">
        <dt>{t('beatbox.environment.add.most')}</dt><dd>{gb(checked.need)} GB</dd>
        {checked.free != null ? <><dt>{t('beatbox.environment.add.free_now')}</dt><dd>{gb(checked.free)} GB</dd></> : null}
        {env.limits.memory != null ? <><dt>{t('beatbox.environment.check.limit')}</dt><dd>{gb(env.limits.memory)} GB</dd></> : null}
      </dl>
      <p className="bb-env-ok" style={{ margin: '12px 0 0' }}>{t('beatbox.environment.add.fits')}</p>
    </Card>
  );
}

/** What to leave off so that only `part`, and what it stands on, starts. */
function leaveOffBut(env: EnvironmentView, part: EnvironmentPartView) {
  const keep = new Set<string>();
  const byId = new Map(env.parts.map((each) => [each.id, each]));
  const walk = (id: string) => {
    if (keep.has(id)) return;
    keep.add(id);
    byId.get(id)?.drivenBy.forEach(walk);
  };
  walk(part.id);
  return env.parts.filter((each) => !on(each) && !keep.has(each.id)).map((each) => each.id);
}

/**
 * The second line of each part: a network's range, a machine's system and
 * size, a Server's services; and how many of those work.
 */
function usePartLines(parts: EnvironmentPartView[]) {
  const [lines, setLines] = useState<Record<string, { line: string; working?: [number, number] }>>({});
  const key = parts.map((part) => `${part.id}:${part.lifecycle}`).join(',');
  useEffect(() => {
    let live = true;
    for (const part of parts) {
      if (part.type === 'light') continue;
      void (async () => {
        let line = '';
        let working: [number, number] | undefined;
        if (part.type === 'server') {
          const services = rows((await serverAct(part.id, 'service.list')).services);
          const names = services.map((row) => String(row.service));
          line = names.length > 3 ? `${names.slice(0, 3).join(', ')}, +${names.length - 3}` : names.join(', ');
          working = [services.filter((row) => row.state === 'running').length, services.length];
        } else {
          const view = await call('sandbox.view', { id: part.id });
          const settings = bagOf(view.config.settings);
          if (part.type === 'network') line = String(bagOf(view.state.facts).cidr ?? settings.cidr ?? '');
          if (part.type === 'host') {
            // The agent says the system once it runs; before that, the disk's name is what is known.
            const family = String(bagOf(view.state.facts).family ?? bagOf(settings.os).family ?? '');
            const disk = String(settings.disk ?? '').split(/[\\/]/).pop()?.replace(/\.[^.]+$/, '') ?? '';
            line = family ? family[0]!.toUpperCase() + family.slice(1) : disk;
          }
        }
        if (live) setLines((was) => ({ ...was, [part.id]: { line, working } }));
      })().catch(() => undefined);
    }
    return () => { live = false; };
    // `key` stands for `parts`, a new array every render.
  }, [key]);
  return lines;
}

/** When the part's note began, for a note that counts: "Waiting for it to answer · 0:42". */
const sinceOf = (part: EnvironmentPartView) => {
  const since = (part.note?.values as Record<string, unknown> | undefined)?.since;
  return typeof since === 'string' ? Date.parse(since) : NaN;
};

const minutesSince = (part: EnvironmentPartView) =>
  Math.max(1, Math.round((Date.now() - sinceOf(part)) / 60_000));

/** m:ss since `at`, ticking. */
function Since({ at }: { at: number }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000));
  return <span className="bb-mono">{`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}</span>;
}

/** "Off", "Waiting for its machine", "Off · state saved". */
function stateOf(part: EnvironmentPartView, long = false): string {
  const base = part.lifecycle.startsWith('waiting_')
    ? t(`beatbox.switcher.${part.lifecycle as 'waiting_host' | 'waiting_network'}`)
    : runtimeText(`beatbox.plain.state.${part.lifecycle}`);
  if (!part.note) return base;
  if (part.note.code === 'host.state_saved') {
    return `${base} · ${t(long ? 'beatbox.environment.saved_long' : 'beatbox.environment.saved_short')}`;
  }
  return say(part.note);
}

/** A machine that is off can be started alone; what it stands on comes with it. */
const startable = (part: EnvironmentPartView) =>
  part.type === 'host' && (part.lifecycle === 'stopped' || part.lifecycle === 'created');

function Row({ part, tone, on: chosen, onPick, line, onStart }: {
  part: EnvironmentPartView; tone: Tone; on: boolean; onPick: () => void;
  line?: { line: string; working?: [number, number] }; onStart?: () => void;
}) {
  const kind = kindOf(part.type, 0);
  const sub = [kind, line?.line, part.memory && part.type !== 'network' ? `${gb(part.memory)} GB` : ''].filter(Boolean).join(' · ');
  const working = part.type === 'server' && on(part) && !part.note && line?.working;
  return (
    <div className="bb-env-rowline">
      <button type="button" className={`bb-env-row${chosen ? ' is-on' : ''}`} aria-pressed={chosen} onClick={onPick}>
        <span className="bb-env-dot" style={{ background: toneInk(tone) }} />
        <span className="bb-env-names"><b>{part.name}</b><small>{sub}</small></span>
        <span className="bb-env-state" style={{ color: tone === 'neutral' ? undefined : toneInk(tone) }}>
          {working ? t('beatbox.environment.detail.working', { working: working[0], count: working[1] }) : stateOf(part)}
          {Number.isNaN(sinceOf(part)) ? null : <> · <Since at={sinceOf(part)} /></>}
        </span>
      </button>
      {onStart ? <Button size="sm" onClick={onStart}>{t('beatbox.environment.start')}</Button> : null}
    </div>
  );
}

const bagOf = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' ? value as Record<string, unknown> : {});
const rowsOf = (value: unknown) => (Array.isArray(value) ? value.map(bagOf) : []);
const turning = (lifecycle: string) => lifecycle === 'running' || lifecycle === 'paused';

/** What is known of the picked part, and the way to its own page. */
function Detail({ env, part, onClose }: { env: EnvironmentView; part: EnvironmentPartView; onClose: () => void }) {
  const light = part.type === 'light';
  const id = light ? part.drivenBy[0]! : part.id;
  // A Server is driven by its network too; only its machine holds it.
  const servers = part.type === 'host' ? env.parts.filter((each) => each.type === 'server' && each.drivenBy.includes(part.id)) : [];
  const [views, setViews] = useState<Map<string, SandboxView>>(new Map());
  const key = `${id}:${part.lifecycle}:${servers.map((each) => `${each.id}:${each.lifecycle}`).join(',')}`;
  useEffect(() => {
    let live = true;
    void (async () => {
      const view = await call('sandbox.view', { id });
      const network = part.type === 'host' ? cableOf(view)?.sandbox : undefined;
      const more = await Promise.all([...(network ? [network] : []), ...servers.map((each) => each.id)]
        .map((other) => call('sandbox.view', { id: other }).catch(() => null)));
      if (live) setViews(new Map([view, ...more].filter((each): each is SandboxView => each !== null).map((each) => [each.id, each])));
    })().catch(() => undefined);
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` names what is read.
  }, [key]);

  const view = views.get(id);
  const facts = bagOf(view?.state.facts);
  const cable = part.type === 'host' ? cableOf(view) : undefined;
  const network = light ? view : cable ? views.get(cable.sandbox) : undefined;
  const node = rowsOf(bagOf(network?.state.facts).nodes).find((each) => each.node === (light ? part.name : cable?.node));
  const [device, port] = String(node?.at ?? '').split(':');
  const traffic = rowsOf(bagOf(network?.state.facts).cable_traffic).find((each) => each.node === node?.node);
  const disk = String(bagOf(view?.config.settings).disk ?? '').split(/[\\/]/).pop()?.replace(/\.[a-z0-9]+$/i, '') ?? '';
  const kind = part.type === 'host' ? [t('beatbox.nav.host'), disk].filter(Boolean).join(' · ') : kindOf(part.type, 0);
  const page = light ? 'network' : KINDS[part.type];
  const open = () => {
    if (!page) return;
    remember(page, id);
    navigate(PAGE[page]);
  };
  const inside = (server: EnvironmentPartView) => {
    if (server.lifecycle === 'waiting_host') return t('beatbox.environment.detail.waits');
    const services = rowsOf(bagOf(views.get(server.id)?.state.facts).services);
    if (!turning(server.lifecycle) || !services.length) return stateOf(server).toLowerCase();
    return t('beatbox.environment.detail.working', {
      working: services.filter((each) => each.state === 'running').length, count: services.length,
    });
  };

  return (
    <section className="bb-env-detail">
      <header>
        <div>
          <small>{kind}</small>
          <h2>{part.name}</h2>
          <span className={turning(part.lifecycle) ? 'is-on' : undefined}>{stateOf(part, true)}</span>
        </div>
        <button type="button" className="bb-env-iconbtn is-quiet" aria-label={t('beatbox.environment.detail.close')}
                title={t('beatbox.environment.detail.close')} onClick={onClose}>
          <Icon name="close" size="sm" />
        </button>
      </header>
      <div className="bb-env-detail-body">
        <dl>
          {part.type === 'host' ? (
            <>
              <dt>{t('beatbox.environment.memory')}</dt><dd>{gb(Number(bagOf(view?.config.resources).memory ?? part.memory))} GB</dd>
              <dt>{t('beatbox.environment.detail.processors')}</dt><dd>{String(bagOf(view?.config.resources).cpu ?? part.cpu)}</dd>
            </>
          ) : null}
          {part.type === 'network' ? (
            <>
              <dt>{t('beatbox.environment.detail.range')}</dt><dd className="bb-mono">{String(facts.cidr ?? '')}</dd>
              <dt>{t('beatbox.net.internet.title')}</dt>
              <dd>{t(facts.internet === true ? 'beatbox.net.internet.on_short' : 'beatbox.net.internet.none_short')}</dd>
            </>
          ) : null}
          {node ? (
            <>
              <dt>{t('beatbox.environment.detail.address')}</dt><dd className="bb-mono">{String(node.address ?? '')}</dd>
              {device ? <><dt>{t('beatbox.environment.detail.plugged')}</dt><dd>{t('beatbox.environment.detail.at', { device, port: port ?? '' })}</dd></> : null}
            </>
          ) : null}
          {part.type === 'server' ? rowsOf(facts.services).map((service) => {
            // A Server left waiting keeps its last facts; none of its services runs.
            const working = turning(part.lifecycle) && service.state === 'running';
            return (
              <Fragment key={String(service.service)}>
                <dt>{String(service.service)}</dt>
                <dd className={working ? 'bb-env-ok' : undefined}>
                  {runtimeText(`beatbox.plain.state.${working ? 'running' : turning(part.lifecycle) ? String(service.state ?? 'stopped') : 'stopped'}`)}
                </dd>
              </Fragment>
            );
          }) : null}
        </dl>
        {part.type === 'host' && network ? (
          <div className="bb-env-detail-block">
            <small>{t('beatbox.environment.detail.cable')} <Info text={t('beatbox.environment.detail.cable_info')} /></small>
            <div className="bb-env-detail-line">
              <span>{cableLine({
                latency_ms: Number(traffic?.latency_ms ?? 0), jitter_ms: Number(traffic?.jitter_ms ?? 0),
                loss_percent: Number(traffic?.loss_percent ?? 0), bandwidth_kbps: Number(traffic?.bandwidth_kbps ?? 0),
              })}</span>
              <Button size="sm" onClick={() => { remember('network', network.id); navigate('network/traffic'); }}>{t('beatbox.environment.detail.change')}</Button>
            </div>
          </div>
        ) : null}
        {servers.length ? (
          <div className="bb-env-detail-block">
            <small>{t('beatbox.environment.detail.inside')}</small>
            {servers.map((server) => <span key={server.id}>{server.name} · {inside(server)}</span>)}
          </div>
        ) : null}
        <div className="bb-env-detail-acts">
          <Button size="sm" onClick={open}>{t('beatbox.environment.detail.open')}</Button>
        </div>
      </div>
    </section>
  );
}

/* ── choosing the parts ───────────────────────────────────────────────── */

interface Candidate extends SandboxSummary { drivenBy: string[]; memory: number }

/** Every sandbox with who drives it, and the Environment each already belongs to. */
function useCandidates(except: string) {
  const [all, setAll] = useState<Candidate[] | null>(null);
  const [taken, setTaken] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    void (async () => {
      const rows = await call('sandbox.list');
      // One sandbox that can't be read must not hide the others.
      const views = await Promise.all(rows.map((row) => call('sandbox.view', { id: row.id }).catch(() => null)));
      const envs = await call('environment.list').catch(() => []);
      if (!live) return;
      setAll(rows.map((row, index) => {
        const resources = views[index]?.config.resources as { memory?: number } | null | undefined;
        return { ...row, drivenBy: views[index]?.drivenBy ?? [], memory: Number(resources?.memory ?? 0) };
      }));
      setTaken(new Map(envs.filter((env) => env.id !== except)
        .flatMap((env) => env.parts.map((part) => [part.id, env.name] as const))));
    })().catch(() => live && setAll([]));
    return () => { live = false; };
  }, [except]);
  return { all, taken };
}

/**
 * Adding a part brings what it needs (its network, its machine) and what
 * stands on it (a network's machines, a machine's Server). Leaving one out
 * takes what stood on it, which couldn't run without it.
 */
function useParts(all: Candidate[] | null, taken: Map<string, string>, start: string[]) {
  const [picked, setPicked] = useState<Set<string>>(new Set(start));
  const byId = new Map((all ?? []).map((row) => [row.id, row]));
  const above = (id: string, into: Set<string>) => {
    for (const driver of byId.get(id)?.drivenBy ?? []) {
      if (!into.has(driver) && byId.has(driver) && !taken.has(driver)) { into.add(driver); above(driver, into); }
    }
  };
  const below = (id: string, into = new Set<string>()) => {
    for (const row of all ?? []) {
      if (row.drivenBy.includes(id) && !into.has(row.id) && !taken.has(row.id)) { into.add(row.id); below(row.id, into); }
    }
    return into;
  };
  const add = (id: string) => setPicked((now) => {
    const next = new Set(now).add(id);
    above(id, next);
    below(id, next);
    return next;
  });
  const drop = (id: string) => setPicked((now) => {
    const next = new Set(now);
    for (const each of below(id, new Set([id]))) next.delete(each);
    return next;
  });
  return { picked, add, drop, below };
}

/**
 * A new Environment, or the parts of one: what can go in on the left, the
 * Environment taking shape on the right.
 */
function PartsScreen({ env, onCancel }: { env?: EnvironmentView; onCancel?: () => void }) {
  const { all, taken } = useCandidates(env?.id ?? '');
  const { picked, add, drop, below } = useParts(all, taken, env?.parts.map((part) => part.id) ?? []);
  const [name, setName] = useState('');
  const [query, setQuery] = useState('');
  const [empties, setEmpties] = useState(false);
  const [busy, setBusy] = useState(false);
  const [told, setTold] = useState('');
  const [sure, setSure] = useState(false);
  const [ready, setReady] = useState<ReadyId | null>(null);
  const { disks, disk, setDisk } = useDisks();

  if (!all) return null;
  const byId = new Map(all.map((row) => [row.id, row]));
  const under = new Map(all.map((row) => [row.id, [...below(row.id)].map((id) => byId.get(id)!)]));
  const q = query.trim().toLowerCase();
  const found = (row: Candidate) => !q || [row, ...under.get(row.id)!].some((each) => each.name.toLowerCase().includes(q));
  const networks = all.filter((row) => row.type === 'network' && found(row));
  // Only empty networks that aren't in yet fold away: one already in must stay in sight.
  const folds = (row: Candidate) => !under.get(row.id)!.length && !picked.has(row.id);
  const busyNets = networks.filter((row) => !folds(row));
  const emptyNets = networks.filter(folds);
  // Servers come with their machine, so only what stands on nothing is offered alone.
  const alone = all.filter((row) => row.type !== 'network' && !row.drivenBy.some((id) => byId.has(id)) && found(row));
  const chosen = all.filter((row) => picked.has(row.id));
  const memory = chosen.reduce((sum, row) => sum + row.memory, 0);
  // Until the person types one, the name follows the first network picked.
  const named = name || chosen.find((row) => row.type === 'network')?.name || t('beatbox.nav.environment');

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setTold('');
    try {
      await work();
    } catch (error) {
      setTold(fault(error));
      setBusy(false);
    }
  }
  const readyName = name || (ready ? t(`beatbox.environment.ready.${ready}`) : '');
  const make = () => run(async () => {
    const made = ready ? { id: await makeReady(READY[ready], readyName.trim(), disk) }
      : await call('environment.create', { name: named.trim(), parts: [...picked] });
    rememberEnvironment(made.id);
    environmentsChanged();
    navigate('environment/overview');
  });
  const save = () => run(async () => {
    await call('environment.parts', { id: env!.id, parts: [...picked] });
    onCancel?.();
  });
  const forget = () => run(async () => {
    const left = await call('environment.destroy', { id: env!.id });
    rememberEnvironment(left[0]?.id ?? '');
    environmentsChanged();
    onCancel?.();
  });

  const pickRow = (row: Candidate, icon: 'network' | 'monitor') => {
    const other = taken.get(row.id);
    const whole = [row, ...under.get(row.id)!].every((each) => picked.has(each.id));
    const meta = [
      under.get(row.id)!.length ? t('beatbox.switcher.nodes', { count: under.get(row.id)!.length }) : '',
      [row, ...under.get(row.id)!].reduce((sum, each) => sum + each.memory, 0),
    ].map((each) => (typeof each === 'number' ? (each ? `${gb(each)} GB` : '') : each)).filter(Boolean).join(' · ');
    return (
      <li key={row.id} className={`bb-env-pick-row${whole ? ' is-in' : ''}`}>
        <Icon name={icon} size="sm" />
        <b>{row.name}</b>
        {other ? <span className="bb-env-meta">{t('beatbox.environment.in_other', { name: other })}</span>
          : whole ? (
            <span className="bb-env-added">{t('beatbox.environment.added')}<Icon name="check" size="sm" /></span>
          ) : (
            <>
              <span className="bb-env-meta">{meta}</span>
              <button type="button" className="bb-env-iconbtn" aria-label={t('beatbox.environment.add', { name: row.name })}
                      onClick={() => add(row.id)}>
                <Icon name="plus" size="sm" />
              </button>
            </>
          )}
      </li>
    );
  };

  const { roots, children } = shape(chosen);
  const branch = (rows: Candidate[]) => rows.map((row) => (
    <li key={row.id}>
      <div className="bb-env-row">
        <span className="bb-env-dot" style={{ background: toneInk('neutral') }} />
        <b>{row.name}</b>
        <span className="bb-faint">{kindOf(row.type, row.memory)}</span>
        <button type="button" className="bb-env-iconbtn is-quiet" aria-label={t('beatbox.environment.leave_out', { name: row.name })}
                onClick={() => drop(row.id)}>
          <Icon name="close" size="sm" />
        </button>
      </div>
      {children.get(row.id)?.length ? <ul>{branch(children.get(row.id)!)}</ul> : null}
    </li>
  ));

  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <div className="bb-srv-toptext">
          <div className="bb-pagehead-title">
            <h1 className="bb-t-title" style={{ margin: 0 }}>
              {env ? t('beatbox.environment.parts_of', { name: env.name }) : t('beatbox.environment.new')}
            </h1>
            <Info text={t(env ? 'beatbox.environment.delete_info' : 'beatbox.environment.new_info')} />
          </div>
          {told ? <small className="bb-sbx-no">{told}</small> : null}
        </div>
        <div className="bb-srv-topacts">
          {env ? (
            <Button variant="danger" disabled={busy} onClick={() => (sure ? void forget() : setSure(true))}>
              {t(sure ? 'beatbox.environment.delete_sure' : 'beatbox.environment.delete')}
            </Button>
          ) : null}
          {onCancel ? <Button onClick={onCancel}>{t('beatbox.net.lab.cancel')}</Button> : null}
          <Button variant="primary" disabled={busy || (ready ? !disk || !readyName.trim() : !picked.size)}
                  onClick={() => void (env ? save() : make())}>
            {t(env ? 'beatbox.environment.save' : 'beatbox.environment.make')}
          </Button>
        </div>
      </header>

      {env ? null : <ReadyCards on={ready} onPick={(id) => { setReady(id); setName(''); }} />}
      {ready ? (
        <ReadySetup ready={READY[ready]} name={readyName} onName={setName} disks={disks} disk={disk} onDisk={setDisk} />
      ) : all.length ? (
        <div className="bb-field">
          {env ? null : <span>{t('beatbox.environment.ready.mine')}</span>}
          <div className="bb-env-pick">
            <Card>
              <label className="bb-env-search">
                <Icon name="search" size="sm" />
                <input type="search" className="bb-input" value={query} placeholder={t('beatbox.environment.search')}
                       aria-label={t('beatbox.environment.search')} onChange={(e) => setQuery(e.target.value)} />
              </label>
              {busyNets.length || emptyNets.length ? (
                <section className="bb-env-group">
                  <h2>{t('beatbox.switcher.networks')}</h2>
                  <ul>
                    {busyNets.map((row) => pickRow(row, 'network'))}
                    {/* Searching opens them: a match must not hide behind the fold. */}
                    {emptyNets.length && !empties && !q ? (
                      <li>
                        <button type="button" className="bb-env-fold" onClick={() => setEmpties(true)}>
                          <ChevronRight className="size-4" />
                          {t('beatbox.environment.empties', { count: emptyNets.length })}
                        </button>
                      </li>
                    ) : emptyNets.map((row) => pickRow(row, 'network'))}
                  </ul>
                </section>
              ) : null}
              {alone.length ? (
                <section className="bb-env-group">
                  <h2>{t('beatbox.environment.alone')}</h2>
                  <ul>{alone.map((row) => pickRow(row, 'monitor'))}</ul>
                </section>
              ) : null}
            </Card>

            <Card>
              {env && !memory ? null : (
              <div className="bb-env-shape-head">
                {env ? null : (
                  <label className="bb-field" htmlFor="bb-env-name">
                    <span>{t('beatbox.environment.name')}</span>
                    <input id="bb-env-name" className="bb-input" value={name} placeholder={named} onChange={(e) => setName(e.target.value)} />
                  </label>
                )}
                {memory ? <span className="bb-env-meta">{t('beatbox.environment.up_to', { gb: gb(memory) })}</span> : null}
              </div>
              )}
              {chosen.length ? <ul className="bb-env-tree is-compact">{branch(roots)}</ul>
                : <p className="bb-env-nothing">{t('beatbox.environment.nothing_in')}</p>}
            </Card>
          </div>
        </div>
      ) : env ? <p className="bb-faint" style={{ margin: 0 }}>{t('beatbox.environment.nothing')}</p> : null}
    </div>
  );
}
