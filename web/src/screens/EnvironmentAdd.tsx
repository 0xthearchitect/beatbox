import { useCallback, useEffect, useState } from 'react';
import { Button, Card, Info, Select } from '../components';
import { call, on } from '../bridge/client';
import type { DiskView, EnvironmentView, SandboxView } from '../bridge/types';
import { cableOf, plug } from '../cable';
import { environmentsChanged, useEnvironments } from '../environments';
import { fault, t } from '../i18n';
import { topoFrom } from '../network';
import { navigate } from '../router';

/** ms between looks at a running Environment's networks. */
const WATCH = 3000;

const bag = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' ? value as Record<string, unknown> : {});
const rows = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.map(bag) : []);
const gb = (mb: number) => String(Math.round((mb / 1024) * 10) / 10);
const turning = (lifecycle: string) => lifecycle === 'running' || lifecycle === 'paused';

/** Every part of the Environment in full, looked at again while any of it runs. */
function useViews(env: EnvironmentView) {
  const [views, setViews] = useState<Map<string, SandboxView>>(new Map());
  const ids = env.parts.map((part) => `${part.id}:${part.type}`).join(' ');
  const running = env.parts.some((part) => turning(part.lifecycle));
  const load = useCallback(async () => {
    const parts = ids.split(' ').filter(Boolean).map((each) => each.split(':') as [string, string]);
    // A network's drawing lives in its facts, which only a refresh brings up to date.
    const seen = await Promise.all(parts.map(([id, type]) =>
      call(type === 'network' ? 'sandbox.refresh' : 'sandbox.view', { id }).catch(() => null)));
    setViews(new Map(seen.filter((view): view is SandboxView => view !== null).map((view) => [view.id, view])));
  }, [ids]);
  useEffect(() => {
    void load();
    const off = on('sandbox', (event) => {
      if (event.name !== 'sandbox.action') void load();
    });
    if (!running) return off;
    const beat = window.setInterval(() => void load(), WATCH);
    return () => { off(); window.clearInterval(beat); };
  }, [load, running]);
  return { views, reload: load };
}


function OldEngine() {
  return (
    <div className="bb-srv-new">
      <h1 className="bb-t-title" style={{ margin: 0 }}>{t('beatbox.nav.environment')}</h1>
      <p className="bb-sbx-no" style={{ margin: 0 }}>{t('beatbox.environment.old_daemon')}</p>
    </div>
  );
}

/* ── add a part ───────────────────────────────────────────────────────── */

type Choice = 'machine' | 'light' | 'server';

export function EnvironmentAdd() {
  const envs = useEnvironments();
  if (envs.failed) return <OldEngine />;
  if (envs.list && !envs.list.length) {
    navigate('environment/overview');
    return null;
  }
  return envs.chosen ? <AddTo key={envs.chosen.id} env={envs.chosen} /> : null;
}

function AddTo({ env }: { env: EnvironmentView }) {
  const { views } = useViews(env);
  const [choice, setChoice] = useState<Choice>('machine');
  const [free, setFree] = useState<string[]>([]);
  // How many sandboxes are in no Environment yet, for the fourth choice.
  useEffect(() => {
    void Promise.all([call('sandbox.list'), call('environment.list')]).then(([all, envs]) => {
      const taken = new Set(envs.flatMap((each) => each.parts.map((part) => part.id)));
      setFree(all.filter((row) => !taken.has(row.id)).map((row) => row.id));
    }).catch(() => undefined);
  }, []);

  // Where a machine or a light PC can plug in: each network here, by switch or router.
  const places = env.parts.filter((part) => part.type === 'network').flatMap((part) => {
    const devices = topoFrom(bag(views.get(part.id)?.state.facts)).devices;
    // Switches first: a machine usually goes on one, not straight into the router.
    return [...devices].sort((a, b) => Number(b.kind === 'switch') - Number(a.kind === 'switch'))
      .map((device) => ({ value: `${part.id}|${device.name}`, label: `${part.name} · ${device.name}` }));
  });

  const tile = (key: Choice | 'have', title: string, what: string, onClick: () => void) => (
    <button type="button" className={`bb-env-choice${choice === key ? ' on' : ''}`} onClick={onClick}>
      <b>{title}</b><span>{what}</span>
    </button>
  );

  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <div className="bb-srv-toptext">
          <h1 className="bb-t-title bb-srv-title">{t('beatbox.environment.add_part')}</h1>
        </div>
      </header>
      <div className="bb-env-choices">
        {tile('machine', t('beatbox.environment.add.machine'), t('beatbox.environment.add.machine_what'), () => setChoice('machine'))}
        {tile('light', t('beatbox.environment.light_pc'), t('beatbox.environment.add.light_what'), () => setChoice('light'))}
        {tile('server', t('beatbox.environment.add.server'), t('beatbox.environment.add.server_what'), () => setChoice('server'))}
        {tile('have', t('beatbox.environment.add.have'), t('beatbox.environment.add.have_what', { count: free.length }),
          () => navigate('environment/overview', { parts: '1' }))}
      </div>
      {choice === 'machine' ? <NewMachine env={env} places={places} /> : null}
      {choice === 'light' ? <NewLight places={places} /> : null}
      {choice === 'server' ? <NewServer env={env} views={views} /> : null}
    </div>
  );
}

/** Join a new sandbox to the Environment, then show it on the map. */
async function join(env: EnvironmentView, id: string) {
  await call('environment.parts', { id: env.id, parts: [...env.parts.map((part) => part.id), id] });
  environmentsChanged();
  navigate('environment/overview');
}

function useRun() {
  const [busy, setBusy] = useState(false);
  const [told, setTold] = useState('');
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setTold('');
    try {
      await work();
    } catch (error) {
      setTold(fault(error));
      setBusy(false);
    }
  };
  return { busy, told, run };
}

function NewMachine({ env, places }: { env: EnvironmentView; places: { value: string; label: string }[] }) {
  const [name, setName] = useState('');
  const [memory, setMemory] = useState('2');
  const [cpu, setCpu] = useState(2);
  const [agent, setAgent] = useState(true);
  const [disks, setDisks] = useState<DiskView[] | null>(null);
  const [disk, setDisk] = useState('');
  const [place, setPlace] = useState('');
  const [room, setRoom] = useState<{ free: number; total: number } | null>(null);
  const { busy, told, run } = useRun();

  useEffect(() => {
    void call('disks.list').then((list) => { setDisks(list); setDisk((now) => now || list[0]?.path || ''); }).catch(() => setDisks([]));
    void call('system.preferences').then((prefs) => {
      setMemory(String(Math.round((prefs.newMemoryMb / 1024) * 10) / 10));
      setCpu(prefs.newCpus);
      setAgent(prefs.newAgent);
    }).catch(() => undefined);
    void call('system.probe').then((probe) => setRoom({ free: probe.memoryFreeMb, total: probe.memoryTotalMb })).catch(() => undefined);
  }, []);
  const where = place || places[0]?.value || '';
  const wanted = Math.round((Number(memory) || 0) * 1024);
  const most = env.parts.reduce((sum, part) => sum + part.memory, 0) + wanted;
  // The Host keeps 512 MB beside each guest for QEMU itself.
  const fits = !room || wanted + 512 <= room.free;

  const add = () => run(async () => {
    let made = await call('sandbox.create', {
      type: 'host', name: name.trim(), cpu, memory: wanted,
      settings: { disk, network: 'none', agent, display: true }, uses: {},
    });
    if (where) {
      const [network, device] = where.split('|');
      made = await plug(made, network!, device);
    }
    await join(env, made.id);
  });

  return (
    <div className="bb-env-add">
      <Card title={t('beatbox.environment.add.machine')}>
        <div className="bb-env-form">
          <div className="bb-env-form-row">
            <label className="bb-field" htmlFor="bb-env-mname">
              <span>{t('beatbox.environment.name')}</span>
              <input id="bb-env-mname" className="bb-input" value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="bb-field" htmlFor="bb-env-mmem">
              <span>{t('beatbox.environment.memory')}</span>
              <span className="bb-env-unit">
                <input id="bb-env-mmem" className="bb-input" type="number" min="0.5" step="0.5" value={memory}
                       onChange={(e) => setMemory(e.target.value)} />GB
              </span>
            </label>
          </div>
          <div className="bb-field">
            <span>{t('beatbox.environment.add.starts_from')} <Info text={t('beatbox.environment.add.starts_from_info')} /></span>
            {disks && !disks.length ? <p className="bb-faint" style={{ margin: 0 }}>{t('beatbox.environment.add.no_disks')}</p> : (
              <div className="bb-env-pills" role="radiogroup" aria-label={t('beatbox.environment.add.starts_from')}>
                {(disks ?? []).map((each) => (
                  <button key={each.path} type="button" role="radio" aria-checked={disk === each.path}
                          className={disk === each.path ? 'on' : undefined} onClick={() => setDisk(each.path)}>{each.name}</button>
                ))}
              </div>
            )}
          </div>
          <Plugs places={places} value={where} onChange={setPlace} />
          {told ? <small className="bb-sbx-no">{told}</small> : null}
          <div className="bb-env-form-acts">
            <Button variant="primary" disabled={busy || !name.trim() || !disk || !wanted} onClick={() => void add()}>{t('beatbox.environment.add.add')}</Button>
            <Button onClick={() => navigate('environment/overview')}>{t('beatbox.net.lab.cancel')}</Button>
          </div>
        </div>
      </Card>
      <Card title={t('beatbox.environment.add.with_it')}>
        <dl className="bb-env-facts">
          <dt>{t('beatbox.environment.add.most')}</dt><dd>{gb(most)} GB</dd>
          {room ? <><dt>{t('beatbox.environment.add.free_now')}</dt><dd>{gb(room.free)} GB</dd></> : null}
        </dl>
        <p className={fits ? 'bb-env-ok' : 'bb-env-warn'} style={{ margin: 0 }}>
          {t(fits ? 'beatbox.environment.add.fits' : 'beatbox.environment.add.no_fit')}
        </p>
      </Card>
    </div>
  );
}

function Plugs({ places, value, onChange }: { places: { value: string; label: string }[]; value: string; onChange: (value: string) => void }) {
  return (
    <div className="bb-field">
      <span>{t('beatbox.environment.add.plugs')}</span>
      {places.length ? (
        <Select label={t('beatbox.environment.add.plugs')} value={value} onChange={onChange} options={places} style={{ maxWidth: 360 }} />
      ) : <p className="bb-faint" style={{ margin: 0 }}>{t('beatbox.environment.add.no_network')}</p>}
    </div>
  );
}

function NewLight({ places }: { places: { value: string; label: string }[] }) {
  const [place, setPlace] = useState('');
  const { busy, told, run } = useRun();
  const where = place || places[0]?.value || '';

  const add = () => run(async () => {
    const [network, device] = where.split('|');
    const view = await call('sandbox.refresh', { id: network! });
    const taken = new Set(rows(bag(view.state.facts).nodes).map((node) => String(node.node)));
    let n = 1;
    while (taken.has(`pc${n}`)) n += 1;
    const outcome = await call('sandbox.act', { id: network!, capability: 'light.add', arguments: { node: `pc${n}`, kind: 'pc', at: device } });
    if (!outcome.ok) throw { reason: outcome.reason, message: outcome.capability };
    navigate('environment/overview');
  });

  return (
    <div className="bb-env-add">
      <Card title={t('beatbox.environment.light_pc')}>
        <div className="bb-env-form">
          <Plugs places={places} value={where} onChange={setPlace} />
          {told ? <small className="bb-sbx-no">{told}</small> : null}
          <div className="bb-env-form-acts">
            <Button variant="primary" disabled={busy || !where} onClick={() => void add()}>{t('beatbox.environment.add.add')}</Button>
            <Button onClick={() => navigate('environment/overview')}>{t('beatbox.net.lab.cancel')}</Button>
          </div>
        </div>
      </Card>
      <span />
    </div>
  );
}

function NewServer({ env, views }: { env: EnvironmentView; views: Map<string, SandboxView> }) {
  const hosts = env.parts.filter((part) => part.type === 'host');
  const [name, setName] = useState('');
  const [host, setHost] = useState('');
  const { busy, told, run } = useRun();
  const picked = host || hosts[0]?.id || '';

  const add = () => run(async () => {
    // Its network is the one its machine is plugged into, or this Environment's first.
    const network = cableOf(views.get(picked))?.sandbox || env.parts.find((part) => part.type === 'network')?.id;
    const uses: Record<string, string> = {};
    if (picked) uses.host = picked;
    if (network) uses.network = network;
    const made = await call('sandbox.create', { type: 'server', name: name.trim(), cpu: 0, memory: 0, settings: {}, uses });
    await join(env, made.id);
  });

  return (
    <div className="bb-env-add">
      <Card title={t('beatbox.environment.add.server')}>
        <div className="bb-env-form">
          <label className="bb-field" htmlFor="bb-env-sname" style={{ maxWidth: 360 }}>
            <span>{t('beatbox.environment.name')}</span>
            <input id="bb-env-sname" className="bb-input" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <div className="bb-field">
            <span>{t('beatbox.environment.add.on_machine')}</span>
            {hosts.length ? (
              <div className="bb-env-pills" role="radiogroup" aria-label={t('beatbox.environment.add.on_machine')}>
                {hosts.map((each) => (
                  <button key={each.id} type="button" role="radio" aria-checked={picked === each.id}
                          className={picked === each.id ? 'on' : undefined} onClick={() => setHost(each.id)}>{each.name}</button>
                ))}
              </div>
            ) : <p className="bb-faint" style={{ margin: 0 }}>{t('beatbox.environment.add.no_machine')}</p>}
          </div>
          {told ? <small className="bb-sbx-no">{told}</small> : null}
          <div className="bb-env-form-acts">
            <Button variant="primary" disabled={busy || !name.trim() || !picked} onClick={() => void add()}>{t('beatbox.environment.add.add')}</Button>
            <Button onClick={() => navigate('environment/overview')}>{t('beatbox.net.lab.cancel')}</Button>
          </div>
        </div>
      </Card>
      <span />
    </div>
  );
}
