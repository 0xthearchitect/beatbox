import { useEffect, useState } from 'react';
import { Button, Card, Icon, Info } from '../components';
import { call } from '../bridge/client';
import type { EnvironmentPartView, EnvironmentPointView, EnvironmentStepView, EnvironmentView, ReasonView } from '../bridge/types';
import { useEnvironments } from '../environments';
import { useRouteParams } from '../router';
import { activeLanguage, fault, say, t } from '../i18n';
import { bytesText } from './Programs';
import { act, bag, rows } from './Server';

const on = (part: EnvironmentPartView) => part.lifecycle === 'running' || part.lifecycle === 'paused';
const speaking = () => activeLanguage().replace('_', '-');
const gbOf = (mb: number) => `${Math.round((mb / 1024) * 10) / 10} GB`;

/** "Today, 15:20" or "20 Oct, 16:26". */
export function when(ms: number) {
  const at = new Date(ms);
  const time = at.toLocaleTimeString(speaking(), { hour: '2-digit', minute: '2-digit', hour12: false });
  return at.toDateString() === new Date().toDateString()
    ? t('beatbox.environment.points.today', { time })
    : `${at.toLocaleDateString(speaking(), { day: 'numeric', month: 'short' })}, ${time}`;
}

/** A step's sentence. Names come one per line, joined here the language's way. */
function sayStep(reason: ReasonView) {
  const values = (reason.values ?? {}) as Record<string, unknown>;
  if (typeof values.names !== 'string') return say(reason);
  const list = new Intl.ListFormat(speaking(), { type: 'conjunction' }).format(values.names.split('\n'));
  return say({ ...reason, values: { ...values, names: list } });
}

/** A Server's services that keep data, and how much. */
interface Kept { names: string[]; bytes: number }

function useServerData(servers: EnvironmentPartView[]) {
  const [data, setData] = useState<Record<string, Kept>>({});
  const ids = servers.map((part) => part.id).join(' ');
  useEffect(() => {
    let live = true;
    for (const id of ids.split(' ').filter(Boolean)) {
      void (async () => {
        const listed = await act(id, 'service.list');
        const kept: Kept = { names: [], bytes: 0 };
        for (const service of rows(listed.services)) {
          const name = String(service.service);
          const have = await act(id, 'server.copies', { service: name }).catch(() => null);
          if (!have?.data) continue;
          kept.names.push(name);
          kept.bytes += Number(bag(have.data).bytes ?? 0);
        }
        if (live) setData((now) => ({ ...now, [id]: kept }));
      })().catch(() => undefined);
    }
    return () => { live = false; };
  }, [ids]);
  return data;
}

/** A network's own point, saved from its card. Listed here when it holds only the network. */
interface NetPoint { id: string; name: string; atMs: number; net: EnvironmentPartView }

function useNetworkPoints(networks: EnvironmentPartView[], busy: boolean) {
  const [points, setPoints] = useState<NetPoint[]>([]);
  const [again, setAgain] = useState(0);
  const ids = networks.map((part) => part.id).join(' ');
  useEffect(() => {
    let live = true;
    void Promise.all(networks.map(async (net) => {
      const listed = await act(net.id, 'point.list').catch(() => ({ points: [] }));
      return rows(listed.points)
        .filter((p) => !rows(p.machines).length)
        .map((p): NetPoint => ({ id: String(p.id), name: String(p.name ?? ''), atMs: Number(p.at_ms), net }));
    })).then((lists) => { if (live) setPoints(lists.flat()); });
    return () => { live = false; };
    // `ids` stands for `networks`, a new array every render.
  }, [ids, busy, again]);
  return { points, reload: () => setAgain((n) => n + 1) };
}

export function EnvironmentPoints() {
  const envs = useEnvironments();
  if (!envs.chosen) return null;
  return <Points key={envs.chosen.id} env={envs.chosen} />;
}

function Points({ env }: { env: EnvironmentView }) {
  const [name, setName] = useState('');
  const [left, setLeft] = useState<string[]>([]);
  // Tests' "Go back to it" lands here asking, so going back is never one click.
  const backTo = useRouteParams().get('back') ?? '';
  const [asking, setAsking] = useState(backTo);
  // The point whose steps are shown, kept after the engine is done so a failed step can be read.
  const [watching, setWatching] = useState<{ id: string; title: string; since: string } | null>(null);
  const [told, setTold] = useState('');
  const [free, setFree] = useState<number | null>(null);
  const busy = env.busy !== '';
  const servers = env.parts.filter((part) => part.type === 'server');
  const networks = env.parts.filter((part) => part.type === 'network');
  const data = useServerData(servers.filter(on));
  const nets = useNetworkPoints(networks, busy);
  useEffect(() => {
    call('storage.free').then((answer) => setFree(answer.freeBytes)).catch(() => setFree(null));
  }, [env.busy]);

  async function run(work: () => Promise<unknown>) {
    setTold('');
    try {
      await work();
    } catch (error) {
      const reason = (error as { reason?: ReasonView | null }).reason;
      setTold(reason ? say(reason) : fault(error));
    }
  }

  /** How each part goes in, the way the engine will take it. */
  const row = (part: EnvironmentPartView) => {
    const kind = t(`beatbox.nav.${part.type === 'network' ? 'network' : part.type === 'server' ? 'server' : 'host'}`);
    if (part.type === 'network' && on(part)) return { kind, what: t('beatbox.environment.points.network_what'), size: t('beatbox.environment.points.under_mb'), bytes: 0, fixed: true };
    if (part.type === 'server') {
      if (part.lifecycle.startsWith('waiting_')) return { kind, what: t('beatbox.environment.points.server_waits'), off: true };
      if (!on(part)) return { kind, what: t('beatbox.environment.points.off'), off: true };
      const kept = data[part.id];
      if (!kept) return { kind, what: '', off: true };
      if (!kept.names.length) return { kind, what: t('beatbox.environment.points.no_data'), off: true };
      const names = new Intl.ListFormat(speaking(), { type: 'conjunction' }).format(kept.names);
      return { kind, what: t('beatbox.environment.points.server_what', { names }), size: bytesText(kept.bytes), bytes: kept.bytes };
    }
    if (!on(part)) return { kind, what: t('beatbox.environment.points.off'), off: true };
    return { kind, what: t('beatbox.environment.points.host_what'), size: t('beatbox.environment.points.up_to', { size: gbOf(part.memory) }), bytes: part.memory * 1024 * 1024 };
  };
  const rowsNow = env.parts.map((part) => ({ part, ...row(part) }));
  const taken = rowsNow.filter((each) => !each.off && !left.includes(each.part.id));
  const total = taken.reduce((sum, each) => sum + (each.bytes ?? 0), 0);
  const leaveOut = rowsNow.filter((each) => each.off || left.includes(each.part.id)).map((each) => each.part.id);

  const save = () => run(async () => {
    const title = name.trim();
    const since = env.lately[0]?.at ?? '';
    await call('environment.point.save', { id: env.id, name: title, leaveOut });
    setWatching({ id: '', title: title || t('beatbox.environment.points.a_point'), since });
    setName('');
    setLeft([]);
  });
  const back = (point: EnvironmentPointView) => run(async () => {
    setAsking('');
    const since = env.lately[0]?.at ?? '';
    await call('environment.point.restore', { id: env.id, point: point.id });
    setWatching({ id: point.id, title: point.name || when(point.atMs), since });
  });
  const forget = (point: EnvironmentPointView) => run(() => call('environment.point.remove', { id: env.id, point: point.id }));
  const netBack = (point: NetPoint) => run(async () => {
    setAsking('');
    await act(point.net.id, 'point.restore', { id: point.id });
  });
  const netForget = (point: NetPoint) => run(async () => {
    await act(point.net.id, 'point.remove', { id: point.id });
    nets.reload();
  });

  // The engine ends a run with a line in Lately. Once it is there and nothing
  // failed, the box has said all it had to.
  const steps = env.steps;
  const failed = steps.some((step) => step.state === 'no');
  const ended = !busy && Boolean(watching) && (env.lately[0]?.at ?? '') !== watching?.since;
  useEffect(() => {
    if (ended && !failed) setWatching(null);
  }, [ended, failed]);
  const showing = busy || watching ? (watching ?? { id: '', title: '', since: '' }) : null;

  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <h1 className="bb-t-title bb-srv-title">{t('beatbox.nav.points')}</h1>
      </header>
      <div className="bb-env-body">
        <Card title={t('beatbox.environment.points.save')}>
          <form className="bb-pt-form" onSubmit={(e) => { e.preventDefault(); if (taken.length && !busy) void save(); }}>
            <label className="bb-pt-name">
              <span>{t('beatbox.environment.name')}</span>
              <input className="bb-input" value={name} placeholder={t('beatbox.environment.points.name_hint')}
                     onChange={(e) => setName(e.target.value)} />
            </label>
            <div className="bb-pt-in">
              <span className="bb-pt-label">{t('beatbox.environment.points.goes_in')}<Info text={t('beatbox.environment.points.goes_in_info')} /></span>
              {rowsNow.map(({ part, kind, what, size, off, fixed }) => (
                <label key={part.id} className={`bb-pt-part${off ? ' off' : ''}`}>
                  <input type="checkbox" disabled={off || fixed || busy} checked={!off && !left.includes(part.id)}
                         onChange={(e) => setLeft(e.target.checked ? left.filter((id) => id !== part.id) : [...left, part.id])} />
                  <span><b>{part.name}</b><small>{what ? `${kind} · ${what}` : kind}</small></span>
                  {size && !off ? <em>{size}</em> : null}
                </label>
              ))}
            </div>
            <div className="bb-pt-go">
              <Button variant="primary" disabled={busy || !taken.length} onClick={() => void save()}>{t('beatbox.environment.save')}</Button>
              <span>
                {total < 1024 * 1024 ? t('beatbox.environment.points.under_total') : t('beatbox.environment.points.up_to_total', { size: bytesText(total) })}
                {free !== null ? ` · ${t('beatbox.environment.points.free', { size: bytesText(free) })}` : ''}
              </span>
            </div>
            {told ? <small className="bb-sbx-no">{told}</small> : null}
          </form>
        </Card>

        <Card title={t('beatbox.environment.points.saved')}>
          <div className="bb-pt-list">
            {showing && !env.points.some((point) => point.id === showing.id) ? (
              <Progress title={showing.title} steps={steps} busy={busy} saving={env.busy === 'saving'} onDone={() => setWatching(null)} />
            ) : null}
            {env.points.map((point) => showing?.id === point.id ? (
              <Progress key={point.id} title={showing.title} steps={steps} busy={busy} saving={false} onDone={() => setWatching(null)} />
            ) : asking === point.id ? (
              <div key={point.id} className="bb-pt-box">
                <span className="bb-pt-head"><b>{point.name || when(point.atMs)}</b><small>{sub(point)}</small></span>
                <ol className="bb-pt-steps">
                  {point.back.map((reason, i) => <li key={i}><span className="bb-pt-num">{i + 1}</span><span>{sayStep(reason)}</span></li>)}
                </ol>
                <span className="bb-pt-lost">{t('beatbox.environment.points.lost', { time: clock(point.atMs) })}</span>
                <div className="bb-pt-acts">
                  <Button variant="primary" disabled={busy} onClick={() => void back(point)}>{t('beatbox.environment.points.back')}</Button>
                  <Button onClick={() => setAsking('')}>{t('beatbox.environment.points.cancel')}</Button>
                </div>
              </div>
            ) : (
              <div key={point.id} className="bb-pt-row">
                <span><span>{point.name || when(point.atMs)}</span><small>{sub(point)}</small></span>
                <Button size="sm" disabled={busy} onClick={() => setAsking(point.id)}>{t('beatbox.environment.points.back')}</Button>
                <Button size="sm" icon="trash" title={t('beatbox.environment.points.forget')} disabled={busy} onClick={() => void forget(point)} />
              </div>
            ))}
            {nets.points.map((point) => asking === point.id ? (
              <div key={point.id} className="bb-pt-box">
                <span className="bb-pt-head"><b>{point.name || when(point.atMs)}</b><small>{netSub(point)}</small></span>
                <ol className="bb-pt-steps">
                  <li><span className="bb-pt-num">1</span><span>{t('beatbox.environment.step.back_network', { part: point.net.name })}</span></li>
                </ol>
                <span className="bb-pt-lost">{t('beatbox.environment.points.lost', { time: clock(point.atMs) })}</span>
                <div className="bb-pt-acts">
                  <Button variant="primary" disabled={busy} onClick={() => void netBack(point)}>{t('beatbox.environment.points.back')}</Button>
                  <Button onClick={() => setAsking('')}>{t('beatbox.environment.points.cancel')}</Button>
                </div>
              </div>
            ) : (
              <div key={point.id} className="bb-pt-row">
                <span><span>{point.name || when(point.atMs)}</span><small>{netSub(point)}</small></span>
                <Button size="sm" disabled={busy} onClick={() => setAsking(point.id)}>{t('beatbox.environment.points.back')}</Button>
                <Button size="sm" icon="trash" title={t('beatbox.environment.points.forget')} disabled={busy} onClick={() => void netForget(point)} />
              </div>
            ))}
            {!env.points.length && !nets.points.length && !showing ? <p className="bb-faint" style={{ margin: 0 }}>{t('beatbox.environment.points.none')}</p> : null}
          </div>
        </Card>
      </div>
    </div>
  );
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString(speaking(), { hour: '2-digit', minute: '2-digit', hour12: false });

function sub(point: EnvironmentPointView) {
  const what = point.parts.length === 1
    ? t('beatbox.environment.points.only', { name: point.parts[0]! })
    : t('beatbox.environment.points.parts', { count: point.parts.length });
  return `${when(point.atMs)} · ${what}`;
}

const netSub = (point: NetPoint) => `${when(point.atMs)} · ${t('beatbox.environment.points.only', { name: point.net.name })}`;

/** Saving or going back, a line a step: mint done, amber now, hollow next, rose no. */
function Progress({ title, steps, busy, saving, onDone }: {
  title: string; steps: EnvironmentStepView[]; busy: boolean; saving: boolean; onDone: () => void;
}) {
  const at = steps.findIndex((step) => step.state === 'doing');
  return (
    <div className="bb-pt-box">
      <span className="bb-pt-head">
        <b>{title || t(saving ? 'beatbox.environment.points.saving_title' : 'beatbox.environment.points.going_title')}</b>
        {busy ? (
          <small className="is-amber">{t(saving ? 'beatbox.environment.points.saving' : 'beatbox.environment.points.going',
            { at: Math.max(at, 0) + 1, count: steps.length })}</small>
        ) : null}
      </span>
      <ol className="bb-pt-steps">
        {steps.map((step, i) => (
          <li key={i} className={`is-${step.state}`}>
            <span className="bb-pt-num">
              {step.state === 'done' ? <Icon name="check" size="sm" />
                : step.state === 'no' ? <Icon name="close" size="sm" />
                : <span className="bb-pt-dot" />}
            </span>
            <span>{sayStep(step.reason)}{step.why ? <small>{say(step.why)}</small> : null}</span>
          </li>
        ))}
      </ol>
      {!busy ? <div className="bb-pt-acts"><Button onClick={onDone}>{t('beatbox.environment.points.done')}</Button></div> : null}
    </div>
  );
}
