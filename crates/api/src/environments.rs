//! Environments: sandboxes started, stopped and kept together as one machine.
//!
//! `beatbox-environment` says what to do and in what order; this carries it
//! out through the same doors as any other caller, one part at a time on a
//! thread of its own, and tells the page each step as an `environment`
//! event. Who drives whom is read off each sandbox (`driven_by`), never kept
//! here: the file holds only who belongs.
//!
//! Nothing runs while nothing happens: no thread waits between a start and
//! a stop, and a part that stops on its own is heard as an engine event.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, PoisonError, Weak};
use std::thread;
use std::time::{Duration, Instant};

use beatbox_contract::{
    DiskFreeView, EnvironmentCheckView, EnvironmentLimitsView, EnvironmentLineView,
    EnvironmentPartView, EnvironmentPointView, EnvironmentStepView, EnvironmentView,
};
use beatbox_engine::{
    Event, Lifecycle, Reason, ResourceKind, Resources, Sandbox, SandboxRuntime, Transition, reason,
};
use beatbox_environment::{Ceiling, Gearbox, Part, admit, need};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::commands::{new_id, read_list, write_list};
use crate::events::Hub;
use crate::fault::ApiFault;
use crate::sandbox::{driven_by, reason_view, recable};
use crate::{Api, guest_tools, now};

mod testing;
use testing::{Test, Undo};

/// Where the Environments are kept, under BeatBox's root.
pub const FILE: &str = "environments.json";

/// Under BeatBox's root: a folder per Environment, holding its Lately
/// (`lately.json`) and a folder per point with each network's state as
/// `<id>.json`.
pub const POINTS: &str = "environment-points";

/// What the page is told when an Environment changes.
pub const EVENT: &str = "environment";

/// How long a machine that a Server stands on is given to answer before the
/// Server starts anyway. A Linux guest takes about 30 s here; Windows, two
/// minutes on a slow disk.
pub const AGENT_WAIT: Duration = Duration::from_secs(240);

/// How often a booting machine is asked whether its agent answers. Only
/// while an Environment is starting.
const AGENT_ASK_EVERY: Duration = Duration::from_secs(2);

/// How many lines of what happened an Environment keeps.
const LATELY: usize = 20;

/// How long a machine asked to shut down is waited for before the person
/// is asked what to do. The same grace a machine's own Stop gives.
const SHUT_DOWN_GRACE: Duration = beatbox_host::SHUTDOWN_GRACE;

/// How often a machine shutting down is looked at.
const SHUT_DOWN_LOOK: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Kept {
    id: String,
    name: String,
    parts: Vec<String>,
    /// Newest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    points: Vec<Point>,
    /// Machine save points of forgotten points, on machines that were off
    /// then: a save point is only dropped by a running QEMU.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    drop_later: Vec<Taken>,
    #[serde(default, skip_serializing_if = "Limits::unlimited")]
    limits: Limits,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    tests: Vec<Test>,
    /// What a running test changed, until it is put back.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    put_back: Vec<Undo>,
}

/// How much the whole Environment may use, in the engine's units: memory
/// and disk in MiB, processor in cores. `None` is no limit.
#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq)]
struct Limits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    memory: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cpu: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    storage: Option<f64>,
}

impl Limits {
    fn unlimited(&self) -> bool {
        *self == Self::default()
    }

    fn ceiling(&self) -> Ceiling {
        [
            (ResourceKind::Memory, self.memory),
            (ResourceKind::Cpu, self.cpu),
            (ResourceKind::Storage, self.storage),
        ]
        .into_iter()
        .fold(Ceiling::none(), |ceiling, (kind, limit)| match limit {
            Some(limit) => ceiling.with(kind, limit),
            None => ceiling,
        })
    }
}

/// The note on the part the page offers to start without, after a start that
/// did not fit.
const NO_FIT: &str = "environment.note.no_fit";

/// A point of the whole Environment. Each machine's part is a save point on
/// that machine and each copy sits with its Server; only the networks'
/// states are kept here, in the point's folder.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
struct Point {
    id: String,
    name: String,
    at_ms: u64,
    /// What went in, as the page lists it.
    parts: Vec<String>,
    networks: Vec<String>,
    machines: Vec<Taken>,
    copies: Vec<Copied>,
    /// On when it was saved: started again on the way back.
    on: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
struct Taken {
    part: String,
    name: String,
    /// What its Servers ran in it then. Back at the save point, these numbers
    /// are those same processes again, which the Servers no longer know of.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Copied {
    part: String,
    service: String,
    copy: String,
}

/// What an Environment is doing and what it remembers. Only `lately` is on
/// disk: a daemon that comes back has nothing in flight.
#[derive(Default)]
struct Live {
    busy: &'static str,
    /// Stop was pressed while starting: the start ends at the next step and
    /// stops what it started.
    stop_asked: bool,
    lately: Vec<EnvironmentLineView>,
    /// Why a part is the way it is: "Stopped with office".
    notes: BTreeMap<String, Reason>,
    /// Saving a point or going back to one, a line a step. Kept after it
    /// ends, so a step that failed can still be read.
    steps: Vec<EnvironmentStepView>,
    /// The test running, by its id, and how far it got.
    test_run: Option<(String, testing::Run)>,
    test_stop: bool,
    /// The memory sum the start passed, MiB: what it needs at most and
    /// what was free. Shown while it starts.
    checked: Option<(f64, Option<f64>)>,
    /// What the person chose for a machine slow to shut down, by part:
    /// `true` switch it off now, `false` wait longer.
    shut_down_answers: BTreeMap<String, bool>,
}

/// Carries out the plans. Shared with the threads that start and stop.
pub struct Conductor {
    runtime: Arc<SandboxRuntime>,
    hub: Hub,
    path: PathBuf,
    tools: (PathBuf, String),
    file: Mutex<()>,
    live: Mutex<BTreeMap<String, Live>>,
}

fn on(sandbox: &Sandbox) -> bool {
    matches!(sandbox.lifecycle(), Lifecycle::Running | Lifecycle::Paused)
}

fn refused(message: &str, why: Reason) -> ApiFault {
    ApiFault::because("refused", message, Some(why))
}

impl Conductor {
    pub(crate) fn new(
        runtime: Arc<SandboxRuntime>,
        hub: Hub,
        path: PathBuf,
        tools: (PathBuf, String),
    ) -> Arc<Self> {
        Arc::new(Self {
            runtime,
            hub,
            path,
            tools,
            file: Mutex::new(()),
            live: Mutex::new(BTreeMap::new()),
        })
    }

    /// Hear parts that stop or go, for as long as the conductor is there.
    pub(crate) fn listen(self: &Arc<Self>) {
        let weak: Weak<Self> = Arc::downgrade(self);
        let heard = self
            .runtime
            .events()
            .subscribe("sandbox.*", move |event: &Event| {
                let Some(conductor) = weak.upgrade() else {
                    return;
                };
                let id = event.sandbox_id().to_owned();
                match event.name() {
                    "sandbox.stopped" | "sandbox.failed" => {
                        // Not from inside the event: stopping takes the lanes of
                        // other sandboxes, and the one that spoke may hold its own.
                        thread::spawn(move || conductor.cascade(&id));
                    }
                    "sandbox.destroyed" => conductor.forget_part(&id),
                    "sandbox.started" => {
                        thread::spawn(move || conductor.drop_waiting(&id));
                    }
                    _ => {}
                }
            });
        heard.expect("sandbox.* is a pattern");
        // A daemon that went while a test ran left something changed.
        for kept in self.kept().into_iter().filter(|k| !k.put_back.is_empty()) {
            let conductor = Arc::clone(self);
            thread::spawn(move || conductor.put_back(&kept.id));
        }
    }

    fn kept(&self) -> Vec<Kept> {
        read_list(&self.path)
    }

    fn keep(&self, list: &[Kept]) -> Result<(), ApiFault> {
        write_list(&self.path, list).map_err(|error| {
            ApiFault::new("internal", format!("cannot keep Environments: {error}"))
        })
    }

    fn find(&self, id: &str) -> Result<Kept, ApiFault> {
        self.kept()
            .into_iter()
            .find(|kept| kept.id == id)
            .ok_or_else(|| ApiFault::new("not-found", format!("No Environment {id}.")))
    }

    fn live<T>(&self, id: &str, change: impl FnOnce(&mut Live) -> T) -> T {
        let mut live = self.live.lock().unwrap_or_else(PoisonError::into_inner);
        change(self.entry(&mut live, id))
    }

    /// An Environment's live state, its Lately read back from disk the first
    /// time this daemon looks.
    fn entry<'a>(&self, live: &'a mut BTreeMap<String, Live>, id: &str) -> &'a mut Live {
        live.entry(id.to_owned()).or_insert_with(|| Live {
            lately: read_list(&self.lately_file(id)),
            ..Live::default()
        })
    }

    fn lately_file(&self, env: &str) -> PathBuf {
        self.points_folder(env).join("lately.json")
    }

    fn line(&self, id: &str, why: Reason) {
        self.live(id, |live| {
            live.lately.insert(
                0,
                EnvironmentLineView {
                    at: now(),
                    reason: reason_view(&why),
                },
            );
            live.lately.truncate(LATELY);
            // Under the live lock, so two lines can't write over each other.
            let _ = write_list(&self.lately_file(id), &live.lately);
        });
    }

    fn note(&self, id: &str, part: &str, why: Option<Reason>) {
        self.live(id, |live| match why {
            Some(why) => live.notes.insert(part.to_owned(), why),
            None => live.notes.remove(part),
        });
    }

    fn publish(&self, id: &str) {
        if let Ok(kept) = self.find(id) {
            let view = self.view(&kept);
            self.hub.publish(
                EVENT,
                &serde_json::to_value(view).expect("a contract type is JSON"),
            );
        }
    }

    /// The parts that still exist, as the plan sees them. A driver outside
    /// the Environment is left out here rather than refused: a machine's
    /// cable can be moved after the Environment was made.
    fn gearbox(&self, kept: &Kept) -> (Gearbox, BTreeMap<String, Sandbox>) {
        let sandboxes: BTreeMap<String, Sandbox> = kept
            .parts
            .iter()
            .filter_map(|id| self.runtime.get(id).ok().map(|s| (id.clone(), s)))
            .collect();
        let parts: Vec<Part> = kept
            .parts
            .iter()
            .filter_map(|id| sandboxes.get(id))
            .map(|sandbox| {
                let mut part = part_of(sandbox);
                part.driven_by.retain(|d| sandboxes.contains_key(d));
                part
            })
            .collect();
        // Peers can't loop (engine.peer_cycle) and a cable ends at a
        // network, which drives nothing: built from the filtered parts,
        // this can't be refused.
        let gearbox = Gearbox::new(parts).expect("the parts that are left form no loop");
        (gearbox, sandboxes)
    }

    fn view(&self, kept: &Kept) -> EnvironmentView {
        let (gearbox, sandboxes) = self.gearbox(kept);
        let mut live = self.live.lock().unwrap_or_else(PoisonError::into_inner);
        let live = &*self.entry(&mut live, &kept.id);
        let parts = gearbox
            .parts()
            .iter()
            .map(|part| {
                let sandbox = &sandboxes[&part.id];
                let state = sandbox.state();
                let running = on(sandbox);
                // A note about being off is stale once the part is on again,
                // unless it is about what is happening now.
                let note = live
                    .notes
                    .get(&part.id)
                    .filter(|_| !running || !live.busy.is_empty())
                    .or(state.reason.as_ref().filter(|_| !running))
                    .map(reason_view);
                EnvironmentPartView {
                    id: part.id.clone(),
                    name: part.name.clone(),
                    r#type: sandbox.type_name(),
                    lifecycle: state.lifecycle.as_str().to_owned(),
                    driven_by: part.driven_by.clone(),
                    memory: part.allotment.get(ResourceKind::Memory),
                    cpu: part.allotment.get(ResourceKind::Cpu),
                    storage: part.allotment.get(ResourceKind::Storage),
                    note,
                }
            })
            .collect();
        let name_of = |id: &String| {
            sandboxes
                .get(id)
                .map(Sandbox::name)
                .or_else(|| self.runtime.get(id).ok().map(|s| s.name()))
        };
        let points = kept
            .points
            .iter()
            .map(|point| EnvironmentPointView {
                id: point.id.clone(),
                name: point.name.clone(),
                at_ms: i64::try_from(point.at_ms).unwrap_or(i64::MAX),
                parts: point.parts.iter().filter_map(name_of).collect(),
                back: back_plan(point, &gearbox, &sandboxes)
                    .iter()
                    .map(|what| reason_view(&self.say(what, &sandboxes, false)))
                    .collect(),
            })
            .collect();
        EnvironmentView {
            id: kept.id.clone(),
            name: kept.name.clone(),
            parts,
            busy: live.busy.to_owned(),
            lately: live.lately.clone(),
            points,
            steps: live.steps.clone(),
            tests: self.test_views(kept, live.test_run.as_ref()),
            checked: live
                .checked
                .map(|(need, free)| EnvironmentCheckView { need, free }),
            limits: EnvironmentLimitsView {
                memory: kept.limits.memory,
                cpu: kept.limits.cpu,
                storage: kept.limits.storage,
                computer_memory: beatbox_isolation::host_os::memory_mb()
                    .1
                    .map(|mb| mb as f64),
                computer_cores: thread::available_parallelism().map_or(1.0, |n| n.get() as f64),
            },
        }
    }

    fn views(&self) -> Vec<EnvironmentView> {
        self.kept().iter().map(|kept| self.view(kept)).collect()
    }

    /// Who may be in an Environment together: sandboxes that exist, in no
    /// other Environment, with every part they need in it too.
    fn check(&self, parts: &[String], except: &str) -> Result<(), ApiFault> {
        if parts.is_empty() {
            return Err(refused("No parts", reason!("environment.empty")));
        }
        let others = self.kept();
        let mut found = Vec::new();
        for id in parts {
            let sandbox = self
                .runtime
                .get(id)
                .map_err(|_| ApiFault::new("not-found", format!("No sandbox {id}.")))?;
            if let Some(other) = others
                .iter()
                .find(|k| k.id != except && k.parts.contains(id))
            {
                return Err(refused(
                    "Already in another Environment",
                    reason!(
                        "environment.taken",
                        part = sandbox.name(),
                        other = other.name
                    ),
                ));
            }
            found.push(part_of(&sandbox));
        }
        Gearbox::new(found).map(drop).map_err(|mut why| {
            // The plan only knows the driver's id; the person knows its name.
            if let Some(driver) = why.values.get_mut("driver")
                && let Ok(sandbox) = self.runtime.get(driver)
            {
                *driver = sandbox.name();
            }
            refused("Not one Environment", why)
        })
    }

    fn name_of(payload: &Map<String, Value>) -> Result<String, ApiFault> {
        let name = payload["name"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_owned();
        if name.is_empty() {
            return Err(ApiFault::new("bad-payload", "An Environment needs a name."));
        }
        Ok(name)
    }

    fn ids(value: &Value) -> Vec<String> {
        let mut ids: Vec<String> = value
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        // The person's order, without repeats: parts that don't depend on
        // each other start in it.
        let mut seen = std::collections::BTreeSet::new();
        ids.retain(|id| seen.insert(id.clone()));
        ids
    }

    fn change(
        &self,
        id: &str,
        change: impl FnOnce(&mut Kept) -> Result<(), ApiFault>,
    ) -> Result<Kept, ApiFault> {
        let _file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
        let mut list = self.kept();
        let kept = list
            .iter_mut()
            .find(|kept| kept.id == id)
            .ok_or_else(|| ApiFault::new("not-found", format!("No Environment {id}.")))?;
        change(kept)?;
        let changed = kept.clone();
        self.keep(&list)?;
        Ok(changed)
    }

    fn busy(&self, kept: &Kept) -> Result<(), ApiFault> {
        if self.live(&kept.id, |live| live.busy.is_empty()) {
            Ok(())
        } else {
            Err(refused(
                "Busy",
                reason!("environment.busy", name = kept.name),
            ))
        }
    }

    /// The Environment `part` belongs to, if any.
    fn holding(&self, part: &str) -> Option<Kept> {
        self.kept()
            .into_iter()
            .find(|k| k.parts.iter().any(|p| p == part))
    }

    /// Whether `part` may start now: refused while a part that drives it is
    /// off, whoever asks.
    pub(crate) fn may_start(&self, part: &str) -> Result<(), Reason> {
        let Some(kept) = self.holding(part) else {
            return Ok(());
        };
        let (gearbox, sandboxes) = self.gearbox(&kept);
        gearbox.may_start(part, |id| sandboxes.get(id).is_some_and(on))?;
        self.fits_beside(&kept, &[part])
    }

    /// Whether `joining` fits under `kept`'s ceiling beside what else is on.
    /// The Environment's own Start checks its whole plan; this is for a part
    /// started from its own page, or one already on when it joins.
    fn fits_beside(&self, kept: &Kept, joining: &[&str]) -> Result<(), Reason> {
        let (gearbox, sandboxes) = self.gearbox(kept);
        let (coming, on): (Vec<&Part>, Vec<&Part>) = gearbox
            .parts()
            .iter()
            .filter(|p| joining.contains(&p.id.as_str()) || sandboxes.get(&p.id).is_some_and(on))
            .partition(|p| joining.contains(&p.id.as_str()));
        admit(
            &kept.name,
            &need(coming),
            &need(on),
            None,
            &kept.limits.ceiling(),
        )
    }

    fn start(self: &Arc<Self>, kept: &Kept, leave_off: &[String]) -> Result<(), ApiFault> {
        self.busy(kept)?;
        self.live(&kept.id, |live| {
            live.notes.retain(|_, why| why.code != NO_FIT)
        });
        let (gearbox, sandboxes) = self.gearbox(kept);
        let running = |id: &str| sandboxes.get(id).is_some_and(on);
        let skip: Vec<&str> = leave_off.iter().map(String::as_str).collect();
        let plan = gearbox.start(running, &skip);
        if plan.is_empty() {
            return Ok(());
        }
        let started = need(gearbox.parts().iter().filter(|p| running(&p.id)));
        let ceiling = kept.limits.ceiling();
        let available = beatbox_isolation::host_os::memory_mb().0;
        // The Host keeps QEMU's own share free beside each guest, so what
        // fits here must fit there too, or the machine is refused half way.
        let free_for = |plan: &[&Part]| {
            let guests = plan
                .iter()
                .filter(|p| sandboxes[&p.id].type_name() == "host")
                .count() as i64;
            available.map(|mb| {
                (mb as i64 - guests * beatbox_host::sandbox::QEMU_OVERHEAD_MB).max(0) as f64
            })
        };
        let fits = |plan: &[&Part]| {
            let free = free_for(plan);
            admit(
                &kept.name,
                &need(plan.iter().copied()),
                &started,
                free,
                &ceiling,
            )
        };
        if let Err(why) = fits(&plan) {
            // The biggest machine that, left off with what stands on it, lets
            // the rest start: the page offers "Start without" it.
            let mut machines: Vec<&&Part> = plan
                .iter()
                .filter(|p| p.allotment.get(ResourceKind::Memory) > 0.0)
                .collect();
            machines.sort_by(|a, b| {
                let memory = |p: &Part| p.allotment.get(ResourceKind::Memory);
                memory(b).total_cmp(&memory(a))
            });
            let spare = machines.into_iter().find(|machine| {
                let mut skip = skip.clone();
                skip.push(&machine.id);
                let rest = gearbox.start(running, &skip);
                !rest.is_empty() && fits(&rest).is_ok()
            });
            if let Some(spare) = spare {
                self.note(
                    &kept.id,
                    &spare.id,
                    Some(reason!("environment.note.no_fit")),
                );
                self.publish(&kept.id);
            }
            return Err(refused("Does not fit", why));
        }
        let checked = (
            need(plan.iter().copied()).get(ResourceKind::Memory),
            free_for(&plan),
        );
        self.live(&kept.id, |live| live.checked = Some(checked));

        let ids: Vec<String> = plan.iter().map(|p| p.id.clone()).collect();
        // A machine is waited for only when something here stands on it.
        // Only a QEMU guest has an agent to wait for.
        let stood_on: Vec<String> = ids
            .iter()
            .filter(|id| sandboxes[*id].type_name() == "host")
            .filter(|id| gearbox.parts().iter().any(|p| p.driven_by.contains(id)))
            .cloned()
            .collect();
        self.live(&kept.id, |live| {
            live.busy = "starting";
            for id in &ids {
                live.notes
                    .insert(id.clone(), reason!("environment.note.queued"));
            }
        });
        let conductor = Arc::clone(self);
        let env = kept.id.clone();
        thread::Builder::new()
            .name("beatboxd-environment".into())
            .spawn(move || conductor.run_start(&env, &ids, &stood_on))
            .expect("a thread can be started");
        Ok(())
    }

    fn stop_asked(&self, env: &str) -> bool {
        self.live(env, |live| live.stop_asked)
    }

    fn run_start(&self, env: &str, ids: &[String], stood_on: &[String]) {
        for id in ids {
            if self.stop_asked(env) {
                self.halt(env);
                return;
            }
            let Ok(sandbox) = self.runtime.get(id) else {
                continue;
            };
            self.note(env, id, Some(reason!("environment.note.starting")));
            self.publish(env);
            recable(&self.runtime, &sandbox);
            if let Err(error) = sandbox.apply(Transition::Start) {
                let why = match error {
                    beatbox_engine::EngineError::Refused(why) => Some(why),
                    beatbox_engine::EngineError::Provider(error) => error.reason,
                    _ => None,
                };
                self.note(env, id, why);
                self.line(
                    env,
                    reason!("environment.line.failed", part = sandbox.name()),
                );
                self.finish(env);
                return;
            }
            guest_tools::offer(&self.tools.0, &self.tools.1, &sandbox);
            if stood_on.contains(id) && !self.answered(env, &sandbox) && !self.stop_asked(env) {
                self.line(
                    env,
                    reason!("environment.line.no_agent", part = sandbox.name()),
                );
            }
            self.note(env, id, None);
            self.publish(env);
        }
        if self.stop_asked(env) {
            self.halt(env);
            return;
        }
        self.line(env, reason!("environment.line.started"));
        self.finish(env);
    }

    /// Wait for a booting machine's agent, so the Server on it finds it.
    fn answered(&self, env: &str, machine: &Sandbox) -> bool {
        self.note(
            env,
            &machine.id(),
            Some(reason!("environment.note.waiting", since = now())),
        );
        self.publish(env);
        let since = Instant::now();
        while since.elapsed() < AGENT_WAIT && !self.stop_asked(env) {
            let Ok(state) = machine.refresh_unless_busy() else {
                return false;
            };
            if state.lifecycle != Lifecycle::Running {
                return false;
            }
            if state.facts.get("agent").and_then(Value::as_bool) == Some(true) {
                return true;
            }
            thread::sleep(AGENT_ASK_EVERY);
        }
        false
    }

    fn stop(self: &Arc<Self>, kept: &Kept) -> Result<(), ApiFault> {
        let starting = self.live(&kept.id, |live| {
            let starting = live.busy == "starting";
            live.stop_asked |= starting;
            starting
        });
        if starting {
            return Ok(());
        }
        self.busy(kept)?;
        let ids = self.stopping(kept);
        if ids.is_empty() {
            return Ok(());
        }
        let conductor = Arc::clone(self);
        let env = kept.id.clone();
        thread::Builder::new()
            .name("beatboxd-environment".into())
            .spawn(move || conductor.run_stop(&env, &ids))
            .expect("a thread can be started");
        Ok(())
    }

    /// What stopping takes now, marked as such.
    fn stopping(&self, kept: &Kept) -> Vec<String> {
        let (gearbox, sandboxes) = self.gearbox(kept);
        let networks: Vec<String> = sandboxes
            .iter()
            .filter(|(_, sandbox)| sandbox.type_name() == "network")
            .map(|(id, _)| id.clone())
            .collect();
        let ids: Vec<String> = gearbox
            .stop(|id| sandboxes.get(id).is_some_and(on))
            .iter()
            .map(|p| p.id.clone())
            .collect();
        self.live(&kept.id, |live| {
            live.notes
                .retain(|_, why| !why.code.starts_with("environment.note."));
            if !ids.is_empty() {
                live.busy = "stopping";
            }
            for id in &ids {
                live.notes
                    .insert(id.clone(), reason!("environment.note.queued"));
            }
            // Networks go last, once what is plugged into them is off.
            for id in ids.iter().filter(|id| networks.contains(id)) {
                live.notes
                    .insert(id.clone(), reason!("environment.note.last"));
            }
        });
        ids
    }

    /// A start told to stop half way: what it started stops again, in order.
    fn halt(&self, env: &str) {
        self.live(env, |live| live.stop_asked = false);
        match self.find(env) {
            Ok(kept) => {
                let ids = self.stopping(&kept);
                self.run_stop(env, &ids);
            }
            Err(_) => self.finish(env),
        }
    }

    fn run_stop(&self, env: &str, ids: &[String]) {
        for id in ids {
            let Ok(sandbox) = self.runtime.get(id) else {
                continue;
            };
            self.note(env, id, Some(reason!("environment.note.stopping")));
            self.publish(env);
            let failed =
                if sandbox.lifecycle() == Lifecycle::Running && can(&sandbox, "power.shut_down") {
                    !self.shut_down(env, &sandbox)
                } else {
                    sandbox.apply(Transition::Stop).is_err()
                };
            self.note(env, id, None);
            if failed {
                self.line(
                    env,
                    reason!("environment.line.not_stopped", part = sandbox.name()),
                );
            }
        }
        self.line(env, reason!("environment.line.stopped"));
        self.finish(env);
    }

    /// Ask `machine` to shut down and wait for it, however long, until it
    /// goes or the person says to switch it off. Never cut on a timer: a
    /// power cut costs Windows a broken profile. False when it did not stop.
    fn shut_down(&self, env: &str, machine: &Sandbox) -> bool {
        let id = machine.id();
        if ask(machine, "power.shut_down", json!({})).is_err() {
            return machine.apply(Transition::Stop).is_ok();
        }
        self.live(env, |live| live.shut_down_answers.remove(&id));
        // The clock on the page counts from the ask, waiting longer or not.
        let asked_at = now();
        self.note(
            env,
            &id,
            Some(reason!(
                "environment.note.stopping",
                since = asked_at.clone()
            )),
        );
        self.publish(env);
        let mut since = Instant::now();
        let mut slow = false;
        loop {
            match machine.refresh_unless_busy() {
                Ok(state) if state.lifecycle != Lifecycle::Running => {
                    return state.lifecycle == Lifecycle::Stopped;
                }
                Err(_) => return false,
                Ok(_) => {}
            }
            match self.live(env, |live| live.shut_down_answers.remove(&id)) {
                Some(true) => return machine.apply(Transition::Stop).is_ok(),
                Some(false) => {
                    since = Instant::now();
                    slow = false;
                    self.note(
                        env,
                        &id,
                        Some(reason!(
                            "environment.note.stopping",
                            since = asked_at.clone()
                        )),
                    );
                    self.publish(env);
                }
                None => {}
            }
            if !slow && since.elapsed() >= SHUT_DOWN_GRACE {
                slow = true;
                self.note(
                    env,
                    &id,
                    Some(reason!("environment.note.slow", since = asked_at.clone())),
                );
                self.publish(env);
            }
            thread::sleep(SHUT_DOWN_LOOK);
        }
    }

    fn finish(&self, env: &str) {
        self.live(env, |live| {
            live.busy = "";
            live.stop_asked = false;
            live.checked = None;
            live.shut_down_answers.clear();
            live.notes
                .retain(|_, why| !why.code.starts_with("environment.note."));
        });
        self.publish(env);
    }

    /// `id` stopped: what it drives stops with it, and says so. Never
    /// started again on its own: a machine booting by surprise takes
    /// memory nobody agreed to.
    fn cascade(&self, id: &str) {
        let Some(kept) = self.holding(id) else {
            return;
        };
        // Its own start or stop is already going in order. A test that
        // switches a part off wants to see what goes with it.
        if !self.live(&kept.id, |live| matches!(live.busy, "" | "testing")) {
            return;
        }
        let (gearbox, sandboxes) = self.gearbox(&kept);
        let Some(driver) = sandboxes.get(id) else {
            return;
        };
        let driven: Vec<String> = gearbox
            .cascade(id, |p| sandboxes.get(p).is_some_and(on))
            .iter()
            .map(|p| p.id.clone())
            .collect();
        if driven.is_empty() {
            return;
        }
        self.line(
            &kept.id,
            reason!("environment.line.went", part = driver.name()),
        );
        for part in &driven {
            let sandbox = &sandboxes[part];
            self.note(
                &kept.id,
                part,
                Some(reason!("environment.stopped_with", driver = driver.name())),
            );
            // Already gone from under it, so the only thing left is to say so.
            let _ = sandbox.apply(Transition::Stop);
            self.line(
                &kept.id,
                reason!(
                    "environment.line.stopped_with",
                    part = sandbox.name(),
                    driver = driver.name()
                ),
            );
        }
        self.publish(&kept.id);
    }

    fn forget_part(&self, id: &str) {
        let file = self.file.lock().unwrap_or_else(PoisonError::into_inner);
        let mut list = self.kept();
        let Some(kept) = list.iter_mut().find(|k| k.parts.iter().any(|p| p == id)) else {
            return;
        };
        kept.parts.retain(|p| p != id);
        let env = kept.id.clone();
        if self.keep(&list).is_ok() {
            self.note(&env, id, None);
            self.line(&env, reason!("environment.line.gone"));
            drop(file);
            self.publish(&env);
        }
    }
}

fn part_of(sandbox: &Sandbox) -> Part {
    let config = sandbox.config();
    // What it holds on disk is its folder: a machine's disk and save points,
    // a Server's copies.
    let held = config
        .settings
        .get("workspace")
        .and_then(Value::as_str)
        .map_or(0.0, |folder| folder_mb(std::path::Path::new(folder)));
    let disk = Resources::new([(ResourceKind::Storage, held)]).unwrap_or_default();
    Part {
        id: sandbox.id(),
        name: sandbox.name(),
        driven_by: driven_by(&config.uses, &config.settings),
        allotment: config.resources.plus(&disk),
    }
}

/// Everything in `folder` and below, in MiB. Links are not followed.
fn folder_mb(folder: &std::path::Path) -> f64 {
    fn bytes(path: &std::path::Path) -> u64 {
        let Ok(entries) = std::fs::read_dir(path) else {
            return 0;
        };
        entries
            .flatten()
            .filter_map(|entry| Some((entry.path(), entry.file_type().ok()?)))
            .map(|(path, kind)| {
                if kind.is_dir() {
                    bytes(&path)
                } else if kind.is_file() {
                    path.metadata().map_or(0, |m| m.len())
                } else {
                    0
                }
            })
            .sum()
    }
    bytes(folder) as f64 / (1024.0 * 1024.0)
}

fn wire<T: Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("a contract type is JSON")
}

impl Api {
    pub(crate) fn environment_list(&self) -> Result<Value, ApiFault> {
        Ok(wire(&self.environments.views()))
    }

    pub(crate) fn environment_create(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let name = Conductor::name_of(payload)?;
        let parts = Conductor::ids(&payload["parts"]);
        let kept = Kept {
            id: new_id("env"),
            name,
            parts,
            ..Kept::default()
        };
        {
            let _file = conductor
                .file
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            conductor.check(&kept.parts, "")?;
            let mut list = conductor.kept();
            list.push(kept.clone());
            conductor.keep(&list)?;
        }
        Ok(wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_rename(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let name = Conductor::name_of(payload)?;
        let id = payload["id"].as_str().unwrap_or_default();
        let kept = self.environments.change(id, |kept| {
            kept.name = name;
            Ok(())
        })?;
        self.environments.publish(id);
        Ok(wire(&self.environments.view(&kept)))
    }

    pub(crate) fn environment_parts(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let id = payload["id"].as_str().unwrap_or_default();
        let parts = Conductor::ids(&payload["parts"]);
        let was = conductor.find(id)?;
        conductor.busy(&was)?;
        // A part that is already on brings what it uses: over the ceiling,
        // it is refused here, as a Start would be.
        let joining: Vec<&str> = parts
            .iter()
            .filter(|p| !was.parts.contains(p))
            .filter(|p| conductor.runtime.get(p).is_ok_and(|s| on(&s)))
            .map(String::as_str)
            .collect();
        if !joining.is_empty() {
            let after = Kept {
                parts: parts.clone(),
                ..was.clone()
            };
            conductor
                .fits_beside(&after, &joining)
                .map_err(|why| refused("Does not fit", why))?;
        }
        let kept = conductor.change(id, |kept| {
            conductor.check(&parts, &kept.id)?;
            kept.parts = parts;
            Ok(())
        })?;
        conductor.publish(id);
        Ok(wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_destroy(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let id = payload["id"].as_str().unwrap_or_default();
        conductor.busy(&conductor.find(id)?)?;
        {
            let _file = conductor
                .file
                .lock()
                .unwrap_or_else(PoisonError::into_inner);
            let mut list = conductor.kept();
            list.retain(|kept| kept.id != id);
            conductor.keep(&list)?;
        }
        conductor
            .live
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(id);
        // ponytail: the machines' save points of its points stay, each on
        // its machine's page, where they can be deleted one by one.
        let _ = std::fs::remove_dir_all(conductor.points_folder(id));
        Ok(wire(&conductor.views()))
    }

    pub(crate) fn environment_start(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        conductor.start(&kept, &Conductor::ids(&payload["leave_off"]))?;
        Ok(wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_limits(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let mut kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        conductor.busy(&kept)?;
        let limit = |key: &str| {
            payload
                .get(key)
                .and_then(Value::as_f64)
                .filter(|n| *n > 0.0)
        };
        let limits = Limits {
            memory: limit("memory"),
            cpu: limit("cpu"),
            storage: limit("storage"),
        };
        // Lower than what runs now would hold a running Environment to a
        // limit it already breaks: something has to stop first.
        let (gearbox, sandboxes) = conductor.gearbox(&kept);
        let running = need(
            gearbox
                .parts()
                .iter()
                .filter(|p| sandboxes.get(&p.id).is_some_and(on)),
        );
        admit(
            &kept.name,
            &Resources::default(),
            &running,
            None,
            &limits.ceiling(),
        )
        .map_err(|why| refused("Below what is on", why))?;
        let mut list = conductor.kept();
        if let Some(entry) = list.iter_mut().find(|entry| entry.id == kept.id) {
            entry.limits = limits;
        }
        conductor.keep(&list)?;
        kept.limits = limits;
        conductor.live(&kept.id, |live| {
            live.notes.retain(|_, why| why.code != NO_FIT)
        });
        conductor.publish(&kept.id);
        Ok(wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_stop(&self, payload: &Map<String, Value>) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        match payload.get("part").and_then(Value::as_str) {
            // A machine slow to shut down: the person's answer.
            Some(part) => {
                let now = payload.get("switch_off").and_then(Value::as_bool) == Some(true);
                conductor.live(&kept.id, |live| {
                    live.shut_down_answers.insert(part.to_owned(), now);
                });
            }
            None => conductor.stop(&kept)?,
        }
        Ok(wire(&conductor.view(&kept)))
    }
}
/// Ends each process named, as a Server stops one: politely, then after 10 s
/// for good. Several at once, so one slow database does not hold up the rest.
const STOP_ALL: &str = r#"kill -TERM "$@" 2>/dev/null
i=0
while [ "$i" -lt 100 ]; do
  alive=0
  for p in "$@"; do kill -0 "$p" 2>/dev/null && alive=1; done
  [ "$alive" = 0 ] && exit 0
  sleep 0.1; i=$((i+1))
done
kill -KILL "$@" 2>/dev/null
exit 0"#;

/// What one step of saving or going back does to one part.
enum Do {
    Network(String),
    Machine(String),
    /// A Server: a copy of each service's data.
    Copies(String),
    Stop(String),
    /// What was on when the point was saved and is off now, or was stopped on
    /// the way.
    Start(Vec<String>),
    /// A Server's copies.
    CopyBack(Vec<Copied>),
}

fn can(sandbox: &Sandbox, capability: &str) -> bool {
    sandbox.capabilities().supports(capability)
}

/// Run `capability` on `sandbox`; its data when it was done, its reason when not.
fn ask(
    sandbox: &Sandbox,
    capability: &str,
    arguments: Value,
) -> Result<Map<String, Value>, Reason> {
    let arguments = match arguments {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    let outcome = sandbox
        .act(capability, arguments)
        .map_err(|error| reason!("environment.step.refused", detail = error.to_string()))?;
    if outcome.ok {
        Ok(outcome.data)
    } else {
        Err(outcome
            .reason
            .unwrap_or_else(|| reason!("environment.step.refused", detail = capability)))
    }
}

/// Start `sandbox` if it is off, on its cable as now.
fn turn_on(runtime: &SandboxRuntime, sandbox: &Sandbox) -> Result<(), Reason> {
    if on(sandbox) {
        return Ok(());
    }
    recable(runtime, sandbox);
    sandbox
        .apply(Transition::Start)
        .map(|_| ())
        .map_err(|error| match error {
            beatbox_engine::EngineError::Refused(why) => why,
            beatbox_engine::EngineError::Provider(error) => error
                .reason
                .unwrap_or_else(|| reason!("environment.step.refused", detail = "start")),
            other => reason!("environment.step.refused", detail = other.to_string()),
        })
}

/// A save point name the machine does not have yet. QEMU's monitor takes
/// neither quotes nor backslashes in one.
fn fresh_name(sandbox: &Sandbox, wanted: &str) -> String {
    let clean: String = wanted
        .chars()
        .filter(|c| !matches!(c, '"' | '\'' | '\\'))
        .collect();
    // Asked, not read from the facts: those lag behind a save point just deleted.
    let listed = ask(sandbox, "snapshot.list", json!({}))
        .ok()
        .and_then(|mut data| data.remove("snapshots"))
        .or_else(|| sandbox.state().facts.get("snapshots").cloned());
    let have: Vec<String> = listed
        .as_ref()
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|name| name.as_str().map(str::to_owned))
        .collect();
    let mut name = clean.clone();
    let mut n = 2;
    while have.contains(&name) {
        name = format!("{clean} ({n})");
        n += 1;
    }
    name
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| {
            u64::try_from(since.as_millis()).unwrap_or(u64::MAX)
        })
}

/// The way back to `point` from how the parts are now. Servers stop first:
/// what they run is about to change under them. Copies go back last, as a
/// database's copy needs it running.
fn back_plan(point: &Point, gearbox: &Gearbox, sandboxes: &BTreeMap<String, Sandbox>) -> Vec<Do> {
    let mut plan = Vec::new();
    let servers: Vec<String> = gearbox
        .stop(|p| sandboxes.get(p).is_some_and(on))
        .iter()
        .filter(|p| can(&sandboxes[&p.id], "server.copy"))
        .map(|p| p.id.clone())
        .collect();
    plan.extend(servers.iter().cloned().map(Do::Stop));
    plan.extend(
        point
            .networks
            .iter()
            .filter(|n| sandboxes.contains_key(*n))
            .cloned()
            .map(Do::Network),
    );
    plan.extend(
        point
            .machines
            .iter()
            .filter(|m| sandboxes.contains_key(&m.part))
            .map(|m| Do::Machine(m.part.clone())),
    );
    // Putting one back starts it.
    let put_back: Vec<&String> = point
        .networks
        .iter()
        .chain(point.machines.iter().map(|m| &m.part))
        .collect();
    let start: Vec<String> = gearbox
        .parts()
        .iter()
        .filter(|p| point.on.contains(&p.id) && !put_back.contains(&&p.id))
        .filter(|p| servers.contains(&p.id) || !sandboxes.get(&p.id).is_some_and(on))
        .map(|p| p.id.clone())
        .collect();
    if !start.is_empty() {
        plan.push(Do::Start(start));
    }
    let mut by_server: BTreeMap<&String, Vec<Copied>> = BTreeMap::new();
    for copied in point
        .copies
        .iter()
        .filter(|c| sandboxes.contains_key(&c.part))
    {
        by_server
            .entry(&copied.part)
            .or_default()
            .push(copied.clone());
    }
    plan.extend(by_server.into_values().map(Do::CopyBack));
    plan
}

/// Bytes free where BeatBox keeps its machines.
pub(crate) fn disk_free(root: &std::path::Path) -> Value {
    wire(&DiskFreeView {
        free_bytes: beatbox_isolation::host_os::disk_free_bytes(root)
            .and_then(|bytes| i64::try_from(bytes).ok()),
    })
}

impl Conductor {
    fn points_folder(&self, env: &str) -> PathBuf {
        let root = self.path.parent().map(PathBuf::from).unwrap_or_default();
        root.join(POINTS).join(env)
    }

    fn begin(&self, kept: &Kept, busy: &'static str, steps: Vec<Reason>) {
        self.live(&kept.id, |live| {
            live.busy = busy;
            live.steps = steps
                .iter()
                .map(|why| EnvironmentStepView {
                    reason: reason_view(why),
                    state: "wait".into(),
                    why: None,
                })
                .collect();
        });
        self.publish(&kept.id);
    }

    fn step(&self, env: &str, at: usize, state: &str, why: Option<&Reason>) {
        self.live(env, |live| {
            if let Some(step) = live.steps.get_mut(at) {
                state.clone_into(&mut step.state);
                step.why = why.map(reason_view);
            }
        });
        self.publish(env);
    }

    /// Carry out `plan` a step at a time; whether every step went.
    fn walk(
        &self,
        env: &str,
        plan: &[Do],
        mut each: impl FnMut(&Do) -> Result<(), Reason>,
    ) -> bool {
        let mut all = true;
        for (at, what) in plan.iter().enumerate() {
            self.step(env, at, "doing", None);
            match each(what) {
                Ok(()) => self.step(env, at, "done", None),
                Err(why) => {
                    all = false;
                    self.step(env, at, "no", Some(&why));
                }
            }
        }
        all
    }

    fn point_save(
        self: &Arc<Self>,
        kept: &Kept,
        name: &str,
        leave_out: &[String],
    ) -> Result<(), ApiFault> {
        self.busy(kept)?;
        let (gearbox, sandboxes) = self.gearbox(kept);
        let mut plan = Vec::new();
        let mut parts = Vec::new();
        // Drivers first, so a Server comes after the machine it runs on.
        for part in gearbox.parts() {
            let sandbox = &sandboxes[&part.id];
            if leave_out.contains(&part.id) || !on(sandbox) {
                continue;
            }
            let id = part.id.clone();
            if can(sandbox, "network.export") {
                plan.push(Do::Network(id.clone()));
            } else if can(sandbox, "snapshot.create") {
                plan.push(Do::Machine(id.clone()));
            } else if can(sandbox, "server.copy") {
                // Waiting for its machine: nothing to copy from.
                if sandbox
                    .config()
                    .uses
                    .get("host")
                    .is_some_and(|h| !sandboxes.get(h).is_some_and(on))
                {
                    continue;
                }
                plan.push(Do::Copies(id.clone()));
            } else {
                continue;
            }
            parts.push(id);
        }
        if parts.is_empty() {
            return Err(refused(
                "Nothing is on",
                reason!("environment.point.nothing_on"),
            ));
        }
        let steps = plan
            .iter()
            .map(|what| self.say(what, &sandboxes, true))
            .collect();
        self.begin(kept, "saving", steps);
        let on_now: Vec<String> = gearbox
            .parts()
            .iter()
            .filter(|p| sandboxes.get(&p.id).is_some_and(on))
            .map(|p| p.id.clone())
            .collect();
        let point = Point {
            id: format!("p{}", now_ms()),
            name: name.trim().to_owned(),
            at_ms: now_ms(),
            parts,
            on: on_now,
            ..Point::default()
        };
        let conductor = Arc::clone(self);
        let env = kept.id.clone();
        thread::Builder::new()
            .name("beatboxd-environment".into())
            .spawn(move || conductor.run_save(&env, point, &plan))
            .expect("a thread can be started");
        Ok(())
    }

    fn say(&self, what: &Do, sandboxes: &BTreeMap<String, Sandbox>, saving: bool) -> Reason {
        let name = |id: &String| {
            sandboxes
                .get(id)
                .map(Sandbox::name)
                .or_else(|| self.runtime.get(id).ok().map(|s| s.name()))
                .unwrap_or_else(|| id.clone())
        };
        match (what, saving) {
            (Do::Network(id), true) => reason!("environment.step.keep_network", part = name(id)),
            (Do::Network(id), false) => reason!("environment.step.back_network", part = name(id)),
            (Do::Machine(id), true) => reason!("environment.step.keep_machine", part = name(id)),
            (Do::Machine(id), false) => reason!("environment.step.back_machine", part = name(id)),
            (Do::Copies(id), _) => reason!("environment.step.copy", part = name(id)),
            (Do::Stop(id), _) => reason!("environment.step.stop", part = name(id)),
            // One per line: the page joins them its language's way.
            (Do::Start(ids), _) => reason!(
                "environment.step.start",
                names = ids.iter().map(name).collect::<Vec<_>>().join("\n")
            ),
            (Do::CopyBack(copies), _) => reason!(
                "environment.step.copy_back",
                names = copies
                    .iter()
                    .map(|c| c.service.as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        }
    }

    fn run_save(&self, env: &str, mut point: Point, plan: &[Do]) {
        let folder = self.points_folder(env).join(&point.id);
        let env_name = self.find(env).map(|kept| kept.name).unwrap_or_default();
        let label = format!(
            "{env_name} · {}",
            if point.name.is_empty() {
                point.id.as_str()
            } else {
                point.name.as_str()
            }
        );
        let all = self.walk(env, plan, |what| {
            let get = |id: &String| {
                self.runtime
                    .get(id)
                    .map_err(|_| reason!("environment.step.gone"))
            };
            match what {
                Do::Network(id) => {
                    let state = ask(&get(id)?, "network.export", json!({}))?
                        .remove("state")
                        .unwrap_or_default();
                    std::fs::create_dir_all(&folder)
                        .and_then(|()| {
                            std::fs::write(folder.join(format!("{id}.json")), state.to_string())
                        })
                        .map_err(|error| {
                            reason!("environment.step.refused", detail = error.to_string())
                        })?;
                    point.networks.push(id.clone());
                }
                Do::Machine(id) => {
                    let machine = get(id)?;
                    let name = fresh_name(&machine, &label);
                    let pids = self.served_in(env, id);
                    ask(&machine, "snapshot.create", json!({"name": name}))?;
                    point.machines.push(Taken {
                        part: id.clone(),
                        name,
                        pids,
                    });
                }
                Do::Copies(id) => {
                    let server = get(id)?;
                    let listed = ask(&server, "service.list", json!({}))?;
                    // One service that will not copy (a stopped database)
                    // does not cost the others theirs; the step still says so.
                    let mut first_no = None;
                    for service in listed["services"].as_array().into_iter().flatten() {
                        let service = service["service"].as_str().unwrap_or_default();
                        let made = ask(&server, "server.copies", json!({"service": service}))
                            .and_then(|have| {
                                if have["data"].is_null() {
                                    return Ok(None);
                                }
                                ask(
                                    &server,
                                    "server.copy",
                                    json!({"service": service, "note": label}),
                                )
                                .map(Some)
                            });
                        match made {
                            Ok(Some(made)) => point.copies.push(Copied {
                                part: id.clone(),
                                service: service.to_owned(),
                                copy: made["copy"]["copy"].as_str().unwrap_or_default().to_owned(),
                            }),
                            Ok(None) => {}
                            Err(why) => first_no = first_no.or(Some(why)),
                        }
                    }
                    if let Some(why) = first_no {
                        return Err(why);
                    }
                }
                Do::Stop(_) | Do::Start(_) | Do::CopyBack(_) => {}
            }
            Ok(())
        });
        let name = if point.name.is_empty() {
            point.id.clone()
        } else {
            point.name.clone()
        };
        let kept = self.change(env, |kept| {
            kept.points.insert(0, point);
            Ok(())
        });
        let line = if kept.is_err() {
            reason!("environment.line.point_failed", name = name)
        } else if all {
            reason!("environment.line.saved", name = name)
        } else {
            reason!("environment.line.saved_partly", name = name)
        };
        self.line(env, line);
        self.end(env);
    }

    /// Ends a save or a way back: busy no more, the steps kept to be read.
    fn end(&self, env: &str) {
        self.live(env, |live| live.busy = "");
        self.publish(env);
    }

    /// The processes the Environment's Servers run in `machine` now.
    fn served_in(&self, env: &str, machine: &str) -> Vec<i64> {
        let parts = self.find(env).map(|kept| kept.parts).unwrap_or_default();
        parts
            .iter()
            .filter_map(|id| self.runtime.get(id).ok())
            .filter(|s| {
                can(s, "server.copy")
                    && s.config().uses.get("host").map(String::as_str) == Some(machine)
            })
            .filter_map(|server| ask(&server, "service.list", json!({})).ok())
            .flat_map(|listed| {
                listed["services"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter(|each| each["state"] == "running")
                    .filter_map(|each| each["pid"].as_i64())
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    fn point_restore(self: &Arc<Self>, kept: &Kept, id: &str) -> Result<(), ApiFault> {
        self.busy(kept)?;
        let point = kept
            .points
            .iter()
            .find(|point| point.id == id)
            .cloned()
            .ok_or_else(|| ApiFault::new("not-found", format!("No point {id}.")))?;
        let (gearbox, sandboxes) = self.gearbox(kept);
        let plan = back_plan(&point, &gearbox, &sandboxes);
        let steps = plan
            .iter()
            .map(|what| self.say(what, &sandboxes, false))
            .collect();
        self.begin(kept, "going_back", steps);
        let conductor = Arc::clone(self);
        let env = kept.id.clone();
        thread::Builder::new()
            .name("beatboxd-environment".into())
            .spawn(move || conductor.run_back(&env, &point, &plan))
            .expect("a thread can be started");
        Ok(())
    }

    fn run_back(&self, env: &str, point: &Point, plan: &[Do]) {
        let folder = self.points_folder(env).join(&point.id);
        let restored: Vec<&String> = point.machines.iter().map(|m| &m.part).collect();
        let all = self.walk(env, plan, |what| {
            let get = |id: &String| {
                self.runtime
                    .get(id)
                    .map_err(|_| reason!("environment.step.gone"))
            };
            match what {
                Do::Stop(id) => get(id)?
                    .apply(Transition::Stop)
                    .map(|_| ())
                    .map_err(|error| {
                        reason!("environment.step.refused", detail = error.to_string())
                    }),
                Do::Network(id) => {
                    let network = get(id)?;
                    let state: Value = std::fs::read(folder.join(format!("{id}.json")))
                        .ok()
                        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                        .ok_or_else(|| reason!("environment.step.gone"))?;
                    turn_on(&self.runtime, &network)?;
                    ask(&network, "network.import", json!({"state": state})).map(|_| ())
                }
                Do::Machine(id) => {
                    let machine = get(id)?;
                    let taken = point
                        .machines
                        .iter()
                        .find(|m| &m.part == id)
                        .expect("planned from it");
                    turn_on(&self.runtime, &machine)?;
                    ask(&machine, "snapshot.restore", json!({"name": taken.name}))?;
                    if taken.pids.is_empty() {
                        return Ok(());
                    }
                    // Its Servers start their services again from scratch;
                    // the copies that came back with the memory would hold
                    // the same ports and files.
                    self.answered(env, &machine);
                    self.note(env, id, None);
                    let mut argv = vec![json!("-c"), json!(STOP_ALL), json!("sh")];
                    argv.extend(taken.pids.iter().map(|pid| json!(pid.to_string())));
                    ask(
                        &machine,
                        "process.execute",
                        json!({"command": "/bin/sh", "arguments": argv}),
                    )
                    .map(|_| ())
                }
                Do::Start(ids) => {
                    for id in ids {
                        let sandbox = get(id)?;
                        // A Server waits for the agent of a machine just put back.
                        if let Some(host) = sandbox.config().uses.get("host")
                            && restored.contains(&host)
                            && let Ok(machine) = self.runtime.get(host)
                            && machine.type_name() == "host"
                        {
                            self.answered(env, &machine);
                            self.note(env, host, None);
                        }
                        turn_on(&self.runtime, &sandbox)?;
                    }
                    Ok(())
                }
                Do::CopyBack(copies) => {
                    let mut first_no = None;
                    for copied in copies {
                        let back = get(&copied.part).and_then(|server| {
                            ask(
                                &server,
                                "server.copy_back",
                                json!({"service": copied.service, "copy": copied.copy, "first": false}),
                            )
                        });
                        if let Err(why) = back {
                            first_no = first_no.or(Some(why));
                        }
                    }
                    first_no.map_or(Ok(()), Err)
                }
                Do::Copies(_) => Ok(()),
            }
        });
        let name = if point.name.is_empty() {
            point.id.clone()
        } else {
            point.name.clone()
        };
        self.line(
            env,
            if all {
                reason!("environment.line.went_back", name = name)
            } else {
                reason!("environment.line.went_back_partly", name = name)
            },
        );
        self.end(env);
    }

    fn point_remove(&self, kept: &Kept, id: &str) -> Result<Kept, ApiFault> {
        self.busy(kept)?;
        let point = kept
            .points
            .iter()
            .find(|point| point.id == id)
            .cloned()
            .ok_or_else(|| ApiFault::new("not-found", format!("No point {id}.")))?;
        let mut later = Vec::new();
        for taken in &point.machines {
            let Ok(machine) = self.runtime.get(&taken.part) else {
                continue;
            };
            if !can(&machine, "snapshot.delete") {
                continue;
            }
            if !on(&machine)
                || ask(&machine, "snapshot.delete", json!({"name": taken.name})).is_err()
            {
                later.push(taken.clone());
            }
        }
        for copied in &point.copies {
            if let Ok(server) = self.runtime.get(&copied.part) {
                let _ = ask(
                    &server,
                    "server.copy_delete",
                    json!({"service": copied.service, "copy": copied.copy}),
                );
            }
        }
        let _ = std::fs::remove_dir_all(self.points_folder(&kept.id).join(&point.id));
        let kept = self.change(&kept.id, |kept| {
            kept.points.retain(|p| p.id != point.id);
            kept.drop_later.extend(later);
            Ok(())
        })?;
        self.publish(&kept.id);
        Ok(kept)
    }

    /// A machine that started drops the save points it kept for forgotten
    /// points.
    fn drop_waiting(&self, id: &str) {
        let Some(kept) = self
            .holding(id)
            .filter(|k| k.drop_later.iter().any(|t| t.part == id))
        else {
            return;
        };
        let Ok(machine) = self.runtime.get(id) else {
            return;
        };
        let dropped: Vec<Taken> = kept
            .drop_later
            .iter()
            .filter(|taken| taken.part == id)
            .filter(|taken| ask(&machine, "snapshot.delete", json!({"name": taken.name})).is_ok())
            .cloned()
            .collect();
        let _ = self.change(&kept.id, |kept| {
            kept.drop_later.retain(|taken| !dropped.contains(taken));
            Ok(())
        });
    }
}

impl Api {
    pub(crate) fn environment_point_save(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        let name = payload
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default();
        conductor.point_save(&kept, name, &Conductor::ids(&payload["leave_out"]))?;
        Ok(wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_point_restore(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        conductor.point_restore(&kept, payload["point"].as_str().unwrap_or_default())?;
        Ok(wire(&conductor.view(&kept)))
    }

    pub(crate) fn environment_point_remove(
        &self,
        payload: &Map<String, Value>,
    ) -> Result<Value, ApiFault> {
        let conductor = &self.environments;
        let kept = conductor.find(payload["id"].as_str().unwrap_or_default())?;
        let kept = conductor.point_remove(&kept, payload["point"].as_str().unwrap_or_default())?;
        Ok(wire(&conductor.view(&kept)))
    }
}
