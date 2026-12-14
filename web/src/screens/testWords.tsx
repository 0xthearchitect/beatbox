import { useEffect, useState, type ReactNode } from 'react';
import { Select } from '../components';
import type { SelectGroup, SelectOption } from '../components/Select';
import { call } from '../bridge/client';
import type {
  EnvironmentRunBriefView, EnvironmentRunView, EnvironmentTestView, EnvironmentView, TestCheck, TestConfig, TestShould, TestStep, TestStopIf,
} from '../bridge/types';
import { activeLanguage, t } from '../i18n';
import { act, bag, rows } from './Server';
import { pagesOf, webOf, type Pickable } from '../testPicks';

/** A test as the engine spells it inside `test`. */
export interface Draft {
  id: string; name: string; steps: TestStep[]; stop_if: TestStopIf[]; should: TestShould[]; watch: string[]; point_first: boolean;
}

export const draftOf = (test: EnvironmentTestView): Draft => ({
  id: test.id, name: test.name, steps: test.steps as TestStep[], stop_if: test.stopIf as TestStopIf[],
  should: (test.should as TestShould[] | null) ?? [], watch: test.watch, point_first: test.pointFirst,
});
export const NEW: Draft = { id: '', name: '', steps: [], stop_if: [], should: [], watch: [], point_first: true };

// What the words offer. A light PC was measured at 1000 a second; the
// server on the other end gives out long before that.
const RATES = [5, 10, 20, 30, 50, 60, 100, 200];
const LATENCY = [20, 50, 80, 150, 300, 1000];
const LOSS = [0, 1, 2, 5, 10, 25];
const MEMORY = [16, 32, 48, 64, 128, 256, 512, 1024];
const KEEP = [30, 60, 120, 300, 600];
const PERCENT = [50, 70, 80, 90, 95];
const FAST = [100, 200, 300, 500, 1000, 2000];
const PORTS = [22, 25, 53, 80, 443, 3306, 5432];
const FILL = [512, 1024, 2048, 4096, 8192];

export const nameOf = (service: string) => service.slice(service.indexOf('/') + 1);
export const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
export const timeText = (seconds: number) => (seconds < 60 ? t('beatbox.environment.tests.seconds', { count: seconds })
  : seconds === 60 ? t('beatbox.environment.tests.one_minute') : t('beatbox.environment.tests.minutes', { count: Math.round(seconds / 6) / 10 }));
export const rateText = (count: number) => t('beatbox.environment.tests.rate', { count });
export const mbText = (mb: number) => (mb < 1024 ? `${Math.round(mb)} MB` : `${Math.round((mb / 1024) * 10) / 10} GB`);
export const msText = (ms: number) => (ms < 1000 ? `${Math.round(ms)} ms` : `${Math.round(ms / 100) / 10} s`);
export const total = (steps: TestStep[]) => steps.reduce((sum, step) => sum + (step.kind === 'keep' ? step.seconds : 0), 0);

/** Dates in the app's language, not the system's; 24-hour like the rest of the Environment. */
export const speaking = () => activeLanguage().replace('_', '-');
export const hourText = (atMs: number) => new Date(atMs).toLocaleTimeString(speaking(), { hour: '2-digit', minute: '2-digit', hour12: false });

/** When a run began, the way a person says it. */
export function whenText(atMs: number) {
  const at = new Date(atMs);
  const day = new Date(); day.setHours(0, 0, 0, 0);
  const time = hourText(atMs);
  if (at >= day) return t('beatbox.environment.tests.today', { time });
  if (at.getTime() >= day.getTime() - 86_400_000) return t('beatbox.environment.tests.yesterday', { time });
  return `${at.toLocaleDateString(speaking(), { day: 'numeric', month: 'short' })}, ${time}`;
}

export type Tone = 'mint' | 'rose' | 'plain' | 'faint';

/** What a run came to, in a word and its colour: the verdict when there is one. */
export function outcome(run: Pick<EnvironmentRunBriefView, 'state' | 'verdict'> | null | undefined): { label: string; tone: Tone } {
  if (!run) return { label: t('beatbox.environment.tests.never'), tone: 'faint' };
  if (run.verdict === 'pass') return { label: t('beatbox.environment.tests.passes'), tone: 'mint' };
  if (run.verdict === 'fail') return { label: t('beatbox.environment.tests.fails'), tone: 'rose' };
  if (run.state === 'held') return { label: t('beatbox.environment.tests.state.held'), tone: 'mint' };
  if (run.state === 'found') return { label: t('beatbox.environment.tests.state.found'), tone: 'rose' };
  if (run.state === 'stopped') return { label: t('beatbox.environment.tests.state.stopped'), tone: 'plain' };
  if (run.state === 'running') return { label: t('beatbox.environment.tests.running'), tone: 'plain' };
  return { label: t('beatbox.environment.tests.state.failed'), tone: 'rose' };
}

export interface Choices {
  loaded: boolean;
  pcs: { name: string; network: string }[];
  nodes: { name: string; network: string }[];
  names: { name: string; network: string }[];
  services: Pickable[];
  /** `pagesOf(services)`: what a PC can open. */
  pages: Pickable[];
  machines: { id: string; name: string }[];
}

/** What the words can name: the light PCs, machines and names on the networks, the services on the Servers. */
export function useChoices(env: EnvironmentView): Choices {
  type Found = Omit<Choices, 'machines' | 'loaded' | 'pages'>;
  const [found, setFound] = useState<Found | null>(null);
  const key = env.parts.map((part) => `${part.id}:${part.lifecycle}`).join(' ');
  useEffect(() => {
    let gone = false;
    void (async () => {
      const next: Found = { pcs: [], nodes: [], names: [], services: [] };
      for (const part of env.parts) {
        if (part.type === 'network') {
          const view = await call('sandbox.view', { id: part.id }).catch(() => null);
          const facts = bag(view?.state.facts);
          for (const node of rows(facts.nodes)) {
            const name = String(node.node);
            next.nodes.push({ name, network: part.name });
            if (bag(node.light).kind === 'pc') next.pcs.push({ name, network: part.name });
          }
          for (const name of Object.keys(bag(facts.dns))) next.names.push({ name, network: part.name });
        } else if (part.type === 'server') {
          const listed = await act(part.id, 'service.list').catch(() => null);
          for (const row of rows(listed?.services)) {
            const limit = bag(row.limits).memory_mb;
            next.services.push({ key: `${part.id}/${String(row.service)}`, name: String(row.service), limit: typeof limit === 'number' ? limit : null, web: webOf(rows(row.endpoints)) });
          }
        }
      }
      if (!gone) setFound(next);
    })();
    return () => { gone = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` names what `env.parts` holds.
  }, [key]);
  return {
    loaded: found != null, pcs: [], nodes: [], names: [], services: [], ...found,
    pages: pagesOf(found?.services ?? []),
    machines: env.parts.filter((part) => part.type === 'host').map((part) => ({ id: part.id, name: part.name })),
  };
}

const byNetwork = (list: { name: string; network: string }[], heading: (network: string) => string): SelectGroup[] =>
  [...new Set(list.map((each) => each.network))].map((network) => ({
    label: heading(network),
    options: list.filter((each) => each.network === network).map((each) => ({ value: each.name })),
  }));

const MARK = '\u0001';
/** A sentence from the catalogue with live words in it: `{from}` becomes `words.from`. */
function Sentence({ text, words }: { text: (marks: Record<string, string>) => string; words: Record<string, ReactNode> }) {
  const marks = Object.fromEntries(Object.keys(words).map((key) => [key, `${MARK}${key}${MARK}`]));
  return <>{text(marks).split(MARK).map((piece, at) => (at % 2 ? <span key={at}>{words[piece]}</span> : piece))}</>;
}

/** A word: a menu when it can change, plain text when not. */
function word(label: string, value: string, options: (SelectOption | SelectGroup)[], set?: (value: string) => void, shown?: string) {
  if (set) return <Select word label={label} value={value} options={options} onChange={set} />;
  const flat = options.flatMap((entry) => ('options' in entry ? entry.options : [entry]));
  return <b className="bb-tst-said">{flat.find((option) => option.value === value)?.label ?? shown ?? value}</b>;
}
const number = (label: string, value: number, list: number[], text: (n: number) => string, set?: (n: number) => void) =>
  word(label, String(value), [...new Set([...list, value])].sort((a, b) => a - b).map((n) => ({ value: String(n), label: text(n) })),
    set ? (picked) => set(Number(picked)) : undefined, text(value));

type K = Parameters<typeof t>[0];
const said = (key: K) => (marks: Record<string, string>) => t(key, marks);

function serviceWord(c: Choices, service: string, set?: (service: string) => void, list = c.services) {
  return word(t('beatbox.environment.tests.word.service'), service, list.map((s) => ({ value: s.key, label: s.name })), set, nameOf(service));
}
function nodeWord(c: Choices, node: string, set?: (node: string) => void) {
  return word(t('beatbox.environment.tests.word.node'), node, byNetwork(c.nodes, (network) => network), set);
}
function machineWord(c: Choices, part: string, set?: (part: string) => void) {
  return word(t('beatbox.environment.tests.word.part'), part, c.machines.map((machine) => ({ value: machine.id, label: machine.name })), set);
}

export function stepSentence(step: TestStep, c: Choices, change?: (next: TestStep) => void) {
  switch (step.kind) {
    case 'load':
      return <Sentence text={said('beatbox.environment.tests.do.load')} words={{
        from: word(t('beatbox.environment.tests.word.pc'), step.from, byNetwork(c.pcs, (network) => t('beatbox.environment.tests.pcs_on', { network })), change && ((from) => change({ ...step, from }))),
        service: serviceWord(c, step.service, change && ((service) => change({ ...step, service })), c.pages),
        rate: number(t('beatbox.environment.tests.word.rate'), step.up_to, RATES, rateText, change && ((up_to) => change({ ...step, up_to }))),
      }} />;
    case 'cable':
      return <Sentence text={said('beatbox.environment.tests.do.cable')} words={{
        node: nodeWord(c, step.node, change && ((node) => change({ ...step, node }))),
        latency: number(t('beatbox.environment.tests.word.latency'), step.latency_ms, LATENCY, (n) => `${n} ms`, change && ((latency_ms) => change({ ...step, latency_ms }))),
        loss: number(t('beatbox.environment.tests.word.loss'), step.loss_percent, LOSS, (n) => `${n}%`, change && ((loss_percent) => change({ ...step, loss_percent }))),
      }} />;
    case 'cut':
      return <Sentence text={said('beatbox.environment.tests.do.cut')} words={{
        node: nodeWord(c, step.node, change && ((node) => change({ ...step, node }))),
      }} />;
    case 'block':
      return <Sentence text={said('beatbox.environment.tests.do.block')} words={{
        port: number(t('beatbox.environment.tests.word.port'), step.port, PORTS, String, change && ((port) => change({ ...step, port }))),
        node: nodeWord(c, step.node, change && ((node) => change({ ...step, node }))),
      }} />;
    case 'name':
      return <Sentence text={said('beatbox.environment.tests.do.name')} words={{
        name: word(t('beatbox.environment.tests.word.name'), step.name, byNetwork(c.names, (network) => network), change && ((name) => change({ ...step, name }))),
      }} />;
    case 'stop':
      return <Sentence text={said('beatbox.environment.tests.do.stop')} words={{
        service: serviceWord(c, step.service, change && ((service) => change({ ...step, service }))),
      }} />;
    case 'fill':
      return <Sentence text={said('beatbox.environment.tests.do.fill')} words={{
        part: machineWord(c, step.part, change && ((part) => change({ ...step, part }))),
        size: number(t('beatbox.environment.tests.word.size'), step.mb, FILL, mbText, change && ((mb) => change({ ...step, mb }))),
      }} />;
    case 'off':
      return <Sentence text={said('beatbox.environment.tests.do.off')} words={{
        part: machineWord(c, step.part, change && ((part) => change({ ...step, part }))),
      }} />;
    case 'memory':
      return <Sentence text={said('beatbox.environment.tests.do.memory')} words={{
        service: serviceWord(c, step.service, change && ((service) => change({ ...step, service }))),
        mb: number(t('beatbox.environment.tests.word.memory'), step.mb, MEMORY, mbText, change && ((mb) => change({ ...step, mb }))),
      }} />;
    case 'keep':
      return <Sentence text={said('beatbox.environment.tests.do.keep')} words={{
        time: number(t('beatbox.environment.tests.word.time'), step.seconds, KEEP, timeText, change && ((seconds) => change({ ...step, seconds }))),
      }} />;
  }
}

export function stopSentence(stop: TestStopIf, c: Choices, change?: (next: TestStopIf) => void) {
  if (stop.kind === 'answers') {
    return <Sentence text={said('beatbox.environment.tests.stop.answers')} words={{
      service: serviceWord(c, stop.service, change && ((service) => change({ ...stop, service }))),
    }} />;
  }
  return <Sentence text={said('beatbox.environment.tests.stop.memory')} words={{
    percent: number(t('beatbox.environment.tests.word.percent'), stop.percent, PERCENT, (n) => `${n}%`, change && ((percent) => change({ ...stop, percent }))),
  }} />;
}

export function shouldSentence(should: TestShould, c: Choices, change?: (next: TestShould) => void) {
  const service = serviceWord(c, should.service, change && ((key) => change({ ...should, service: key })));
  switch (should.kind) {
    case 'rate':
      return <Sentence text={said('beatbox.environment.tests.should.rate')} words={{
        service, rate: number(t('beatbox.environment.tests.word.rate'), should.rate, RATES, rateText, change && ((rate) => change({ ...should, rate }))),
      }} />;
    case 'fast':
      return <Sentence text={said('beatbox.environment.tests.should.fast')} words={{
        service, ms: number(t('beatbox.environment.tests.word.fast'), should.ms, FAST, msText, change && ((ms) => change({ ...should, ms }))),
      }} />;
    case 'memory':
      return <Sentence text={said('beatbox.environment.tests.should.memory')} words={{
        service, mb: number(t('beatbox.environment.tests.word.memory'), should.mb, MEMORY, mbText, change && ((mb) => change({ ...should, mb }))),
      }} />;
    case 'up':
      return <Sentence text={said('beatbox.environment.tests.should.up')} words={{ service }} />;
  }
}

/** What a check measured, in a few words. */
export function gotText(check: TestCheck, run: EnvironmentRunView) {
  const got = check.got;
  switch (check.should.kind) {
    case 'rate': return got == null ? t('beatbox.environment.tests.got.nothing') : t('beatbox.environment.tests.got.rate', { count: got });
    case 'fast': return got == null ? t('beatbox.environment.tests.got.nothing') : t('beatbox.environment.tests.got.slowest', { time: msText(got) });
    case 'memory': return got == null ? t('beatbox.environment.tests.got.unmeasured') : t('beatbox.environment.tests.got.highest', { mb: mbText(got) });
    case 'up': {
      if (check.pass) return t('beatbox.environment.tests.got.kept');
      const name = nameOf(check.should.service);
      const went = run.events.find((e) => e.reason.code === 'environment.test.event.no_answer' && (e.reason.values as Record<string, unknown>).service === name);
      return t('beatbox.environment.tests.got.went', { time: clock(went?.at ?? 0) });
    }
  }
}

/** A run's checks, only when it ended with a verdict: one that did not finish measured nothing to judge. */
export const checksOf = (run: EnvironmentRunView) => (run.verdict ? (run.checks as TestCheck[] | null) ?? [] : []);

/** One line of a config, `kind|name|what`, as a person reads it; `now` says which way a part went. */
function configLabel(key: string, now: TestConfig[string] | undefined) {
  const [kind, name, what] = key.split('|');
  if (kind === 'limit') return t(`beatbox.environment.tests.config.limit_${what === 'cpu' ? 'cpu' : what === 'storage' ? 'storage' : 'memory'}`);
  if (kind === 'part') return t(now ? 'beatbox.environment.tests.config.part_on' : 'beatbox.environment.tests.config.part_off', { name: name ?? '' });
  if (kind === 'machine') return t(what === 'cpu' ? 'beatbox.environment.tests.config.machine_cpu' : 'beatbox.environment.tests.config.machine_memory', { name: name ?? '' });
  if (kind === 'cable') return t(what === 'loss_percent' ? 'beatbox.environment.tests.config.cable_loss' : 'beatbox.environment.tests.config.cable_latency', { name: name ?? '' });
  return t('beatbox.environment.tests.config.service', { name: name ?? '' });
}

function configValue(key: string, value: TestConfig[string] | undefined) {
  const [kind, , what] = key.split('|');
  if (value == null) return kind === 'cable' ? (what === 'loss_percent' ? '0%' : '0 ms') : t('beatbox.environment.tests.config.no_limit');
  if (kind === 'cable') return what === 'loss_percent' ? `${value}%` : `${value} ms`;
  if (what === 'cpu' || typeof value === 'boolean') return String(value);
  return mbText(value);
}

/** `was` and `now` are empty for a part, whose label already says which way it went. */
export interface ConfigChange { label: string; was: string; now: string }

/** What differs between two configs, among what both of them have. */
export function configChanges(was: unknown, now: unknown): ConfigChange[] {
  const a = (was ?? {}) as TestConfig;
  const b = (now ?? {}) as TestConfig;
  return Object.keys(a).filter((key) => key in b && a[key] !== b[key]).map((key) => (key.startsWith('part|')
    ? { label: configLabel(key, b[key]), was: '', now: '' }
    : { label: configLabel(key, b[key]), was: configValue(key, a[key]), now: configValue(key, b[key]) }));
}

/** What changed in the Environment since its newest run, among `tests`; asked again whenever a run ends or a part switches. */
export function useChangedSince(env: EnvironmentView): ConfigChange[] {
  const newest = env.tests.map((test) => test.last).filter((run) => run && run.state !== 'running')
    .sort((a, b) => b!.atMs - a!.atMs)[0];
  const [now, setNow] = useState<unknown>(null);
  // Starting, stopping or testing switches parts on one by one: halfway is not a change.
  const busy = Boolean(env.busy);
  // Which parts are on is part of the config: asked again as they switch.
  const lifecycles = env.parts.map((part) => part.lifecycle).join(' ');
  // Nothing on, nothing can run: "office switched off" would only be noise.
  const anyOn = env.parts.some((part) => part.lifecycle === 'running' || part.lifecycle === 'paused');
  useEffect(() => {
    if (!newest || busy) return;
    let gone = false;
    void call('environment.test.config', { id: env.id }).then((view) => { if (!gone) setNow(view.values); }).catch(() => undefined);
    return () => { gone = true; };
  }, [env.id, newest?.atMs, busy, lifecycles]);
  return newest && now && !busy && anyOn ? configChanges(newest.config, now) : [];
}
