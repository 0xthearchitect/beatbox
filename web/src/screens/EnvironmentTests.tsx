import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/animate-ui/components/radix/dropdown-menu';
import { Button, Card, IconButton, Info, Usage } from '../components';
import { call } from '../bridge/client';
import type {
  EnvironmentRunBriefView, EnvironmentRunView, EnvironmentTestView, EnvironmentView, TestFix, TestHighest, TestSample, TestShould, TestStep, TestStopIf,
} from '../bridge/types';
import { remember } from '../chosen';
import { useEnvironments } from '../environments';
import { fault, say, t } from '../i18n';
import { navigate, useRouteParams } from '../router';
import { kindOf } from './Environment';
import { withTime } from '../testPicks';
import { act, bag, rows } from './Server';
import {
  NEW, checksOf, clock, configChanges, draftOf, gotText, mbText, msText, nameOf, outcome, shouldSentence, stepSentence, stopSentence,
  hourText, speaking, timeText, total, useChangedSince, useChoices, whenText, type Choices, type Draft,
} from './testWords';

type View =
  | { at: 'list' }
  | { at: 'new' }
  | { at: 'edit'; id: string; draft?: Draft }
  | { at: 'result'; id: string; run: number | null }
  | { at: 'compare'; id: string; pick: number[] }
  | { at: 'report'; id: string; run: number | null };

// The view lives in the route, so Tests in the rail always lands on the list.
function viewOf(params: URLSearchParams): View {
  const id = params.get('id') ?? '';
  const run = params.get('run') ? Number(params.get('run')) : null;
  switch (params.get('at')) {
    case 'new': return { at: 'new' };
    case 'edit': return { at: 'edit', id };
    case 'result': return { at: 'result', id, run };
    case 'report': return { at: 'report', id, run };
    case 'compare': return { at: 'compare', id, pick: (params.get('pick') ?? '').split(',').filter(Boolean).map(Number) };
    default: return { at: 'list' };
  }
}

function paramsOf(view: View): Record<string, string> | undefined {
  if (view.at === 'list') return undefined;
  const params: Record<string, string> = { at: view.at };
  if ('id' in view) params.id = view.id;
  if ('run' in view && view.run != null) params.run = String(view.run);
  if (view.at === 'compare') params.pick = view.pick.join(',');
  return params;
}

const told = (error: unknown) => {
  const reason = (error as { reason?: Parameters<typeof say>[0] | null }).reason;
  return reason ? say(reason) : fault(error);
};

export function EnvironmentTests() {
  const envs = useEnvironments();
  if (!envs.chosen) return null;
  return <TestsPage key={envs.chosen.id} env={envs.chosen} />;
}

function TestsPage({ env }: { env: EnvironmentView }) {
  const choices = useChoices(env);
  const running = env.tests.find((test) => test.last?.state === 'running');
  const view = viewOf(useRouteParams());
  // A test made from a question is not saved yet, so it can't ride in the route.
  const [draft, setDraft] = useState<Draft | undefined>();
  const setView = (next: View) => {
    if (next.at === 'edit') setDraft(next.draft);
    navigate('environment/tests', paramsOf(next));
  };
  // A run that ends here opens its result; Run all goes back to the list.
  // Between two tests of Run all none is running, but the Environment stays busy testing.
  const was = useRef<string | null>(null);
  const all = useRef(false);
  const testing = env.busy === 'testing';
  useEffect(() => {
    if (running) {
      was.current = running.id;
    } else if (was.current && !testing) {
      setView(all.current ? { at: 'list' } : { at: 'result', id: was.current, run: null });
      was.current = null;
      all.current = false;
    }
  }, [running?.id, testing]);

  const runAll = () => {
    all.current = true;
    void call('environment.test.run_all', { id: env.id }).catch(() => { all.current = false; });
  };
  const runOne = (id: string) => call('environment.test.run', { id: env.id, test: id });

  if (running?.last) return <RunPage env={env} test={running} run={running.last} choices={choices} />;
  const test = 'id' in view ? env.tests.find((each) => each.id === view.id) : undefined;
  switch (view.at) {
    case 'new':
      return <ReadyPage env={env} choices={choices} onBack={() => setView({ at: 'list' })}
                        onUse={(draft) => setView({ at: 'edit', id: '', draft })} />;
    case 'edit':
      return <TestPage key={test?.id ?? 'new'} env={env} test={test} start={test ? undefined : draft} choices={choices} go={setView} />;
    case 'result':
    case 'report':
      if (test) return <RunOf env={env} test={test} at={view.run} report={view.at === 'report'} choices={choices} go={setView} />;
      break;
    case 'compare':
      if (test) return <ComparePage env={env} test={test} pick={view.pick} choices={choices} go={setView} />;
      break;
  }
  return <ListPage env={env} choices={choices} go={setView} runAll={runAll} runOne={runOne} />;
}

const Dot = ({ tone }: { tone: string }) => <i className={`bb-tst-dot is-${tone}`} aria-hidden="true" />;

/** The last few runs, oldest first, as squares. */
function Squares({ runs }: { runs: EnvironmentRunBriefView[] }) {
  const shown = runs.slice(0, 7).reverse();
  return (
    <span className="bb-tst-squares" aria-hidden="true">
      {Array.from({ length: 7 }, (_, at) => <i key={at} className={`is-${shown[at] ? outcome(shown[at]).tone : 'none'}`} />)}
    </span>
  );
}

/** What a test asks, as one plain line. */
function question(test: EnvironmentTestView, choices: Choices) {
  const should = (test.should as TestShould[] | null) ?? [];
  const said = should.length ? should.map((each) => shouldSentence(each, choices)) : (test.steps as TestStep[]).slice(0, 1).map((step) => stepSentence(step, choices));
  return said.map((each, at) => <Fragment key={at}>{at ? ', ' : ''}{each}</Fragment>);
}

/** "2 of 3 pass", counting the tests that ran. */
function passCount(env: EnvironmentView) {
  const ran = env.tests.filter((test) => test.last && test.last.state !== 'running');
  return { passed: ran.filter((test) => outcome(test.last).tone === 'mint').length, count: ran.length };
}

function ListPage({ env, choices, go, runAll, runOne }: {
  env: EnvironmentView; choices: Choices; go: (view: View) => void; runAll: () => void; runOne: (id: string) => Promise<unknown>;
}) {
  const changed = useChangedSince(env);
  const [error, setError] = useState('');
  const { passed, count } = passCount(env);
  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <h1 className="bb-t-title bb-srv-title">{t('beatbox.nav.tests')}</h1>
        <span className="bb-tst-right">
          <Button onClick={() => go({ at: 'new' })}>{t('beatbox.environment.tests.new')}</Button>
          {env.tests.length ? <Button variant="primary" disabled={env.busy !== ''} onClick={runAll}>{t('beatbox.environment.tests.run_all')}</Button> : null}
        </span>
      </header>
      {count || changed.length ? (
        <div className="bb-tst-summary">
          {count ? <span>{t('beatbox.environment.tests.pass_count', { passed, count })}</span> : null}
          {changed.length ? (
            <span>{t('beatbox.environment.tests.changed_since')} <span className="is-amber">{changed.map((each) => each.label).join(', ')}</span></span>
          ) : null}
        </div>
      ) : null}
      <Card>
        {env.tests.length ? (
          <div className="bb-tst-tests">
            {env.tests.map((test) => {
              const said = outcome(test.last);
              return (
                <div key={test.id} className="bb-tst-test">
                  <button type="button" className="bb-tst-open" onClick={() => go({ at: 'edit', id: test.id })}>
                    <Dot tone={said.tone} />
                    <span><b>{test.name}</b><span className="bb-tst-q">{question(test, choices)}</span></span>
                  </button>
                  <span className={`bb-tst-verdict is-${said.tone}`}>{said.label}</span>
                  <Squares runs={test.runs} />
                  <span className="bb-tst-when">{test.runs[0] ? whenText(test.runs[0].atMs) : ''}</span>
                  <Button size="sm" disabled={env.busy !== ''} onClick={() => { setError(''); void runOne(test.id).catch((e) => setError(told(e))); }}>
                    {t('beatbox.environment.tests.run')}
                  </Button>
                </div>
              );
            })}
          </div>
        ) : (
          <div className="bb-tst-empty">
            <span className="bb-faint">{t('beatbox.environment.tests.none')}</span>
            <div><Button variant="primary" onClick={() => go({ at: 'new' })}>{t('beatbox.environment.tests.new')}</Button></div>
          </div>
        )}
      </Card>
      {error ? <small className="bb-sbx-no">{error}</small> : null}
    </div>
  );
}

/* ── ready-made questions ─────────────────────────────────────────────── */

interface Question { key: string; title: string; text: string; needs: string; draft: Draft | null }

/** Questions people ask of an Environment, filled with its own parts; one that lacks a part says what it needs. */
function questions(c: Choices): Question[] {
  const pc = c.pcs[0]?.name;
  const service = c.pages[0];
  const cable = (c.nodes.find((n) => !c.pcs.some((p) => p.name === n.name)) ?? c.nodes[0])?.name;
  const machine = c.machines[0];
  const name = c.names[0]?.name;
  const draft = (title: string, steps: TestStep[], should: TestShould[], stop_if: TestStopIf[] = []): Draft =>
    ({ ...NEW, name: title, steps, should, stop_if, watch: service ? [service.key] : [] });
  const svc = service?.name ?? t('beatbox.environment.tests.a_service');
  const half = Math.max(16, Math.round((service?.limit ?? 96) / 2));
  const list: Question[] = [];
  const ask = (key: string, values: Record<string, string>, needs: string, make: (() => Draft) | null) => {
    const title = t(`beatbox.environment.tests.q.${key}` as Parameters<typeof t>[0], values);
    list.push({ key, title, text: t(`beatbox.environment.tests.q.${key}.text` as Parameters<typeof t>[0], values), needs, draft: make && (() => ({ ...make(), name: title }))() });
  };
  ask('load', { service: svc, pc: pc ?? '' }, t('beatbox.environment.tests.needs.load'), pc && service ? () => draft('', [
    { kind: 'load', from: pc, service: service.key, up_to: 60 }, { kind: 'keep', seconds: 120 },
  ], [{ kind: 'rate', service: service.key, rate: 50 }, { kind: 'fast', service: service.key, ms: 300 }], [{ kind: 'answers', service: service.key }]) : null);
  ask('memory', { service: svc, pc: pc ?? '', mb: mbText(half) }, t('beatbox.environment.tests.needs.load'), pc && service ? () => draft('', [
    { kind: 'memory', service: service.key, mb: half }, { kind: 'load', from: pc, service: service.key, up_to: 30 }, { kind: 'keep', seconds: 60 },
  ], [{ kind: 'up', service: service.key }]) : null);
  ask('cable', { node: cable ?? '', pc: pc ?? '', service: svc }, t('beatbox.environment.tests.needs.load'), cable && pc && service ? () => draft('', [
    { kind: 'cable', node: cable, latency_ms: 80, loss_percent: 2 }, { kind: 'load', from: pc, service: service.key, up_to: 10 }, { kind: 'keep', seconds: 60 },
  ], [{ kind: 'up', service: service.key }]) : null);
  ask('off', { machine: machine?.name ?? '', service: svc }, t('beatbox.environment.tests.needs.machine'), machine && service ? () => draft('', [
    { kind: 'off', part: machine.id }, { kind: 'keep', seconds: 60 },
  ], [{ kind: 'up', service: service.key }]) : null);
  ask('name', { name: name ?? '', pc: pc ?? '', service: svc }, t('beatbox.environment.tests.needs.name'), name && pc && service ? () => draft('', [
    { kind: 'name', name }, { kind: 'load', from: pc, service: service.key, up_to: 10 }, { kind: 'keep', seconds: 60 },
  ], [{ kind: 'up', service: service.key }]) : null);
  ask('disk', { machine: machine?.name ?? '', service: svc }, t('beatbox.environment.tests.needs.machine'), machine && service ? () => draft('', [
    { kind: 'fill', part: machine.id, mb: 2048 }, { kind: 'keep', seconds: 60 },
  ], [{ kind: 'up', service: service.key }]) : null);
  return list;
}

function ReadyPage({ env, choices, onBack, onUse }: { env: EnvironmentView; choices: Choices; onBack: () => void; onUse: (draft: Draft) => void }) {
  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <h1 className="bb-t-title bb-srv-title">{t('beatbox.environment.tests.new')}</h1>
        <span className="bb-tst-right">
          <Button icon="back" onClick={onBack}>{t('beatbox.environment.tests.all')}</Button>
          <Button onClick={() => onUse({ ...NEW, name: t('beatbox.environment.tests.untitled', { n: env.tests.length + 1 }) })}>{t('beatbox.environment.tests.empty')}</Button>
        </span>
      </header>
      <small className="bb-tst-label">{t('beatbox.environment.tests.from_question')}</small>
      <div className="bb-tst-ready">
        {choices.loaded ? questions(choices).map((each) => (
          <section key={each.key} className={`bb-tst-ask${each.draft ? '' : ' is-off'}`}>
            <b>{each.title}</b>
            <span>{each.draft ? each.text : each.needs}</span>
            <div><Button size="sm" disabled={!each.draft} onClick={() => each.draft && onUse(each.draft)}>{t('beatbox.environment.tests.use')}</Button></div>
          </section>
        )) : null}
      </div>
    </div>
  );
}

/* ── a test: what it does, what should happen, its runs ─────────────── */

function TestPage({ env, test, start, choices, go }: {
  env: EnvironmentView; test: EnvironmentTestView | undefined; start?: Draft; choices: Choices; go: (view: View) => void;
}) {
  const said = outcome(test?.last);
  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <h1 className="bb-t-title bb-srv-title">{test?.name ?? start?.name ?? t('beatbox.environment.tests.new')}</h1>
        {test?.last ? <span className={`bb-tst-state is-${said.tone}`}>{said.label}</span> : null}
        {test?.runs[0] ? <span className="bb-faint">{t('beatbox.environment.tests.last_on', { when: whenText(test.runs[0].atMs) })}</span> : null}
        <span className="bb-tst-right"><Button icon="back" onClick={() => go({ at: 'list' })}>{t('beatbox.environment.tests.all')}</Button></span>
      </header>
      <div className="bb-tst-grid">
        <div className="bb-tst-col">
          <Editor env={env} test={test} start={start} choices={choices}
                  onSaved={(id) => go(id ? { at: 'edit', id } : { at: 'list' })} />
        </div>
        {test?.runs.length ? (
          <div className="bb-tst-col">
            <Card title={t('beatbox.environment.tests.runs')}>
              <div className="bb-tst-runs">
                {test.runs.map((run) => {
                  const ran = outcome(run);
                  return (
                    <button key={run.atMs} type="button" className="bb-tst-runrow" onClick={() => go({ at: 'result', id: test.id, run: run.atMs })}>
                      <Dot tone={ran.tone} />
                      <span>{whenText(run.atMs)}</span>
                      {run.checks && run.verdict ? <span className="bb-faint">{t('beatbox.environment.tests.of_checks', { passed: run.passed, count: run.checks })}</span> : null}
                      <span className={`bb-tst-verdict is-${ran.tone}`}>{ran.label}</span>
                    </button>
                  );
                })}
              </div>
              {test.runs.length > 1 ? (
                <div className="bb-tst-under">
                  <Button size="sm" onClick={() => go({ at: 'compare', id: test.id, pick: comparable(test.runs) })}>
                    {t('beatbox.environment.tests.compare_two')}
                  </Button>
                </div>
              ) : null}
            </Card>
          </div>
        ) : null}
      </div>
    </div>
  );
}

type Kind = TestStep['kind'];
const GROUPS: [string, Kind[]][] = [
  ['load', ['load']],
  ['network', ['cable', 'cut', 'block', 'name']],
  ['machines', ['off', 'fill']],
  ['services', ['memory', 'stop']],
  ['time', ['keep']],
];

function Editor({ env, test, start, choices, onSaved }: {
  env: EnvironmentView; test: EnvironmentTestView | undefined; start?: Draft; choices: Choices; onSaved: (id: string) => void;
}) {
  const saved = test ? draftOf(test) : NEW;
  // Untouched, it follows what is saved.
  const [edit, setEdit] = useState<Draft | null>(start ?? null);
  const draft = edit ?? saved;
  const set = (next: Partial<Draft>) => setEdit({ ...draft, ...next });
  const changed = !test || JSON.stringify(draft) !== JSON.stringify(saved);
  const [error, setError] = useState('');
  const [working, setWorking] = useState(false);
  const length = total(draft.steps);
  const ready = draft.steps.length > 0;
  // A test left unnamed still saves; the person may never think to name it.
  const named = { ...draft, name: draft.name.trim() || t('beatbox.environment.tests.untitled', { n: env.tests.length + 1 }) };

  const first = <T,>(list: T[]) => list[0];
  const loaded = (draft.steps.find((step) => step.kind === 'load') as { service?: string } | undefined)?.service;
  const aService = () => loaded ?? (first(choices.pages) ?? first(choices.services))!.key;
  // A cable to a server reads better than one to the PC doing the asking.
  const aCable = () => (choices.nodes.find((n) => !choices.pcs.some((pc) => pc.name === n.name)) ?? first(choices.nodes)!).name;
  const fresh: Record<Kind, (() => TestStep) | null> = {
    load: choices.pcs.length && choices.pages.length
      ? () => ({ kind: 'load', from: first(choices.pcs)!.name, service: first(choices.pages)!.key, up_to: 50 }) : null,
    cable: choices.nodes.length ? () => ({ kind: 'cable', node: aCable(), latency_ms: 80, loss_percent: 2 }) : null,
    cut: choices.nodes.length ? () => ({ kind: 'cut', node: aCable() }) : null,
    block: choices.nodes.length ? () => ({ kind: 'block', node: aCable(), port: 80 }) : null,
    name: choices.names.length ? () => ({ kind: 'name', name: first(choices.names)!.name }) : null,
    off: choices.machines.length ? () => ({ kind: 'off', part: first(choices.machines)!.id }) : null,
    fill: choices.machines.length ? () => ({ kind: 'fill', part: first(choices.machines)!.id, mb: 2048 }) : null,
    memory: choices.services.length ? () => ({ kind: 'memory', service: first(choices.services)!.key, mb: 64 }) : null,
    stop: choices.services.length ? () => ({ kind: 'stop', service: aService() }) : null,
    keep: () => ({ kind: 'keep', seconds: 120 }),
  };
  const freshStop: Record<TestStopIf['kind'], (() => TestStopIf) | null> = {
    answers: choices.services.length ? () => ({ kind: 'answers', service: aService() }) : null,
    memory: () => ({ kind: 'memory', percent: 90 }),
  };
  const freshShould: Record<TestShould['kind'], (() => TestShould) | null> = {
    rate: choices.services.length ? () => ({ kind: 'rate', service: aService(), rate: 50 }) : null,
    fast: choices.services.length ? () => ({ kind: 'fast', service: aService(), ms: 300 }) : null,
    memory: choices.services.length ? () => ({ kind: 'memory', service: aService(), mb: 256 }) : null,
    up: choices.services.length ? () => ({ kind: 'up', service: aService() }) : null,
  };

  async function save(): Promise<string | null> {
    setError('');
    try {
      const answer = await call('environment.test.save', { id: env.id, test: named });
      const id = draft.id || answer.tests[answer.tests.length - 1]?.id || '';
      setEdit(null);
      onSaved(id);
      return id;
    } catch (e) {
      setError(told(e));
      return null;
    }
  }

  async function run() {
    setWorking(true);
    const id = changed ? await save() : draft.id;
    if (id) await call('environment.test.run', { id: env.id, test: id }).catch((e) => setError(told(e)));
    setWorking(false);
  }

  async function remove() {
    if (!test) return;
    await call('environment.test.remove', { id: env.id, test: test.id }).catch(() => undefined);
    onSaved('');
  }

  const watched = draft.watch.map(nameOf);
  return (
    <Card title={<input className="bb-tst-name" aria-label={t('beatbox.environment.name')} value={draft.name}
                        placeholder={t('beatbox.environment.tests.name_hint')} onChange={(e) => set({ name: e.target.value })} />}
          note={length ? t('beatbox.environment.tests.about', { time: timeText(length) }) : undefined}>
      <div className="bb-tst-edit">
        <div className="bb-tst-do">
          <small>{t('beatbox.environment.tests.do')}</small>
          {draft.steps.map((step, at) => (
            <div key={at} className="bb-tst-step">
              <span className="bb-tst-n">{at + 1}</span>
              <span className="bb-tst-say">{stepSentence(step, choices, (next) => set({ steps: draft.steps.map((s, i) => (i === at ? next : s)) }))}</span>
              <IconButton name="close" title={t('beatbox.environment.tests.remove_step')}
                          onClick={() => set({ steps: draft.steps.filter((_, i) => i !== at) })} />
            </div>
          ))}
          <div className="bb-tst-add">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="bb-btn bb-btn--ghost bb-btn--sm">{t('beatbox.environment.tests.add_step')}</button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={6} className="rounded-lg min-w-[300px]">
                {GROUPS.map(([group, kinds], at) => (
                  <Fragment key={group}>
                    {at ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuLabel className="px-2 pt-1.5 pb-0.5 text-[11.5px] font-normal text-[var(--bb-color-text-muted)]">
                      {t(`beatbox.environment.tests.group.${group}` as Parameters<typeof t>[0])}
                    </DropdownMenuLabel>
                    {kinds.map((kind) => (
                      <DropdownMenuItem key={kind} className="p-2 text-[13.5px]" disabled={!fresh[kind]}
                                        onSelect={() => { const make = fresh[kind]; if (make) set({ steps: withTime([...draft.steps, make()]) }); }}>
                        {t(`beatbox.environment.tests.kind.${kind}`)}
                      </DropdownMenuItem>
                    ))}
                  </Fragment>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        <div className="bb-tst-do">
          <small>{t('beatbox.environment.tests.should')}<Info text={t('beatbox.environment.tests.should_info')} /></small>
          {draft.should.map((should, at) => (
            <div key={at} className="bb-tst-step">
              <span className="bb-tst-say">{shouldSentence(should, choices, (next) => set({ should: draft.should.map((s, i) => (i === at ? next : s)) }))}</span>
              <IconButton name="close" title={t('beatbox.environment.tests.remove_step')}
                          onClick={() => set({ should: draft.should.filter((_, i) => i !== at) })} />
            </div>
          ))}
          <div className="bb-tst-add">
            <AddMenu label={t('beatbox.environment.tests.add')} fresh={freshShould} text={(kind) => t(`beatbox.environment.tests.should_kind.${kind}`)}
                     onAdd={(made) => set({ should: [...draft.should, made] })} />
          </div>
        </div>
        <div className="bb-tst-cols">
          <div className="bb-tst-col">
            <small className="bb-tst-label">
              {t('beatbox.environment.tests.stop_if')}<Info text={t('beatbox.environment.tests.stop_if_info')} />
            </small>
            {draft.stop_if.map((stop, at) => (
              <span key={at} className="bb-tst-line">
                <span>{stopSentence(stop, choices, (next) => set({ stop_if: draft.stop_if.map((s, i) => (i === at ? next : s)) }))}</span>
                <IconButton name="close" title={t('beatbox.environment.tests.remove_step')}
                            onClick={() => set({ stop_if: draft.stop_if.filter((_, i) => i !== at) })} />
              </span>
            ))}
            <span>
              <AddMenu label={t('beatbox.environment.tests.add')} fresh={freshStop} text={(kind) => t(`beatbox.environment.tests.stop_kind.${kind}`)}
                       onAdd={(made) => set({ stop_if: [...draft.stop_if, made] })} />
            </span>
          </div>
          <div className="bb-tst-col">
            <small className="bb-tst-label">{t('beatbox.environment.tests.watch')}</small>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="bb-word bb-tst-watch">
                  {[...watched, t('beatbox.environment.tests.whole')].join(' · ')}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={6} className="rounded-lg">
                {choices.services.map((service) => (
                  <DropdownMenuCheckboxItem key={service.key} className="text-[13.5px]" checked={draft.watch.includes(service.key)}
                                            onSelect={(event) => event.preventDefault()}
                                            onCheckedChange={(on) => set({ watch: on ? [...draft.watch, service.key] : draft.watch.filter((k) => k !== service.key) })}>
                    {service.name}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        <div className="bb-tst-go">
          <Button variant="primary" disabled={!ready || working || env.busy !== ''} onClick={() => void run()}>{t('beatbox.environment.tests.run')}</Button>
          <label className="bb-tst-check">
            <input type="checkbox" checked={draft.point_first} onChange={(e) => set({ point_first: e.target.checked })} />
            {t('beatbox.environment.tests.point_first')}
          </label>
          <span className="bb-tst-right">
            {changed ? <Button disabled={!ready || working} onClick={() => void save()}>{t('beatbox.environment.save')}</Button> : null}
            {test ? <Button onClick={() => void remove()}>{t('beatbox.environment.tests.remove')}</Button> : null}
          </span>
        </div>
        {error ? <small className="bb-sbx-no">{error}</small> : null}
      </div>
    </Card>
  );
}

function AddMenu<T extends { kind: string }>({ label, fresh, text, onAdd }: {
  label: string; fresh: Record<string, (() => T) | null>; text: (kind: T['kind']) => string; onAdd: (made: T) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="bb-btn bb-btn--ghost bb-btn--sm">{label}</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="rounded-lg">
        {Object.keys(fresh).map((kind) => (
          <DropdownMenuItem key={kind} className="p-2 text-[13.5px]" disabled={!fresh[kind]}
                            onSelect={() => { const make = fresh[kind]; if (make) onAdd(make()); }}>
            {text(kind as T['kind'])}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/* ── charts ───────────────────────────────────────────────────────────── */

/** Lines over the run's seconds; `cut` marks where it went wrong, `line` a level that should not be crossed. */
function Chart({ series, length, cut, line, label }: {
  series: { values: number[]; color: string }[]; length: number; cut?: number | null; line?: number | null; label: string;
}) {
  const span = Math.max(length, ...series.map((s) => s.values.length), 1);
  const top = Math.max(1, line ?? 0, ...series.flatMap((s) => s.values)) * 1.15;
  const x = (second: number) => (second / span) * 600;
  const y = (value: number) => 200 - (value / top) * 200;
  // From the first second's value: a line up from zero would draw a climb that never happened.
  const path = (values: number[]) => values.map((v, i) => `${i ? 'L' : 'M'}${x(i + 1).toFixed(1)} ${y(v).toFixed(1)}`).join(' ');
  return (
    <div className="bb-tst-chart">
      <svg role="img" aria-label={label} viewBox="0 0 600 200" preserveAspectRatio="none">
        {[40, 120, 200].map((at) => <path key={at} d={`M0 ${at} H600`} stroke="var(--bb-color-line)" vectorEffect="non-scaling-stroke" />)}
        {line != null ? <path d={`M0 ${y(line).toFixed(1)} H600`} stroke="var(--bb-color-rose)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" /> : null}
        {series.map((s, at) => <path key={at} d={path(s.values)} stroke={s.color} strokeWidth={2} fill="none" vectorEffect="non-scaling-stroke" />)}
        {cut != null ? <path d={`M${x(cut)} 0 V200`} stroke="var(--bb-color-rose)" strokeDasharray="4 4" vectorEffect="non-scaling-stroke" /> : null}
      </svg>
      <div className="bb-tst-axis">{[0, 1, 2, 3, 4].map((at) => <span key={at}>{clock((span * at) / 4)}</span>)}</div>
    </div>
  );
}

const Legend = ({ items }: { items: { color: string; label: string; dashed?: boolean }[] }) => (
  <span className="bb-tst-legend">
    {items.map((each) => <span key={each.label}><i className={each.dashed ? 'is-dashed' : ''} style={{ background: each.dashed ? undefined : each.color, borderColor: each.color }} />{each.label}</span>)}
  </span>
);

const loads = (test: EnvironmentTestView) => (test.steps as TestStep[]).some((step) => step.kind === 'load');

function RunChart({ test, run }: { test: EnvironmentTestView; run: EnvironmentRunView }) {
  const samples = run.samples as TestSample[];
  const loading = loads(test);
  const cut = run.events.find((e) => e.tone === 'rose')?.at ?? null;
  if (!samples.length || (!loading && !samples.some((s) => s.memory != null))) return null;
  const legend = loading ? <Legend items={[
    { color: 'var(--bb-color-text-faint)', label: t('beatbox.environment.tests.asked') },
    { color: 'var(--bb-color-mint)', label: t('beatbox.environment.tests.answered') },
  ]} /> : undefined;
  return (
    <Card title={loading ? t('beatbox.environment.tests.opens') : t('beatbox.environment.limits.memory')} note={legend}>
      <Chart length={run.total} cut={run.state === 'running' ? null : cut}
             label={loading ? t('beatbox.environment.tests.opens') : t('beatbox.environment.limits.memory')}
             series={loading
               ? [{ values: samples.map((s) => s.asked), color: 'var(--bb-color-text-faint)' }, { values: samples.map((s) => s.answered), color: 'var(--bb-color-mint)' }]
               : [{ values: samples.map((s) => s.memory ?? 0), color: 'var(--bb-color-mint)' }]} />
    </Card>
  );
}

/** Answer time each second, for one run or several on top of each other, with the "in under" line. */
function TimeChart({ runs, test, height }: { runs: { run: EnvironmentRunView; color: string; label: string }[]; test: EnvironmentTestView; height?: 'small' }) {
  const fast = ((test.should as TestShould[] | null) ?? []).find((each) => each.kind === 'fast');
  const line = fast?.kind === 'fast' ? fast.ms : null;
  const legend = <Legend items={[
    ...(runs.length > 1 ? runs.map((each) => ({ color: each.color, label: each.label })) : []),
    ...(line != null ? [{ color: 'var(--bb-color-rose)', label: msText(line), dashed: true }] : []),
  ]} />;
  return (
    <Card title={t('beatbox.environment.tests.answer_time')} note={legend}>
      <div className={height === 'small' ? 'bb-tst-small' : undefined}>
        <Chart length={Math.max(...runs.map((each) => each.run.total))} line={line} label={t('beatbox.environment.tests.answer_time')}
               series={runs.map((each) => ({ values: (each.run.samples as TestSample[]).map((s) => s.ms), color: each.color }))} />
      </div>
    </Card>
  );
}

/* ── running ──────────────────────────────────────────────────────────── */

const toneOf = (mb: number, limit: number | null) => (limit == null ? undefined : mb >= limit * 0.98 ? 'rose' : mb >= limit * 0.85 ? 'amber' : 'mint');

function RunPage({ env, test, run, choices }: { env: EnvironmentView; test: EnvironmentTestView; run: EnvironmentRunView; choices: Choices }) {
  const samples = run.samples as TestSample[];
  const steps = test.steps as TestStep[];
  const now = samples[samples.length - 1];
  const limit = env.limits.memory ?? env.limits.computerMemory;
  const offset = run.steps.length - steps.length;
  // A service's limit as the test left it: lowered by a step that is done.
  const limitOf = (key: string) => {
    const lowered = [...steps].reverse().find((step, back) => step.kind === 'memory' && step.service === key
      && run.steps[steps.length - 1 - back + offset]?.state === 'done');
    return lowered?.kind === 'memory' ? lowered.mb : choices.services.find((s) => s.key === key)?.limit ?? null;
  };
  const note = (step: TestStep, at: number) => {
    const state = run.steps[at + offset]?.state;
    if (step.kind === 'load' && now && state !== 'wait') return t('beatbox.environment.tests.load_now', { asked: now.asked, answered: now.answered });
    if (step.kind === 'keep' && state === 'doing') {
      const before = total(steps.slice(0, at));
      return t('beatbox.environment.tests.of', { now: clock(Math.min(step.seconds, Math.max(0, run.seconds - before))), all: clock(step.seconds) });
    }
    return '';
  };
  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <h1 className="bb-t-title bb-srv-title">{test.name}</h1>
        <span className="bb-tst-state is-amber">{t('beatbox.environment.tests.running')}</span>
        <span className="bb-faint">{clock(run.seconds)}</span>
        <span className="bb-tst-right"><Button onClick={() => void call('environment.test.stop', { id: env.id })}>{t('beatbox.environment.tests.stop')}</Button></span>
      </header>
      <div className="bb-tst-grid">
        <div className="bb-tst-col">
          <RunChart test={test} run={run} />
          <Card title={t('beatbox.environment.tests.steps')}>
            <div className="bb-tst-ran">
              {offset ? <RanStep state={run.steps[0]!.state} why={run.steps[0]!.why}>{t('beatbox.environment.tests.saved_point')}</RanStep> : null}
              {steps.map((step, at) => (
                <RanStep key={at} state={run.steps[at + offset]?.state ?? 'wait'} why={run.steps[at + offset]?.why ?? null} note={note(step, at)}>
                  {stepSentence(step, choices)}
                </RanStep>
              ))}
            </div>
          </Card>
        </div>
        <div className="bb-tst-col">
          <Card title={t('beatbox.environment.limits.now')}>
            <Using memory={now?.memory ?? null} limit={limit} services={Object.entries(now?.services ?? {}).map(([key, mb]) => ({ service: key, mb, limit: limitOf(key) }))} />
          </Card>
        </div>
      </div>
    </div>
  );
}

function RanStep({ state, why, note, children }: { state: string; why: EnvironmentRunView['found']; note?: string; children: ReactNode }) {
  const mark = state === 'done' ? '✓' : state === 'doing' ? '●' : state === 'no' ? '✕' : '○';
  return (
    <div className={`bb-tst-ranstep is-${state}`}>
      <span className="bb-tst-mark" aria-hidden="true">{mark}</span>
      <span className="bb-tst-say">{children}</span>
      <span className="bb-faint">{why ? say(why) : note}</span>
    </div>
  );
}

function Using({ memory, limit, services }: { memory: number | null; limit: number | null; services: { service: string; mb: number; limit: number | null }[] }) {
  if (memory == null && !services.length) return <span className="bb-faint">{t('beatbox.environment.tests.nothing_now')}</span>;
  return (
    <div className="bb-tst-using">
      {memory != null ? (
        <Usage label={t('beatbox.environment.limits.memory')} value={mbText(memory)} tone={toneOf(memory, limit)}
               of={limit != null ? t('beatbox.environment.limits.of', { limit: mbText(limit) }) : undefined} ratio={limit ? memory / limit : 0} />
      ) : null}
      {services.map((each) => (
        <Usage key={each.service} label={nameOf(each.service)} value={mbText(each.mb)} tone={toneOf(each.mb, each.limit)}
               of={each.limit != null ? t('beatbox.environment.limits.of', { limit: mbText(each.limit) }) : undefined}
               ratio={each.limit ? each.mb / each.limit : 0} />
      ))}
    </div>
  );
}

/* ── after a run ──────────────────────────────────────────────────────── */

/** A test's kept runs in full, newest first; asked again when a run is added. */
function useRuns(env: EnvironmentView, test: EnvironmentTestView): EnvironmentRunView[] | null {
  const [runs, setRuns] = useState<EnvironmentRunView[] | null>(null);
  const newest = test.runs[0]?.atMs;
  useEffect(() => {
    let gone = false;
    void call('environment.test.runs', { id: env.id, test: test.id }).then((list) => { if (!gone) setRuns(list); }).catch(() => undefined);
    return () => { gone = true; };
  }, [env.id, test.id, newest]);
  return runs;
}

/** The run asked for (`at`, or the last when null), as a result or as a report. */
function RunOf({ env, test, at, report, choices, go }: {
  env: EnvironmentView; test: EnvironmentTestView; at: number | null; report: boolean; choices: Choices; go: (view: View) => void;
}) {
  const runs = useRuns(env, test);
  const run = at == null ? test.last : runs?.find((each) => each.atMs === at) ?? (test.last?.atMs === at ? test.last : null);
  if (!run) return null;
  const before = runs?.find((each) => each.atMs < run.atMs) ?? null;
  return report
    ? <ReportPage env={env} test={test} run={run} before={before} choices={choices} onBack={() => go({ at: 'result', id: test.id, run: run.atMs })} />
    : <ResultPage env={env} test={test} run={run} before={before} choices={choices} go={go} />;
}

function Checks({ run, choices }: { run: EnvironmentRunView; choices: Choices }) {
  return (
    <div className="bb-tst-ran">
      {checksOf(run).map((check, at) => (
        <div key={at} className={`bb-tst-ranstep is-${check.pass ? 'done' : 'no'}`}>
          <span className="bb-tst-mark" aria-hidden="true">{check.pass ? '✓' : '✕'}</span>
          <span className="bb-tst-say">{shouldSentence(check.should, choices)}</span>
          <span className={`bb-tst-got is-${check.pass ? 'mint' : 'rose'}`}>{gotText(check, run)}</span>
        </div>
      ))}
    </div>
  );
}

function ResultPage({ env, test, run, before, choices, go }: {
  env: EnvironmentView; test: EnvironmentTestView; run: EnvironmentRunView; before: EnvironmentRunView | null; choices: Choices; go: (view: View) => void;
}) {
  const [error, setError] = useState('');
  const [fixed, setFixed] = useState(false);
  const fix = run.fix as TestFix;
  const highest = run.highest as TestHighest;
  const point = env.points.find((each) => each.id === run.point);
  const early = run.events.some((e) => e.reason.code === 'environment.test.event.stopped_early');
  const said = outcome(run);
  const checks = checksOf(run);
  const quiet = (code: string) => code.endsWith('_back') || code.endsWith('load_stopped');
  // Without a verdict the run's own state is the headline; with one, what it found is the reason.
  const found = run.found && (run.state !== 'held' || !checks.length) ? run.found : null;

  async function apply() {
    if (!fix) return;
    if ('limits' in fix) { navigate('environment/limits'); return; }
    if ('firewall' in fix) { remember('network', fix.firewall); navigate('network/firewall'); return; }
    const server = fix.service.slice(0, fix.service.indexOf('/'));
    const service = nameOf(fix.service);
    try {
      const row = rows((await act(server, 'service.list')).services).find((each) => each.service === service);
      await act(server, 'service.configure', { service, limits: { ...bag(row?.limits), memory_mb: fix.mb } });
      setFixed(true);
    } catch (e) {
      setError(fault(e));
    }
  }

  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <h1 className="bb-t-title bb-srv-title">{test.name}</h1>
        <span className={`bb-tst-state is-${said.tone}`}>{said.label}</span>
        <span className="bb-faint">
          {whenText(run.atMs)} · {early ? t('beatbox.environment.tests.stopped_at', { time: clock(run.seconds) }) : t('beatbox.environment.tests.ran', { time: clock(run.seconds) })}
        </span>
        <span className="bb-tst-right">
          <Button icon="back" onClick={() => go({ at: 'edit', id: test.id })}>{t('beatbox.environment.tests.edit')}</Button>
          <Button onClick={() => go({ at: 'report', id: test.id, run: run.atMs })}>{t('beatbox.environment.tests.report')}</Button>
          <Button variant="primary" disabled={env.busy !== ''} onClick={() => void call('environment.test.run', { id: env.id, test: test.id }).catch((e) => setError(told(e)))}>
            {t('beatbox.environment.tests.run_again')}
          </Button>
        </span>
      </header>
      <div className="bb-tst-grid">
        <div className="bb-tst-col">
          {checks.length ? (
            <Card title={t('beatbox.environment.tests.should')}
                  note={t('beatbox.environment.tests.of_checks', { passed: checks.filter((c) => c.pass).length, count: checks.length })}>
              <Checks run={run} choices={choices} />
            </Card>
          ) : null}
          {loads(test) && checks.some((c) => c.should.kind === 'fast') && (run.samples as TestSample[]).length ? <TimeChart runs={[{ run, color: 'var(--bb-color-amber)', label: '' }]} test={test} /> : null}
          <RunChart test={test} run={run} />
          <Card title={t('beatbox.environment.tests.happened')}>
            <div className="bb-tst-ran">
              {run.events.map((event, at) => (
                <div key={at} className="bb-tst-event">
                  <span className="bb-faint">{clock(event.at)}</span>
                  <span className={event.tone === 'plain' ? (quiet(event.reason.code) ? 'bb-faint' : '') : `is-${event.tone}`}>{say(event.reason)}</span>
                </div>
              ))}
            </div>
          </Card>
        </div>
        <div className="bb-tst-col">
          {found ? (
            <section className={`bb-tst-found is-${said.tone}`}>
              <b>{t(`beatbox.environment.tests.state.${run.state === 'held' || run.state === 'found' || run.state === 'stopped' ? run.state : 'failed'}`)}</b>
              <span>{say(found)}</span>
              {fix && !fixed ? (
                <div><Button variant="primary" onClick={() => void apply()}>
                  {'limits' in fix ? t('beatbox.environment.change_limit')
                    : 'firewall' in fix ? t('beatbox.environment.tests.open_firewall')
                    : t('beatbox.environment.tests.raise', { service: nameOf(fix.service), mb: fix.mb })}
                </Button></div>
              ) : null}
              {fixed ? <small className="bb-faint">{t('beatbox.environment.tests.raised')}</small> : null}
            </section>
          ) : null}
          {before ? (
            <Card title={t('beatbox.environment.tests.last_time')}>
              <div className="bb-tst-point">
                <span className="bb-tst-pair"><span>{whenText(before.atMs)}</span><span className={`is-${outcome(before).tone}`}>{outcome(before).label}</span></span>
                <div><Button size="sm" onClick={() => go({ at: 'compare', id: test.id, pick: [run.atMs, before.atMs] })}>{t('beatbox.environment.tests.compare_with')}</Button></div>
              </div>
            </Card>
          ) : null}
          {highest && (highest.memory != null || highest.services.length) ? (
            <Card title={t('beatbox.environment.tests.highest')}>
              <Using memory={highest.memory} limit={highest.limit} services={highest.services.filter((each) => each.mb > 0)} />
            </Card>
          ) : null}
          {point ? (
            <Card>
              <div className="bb-tst-point">
                <span>{t('beatbox.environment.tests.saved_before')} <b>{point.name}</b></span>
                <div><Button size="sm" disabled={env.busy !== ''} onClick={() => navigate('environment/points', { back: point.id })}>{t('beatbox.environment.tests.go_back')}</Button></div>
              </div>
            </Card>
          ) : null}
          {error ? <small className="bb-sbx-no">{error}</small> : null}
        </div>
      </div>
    </div>
  );
}

/* ── two runs side by side ────────────────────────────────────────────── */

// A run that measured nothing has no most or slowest, not a zero.
const most = (run: EnvironmentRunView) => {
  const samples = run.samples as TestSample[];
  return samples.length ? String(Math.max(...samples.map((s) => s.answered))) : '—';
};
const slowest = (run: EnvironmentRunView) => {
  const samples = run.samples as TestSample[];
  return samples.length ? msText(Math.max(...samples.map((s) => s.ms))) : '—';
};

/** The two newest runs worth comparing: those that ended with a verdict, else any. */
const comparable = (runs: EnvironmentRunBriefView[]) =>
  (runs.filter((run) => run.verdict).length >= 2 ? runs.filter((run) => run.verdict) : runs).slice(0, 2).map((run) => run.atMs);

function ComparePage({ env, test, pick, choices, go }: {
  env: EnvironmentView; test: EnvironmentTestView; pick: number[]; choices: Choices; go: (view: View) => void;
}) {
  const runs = useRuns(env, test);
  const [picked, setPicked] = useState(pick);
  // Older on the left, the way the eye reads "then → now".
  const two = (runs ?? []).filter((run) => picked.includes(run.atMs)).sort((a, b) => a.atMs - b.atMs);
  const toggle = (at: number) => setPicked(picked.includes(at) ? picked.filter((each) => each !== at) : [...picked, at].slice(-2));
  const colors = ['var(--bb-color-text-faint)', 'var(--bb-color-mint)'];

  // Each "it should" either run checked, matched by what it asked.
  const keys = [...new Map(two.flatMap((run) => checksOf(run).map((check) => [JSON.stringify(check.should), check.should] as const))).entries()];
  const cell = (run: EnvironmentRunView, key: string) => {
    const check = checksOf(run).find((each) => JSON.stringify(each.should) === key);
    return check ? <span className={`is-${check.pass ? 'mint' : 'rose'}`}>{gotText(check, run)}</span> : <span className="bb-faint">—</span>;
  };
  const loading = loads(test);
  const changes = two.length === 2 ? configChanges(two[0]!.config, two[1]!.config) : [];

  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <h1 className="bb-t-title bb-srv-title">{t('beatbox.environment.tests.compare')}</h1>
        <span className="bb-faint">{test.name}</span>
        <span className="bb-tst-right"><Button icon="back" onClick={() => go({ at: 'edit', id: test.id })}>{t('beatbox.environment.tests.back')}</Button></span>
      </header>
      <div className="bb-tst-grid is-list">
        <div className="bb-tst-col">
          <Card title={t('beatbox.environment.tests.runs')}>
            <div className="bb-tst-runs">
              {(runs ?? []).map((run) => (
                <label key={run.atMs} className="bb-tst-check bb-tst-runrow">
                  <input type="checkbox" checked={picked.includes(run.atMs)} onChange={() => toggle(run.atMs)} />
                  <span>{whenText(run.atMs)}</span>
                  <span className={`bb-tst-verdict is-${outcome(run).tone}`}>{outcome(run).label}</span>
                </label>
              ))}
            </div>
          </Card>
          {two.length === 2 ? (
            <Card title={t('beatbox.environment.tests.changed_between')}>
              <div className="bb-tst-changes">
                {changes.length ? changes.map((each) => (
                  <div key={each.label}>
                    <span>{each.label}</span>
                    {each.now ? <span className="bb-tst-pair"><span className="bb-faint">{each.was}</span><span className="bb-faint">→</span><span>{each.now}</span></span> : null}
                  </div>
                )) : <span className="bb-faint">{t('beatbox.environment.tests.nothing_changed')}</span>}
              </div>
            </Card>
          ) : null}
        </div>
        <div className="bb-tst-col">
          {two.length === 2 ? (
            <>
              <Card title={t('beatbox.environment.tests.side')}>
                <div className="bb-tst-table">
                  <span /><span className="bb-faint">{whenText(two[0]!.atMs)}</span><span className="bb-faint">{whenText(two[1]!.atMs)}</span>
                  <span>{t('beatbox.environment.tests.result')}</span>
                  {two.map((run) => <span key={run.atMs} className={`is-${outcome(run).tone}`}>{outcome(run).label}</span>)}
                  {keys.map(([key, should]) => (
                    <Fragment key={key}>
                      <span>{shouldSentence(should, choices)}</span>
                      {two.map((run) => <Fragment key={run.atMs}>{cell(run, key)}</Fragment>)}
                    </Fragment>
                  ))}
                  {loading ? (
                    <>
                      <span>{t('beatbox.environment.tests.most')}</span>
                      {two.map((run) => <span key={run.atMs}>{most(run)}</span>)}
                      <span>{t('beatbox.environment.tests.slowest')}</span>
                      {two.map((run) => <span key={run.atMs}>{slowest(run)}</span>)}
                    </>
                  ) : null}
                  <span>{t('beatbox.environment.tests.everything')}</span>
                  {two.map((run) => {
                    const mb = (run.highest as TestHighest)?.memory;
                    return <span key={run.atMs}>{mb != null ? mbText(mb) : '—'}</span>;
                  })}
                </div>
              </Card>
              {loading
                ? <TimeChart test={test} runs={two.map((run, at) => ({ run, color: colors[at]!, label: hourText(run.atMs) }))} />
                : (
                  <Card title={t('beatbox.environment.limits.memory')}
                        note={<Legend items={two.map((run, at) => ({ color: colors[at]!, label: hourText(run.atMs) }))} />}>
                    <Chart length={Math.max(two[0]!.total, two[1]!.total)} label={t('beatbox.environment.limits.memory')}
                           series={two.map((run, at) => ({ values: (run.samples as TestSample[]).map((s) => s.memory ?? 0), color: colors[at]! }))} />
                  </Card>
                )}
            </>
          ) : <Card><span className="bb-faint">{t('beatbox.environment.tests.pick_two')}</span></Card>}
        </div>
      </div>
    </div>
  );
}

/* ── a sheet to print or keep ─────────────────────────────────────────── */

function ReportPage({ env, test, run, before, choices, onBack }: {
  env: EnvironmentView; test: EnvironmentTestView; run: EnvironmentRunView; before: EnvironmentRunView | null; choices: Choices; onBack: () => void;
}) {
  const said = outcome(run);
  const checks = checksOf(run);
  const changes = before ? configChanges(before.config, run.config) : [];
  const day = `${new Date(run.atMs).toLocaleDateString(speaking(), { day: 'numeric', month: 'long', year: 'numeric' })}, ${hourText(run.atMs)}`;
  return (
    <div className="bb-srv-ov">
      <header className="bb-srv-top">
        <h1 className="bb-t-title bb-srv-title">{t('beatbox.environment.tests.report')}</h1>
        <span className="bb-tst-right">
          <Button icon="back" onClick={onBack}>{t('beatbox.environment.tests.back')}</Button>
          <Button variant="primary" onClick={() => window.print()}>{t('beatbox.environment.tests.print')}</Button>
        </span>
      </header>
      <article className="bb-tst-report">
        <div className="bb-tst-brand"><b>BeatBox</b><span>·</span><span>{t('beatbox.environment.tests.result_sheet')}</span></div>
        <div className="bb-tst-rhead">
          <h1>{test.name}</h1>
          <div><span className={`bb-tst-state is-${said.tone}`}>{said.label}</span>
            <span>{t('beatbox.environment.tests.report_line', { env: env.name, when: day, time: clock(run.seconds) })}</span></div>
        </div>
        {checks.length ? <ReportPart title={t('beatbox.environment.tests.should')}><Checks run={run} choices={choices} /></ReportPart> : null}
        {loads(test) && (run.samples as TestSample[]).length ? (
          <ReportPart title={t('beatbox.environment.tests.answer_time')}>
            <Chart length={run.total} line={(checks.find((c) => c.should.kind === 'fast')?.should as { ms?: number } | undefined)?.ms ?? null}
                   label={t('beatbox.environment.tests.answer_time')} series={[{ values: (run.samples as TestSample[]).map((s) => s.ms), color: 'var(--bb-color-mint)' }]} />
          </ReportPart>
        ) : null}
        {before ? (
          <ReportPart title={t('beatbox.environment.tests.since_last')}>
            <div className="bb-tst-ran">
              {changes.length ? changes.map((each) => (
                <div key={each.label} className="bb-tst-event"><span className="bb-tst-grow">{each.label}</span><span>{each.now ? `${each.was} → ${each.now}` : ''}</span></div>
              )) : <div className="bb-tst-event">{t('beatbox.environment.tests.nothing_changed')}</div>}
              <div className="bb-tst-event"><span className="bb-tst-grow">{t('beatbox.environment.tests.last_was')}</span><span>{outcome(before).label}</span></div>
            </div>
          </ReportPart>
        ) : null}
        <div className="bb-tst-rcols">
          <ReportPart title={t('beatbox.environment.tests.what_did')}>
            <div className="bb-tst-ran">
              {(test.steps as TestStep[]).map((step, at) => (
                <div key={at} className="bb-tst-event"><span className="bb-tst-n">{at + 1}</span><span>{stepSentence(step, choices)}</span></div>
              ))}
            </div>
          </ReportPart>
          <ReportPart title={t('beatbox.environment.tests.ran_on')}>
            <div className="bb-tst-ran">
              {env.parts.map((part) => (
                <div key={part.id} className="bb-tst-event"><span className="bb-tst-grow">{part.name}</span><span>{kindOf(part.type, part.memory)}</span></div>
              ))}
            </div>
          </ReportPart>
        </div>
      </article>
    </div>
  );
}

const ReportPart = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="bb-tst-rpart"><h2>{title}</h2>{children}</section>
);

