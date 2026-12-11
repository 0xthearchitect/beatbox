//! Tests of an Environment: a few fixed steps, run once and watched every
//! second, with whatever they changed put back at the end.
//!
//! Nothing is measured while no test runs. What a test changes is written
//! down before it is changed (`Kept::put_back`), so a daemon that dies half
//! way puts it back when it comes again.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

use beatbox_contract::{
    EnvironmentEventView, EnvironmentStepView, EnvironmentTestView, ReasonView,
};
use beatbox_engine::{Reason, ResourceKind, Sandbox, Transition, reason};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{Conductor, Kept, ask, can, new_id, now_ms, on, refused};
use crate::Api;
use crate::fault::ApiFault;
use crate::sandbox::reason_view;

/// A test as kept with its Environment.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct Test {
    id: String,
    name: String,
    steps: Vec<Step>,
    #[serde(default)]
    stop_if: Vec<StopIf>,
    /// Services as `<server id>/<service>`.
    #[serde(default)]
    watch: Vec<String>,
    #[serde(default)]
    point_first: bool,
    /// What should happen: each one passes or fails at the end of a run.
    #[serde(default)]
    should: Vec<Should>,
    /// Newest first, at most `KEPT_RUNS`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    runs: Vec<Run>,
    /// The one run tests kept before they kept them all; read, never written.
    #[serde(default, skip_serializing)]
    last: Option<Run>,
}

/// A service is named `<server id>/<service>` throughout.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Step {
    /// From light PC `from`, open `service` more and more, up to `up_to` a
    /// second by the end of the test.
    Load {
        from: String,
        service: String,
        up_to: f64,
    },
    /// `node`'s cable `latency_ms` slower, losing `loss_percent`.
    Cable {
        node: String,
        latency_ms: f64,
        loss_percent: f64,
    },
    Off {
        part: String,
    },
    /// `service`'s memory limit down to `mb`.
    Memory {
        service: String,
        mb: u64,
    },
    Keep {
        seconds: u64,
    },
    /// `node`'s cable carries nothing.
    Cut {
        node: String,
    },
    /// Nothing reaches `node` on TCP `port`.
    Block {
        node: String,
        port: u16,
    },
    /// The network's name `name` stops answering.
    Name {
        name: String,
    },
    Stop {
        service: String,
    },
    /// `mb` of `part`'s disk taken by a file.
    Fill {
        part: String,
        mb: u64,
    },
}

/// What should happen while a test runs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Should {
    /// At its best second, `service` answers `rate` or more.
    // ponytail: rate and time count every load together; per-service counts
    // when a test loads two services at once.
    Rate { service: String, rate: f64 },
    /// Every second's answers take under `ms` on average.
    Fast { service: String, ms: f64 },
    /// `service` never holds `mb` or more.
    Memory { service: String, mb: f64 },
    /// `service` never stops answering.
    Up { service: String },
}

/// One `Should` as a run found it. `got` is what was measured, in the
/// `Should`'s own unit.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Check {
    should: Should,
    pass: bool,
    got: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum StopIf {
    Answers {
        service: String,
    },
    /// Everything's memory past `percent` of the Environment's limit, or of
    /// the computer's when it has none.
    Memory {
        percent: f64,
    },
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub(super) struct Run {
    state: String,
    at_ms: u64,
    seconds: u64,
    total: u64,
    steps: Vec<EnvironmentStepView>,
    samples: Vec<Sample>,
    events: Vec<EnvironmentEventView>,
    found: Option<ReasonView>,
    fix: Value,
    highest: Value,
    point: Option<String>,
    #[serde(default)]
    checks: Vec<Check>,
    /// "pass" or "fail"; none when nothing was asked or the run did not end.
    #[serde(default)]
    verdict: Option<String>,
    /// What the Environment was set to when the run began, to compare runs.
    #[serde(default)]
    config: BTreeMap<String, Value>,
}

/// One second of a run. Memory in MB.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Sample {
    t: u64,
    asked: u64,
    answered: u64,
    /// The answers' average time.
    ms: u64,
    memory: Option<f64>,
    services: BTreeMap<String, f64>,
}

/// What a test changed, to be put back.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(super) enum Undo {
    Load {
        network: String,
        node: String,
    },
    Cable {
        network: String,
        node: String,
        was: Value,
    },
    Memory {
        server: String,
        service: String,
        was: Value,
    },
    Rule {
        network: String,
        id: String,
        node: String,
        port: u16,
    },
    Name {
        network: String,
        name: String,
        address: String,
        from: String,
    },
    Service {
        server: String,
        service: String,
    },
    Fill {
        part: String,
        windows: bool,
    },
}

/// Past this, an answer is slow.
const SLOW_MS: u64 = 1000;
/// A load the firewall dropped: `from`, `service`, `rule` (an id or
/// `default`) and `network`, for the page to open its Firewall.
const BLOCKED: &str = "environment.test.event.blocked";
/// Seconds in a row with nothing answered before a service counts as gone.
const SILENT_SECONDS: u32 = 3;
/// Runs kept per test: a run of a few minutes is a few hundred samples.
const KEPT_RUNS: usize = 20;
/// Where a Fill step puts its file on a Linux guest and on a Windows one.
const FILL_LINUX: &str = "/var/tmp/beatbox-test-fill";
const FILL_WINDOWS: &str = "C:\\beatbox-test-fill";

fn split(service: &str) -> (&str, &str) {
    service.split_once('/').unwrap_or(("", service))
}

fn mb_text(mb: f64) -> String {
    format!("{}", mb.round() as i64)
}

impl Test {
    fn total(&self) -> u64 {
        self.steps
            .iter()
            .map(|step| match step {
                Step::Keep { seconds } => *seconds,
                _ => 0,
            })
            .sum()
    }

    fn view(&self, live: Option<&Run>) -> EnvironmentTestView {
        EnvironmentTestView {
            id: self.id.clone(),
            name: self.name.clone(),
            steps: serde_json::to_value(&self.steps).unwrap_or_default(),
            stop_if: serde_json::to_value(&self.stop_if).unwrap_or_default(),
            watch: self.watch.clone(),
            point_first: self.point_first,
            should: serde_json::to_value(&self.should).unwrap_or_default(),
            last: live
                .or(self.runs.first())
                .or(self.last.as_ref())
                .map(Run::view),
            runs: self.runs.iter().map(Run::brief).collect(),
        }
    }
}

impl Run {
    fn view(&self) -> beatbox_contract::EnvironmentRunView {
        beatbox_contract::EnvironmentRunView {
            state: self.state.clone(),
            at_ms: i64::try_from(self.at_ms).unwrap_or(i64::MAX),
            seconds: self.seconds as i64,
            total: self.total as i64,
            steps: self.steps.clone(),
            samples: serde_json::to_value(&self.samples).unwrap_or_default(),
            events: self.events.clone(),
            found: self.found.clone(),
            fix: self.fix.clone(),
            highest: self.highest.clone(),
            point: self.point.clone(),
            checks: serde_json::to_value(&self.checks).unwrap_or_default(),
            verdict: self.verdict.clone(),
            config: serde_json::to_value(&self.config).unwrap_or_default(),
        }
    }

    fn brief(&self) -> beatbox_contract::EnvironmentRunBriefView {
        beatbox_contract::EnvironmentRunBriefView {
            at_ms: i64::try_from(self.at_ms).unwrap_or(i64::MAX),
            state: self.state.clone(),
            verdict: self.verdict.clone(),
            passed: self.checks.iter().filter(|c| c.pass).count() as i64,
            checks: self.checks.len() as i64,
        }
    }

    fn event(&mut self, tone: &str, why: &Reason) {
        self.events.push(EnvironmentEventView {
            at: self.seconds as i64,
            tone: tone.to_owned(),
            reason: reason_view(why),
        });
    }

    fn first_rose(&self) -> Option<&EnvironmentEventView> {
        self.events.iter().find(|e| e.tone == "rose")
    }
}

/// A service being watched: where it is and what it may hold.
struct Watched {
    key: String,
    name: String,
    server: Sandbox,
    limit: Option<f64>,
    reached: bool,
    /// Stopped answering at some point in the run.
    gone: bool,
    /// Healthy when the test began: only then does "unhealthy" mean it went.
    was_healthy: bool,
}

/// A load going on.
struct Loading {
    network: Sandbox,
    node: String,
    service: String,
    /// The address it opens, so the switch can say whether it dropped it.
    to: String,
    silent: u32,
    /// Its last whole second: `(asked, answered, ms)`.
    last: (u64, u64, u64),
    slow: bool,
}

impl Conductor {
    pub(super) fn test_views(
        &self,
        kept: &Kept,
        running: Option<&(String, Run)>,
    ) -> Vec<EnvironmentTestView> {
        kept.tests
            .iter()
            .map(|test| test.view(running.filter(|(id, _)| *id == test.id).map(|(_, run)| run)))
            .collect()
    }

    /// What a run can be compared on, as `kind|name|what` → value. Names,
    /// not ids, so two runs read the same after a part is remade.
    pub(super) fn config(&self, kept: &Kept) -> BTreeMap<String, Value> {
        let mut config = BTreeMap::new();
        for (what, limit) in [
            ("memory", kept.limits.memory),
            ("cpu", kept.limits.cpu),
            ("storage", kept.limits.storage),
        ] {
            config.insert(format!("limit||{what}"), json!(limit));
        }
        for sandbox in kept.parts.iter().filter_map(|id| self.runtime.get(id).ok()) {
            let name = sandbox.name();
            config.insert(format!("part|{name}|on"), json!(on(&sandbox)));
            if can(&sandbox, "snapshot.create") {
                let resources = sandbox.config().resources;
                config.insert(
                    format!("machine|{name}|memory"),
                    json!(resources.get(ResourceKind::Memory)),
                );
                config.insert(
                    format!("machine|{name}|cpu"),
                    json!(resources.get(ResourceKind::Cpu)),
                );
            }
            if can(&sandbox, "cable.configure") {
                for cable in sandbox
                    .state()
                    .facts
                    .get("cable_traffic")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    let node = cable["node"].as_str().unwrap_or_default();
                    for what in ["latency_ms", "loss_percent"] {
                        config.insert(format!("cable|{node}|{what}"), cable[what].clone());
                    }
                }
            }
            if can(&sandbox, "service.list") && on(&sandbox) {
                // A Map's [] panics on a missing key; a Value's gives null.
                let listed =
                    ask(&sandbox, "service.list", json!({})).map_or(Value::Null, Value::Object);
                for row in listed["services"].as_array().into_iter().flatten() {
                    let service = row["service"].as_str().unwrap_or_default();
                    config.insert(
                        format!("service|{service}|memory"),
                        row["limits"]["memory_mb"].clone(),
                    );
                }
            }
        }
        config
    }

    fn put_run(&self, env: &str, test: &str, run: &Run) {
        self.live(env, |live| {
            live.test_run = Some((test.to_owned(), run.clone()))
        });
        self.publish(env);
    }

    /// The network part holding node `name`, and whether it is a light one.
    fn network_with(&self, kept: &Kept, name: &str) -> Option<(Sandbox, bool)> {
        kept.parts.iter().find_map(|id| {
            let sandbox = self.runtime.get(id).ok()?;
            if !can(&sandbox, "cable.configure") {
                return None;
            }
            let facts = sandbox.state().facts;
            let node = facts
                .get("nodes")?
                .as_array()?
                .iter()
                .find(|n| n["node"] == name)?
                .clone();
            Some((sandbox, !node["light"].is_null()))
        })
    }

    fn server_of(&self, kept: &Kept, service: &str) -> Result<Sandbox, Reason> {
        let (server, name) = split(service);
        kept.parts
            .iter()
            .find(|id| *id == server)
            .and_then(|id| self.runtime.get(id).ok())
            .ok_or_else(|| reason!("environment.test.gone", what = name))
    }

    /// Run `ids` one after another on a thread of their own; all of them
    /// when `ids` is empty.
    pub(super) fn test_run(self: &Arc<Self>, kept: &Kept, ids: &[&str]) -> Result<(), ApiFault> {
        self.busy(kept)?;
        let tests: Vec<Test> = if ids.is_empty() {
            kept.tests.clone()
        } else {
            ids.iter()
                .map(|id| {
                    kept.tests
                        .iter()
                        .find(|t| t.id == *id)
                        .cloned()
                        .ok_or_else(|| ApiFault::new("not-found", format!("No test {id}.")))
                })
                .collect::<Result<_, _>>()?
        };
        if tests.is_empty() {
            return Err(refused("No tests", reason!("environment.test.no_tests")));
        }
        if !kept
            .parts
            .iter()
            .filter_map(|p| self.runtime.get(p).ok())
            .any(|s| on(&s))
        {
            return Err(refused(
                "Nothing is on",
                reason!("environment.test.nothing_on"),
            ));
        }
        self.live(&kept.id, |live| {
            live.busy = "testing";
            live.test_stop = false;
        });
        let conductor = Arc::clone(self);
        let env = kept.id.clone();
        thread::Builder::new()
            .name("beatboxd-environment-test".into())
            .spawn(move || {
                for (i, test) in tests.iter().enumerate() {
                    if !conductor.run_test(&env, test, i + 1 < tests.len()) {
                        break;
                    }
                }
            })
            .expect("a thread can be started");
        Ok(())
    }

    fn stop_asked_test(&self, env: &str) -> bool {
        self.live(env, |live| live.test_stop)
    }

    /// Whether the next test of the batch may go on: `more` and not stopped.
    fn run_test(self: &Arc<Self>, env: &str, test: &Test, more: bool) -> bool {
        self.put_back(env);
        let config = self
            .find(env)
            .map(|kept| self.config(&kept))
            .unwrap_or_default();
        let mut run = Run {
            state: "running".into(),
            at_ms: now_ms(),
            total: test.total(),
            fix: Value::Null,
            highest: Value::Null,
            config,
            ..Run::default()
        };
        let wait = |why: Reason| EnvironmentStepView {
            reason: reason_view(&why),
            state: "wait".into(),
            why: None,
        };
        if test.point_first {
            run.steps.push(wait(reason!("environment.test.step.point")));
        }
        for step in &test.steps {
            run.steps.push(wait(match step {
                Step::Load { .. } => reason!("environment.test.step.load"),
                Step::Cable { .. } => reason!("environment.test.step.cable"),
                Step::Off { .. } => reason!("environment.test.step.off"),
                Step::Memory { .. } => reason!("environment.test.step.memory"),
                Step::Keep { .. } => reason!("environment.test.step.keep"),
                Step::Cut { .. } => reason!("environment.test.step.cut"),
                Step::Block { .. } => reason!("environment.test.step.block"),
                Step::Name { .. } => reason!("environment.test.step.name"),
                Step::Stop { .. } => reason!("environment.test.step.stop"),
                Step::Fill { .. } => reason!("environment.test.step.fill"),
            }));
        }
        self.put_run(env, &test.id, &run);

        let mut at = 0;
        if test.point_first {
            run.steps[0].state = "doing".into();
            self.put_run(env, &test.id, &run);
            match self.point_first(env, test) {
                Ok(point) => {
                    run.point = Some(point);
                    run.steps[0].state = "done".into();
                }
                Err(why) => {
                    run.steps[0].state = "no".into();
                    run.steps[0].why = Some(reason_view(&why));
                    run.event("rose", &why);
                    return self.end_test(env, test, run, Vec::new(), "failed", more);
                }
            }
            at = 1;
        }

        let Ok(kept) = self.find(env) else {
            return self.end_test(env, test, run, Vec::new(), "failed", more);
        };
        let limit = kept.limits.memory.or_else(|| {
            beatbox_isolation::host_os::memory_mb()
                .1
                .map(|mb| mb as f64)
        });
        let mut watched: Vec<Watched> = Vec::new();
        let mut loads: Vec<Loading> = Vec::new();
        let began = Instant::now();
        let ramp = test.total().max(1) as f64;
        let mut ending: Option<&str> = None;

        // Every service the test touches is watched, as well as those asked for.
        let mut keys: Vec<String> = test.watch.clone();
        for step in &test.steps {
            if let Step::Load { service, .. }
            | Step::Memory { service, .. }
            | Step::Stop { service } = step
            {
                keys.push(service.clone());
            }
        }
        for should in &test.should {
            keys.push(should.service().to_owned());
        }
        for stop in &test.stop_if {
            if let StopIf::Answers { service } = stop {
                keys.push(service.clone());
            }
        }
        keys.sort();
        keys.dedup();
        // A Server gone since the test was saved ends it: left out, "keeps
        // answering" would pass on a service nobody measured.
        for key in keys {
            let server = match self.server_of(&kept, &key) {
                Ok(server) => server,
                Err(why) => {
                    run.event("rose", &why);
                    return self.end_test(env, test, run, Vec::new(), "failed", more);
                }
            };
            let (_, name) = split(&key);
            let row = service_row(&server, name);
            watched.push(Watched {
                name: name.to_owned(),
                limit: row["limits"]["memory_mb"].as_f64(),
                was_healthy: row["health"] == "healthy",
                reached: false,
                gone: false,
                key,
                server,
            });
        }

        for (i, step) in test.steps.iter().enumerate() {
            let i = i + at;
            if self.stop_asked_test(env) {
                ending = Some("stopped");
                break;
            }
            run.steps[i].state = "doing".into();
            run.seconds = began.elapsed().as_secs();
            self.put_run(env, &test.id, &run);
            let done = match step {
                Step::Keep { seconds } => {
                    let until = began.elapsed().as_secs() + seconds;
                    let mut why = None;
                    while began.elapsed().as_secs() < until {
                        let next = began + Duration::from_secs(run.samples.len() as u64 + 1);
                        thread::sleep(next.saturating_duration_since(Instant::now()));
                        run.seconds = began.elapsed().as_secs();
                        if let Some(end) =
                            self.second(&kept, test, &mut run, &mut watched, &mut loads, limit)
                        {
                            why = Some(end);
                            break;
                        }
                        self.put_run(env, &test.id, &run);
                    }
                    match why {
                        Some(end) => {
                            ending = Some(end);
                            Ok(())
                        }
                        None => Ok(()),
                    }
                }
                _ => self.apply(env, &kept, step, ramp, &mut loads, &mut watched),
            };
            match done {
                Ok(()) if ending.is_some() => {
                    run.steps[i].state = "no".into();
                    break;
                }
                Ok(()) => run.steps[i].state = "done".into(),
                Err(why) => {
                    run.steps[i].state = "no".into();
                    run.steps[i].why = Some(reason_view(&why));
                    run.event("rose", &why);
                    ending = Some("failed");
                    break;
                }
            }
        }
        let names: Vec<String> = loads.iter().map(|l| l.service.clone()).collect();
        let state = match ending {
            Some("stopped") => {
                run.event("plain", &reason!("environment.test.event.stopped_by_you"));
                "stopped"
            }
            Some("failed") => "failed",
            Some(_) => {
                run.event("plain", &reason!("environment.test.event.stopped_early"));
                "found"
            }
            None if run.first_rose().is_some() => "found",
            None => "held",
        };
        let highest = json!({
            "memory": run.samples.iter().filter_map(|s| s.memory).fold(None, |m: Option<f64>, v| Some(m.map_or(v, |m| m.max(v)))),
            "limit": limit,
            "services": watched.iter().map(|w| json!({
                "service": w.key,
                "mb": run.samples.iter().filter_map(|s| s.services.get(&w.key)).fold(0.0_f64, |m, v| m.max(*v)),
                "limit": w.limit,
            })).collect::<Vec<_>>(),
        });
        run.highest = highest;
        // A blocked load never reached the service: nothing was measured, so
        // no verdict, but the firewall is still the finding.
        let blocked = run.events.iter().any(|e| e.reason.code == BLOCKED);
        let state = if blocked { "failed" } else { state };
        if state == "failed" && !blocked {
            run.found = run.first_rose().map(|e| e.reason.clone());
        } else {
            let limits: Vec<_> = watched
                .iter()
                .map(|w| (w.key.as_str(), w.name.as_str(), w.limit))
                .collect();
            // A test that cuts a service off itself has not found its limit.
            let cut_off = test.steps.iter().any(|step| {
                matches!(
                    step,
                    Step::Stop { .. } | Step::Cut { .. } | Step::Block { .. } | Step::Off { .. }
                )
            });
            let (found, fix) = found(&run, &names, &limits, state, cut_off);
            run.found = found.as_ref().map(reason_view);
            run.fix = fix;
        }
        run.checks = checks(test, &run);
        if matches!(state, "held" | "found") && !run.checks.is_empty() {
            let pass = run.checks.iter().all(|c| c.pass);
            run.verdict = Some(if pass { "pass" } else { "fail" }.into());
        }
        self.end_test(env, test, run, loads, state, more)
    }

    /// Save a point named for the test and wait for it.
    fn point_first(self: &Arc<Self>, env: &str, test: &Test) -> Result<String, Reason> {
        let kept = self
            .find(env)
            .map_err(|_| reason!("environment.step.gone"))?;
        self.live(env, |live| live.busy = "");
        // Named after the test: the result says it was saved before it ran.
        let name = test.name.clone();
        let saved = self.point_save(&kept, &name, &[]);
        if let Err(fault) = saved {
            self.live(env, |live| live.busy = "testing");
            return Err(fault
                .reason
                .unwrap_or_else(|| reason!("environment.step.refused", detail = "point")));
        }
        while !self.live(env, |live| live.busy.is_empty()) {
            thread::sleep(Duration::from_millis(200));
        }
        let mut kept = self
            .find(env)
            .map_err(|_| reason!("environment.step.gone"))?;
        let new = kept
            .points
            .first()
            .filter(|p| p.name == name)
            .map(|p| p.id.clone());
        // Each point holds every machine's memory, gigabytes each: one per
        // test, or a test run every day fills the disk and freezes them.
        // Only this test's own earlier points go, by the runs that made them.
        if new.is_some() {
            for old in test.runs.iter().filter_map(|run| run.point.as_ref()) {
                if Some(old) != new.as_ref() && kept.points.iter().any(|p| p.id == *old) {
                    kept = self.point_remove(&kept, old).unwrap_or(kept);
                }
            }
        }
        self.live(env, |live| live.busy = "testing");
        new.ok_or_else(|| reason!("environment.test.no_point"))
    }

    /// Carry out one step that is not a wait, writing down first how to put
    /// it back.
    fn apply(
        &self,
        env: &str,
        kept: &Kept,
        step: &Step,
        ramp: f64,
        loads: &mut Vec<Loading>,
        watched: &mut [Watched],
    ) -> Result<(), Reason> {
        match step {
            Step::Load {
                from,
                service,
                up_to,
            } => {
                let (network, light) = self
                    .network_with(kept, from)
                    .ok_or_else(|| reason!("environment.test.gone", what = from))?;
                if !light {
                    return Err(reason!("environment.test.not_light", node = from));
                }
                let server = self.server_of(kept, service)?;
                let (_, name) = split(service);
                let web = page_of(&service_row(&server, name), name)?;
                self.remember(
                    env,
                    Undo::Load {
                        network: network.id().to_owned(),
                        node: from.clone(),
                    },
                )?;
                ask(
                    &network,
                    "light.load",
                    json!({"node": from, "address": web["address"], "port": web["port"], "up_to": up_to, "ramp_s": ramp}),
                )?;
                loads.push(Loading {
                    network,
                    node: from.clone(),
                    service: name.to_owned(),
                    to: web["address"].as_str().unwrap_or_default().to_owned(),
                    silent: 0,
                    last: (0, 0, 0),
                    slow: false,
                });
            }
            Step::Cable {
                node,
                latency_ms,
                loss_percent,
            } => {
                let (network, _) = self
                    .network_with(kept, node)
                    .ok_or_else(|| reason!("environment.test.gone", what = node))?;
                let was = cable_now(&network, node);
                let number = |key: &str| was[key].as_f64().unwrap_or(0.0);
                self.remember(
                    env,
                    Undo::Cable {
                        network: network.id().to_owned(),
                        node: node.clone(),
                        was: was.clone(),
                    },
                )?;
                ask(
                    &network,
                    "cable.configure",
                    json!({
                        "cable": node,
                        "latency_ms": number("latency_ms") + latency_ms,
                        "jitter_ms": number("jitter_ms"),
                        "loss_percent": (number("loss_percent") + loss_percent).min(100.0),
                        "bandwidth_kbps": number("bandwidth_kbps"),
                    }),
                )?;
            }
            Step::Off { part } => {
                let sandbox = self
                    .runtime
                    .get(part)
                    .map_err(|_| reason!("environment.test.gone", what = part))?;
                if on(&sandbox) {
                    // What it drives goes with it: the cascade hears it stop.
                    sandbox
                        .apply(Transition::Stop)
                        .map_err(|e| reason!("environment.step.refused", detail = e.to_string()))?;
                }
            }
            Step::Memory { service, mb } => {
                let server = self.server_of(kept, service)?;
                let (_, name) = split(service);
                let was = service_row(&server, name)["limits"].clone();
                self.remember(
                    env,
                    Undo::Memory {
                        server: server.id().to_owned(),
                        service: name.to_owned(),
                        was: was.clone(),
                    },
                )?;
                let mut limits = was.as_object().cloned().unwrap_or_default();
                limits.insert("memory_mb".into(), json!(mb));
                set_limits(&server, name, Value::Object(limits))?;
                if let Some(w) = watched.iter_mut().find(|w| w.key == *service) {
                    w.limit = Some(*mb as f64);
                }
            }
            Step::Cut { node } => {
                let (network, _) = self
                    .network_with(kept, node)
                    .ok_or_else(|| reason!("environment.test.gone", what = node))?;
                let was = cable_now(&network, node);
                let number = |key: &str| was[key].as_f64().unwrap_or(0.0);
                self.remember(
                    env,
                    Undo::Cable {
                        network: network.id().to_owned(),
                        node: node.clone(),
                        was: was.clone(),
                    },
                )?;
                ask(
                    &network,
                    "cable.configure",
                    json!({
                        "cable": node,
                        "latency_ms": number("latency_ms"),
                        "jitter_ms": number("jitter_ms"),
                        "loss_percent": 100.0,
                        "bandwidth_kbps": number("bandwidth_kbps"),
                    }),
                )?;
            }
            Step::Block { node, port } => {
                let (network, _) = self
                    .network_with(kept, node)
                    .ok_or_else(|| reason!("environment.test.gone", what = node))?;
                let added = ask(
                    &network,
                    "firewall.add",
                    json!({"action": "deny", "protocol": "tcp", "destination": node, "port": port}),
                )?;
                let id = added["id"].as_str().unwrap_or_default().to_owned();
                // The id only exists once the rule does, so it is written
                // down right after, not before.
                self.remember(
                    env,
                    Undo::Rule {
                        network: network.id().to_owned(),
                        id: id.clone(),
                        node: node.clone(),
                        port: *port,
                    },
                )?;
                // Rules match first to last: on top, no allowing rule lets it by.
                ask(&network, "firewall.move", json!({"id": id, "index": 0}))?;
            }
            Step::Name { name } => {
                let (network, address, from) = kept
                    .parts
                    .iter()
                    .filter_map(|id| self.runtime.get(id).ok())
                    .filter(|sandbox| can(sandbox, "dns.remove"))
                    .find_map(|sandbox| {
                        let facts = sandbox.state().facts;
                        let address = facts.get("dns")?.get(name)?.as_str()?.to_owned();
                        let from = facts
                            .get("dns_from")
                            .and_then(|f| f.get(name))
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned();
                        Some((sandbox, address, from))
                    })
                    .ok_or_else(|| reason!("environment.test.gone", what = name))?;
                self.remember(
                    env,
                    Undo::Name {
                        network: network.id().to_owned(),
                        name: name.clone(),
                        address,
                        from,
                    },
                )?;
                ask(&network, "dns.remove", json!({"name": name}))?;
            }
            Step::Stop { service } => {
                let server = self.server_of(kept, service)?;
                let (_, name) = split(service);
                if service_row(&server, name)["state"] == "running" {
                    self.remember(
                        env,
                        Undo::Service {
                            server: server.id().to_owned(),
                            service: name.to_owned(),
                        },
                    )?;
                    ask(&server, "service.stop", json!({"service": name}))?;
                }
            }
            Step::Fill { part, mb } => {
                let machine = self
                    .runtime
                    .get(part)
                    .ok()
                    .filter(|m| on(m) && can(m, "process.shell"))
                    .ok_or_else(|| reason!("environment.test.gone", what = part))?;
                // The shell it answers in says what the guest is.
                let windows = ask(
                    &machine,
                    "process.shell",
                    json!({"line": "echo", "timeout": 10}),
                )?["shell"]
                    == "powershell";
                self.remember(
                    env,
                    Undo::Fill {
                        part: part.clone(),
                        windows,
                    },
                )?;
                let line = if windows {
                    format!(
                        "Remove-Item -Force -ErrorAction SilentlyContinue {FILL_WINDOWS}; fsutil file createnew {FILL_WINDOWS} {}",
                        mb * 1_048_576
                    )
                } else {
                    format!(
                        "rm -f {FILL_LINUX}; fallocate -l {mb}M {FILL_LINUX} || dd if=/dev/zero of={FILL_LINUX} bs=1M count={mb} status=none"
                    )
                };
                let done = ask(
                    &machine,
                    "process.shell",
                    json!({"line": line, "timeout": 300}),
                )?;
                if done["exit_code"].as_i64().unwrap_or(0) != 0 {
                    return Err(reason!(
                        "environment.test.fill_failed",
                        part = machine.name()
                    ));
                }
            }
            Step::Keep { .. } => {}
        }
        Ok(())
    }

    fn remember(&self, env: &str, undo: Undo) -> Result<(), Reason> {
        self.change(env, |kept| {
            kept.put_back.push(undo);
            Ok(())
        })
        .map(|_| ())
        .map_err(|_| reason!("environment.step.gone"))
    }

    /// One second watched: the load, the memory, the services. `Some` when
    /// the test should stop here, saying why.
    fn second(
        &self,
        kept: &Kept,
        test: &Test,
        run: &mut Run,
        watched: &mut [Watched],
        loads: &mut [Loading],
        limit: Option<f64>,
    ) -> Option<&'static str> {
        let mut sample = Sample {
            t: run.seconds,
            ..Sample::default()
        };
        let mut ms_total = 0;
        let mut silent = Vec::new();
        let mut blocked = false;
        // A Block step's own rule cutting the load off is what the test
        // asked for, not a firewall in the way.
        let ours: Vec<String> = self
            .find(&kept.id)
            .map(|kept| {
                kept.put_back
                    .iter()
                    .filter_map(|undo| match undo {
                        Undo::Rule { id, .. } => Some(id.clone()),
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        for load in loads.iter_mut() {
            let seen = ask(
                &load.network,
                "light.load_seen",
                json!({"node": load.node, "to": load.to}),
            )
            .map_or(Value::Null, Value::Object);
            let seconds = seen["seconds"].as_array().cloned().unwrap_or_default();
            let (asked, answered, ms) = per_second(&seconds, load.last);
            load.last = (asked, answered, ms);
            sample.asked += asked;
            sample.answered += answered;
            ms_total += ms;
            load.silent = if seconds.is_empty() {
                load.silent
            } else if asked > 0 && answered == 0 {
                load.silent + 1
            } else {
                0
            };
            // Nothing reached the service, so it did not stop answering: the
            // firewall is the finding, and there is nothing left to measure.
            if load.silent >= SILENT_SECONDS
                && let Some(rule) = seen["blocked"].as_str()
                && !ours.iter().any(|id| id == rule)
            {
                blocked = true;
                run.event(
                    "rose",
                    &reason!(
                        "environment.test.event.blocked",
                        from = load.node,
                        service = load.service,
                        rule = rule,
                        network = load.network.id()
                    ),
                );
            } else if load.silent >= SILENT_SECONDS {
                silent.push(load.service.clone());
            }
            if !load.slow && answered > 0 && ms / answered > SLOW_MS {
                load.slow = true;
                run.event(
                    "amber",
                    &reason!("environment.test.event.slow", service = load.service),
                );
            }
        }
        sample.ms = ms_total.checked_div(sample.answered).unwrap_or(0);
        let machines: Vec<Sandbox> = kept
            .parts
            .iter()
            .filter_map(|id| self.runtime.get(id).ok())
            .filter(|s| on(s) && can(s, "snapshot.create"))
            .collect();
        let mut memory = 0.0;
        let mut any = false;
        for machine in &machines {
            if let Ok(state) = machine.refresh()
                && let Some(mb) = state.facts.get("memory_now_mb").and_then(Value::as_f64)
            {
                memory += mb;
                any = true;
            }
        }
        sample.memory = any.then_some(memory);
        for w in watched.iter_mut() {
            let usage = ask(&w.server, "service.usage", json!({"service": w.name}))
                .ok()
                .map(Value::Object);
            if let Some(bytes) = usage
                .filter(|u| u["kept"] == true)
                .and_then(|u| u["memory"].as_f64())
            {
                let mb = bytes / 1_048_576.0;
                sample.services.insert(w.key.clone(), mb);
                if let Some(limit) = w.limit.filter(|l| !w.reached && mb >= l * 0.98) {
                    w.reached = true;
                    run.event(
                        "rose",
                        &reason!(
                            "environment.test.event.reached",
                            service = w.name,
                            mb = mb_text(limit)
                        ),
                    );
                }
            }
        }
        run.samples.push(sample);
        for w in watched.iter_mut().filter(|w| !w.gone) {
            let row = service_row(&w.server, &w.name);
            w.gone = silent.contains(&w.name)
                || row["state"] != "running"
                || (w.was_healthy && row["health"] == "unhealthy");
            if w.gone {
                run.event(
                    "rose",
                    &reason!("environment.test.event.no_answer", service = w.name),
                );
            }
        }
        let mut end = blocked.then_some("early");
        for stop in &test.stop_if {
            match stop {
                StopIf::Answers { service } => {
                    if watched.iter().any(|w| w.key == *service && w.gone) {
                        end = Some("early");
                    }
                }
                StopIf::Memory { percent } => {
                    let (Some(now), Some(limit)) =
                        (run.samples.last().and_then(|s| s.memory), limit)
                    else {
                        continue;
                    };
                    if now >= limit * percent / 100.0 {
                        run.event(
                            "rose",
                            &reason!(
                                "environment.test.event.memory_over",
                                percent = mb_text(*percent)
                            ),
                        );
                        end = Some("early");
                    }
                }
            }
        }
        if end.is_none() && self.stop_asked_test(&kept.id) {
            end = Some("stopped");
        }
        end
    }

    /// Put back whatever a test changed and is still written down: what
    /// cannot be put back now is kept for the next time.
    pub(super) fn put_back(&self, env: &str) -> Vec<Reason> {
        let Ok(kept) = self.find(env) else {
            return Vec::new();
        };
        let mut said = Vec::new();
        let mut left = Vec::new();
        for undo in kept.put_back.iter().rev() {
            let sandbox = |id: &str| self.runtime.get(id).ok().filter(on);
            let done = match undo {
                Undo::Load { network, node } => sandbox(network)
                    .map(|n| {
                        ask(&n, "light.load", json!({"node": node, "address": "", "port": 0, "up_to": 0}))
                            .map(|_| reason!("environment.test.event.load_stopped", from = node))
                    })
                    // A network that is off has no load running.
                    .unwrap_or_else(|| Ok(reason!("environment.test.event.load_stopped", from = node))),
                Undo::Cable { network, node, was } => sandbox(network)
                    .ok_or_else(|| reason!("environment.test.gone", what = node))
                    .and_then(|n| {
                        let number = |key: &str| was[key].as_f64().unwrap_or(0.0);
                        ask(
                            &n,
                            "cable.configure",
                            json!({"cable": node, "latency_ms": number("latency_ms"), "jitter_ms": number("jitter_ms"), "loss_percent": number("loss_percent"), "bandwidth_kbps": number("bandwidth_kbps")}),
                        )
                    })
                    .map(|_| reason!("environment.test.event.cable_back", node = node)),
                Undo::Memory { server, service, was } => self
                    .runtime
                    .get(server)
                    .map_err(|_| reason!("environment.test.gone", what = service))
                    .and_then(|s| set_limits(&s, service, was.clone()))
                    .map(|()| reason!("environment.test.event.memory_back", service = service)),
                Undo::Rule { network, id, node, port } => sandbox(network)
                    .map(|n| ask(&n, "firewall.remove", json!({"id": id})).map(|_| ()))
                    // A network that is off is put back by its own restart.
                    .unwrap_or(Ok(()))
                    .map(|()| reason!("environment.test.event.block_back", node = node, port = port.to_string())),
                Undo::Name { network, name, address, from } => sandbox(network)
                    .ok_or_else(|| reason!("environment.test.gone", what = name))
                    .and_then(|n| ask(&n, "dns.add", json!({"name": name, "address": address, "from": from})))
                    .map(|_| reason!("environment.test.event.name_back", name = name)),
                Undo::Service { server, service } => self
                    .runtime
                    .get(server)
                    .map_err(|_| reason!("environment.test.gone", what = service))
                    .and_then(|s| ask(&s, "service.start", json!({"service": service})))
                    .map(|_| reason!("environment.test.event.service_back", service = service)),
                Undo::Fill { part, windows } => sandbox(part)
                    .ok_or_else(|| reason!("environment.test.gone", what = part))
                    .and_then(|m| {
                        let line = if *windows {
                            format!("Remove-Item -Force -ErrorAction SilentlyContinue {FILL_WINDOWS}")
                        } else {
                            format!("rm -f {FILL_LINUX}")
                        };
                        ask(&m, "process.shell", json!({"line": line, "timeout": 60}))
                    })
                    .map(|_| reason!("environment.test.event.disk_back", part = self.runtime.get(part).map(|m| m.name()).unwrap_or_default())),
            };
            match done {
                Ok(why) => said.push(why),
                Err(_) => left.insert(0, undo.clone()),
            }
        }
        let _ = self.change(env, |kept| {
            kept.put_back = left;
            Ok(())
        });
        said
    }

    fn end_test(
        self: &Arc<Self>,
        env: &str,
        test: &Test,
        mut run: Run,
        loads: Vec<Loading>,
        state: &str,
        more: bool,
    ) -> bool {
        drop(loads);
        for why in self.put_back(env) {
            run.event("plain", &why);
        }
        state.clone_into(&mut run.state);
        let kept = self.change(env, |kept| {
            if let Some(t) = kept.tests.iter_mut().find(|t| t.id == test.id) {
                if let Some(old) = t.last.take() {
                    t.runs.insert(0, old);
                }
                t.runs.insert(0, run.clone());
                t.runs.truncate(KEPT_RUNS);
            }
            Ok(())
        });
        let line = match (kept.is_ok(), state) {
            (true, "held") => reason!("environment.line.test_held", name = test.name),
            (true, "found") => reason!("environment.line.test_found", name = test.name),
            _ => reason!("environment.line.test_ended", name = test.name),
        };
        self.line(env, line);
        let go_on = more && !self.stop_asked_test(env);
        self.live(env, |live| {
            live.test_run = None;
            if !go_on {
                live.busy = "";
                live.test_stop = false;
            }
        });
        self.publish(env);
        go_on
    }
}

impl Should {
    fn service(&self) -> &str {
        match self {
            Should::Rate { service, .. }
            | Should::Fast { service, .. }
            | Should::Memory { service, .. }
            | Should::Up { service } => service,
        }
    }
}

/// Each `Should` of `test` against what `run` saw.
fn checks(test: &Test, run: &Run) -> Vec<Check> {
    let most = |values: &mut dyn Iterator<Item = f64>| values.reduce(f64::max);
    test.should
        .iter()
        .map(|should| {
            let (pass, got) = match should {
                Should::Rate { rate, .. } => {
                    let got = most(
                        &mut run
                            .samples
                            .iter()
                            .filter(|s| s.asked > 0)
                            .map(|s| s.answered as f64),
                    );
                    (got.is_some_and(|g| g >= *rate), got)
                }
                Should::Fast { ms, .. } => {
                    let got = most(
                        &mut run
                            .samples
                            .iter()
                            .filter(|s| s.answered > 0)
                            .map(|s| s.ms as f64),
                    );
                    (got.is_some_and(|g| g < *ms), got)
                }
                Should::Memory { service, mb } => {
                    let got = most(
                        &mut run
                            .samples
                            .iter()
                            .filter_map(|s| s.services.get(service).copied()),
                    );
                    (got.is_some_and(|g| g < *mb), got)
                }
                Should::Up { service } => {
                    let (_, name) = split(service);
                    let went = run.events.iter().any(|e| {
                        e.reason.code == "environment.test.event.no_answer"
                            && e.reason.values["service"] == name
                    });
                    (!went, None)
                }
            };
            Check {
                should: should.clone(),
                pass,
                got,
            }
        })
        .collect()
}

/// `node`'s cable as the network has it now, not as it last said.
fn cable_now(network: &Sandbox, node: &str) -> Value {
    let facts = network
        .refresh()
        .map_or_else(|_| network.state().facts, |state| state.facts);
    facts
        .get("cable_traffic")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|c| c["node"] == node)
        .cloned()
        .unwrap_or_else(|| json!({}))
}

/// A load's `(asked, answered, ms)` for one second, from the seconds its
/// node closed since the last read. The node closes them on its own clock,
/// so a read can find none and the next two: none repeats `last`, two are
/// averaged, or the chart dips to 0 and then doubles.
fn per_second(seconds: &[Value], last: (u64, u64, u64)) -> (u64, u64, u64) {
    let n = seconds.len() as u64;
    let per = |key: &str| {
        seconds
            .iter()
            .map(|s| s[key].as_u64().unwrap_or(0))
            .sum::<u64>()
            .checked_div(n)
    };
    match (per("asked"), per("answered"), per("ms")) {
        (Some(asked), Some(answered), Some(ms)) => (asked, answered, ms),
        _ => last,
    }
}

/// Where a PC opens `row`'s service: its TCP endpoint, HTTP first. A
/// stopped service lists no endpoints; a running one with no TCP one (DNS)
/// answers, but has nothing to open.
fn page_of(row: &Value, name: &str) -> Result<Value, Reason> {
    let endpoints = row["endpoints"].as_array().cloned().unwrap_or_default();
    if endpoints.is_empty() {
        return Err(reason!("environment.test.not_running", service = name));
    }
    endpoints
        .into_iter()
        .filter(|e| e["transport"] == "tcp")
        .max_by_key(|e| e["protocol"] == "http")
        .ok_or_else(|| reason!("environment.test.not_web", service = name))
}

/// `service`'s row in its Server's list, or null.
fn service_row(server: &Sandbox, service: &str) -> Value {
    ask(server, "service.list", json!({}))
        .ok()
        .and_then(|listed| {
            listed["services"]
                .as_array()?
                .iter()
                .find(|s| s["service"] == service)
                .cloned()
        })
        .unwrap_or_default()
}

/// A service's limits, taking hold now: limits are read at start, so a
/// running service starts again.
fn set_limits(server: &Sandbox, service: &str, limits: Value) -> Result<(), Reason> {
    let limits = if limits.is_object() {
        limits
    } else {
        json!({})
    };
    let full = json!({
        "memory_mb": limits.get("memory_mb").cloned().unwrap_or(Value::Null),
        "cpu": limits.get("cpu").cloned().unwrap_or(Value::Null),
        "tasks": limits.get("tasks").cloned().unwrap_or(Value::Null),
    });
    ask(
        server,
        "service.configure",
        json!({"service": service, "limits": full}),
    )?;
    if service_row(server, service)["state"] == "running" {
        ask(server, "service.restart", json!({"service": service}))?;
    }
    Ok(())
}

/// What the run found, in one sentence, and what would fix it. `limits` are
/// the watched services' `(key, name, memory limit)`; `cut_off`, that a step
/// stopped, cut, blocked or switched off something, so a service going quiet
/// is not the load's doing.
fn found(
    run: &Run,
    loads: &[String],
    limits: &[(&str, &str, Option<f64>)],
    state: &str,
    cut_off: bool,
) -> (Option<Reason>, Value) {
    // The most a second asked that was still all answered, before the first
    // thing went wrong.
    let until = run.first_rose().map_or(u64::MAX, |e| e.at as u64);
    let held = run
        .samples
        .iter()
        .filter(|s| s.t < until && s.asked > 0 && s.answered * 100 >= s.asked * 95)
        .map(|s| s.asked)
        .max();
    let load = loads.first();
    let Some(first) = run.first_rose() else {
        if state != "held" {
            return (None, Value::Null);
        }
        return match (load, held) {
            (Some(load), Some(rate)) => (
                Some(reason!(
                    "environment.test.found.held_load",
                    service = load,
                    rate = rate
                )),
                Value::Null,
            ),
            _ => (Some(reason!("environment.test.found.held")), Value::Null),
        };
    };
    let value = |key: &str| {
        first.reason.values[key]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    };
    match first.reason.code.as_str() {
        "environment.test.event.reached" => {
            let service = value("service");
            let fix = limits
                .iter()
                .find(|(_, name, _)| *name == service)
                .and_then(|(key, _, limit)| {
                    Some(json!({"service": key, "mb": (limit.as_ref()? * 2.0).round()}))
                })
                .unwrap_or(Value::Null);
            let why = match (load, held) {
                (Some(load), Some(rate)) => reason!(
                    "environment.test.found.limit",
                    service = load,
                    rate = rate,
                    short = service
                ),
                _ => reason!(
                    "environment.test.found.reached",
                    service = service,
                    mb = value("mb")
                ),
            };
            (Some(why), fix)
        }
        "environment.test.event.no_answer" => {
            let why = match (load, held) {
                (Some(load), Some(rate)) if !cut_off => {
                    reason!(
                        "environment.test.found.answers_load",
                        service = load,
                        rate = rate
                    )
                }
                _ => reason!("environment.test.found.answers", service = value("service")),
            };
            (Some(why), Value::Null)
        }
        BLOCKED => (
            Some(reason!(
                "environment.test.found.blocked",
                from = value("from"),
                service = value("service")
            )),
            json!({"firewall": value("network")}),
        ),
        "environment.test.event.memory_over" => (
            Some(reason!(
                "environment.test.found.memory",
                percent = value("percent")
            )),
            json!({"limits": true}),
        ),
        _ => (None, Value::Null),
    }
}

/// A test as the page sends it, checked against the Environment.
fn read_test(kept: &Kept, value: &Value) -> Result<Test, ApiFault> {
    let bad = |why: &str| ApiFault::new("bad-payload", why.to_owned());
    let mut test: Test = serde_json::from_value(value.clone())
        .map_err(|error| bad(&format!("Not a test: {error}")))?;
    test.name = test.name.trim().to_owned();
    if test.name.is_empty() {
        return Err(bad("A test needs a name."));
    }
    if test.steps.is_empty() {
        return Err(refused("No steps", reason!("environment.test.no_steps")));
    }
    let here = |id: &str| kept.parts.iter().any(|p| p == id);
    let services = test.steps.iter().filter_map(|s| match s {
        Step::Load { service, .. } | Step::Memory { service, .. } | Step::Stop { service } => {
            Some(service.as_str())
        }
        _ => None,
    });
    let should = test.should.iter().map(Should::service);
    for service in services
        .chain(should)
        .chain(test.watch.iter().map(String::as_str))
    {
        if !here(split(service).0) {
            return Err(refused(
                "Not here",
                reason!("environment.test.gone", what = split(service).1),
            ));
        }
    }
    for step in &test.steps {
        if let Step::Off { part } | Step::Fill { part, .. } = step
            && !here(part)
        {
            return Err(refused(
                "Not here",
                reason!("environment.test.gone", what = part),
            ));
        }
    }
    test.last = None;
    test.runs.clear();
    Ok(test)
}

impl Api {
    pub(crate) fn environment_test_save(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let id = payload["id"].as_str().unwrap_or_default();
        let kept = conductor.find(id)?;
        let mut test = read_test(&kept, &payload["test"])?;
        let kept = conductor.change(id, |kept| {
            match kept
                .tests
                .iter_mut()
                .find(|t| !test.id.is_empty() && t.id == test.id)
            {
                Some(was) => {
                    test.runs = std::mem::take(&mut was.runs);
                    test.last = was.last.take();
                    *was = test.clone();
                }
                None => {
                    test.id = new_id("test");
                    kept.tests.push(test.clone());
                }
            }
            Ok(())
        })?;
        conductor.publish(id);
        Ok(super::wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_test_remove(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let id = payload["id"].as_str().unwrap_or_default();
        let test = payload["test"].as_str().unwrap_or_default();
        let running = conductor.live(id, |live| {
            live.test_run.as_ref().is_some_and(|(t, _)| t == test)
        });
        if running {
            return Err(refused("Running", reason!("environment.busy", name = test)));
        }
        let kept = conductor.change(id, |kept| {
            kept.tests.retain(|t| t.id != test);
            Ok(())
        })?;
        conductor.publish(id);
        Ok(super::wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_test_run(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        conductor.test_run(&kept, &[payload["test"].as_str().unwrap_or_default()])?;
        Ok(super::wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_test_run_all(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        conductor.test_run(&kept, &[])?;
        Ok(super::wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_test_runs(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let kept = self
            .environments
            .find(payload["id"].as_str().unwrap_or_default())?;
        let id = payload["test"].as_str().unwrap_or_default();
        let test = kept
            .tests
            .iter()
            .find(|t| t.id == id)
            .ok_or_else(|| ApiFault::new("not-found", format!("No test {id}.")))?;
        let runs: Vec<_> = test.runs.iter().chain(&test.last).map(Run::view).collect();
        Ok(super::wire(&runs))
    }

    pub(crate) fn environment_test_config(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        Ok(super::wire(&beatbox_contract::EnvironmentConfigView {
            values: serde_json::to_value(conductor.config(&kept)).unwrap_or_default(),
        }))
    }

    pub(crate) fn environment_test_stop(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        conductor.live(&kept.id, |live| {
            if live.test_run.is_some() {
                live.test_stop = true;
            }
        });
        Ok(super::wire(&conductor.view(&kept)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn second(t: u64, asked: u64, answered: u64) -> Sample {
        Sample {
            t,
            asked,
            answered,
            ..Sample::default()
        }
    }

    #[test]
    fn a_load_opens_the_web_endpoint_and_says_why_when_there_is_none() {
        let code = |row: Value| page_of(&row, "x").map_err(|why| why.code);
        // A real srv's DNS: running, UDP only, named like the network.
        let dns = json!({"endpoints": [{"transport": "udp", "protocol": "dns", "port": 53}]});
        assert_eq!(code(dns), Err("environment.test.not_web".into()));
        assert_eq!(
            code(json!({"endpoints": []})),
            Err("environment.test.not_running".into())
        );
        assert_eq!(
            code(Value::Null),
            Err("environment.test.not_running".into())
        );
        let site = json!({"endpoints": [
            {"transport": "udp", "protocol": "dns", "port": 53},
            {"transport": "tcp", "protocol": "https", "port": 443},
            {"transport": "tcp", "protocol": "http", "port": 80},
        ]});
        assert_eq!(code(site).unwrap()["port"], 80);
    }

    #[test]
    fn a_check_takes_the_best_second_for_rate_and_the_worst_for_time_and_memory() {
        let mut slow = second(1, 60, 52);
        slow.ms = 1400;
        slow.services.insert("srv/data".into(), 64.0);
        let mut quick = second(0, 30, 30);
        quick.ms = 40;
        let run = Run {
            samples: vec![quick, slow],
            ..Run::default()
        };
        let test = Test {
            should: vec![
                Should::Rate {
                    service: "srv/site".into(),
                    rate: 50.0,
                },
                Should::Fast {
                    service: "srv/site".into(),
                    ms: 300.0,
                },
                Should::Memory {
                    service: "srv/data".into(),
                    mb: 256.0,
                },
                Should::Up {
                    service: "srv/site".into(),
                },
            ],
            ..Test::default()
        };
        let got: Vec<_> = checks(&test, &run)
            .iter()
            .map(|c| (c.pass, c.got))
            .collect();
        assert_eq!(
            got,
            [
                (true, Some(52.0)),
                (false, Some(1400.0)),
                (true, Some(64.0)),
                (true, None)
            ]
        );
    }

    #[test]
    fn a_read_with_no_second_or_two_still_gives_one_second() {
        let second = |asked: u64, answered: u64| json!({"asked": asked, "answered": answered, "ms": answered * 30});
        // From a real run: a read found none, the next 82 + 83 asked.
        assert_eq!(per_second(&[], (41, 41, 1230)), (41, 41, 1230));
        assert_eq!(
            per_second(&[second(41, 41), second(42, 42)], (0, 0, 0)),
            (41, 41, 1245)
        );
        assert_eq!(per_second(&[second(5, 0)], (9, 9, 0)), (5, 0, 0));
    }

    #[test]
    fn a_service_the_test_stopped_is_not_its_limit() {
        // A real Stop site: 6 a second, then the step stopped it.
        let mut run = Run {
            samples: vec![second(1, 6, 6), second(2, 6, 6), second(3, 6, 0)],
            seconds: 3,
            ..Run::default()
        };
        run.event(
            "rose",
            &reason!("environment.test.event.no_answer", service = "site"),
        );
        let (why, _) = found(&run, &["site".into()], &[], "found", true);
        assert_eq!(why.unwrap().code, "environment.test.found.answers");
        let (why, _) = found(&run, &["site".into()], &[], "found", false);
        assert_eq!(why.unwrap().code, "environment.test.found.answers_load");
    }

    #[test]
    fn a_load_the_firewall_dropped_is_the_finding_not_the_service() {
        let mut run = Run {
            samples: vec![second(1, 1, 0), second(2, 2, 0), second(3, 2, 0)],
            seconds: 3,
            ..Run::default()
        };
        run.event(
            "rose",
            &reason!(
                "environment.test.event.blocked",
                from = "pc1",
                service = "site",
                rule = "default",
                network = "sbx-net"
            ),
        );
        let (why, fix) = found(&run, &["site".into()], &[], "found", false);
        let why = why.unwrap();
        assert_eq!(why.code, "environment.test.found.blocked");
        assert_eq!(why.values["from"], "pc1");
        assert_eq!(fix, json!({"firewall": "sbx-net"}));
    }

    #[test]
    fn the_limit_is_the_most_answered_before_the_first_thing_went_wrong() {
        let mut run = Run {
            samples: vec![
                second(0, 10, 10),
                second(1, 38, 37),
                second(2, 45, 30),
                second(3, 60, 12),
            ],
            seconds: 2,
            ..Run::default()
        };
        run.event(
            "amber",
            &reason!("environment.test.event.slow", service = "site"),
        );
        run.event(
            "rose",
            &reason!(
                "environment.test.event.reached",
                service = "data",
                mb = "64"
            ),
        );
        let limits = [("srv/data", "data", Some(64.0))];
        let (why, fix) = found(&run, &["site".into()], &limits, "found", false);
        let why = why.unwrap();
        assert_eq!(why.code, "environment.test.found.limit");
        assert_eq!(why.values["rate"], "38");
        assert_eq!(why.values["short"], "data");
        assert_eq!(fix, json!({"service": "srv/data", "mb": 128.0}));

        // Nothing went wrong: what it answered, and nothing to fix.
        let quiet = Run {
            samples: vec![second(0, 5, 5), second(1, 20, 20)],
            ..Run::default()
        };
        let (why, fix) = found(&quiet, &["site".into()], &[], "held", false);
        assert_eq!(why.unwrap().code, "environment.test.found.held_load");
        assert!(fix.is_null());
    }
}
