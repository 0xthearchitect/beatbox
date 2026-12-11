import { useEffect, useRef, useState } from 'react';
import { Button, Card, Meter, PortInput, Segmented } from '../components';
import { call } from '../bridge/client';
import type { EnvironmentPartView, EnvironmentView } from '../bridge/types';
import { useEnvironments } from '../environments';
import { activeLanguage, fault, say, t } from '../i18n';
import { bytesText } from './Programs';
import { act, bag, rows } from './Server';
import { limitsArgument, limitsOf, type Limits } from './ServerLimits';

const on = (part: EnvironmentPartView) => part.lifecycle === 'running' || part.lifecycle === 'paused';
const GB = 1024;
/** `3072` -> `3`, `3800` -> `3.7`. */
const gb = (mb: number) => String(Math.round((mb / GB) * 10) / 10);
/** What something holds now: "38 MB" while "0 GB" would hide it, "2.9 GB" after. */
export const nowText = (mb: number) => (mb < 100 ? `${Math.round(mb)} MB` : `${gb(mb)} GB`);
const sum = (parts: EnvironmentPartView[], key: 'memory' | 'cpu' | 'storage') =>
  parts.reduce((total, part) => total + part[key], 0);
export const coresText = (count: number) => (count === 1 ? t('beatbox.environment.limits.one_core') : t('beatbox.environment.limits.cores', { count }));

/** Read while the page is in front, every few seconds; nothing when hidden. */
function useEvery(read: () => void, key: string, ms = 4000) {
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    const tick = () => { if (!document.hidden) latest.current(); };
    tick();
    const timer = window.setInterval(tick, ms);
    return () => window.clearInterval(timer);
  }, [key, ms]);
}

/** What each running machine holds now and how busy it is, from its QEMU. */
export function useMachinesNow(machines: EnvironmentPartView[]) {
  const [now, setNow] = useState<Record<string, { memory: number; cores: number | null }>>({});
  // Processor time is a running total: the share used is the step between two reads.
  const last = useRef<Record<string, { cpu: number; at: number }>>({});
  const ids = machines.filter(on).map((part) => part.id).join(' ');
  useEvery(() => {
    for (const id of ids.split(' ').filter(Boolean)) {
      call('sandbox.refresh', { id }).then((view) => {
        const facts = bag(view.state.facts);
        if (typeof facts.memory_now_mb !== 'number') return;
        const cpu = Number(facts.cpu_seconds);
        const at = Date.now() / 1000;
        const before = last.current[id];
        last.current[id] = { cpu, at };
        const cores = before && at > before.at && Number.isFinite(cpu) ? Math.max(0, (cpu - before.cpu) / (at - before.at)) : null;
        setNow((was) => ({ ...was, [id]: { memory: facts.memory_now_mb as number, cores: cores ?? was[id]?.cores ?? null } }));
      }).catch(() => undefined);
    }
  }, ids);
  return Object.fromEntries(Object.entries(now).filter(([id]) => ids.split(' ').includes(id)));
}

interface Service { name: string; server: string; running: boolean; limits: Limits; bytes: number | null }

/** Each Server's services, with their limits and, when running, what they hold now. */
function useServices(servers: EnvironmentPartView[]) {
  const [found, setFound] = useState<Record<string, Service[]>>({});
  const ids = servers.filter(on).map((part) => `${part.id}:${part.name}`).join(' ');
  useEvery(() => {
    for (const each of ids.split(' ').filter(Boolean)) {
      const [id, name] = each.split(':') as [string, string];
      void (async () => {
        const listed = rows((await act(id, 'service.list')).services);
        const services = await Promise.all(listed.map(async (row): Promise<Service> => {
          const running = row.state === 'running';
          const usage = running && row.pid != null ? await act(id, 'service.usage', { service: String(row.service) }).catch(() => null) : null;
          return {
            name: String(row.service), server: name, running, limits: limitsOf(row.limits),
            bytes: usage && usage.kept === true ? Number(usage.memory) : null,
          };
        }));
        setFound((was) => ({ ...was, [id]: services }));
      })().catch(() => undefined);
    }
  }, ids, 5000);
  return found;
}

export function EnvironmentLimits() {
  const envs = useEnvironments();
  if (!envs.chosen) return null;
  return <LimitsPage key={envs.chosen.id} env={envs.chosen} />;
}

type Kind = 'memory' | 'cpu' | 'storage';
/** As typed: a field may be empty for a moment. */
type Draft = Record<Kind, string | null>;

function LimitsPage({ env }: { env: EnvironmentView }) {
  const saved: Draft = {
    memory: env.limits.memory == null ? null : gb(env.limits.memory),
    cpu: env.limits.cpu == null ? null : String(env.limits.cpu),
    storage: env.limits.storage == null ? null : gb(env.limits.storage),
  };
  // Untouched, the form follows the saved limits, even when they change elsewhere.
  const [edit, setDraft] = useState<Draft | null>(null);
  const draft = edit ?? saved;
  const [told, setTold] = useState('');
  const [saving, setSaving] = useState(false);
  const [free, setFree] = useState<number | null>(null);
  useEffect(() => {
    call('storage.free').then((answer) => setFree(answer.freeBytes)).catch(() => setFree(null));
  }, []);

  const machines = env.parts.filter((part) => part.type === 'host');
  const servers = env.parts.filter((part) => part.type === 'server');
  const now = useMachinesNow(machines);
  const services = useServices(servers);
  const running = env.parts.filter(on);
  const changed = (Object.keys(draft) as Kind[]).some((kind) => draft[kind] !== saved[kind]);

  // In the engine's units, what runs now and what everything may use.
  const want = { memory: sum(env.parts, 'memory'), cpu: sum(env.parts, 'cpu'), storage: sum(env.parts, 'storage') };
  const held = { memory: sum(running, 'memory'), cpu: sum(running, 'cpu'), storage: sum(running, 'storage') };
  const limitOf = (kind: Kind) => {
    const typed = draft[kind];
    if (typed == null) return null;
    return kind === 'cpu' ? Number(typed) : Math.round(Number(typed) * GB);
  };
  const valid = (['memory', 'cpu', 'storage'] as Kind[]).every((kind) => draft[kind] == null || Number(draft[kind]) >= 1);
  const below = (kind: Kind) => { const limit = limitOf(kind); return limit != null && held[kind] > limit; };
  const blocked = (['memory', 'cpu', 'storage'] as Kind[]).some(below);
  // The biggest running machine is the one worth stopping.
  const biggest = [...running].filter((part) => part.type === 'host').sort((a, b) => b.memory - a.memory)[0];

  async function save() {
    setSaving(true);
    setTold('');
    try {
      await call('environment.limits', { id: env.id, memory: limitOf('memory'), cpu: limitOf('cpu'), storage: limitOf('storage') });
      setDraft(null);
    } catch (error) {
      const reason = (error as { reason?: Parameters<typeof say>[0] | null }).reason;
      setTold(reason ? say(reason) : fault(error));
    }
    setSaving(false);
  }

  const usedMemory = Object.values(now).reduce((total, each) => total + each.memory, 0);
  const busyCores = Object.values(now).reduce((total, each) => total + (each.cores ?? 0), 0);
  const measured = Object.values(now).some((each) => each.cores != null);
  const usedDisk = want.storage;

  const column = (kind: Kind) => {
    const label = t(`beatbox.environment.limits.${kind}`);
    const unit = kind === 'cpu' ? t('beatbox.environment.limits.cores_unit') : 'GB';
    const limit = limitOf(kind);
    const amount = kind === 'cpu' ? coresText(want.cpu) : `${gb(want[kind])} GB`;
    const over = limit != null && want[kind] > limit;
    const shownLimit = limit == null ? '' : kind === 'cpu' ? String(limit) : `${gb(limit)} GB`;
    const need = kind === 'cpu' ? coresText(held.cpu) : `${gb(held[kind])} GB`;
    const computer = kind === 'memory' ? env.limits.computerMemory : kind === 'cpu' ? env.limits.computerCores : null;
    let line = '';
    if (below(kind)) {
      line = biggest ? t('beatbox.environment.limits.below', { need, name: biggest.name }) : t('beatbox.environment.limits.below_any', { need });
    } else if (kind === 'memory') {
      line = [Object.keys(now).length ? t('beatbox.environment.limits.using', { amount: nowText(usedMemory) }) : '',
        computer ? t('beatbox.environment.limits.computer', { amount: `${gb(computer)} GB` }) : ''].filter(Boolean).join(' · ');
    } else if (kind === 'cpu') {
      line = [measured && computer ? t('beatbox.environment.limits.busy', { pct: Math.round((busyCores / computer) * 100) }) : '',
        t('beatbox.environment.limits.computer', { amount: String(computer) })].filter(Boolean).join(' · ');
    } else if (free != null) {
      line = t('beatbox.environment.points.free', { size: bytesText(free) });
    }
    return (
      <div key={kind} className="bb-lim-col">
        <small>{label}</small>
        <span className="bb-lim-set">
          <Segmented label={label} value={draft[kind] == null ? 'none' : 'up'} disabled={saving}
                     options={[{ value: 'none', label: t('beatbox.environment.limits.none') }, { value: 'up', label: t('beatbox.environment.limits.up_to') }]}
                     onChange={(pick) => setDraft({ ...draft, [kind]: pick === 'none' ? null : draft[kind] ?? String(Math.max(1, Math.ceil(kind === 'cpu' ? want.cpu : want[kind] / GB))) })} />
          {draft[kind] != null ? <>
            <PortInput id={`bb-lim-${kind}`} label={label} min={1} max={kind === 'cpu' ? 1024 : 1 << 20} defaultPort={1}
                       value={draft[kind]!} onChange={(value) => setDraft({ ...draft, [kind]: value })} />
            <span className="bb-faint">{unit}</span>
          </> : null}
        </span>
        <span className="bb-lim-amount">
          <b style={over ? { color: 'var(--bb-color-amber)' } : undefined}>{kind === 'storage' && limit == null ? `${gb(usedDisk)} GB` : amount}</b>
          <span className="bb-faint">{limit == null ? (kind === 'storage' ? ` ${t('beatbox.environment.limits.used')}` : '') : ` ${t('beatbox.environment.limits.of', { limit: shownLimit })}`}</span>
        </span>
        <Meter value={limit == null ? 0 : want[kind]} max={limit ?? 1} tone={limit == null ? undefined : over ? 'amber' : 'mint'} />
        {line ? <small className={below(kind) ? 'bb-lim-warn' : 'bb-faint'}>{line}</small> : null}
      </div>
    );
  };

  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <h1 className="bb-t-title bb-srv-title">{t('beatbox.nav.limits')}</h1>
      </header>
      <Card title={t('beatbox.environment.limits.whole')} info={t('beatbox.environment.limits.whole_info')}>
        <div className="bb-lim-cols">{(['memory', 'cpu', 'storage'] as Kind[]).map(column)}</div>
        {changed ? (
          <div className="bb-lim-acts">
            <Button variant="primary" disabled={saving || blocked || !valid} onClick={() => void save()}>{t('beatbox.environment.save')}</Button>
            <Button disabled={saving} onClick={() => { setDraft(null); setTold(''); }}>{t('beatbox.environment.points.cancel')}</Button>
          </div>
        ) : null}
        {told ? <small className="bb-sbx-no">{told}</small> : null}
      </Card>
      <Card title={t('beatbox.environment.limits.who')}>
        <Who env={env} machines={machines} servers={servers} now={now} services={services} limit={limitOf('memory')} />
      </Card>
    </div>
  );
}

function Who({ env, machines, servers, now, services, limit }: {
  env: EnvironmentView; machines: EnvironmentPartView[]; servers: EnvironmentPartView[];
  now: Record<string, { memory: number }>; services: Record<string, Service[]>; limit: number | null;
}) {
  const [open, setOpen] = useState('');
  const [unfolded, setUnfolded] = useState(false);
  // A service with no limit and nothing to show folds into one line.
  const rowsOf = (machine: EnvironmentPartView) => servers
    .filter((server) => server.drivenBy.includes(machine.id))
    .flatMap((server) => (services[server.id] ?? []).map((service) => ({ service, server })));
  const isQuiet = (service: Service) => !limited(service) && service.bytes == null;
  const quiet = machines.flatMap(rowsOf).filter(({ service }) => isQuiet(service));

  return (
    <div className="bb-lim-who">
      <div className="bb-lim-row bb-lim-headrow"><span>{t('beatbox.environment.limits.part')}</span><span>{t('beatbox.environment.limits.may')}</span><span>{t('beatbox.environment.limits.now')}</span><span /></div>
      {machines.map((machine) => (
        <div key={machine.id}>
          {open === machine.id ? (
            <MachineEdit env={env} machine={machine} limit={limit} onDone={() => setOpen('')} />
          ) : (
            <div className="bb-lim-row">
              <span><b>{machine.name}</b> <span className="bb-faint">· {t('beatbox.nav.host')}</span></span>
              <span>{`${gb(machine.memory)} GB · ${coresText(machine.cpu)} · ${gb(machine.storage)} GB`}</span>
              <NowCell value={now[machine.id]?.memory} of={machine.memory} running={on(machine)} />
              <Button size="sm" onClick={() => setOpen(machine.id)}>{t('beatbox.environment.limits.change')}</Button>
            </div>
          )}
          {rowsOf(machine).filter(({ service }) => !isQuiet(service)).map(({ service, server }) => {
            const key = `${server.id}/${service.name}`;
            return open === key ? (
              <ServiceEdit key={key} server={server} service={service} onDone={() => setOpen('')} />
            ) : (
              <div key={key} className="bb-lim-row is-in">
                <span><b>{service.name}</b> <span className="bb-faint">· {service.server}</span></span>
                <span className={service.limits.memory_mb == null ? 'bb-faint' : undefined}>
                  {service.limits.memory_mb == null ? t('beatbox.environment.limits.none') : t('beatbox.environment.limits.up_to_mb', { mb: service.limits.memory_mb })}
                </span>
                <span className="bb-faint">{service.bytes != null ? <b className="bb-lim-strong">{bytesText(service.bytes)}</b> : service.running ? '' : t('beatbox.environment.limits.off')}</span>
                <Button size="sm" onClick={() => setOpen(key)}>{t('beatbox.environment.limits.change')}</Button>
              </div>
            );
          })}
        </div>
      ))}
      {quiet.length ? (
        unfolded ? quiet.map(({ service, server }) => {
          const key = `${server.id}/${service.name}`;
          return open === key ? <ServiceEdit key={key} server={server} service={service} onDone={() => setOpen('')} /> : (
            <div key={key} className="bb-lim-row is-in">
              <span><b>{service.name}</b> <span className="bb-faint">· {service.server}</span></span>
              <span className="bb-faint">{t('beatbox.environment.limits.none')}</span>
              <span className="bb-faint">{service.running ? '' : t('beatbox.environment.limits.off')}</span>
              <Button size="sm" onClick={() => setOpen(key)}>{t('beatbox.environment.limits.change')}</Button>
            </div>
          );
        }) : (
          <button type="button" className="bb-lim-fold" onClick={() => setUnfolded(true)}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
            {t('beatbox.environment.limits.quiet', { names: new Intl.ListFormat(activeLanguage().replace('_', '-'), { type: 'conjunction' }).format(quiet.map(({ service }) => service.name)) })}
          </button>
        )
      ) : null}
    </div>
  );
}

const limited = (service: Service) => service.limits.memory_mb != null || service.limits.cpu != null || service.limits.tasks != null;

function NowCell({ value, of, running }: { value: number | undefined; of: number; running: boolean }) {
  if (!running) return <span className="bb-faint">{t('beatbox.environment.limits.off')}</span>;
  if (value == null) return <span />;
  return (
    <span className="bb-lim-now">
      <span className="bb-faint"><b className="bb-lim-strong">{nowText(value)}</b> {t('beatbox.environment.limits.of', { limit: `${gb(of)} GB` })}</span>
      <Meter value={value} max={of} tone={value / of >= 0.85 ? 'amber' : 'mint'} />
    </span>
  );
}

/** A machine's memory and cores. QEMU reads them when it starts, so only while it is off. */
function MachineEdit({ env, machine, limit, onDone }: { env: EnvironmentView; machine: EnvironmentPartView; limit: number | null; onDone: () => void }) {
  // The field takes whole GB, so 1.5 shows as 2: what is shown is what Save keeps.
  const [memory, setMemory] = useState(String(Math.max(1, Math.ceil(machine.memory / GB))));
  const [cores, setCores] = useState(String(Math.max(1, machine.cpu)));
  const [told, setTold] = useState('');
  const [saving, setSaving] = useState(false);
  const running = on(machine);
  const total = sum(env.parts, 'memory') - machine.memory + Number(memory) * GB;
  const valid = Number(memory) >= 1 && Number(cores) >= 1;

  async function save() {
    setSaving(true);
    try {
      await call('sandbox.reconfigure', { id: machine.id, memory: Number(memory) * GB, cpu: Number(cores), settings: {} });
      onDone();
    } catch (error) {
      const reason = (error as { reason?: Parameters<typeof say>[0] | null }).reason;
      setTold(reason ? say(reason) : fault(error));
      setSaving(false);
    }
  }
  return (
    <div className="bb-lim-edit">
      <span><b>{machine.name}</b> <span className="bb-faint">· {t('beatbox.nav.host')}</span></span>
      <div className="bb-lim-fields">
        <label><small>{t('beatbox.environment.limits.memory')}</small>
          <span><PortInput id={`bb-lim-m-${machine.id}`} label={t('beatbox.environment.limits.memory')} min={1} max={1024} defaultPort={2}
                           value={memory} onChange={setMemory} /><span className="bb-faint">GB</span></span>
        </label>
        <label><small>{t('beatbox.environment.limits.cpu')}</small>
          <span><PortInput id={`bb-lim-c-${machine.id}`} label={t('beatbox.environment.limits.cpu')} min={1} max={256} defaultPort={2}
                           value={cores} onChange={setCores} /><span className="bb-faint">{t('beatbox.environment.limits.cores_unit')}</span></span>
        </label>
        <small className="bb-faint">
          {running ? t('beatbox.environment.limits.turn_off', { name: machine.name })
            : limit != null ? t('beatbox.environment.limits.for_env', { amount: `${gb(total)} GB`, limit: `${gb(limit)} GB`, name: env.name })
            : t('beatbox.environment.limits.next_start')}
        </small>
      </div>
      {told ? <small className="bb-sbx-no">{told}</small> : null}
      <div className="bb-lim-acts">
        <Button size="sm" variant="primary" disabled={running || saving || !valid} onClick={() => void save()}>{t('beatbox.environment.save')}</Button>
        <Button size="sm" disabled={saving} onClick={onDone}>{t('beatbox.environment.points.cancel')}</Button>
      </div>
    </div>
  );
}

/** How much memory one service may hold. Its other limits stay as they are. */
function ServiceEdit({ server, service, onDone }: { server: EnvironmentPartView; service: Service; onDone: () => void }) {
  const [mb, setMb] = useState<string | null>(service.limits.memory_mb == null ? null : String(service.limits.memory_mb));
  const [told, setTold] = useState('');
  const [saving, setSaving] = useState(false);
  // The engine's own bounds (crates/server/src/limits.rs).
  const valid = mb == null || (Number.isInteger(Number(mb)) && Number(mb) >= 32);

  async function save() {
    setSaving(true);
    try {
      await act(server.id, 'service.configure', { service: service.name, limits: limitsArgument({ ...service.limits, memory_mb: mb == null ? undefined : Number(mb) }) });
      onDone();
    } catch (error) {
      const reason = (error as { reason?: Parameters<typeof say>[0] | null }).reason;
      setTold(reason ? say(reason) : fault(error));
      setSaving(false);
    }
  }
  return (
    <div className="bb-lim-edit is-in">
      <span><b>{service.name}</b> <span className="bb-faint">· {service.server}</span></span>
      <div className="bb-lim-fields">
        <label><small>{t('beatbox.environment.limits.memory')}</small>
          <span>
            <Segmented label={t('beatbox.environment.limits.memory')} value={mb == null ? 'none' : 'up'}
                       options={[{ value: 'none', label: t('beatbox.environment.limits.none') }, { value: 'up', label: t('beatbox.environment.limits.up_to') }]}
                       onChange={(pick) => setMb(pick === 'none' ? null : mb ?? '256')} />
            {mb != null ? <><PortInput id={`bb-lim-s-${server.id}-${service.name}`} label={t('beatbox.environment.limits.memory')} min={32} max={1 << 20}
                                       defaultPort={256} value={mb} onChange={setMb} /><span className="bb-faint">MB</span></> : null}
          </span>
        </label>
      </div>
      {told ? <small className="bb-sbx-no">{told}</small> : null}
      <div className="bb-lim-acts">
        <Button size="sm" variant="primary" disabled={saving || !valid} onClick={() => void save()}>{t('beatbox.environment.save')}</Button>
        <Button size="sm" disabled={saving} onClick={onDone}>{t('beatbox.environment.points.cancel')}</Button>
      </div>
    </div>
  );
}
