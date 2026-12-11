//! An Environment: sandboxes that run as one machine.
//!
//! This crate is the plan, not the conductor. Given the parts and which of
//! them are on, it says what to start or stop and in what order, what stops
//! with a part that went, and whether it all fits. Nothing here touches a
//! sandbox: the daemon carries the plans out through the same doors as any
//! other caller, so the engine stays the one owner of every lifecycle.
//!
//! Who drives whom isn't stored here. The caller reads it off what already
//! wires the sandboxes together (a Server's `uses`, a machine's cable), so
//! there is one truth and not two.

use std::collections::{BTreeMap, BTreeSet};

use beatbox_engine::{Reason, ResourceKind, Resources, reason};

/// One sandbox in an Environment.
#[derive(Debug, Clone, PartialEq)]
pub struct Part {
    /// The sandbox's id.
    pub id: String,
    /// What the person calls it, for refusals.
    pub name: String,
    /// The ids of the parts that must be on for this one to run: a machine's
    /// network, a Server's machine and network.
    pub driven_by: Vec<String>,
    /// What it may use when on: a machine's memory and cores, not what it
    /// happens to use now. The ceiling is checked against this.
    pub allotment: Resources,
}

/// The parts, drivers always before what they drive.
#[derive(Debug, Clone)]
pub struct Gearbox {
    parts: Vec<Part>,
}

impl Gearbox {
    /// The parts in an order that starts them safely, or why they can't be
    /// one Environment: a part driven by something outside it, or a loop.
    ///
    /// Parts that don't depend on each other keep the order they came in, so
    /// the same Environment always starts the same way.
    pub fn new(parts: Vec<Part>) -> Result<Self, Reason> {
        let ids: BTreeSet<&str> = parts.iter().map(|p| p.id.as_str()).collect();
        for part in &parts {
            if let Some(driver) = part.driven_by.iter().find(|d| !ids.contains(d.as_str())) {
                return Err(reason!(
                    "environment.driver_missing",
                    part = part.name,
                    driver = driver
                ));
            }
        }
        let mut left = parts;
        let mut placed: Vec<Part> = Vec::with_capacity(left.len());
        while !left.is_empty() {
            let ready = left.iter().position(|part| {
                part.driven_by
                    .iter()
                    .all(|d| placed.iter().any(|p| &p.id == d))
            });
            // Peers are fixed at creation and a network drives nothing, so a
            // loop can't be built today. Refused rather than spun on, should
            // a new kind of link ever make one.
            let Some(at) = ready else {
                return Err(reason!("environment.cycle", part = left[0].name));
            };
            placed.push(left.remove(at));
        }
        Ok(Self { parts: placed })
    }

    /// Every part, drivers first.
    pub fn parts(&self) -> &[Part] {
        &self.parts
    }

    /// The part with this id.
    pub fn part(&self, id: &str) -> Option<&Part> {
        self.parts.iter().find(|p| p.id == id)
    }

    /// What starting the Environment does: every part that is off, drivers
    /// first. A part in `leave_off` stays off, and so does everything it
    /// drives ("Start without sales").
    pub fn start(&self, on: impl Fn(&str) -> bool, leave_off: &[&str]) -> Vec<&Part> {
        let mut skipped = BTreeSet::new();
        for id in leave_off {
            skipped.extend(self.below(id));
        }
        self.parts
            .iter()
            .filter(|p| !on(&p.id) && !skipped.contains(p.id.as_str()))
            .collect()
    }

    /// What stopping the Environment does: every part that is on, what is
    /// driven before what drives it.
    pub fn stop(&self, on: impl Fn(&str) -> bool) -> Vec<&Part> {
        self.parts.iter().rev().filter(|p| on(&p.id)).collect()
    }

    /// What starting `id` on its own takes: every part above it that is off,
    /// then it. Empty when it is already on.
    pub fn chain(&self, id: &str, on: impl Fn(&str) -> bool) -> Vec<&Part> {
        let above = self.above(id);
        self.parts
            .iter()
            .filter(|p| above.contains(p.id.as_str()) && !on(&p.id))
            .collect()
    }

    /// Whether `id` may start now, or the first part above it that is off.
    pub fn may_start(&self, id: &str, on: impl Fn(&str) -> bool) -> Result<(), Reason> {
        let Some(part) = self.part(id) else {
            return Ok(());
        };
        match part.driven_by.iter().find(|d| !on(d)) {
            Some(driver) => Err(reason!(
                "environment.driver_off",
                part = part.name,
                driver = self.name(driver)
            )),
            None => Ok(()),
        }
    }

    /// What stops because `id` stopped: every part below it that is still
    /// on, the deepest first.
    pub fn cascade(&self, id: &str, on: impl Fn(&str) -> bool) -> Vec<&Part> {
        let below = self.below(id);
        self.parts
            .iter()
            .rev()
            .filter(|p| p.id != id && below.contains(p.id.as_str()) && on(&p.id))
            .collect()
    }

    /// `id` and everything it drives, all the way down. One pass is enough
    /// because a driver always comes before what it drives.
    fn below<'a>(&'a self, id: &'a str) -> BTreeSet<&'a str> {
        let mut found = BTreeSet::from([id]);
        for part in &self.parts {
            if part.driven_by.iter().any(|d| found.contains(d.as_str())) {
                found.insert(&part.id);
            }
        }
        found
    }

    /// `id` and everything that drives it, all the way up: the same pass,
    /// backwards.
    fn above<'a>(&'a self, id: &'a str) -> BTreeSet<&'a str> {
        let mut found = BTreeSet::from([id]);
        for part in self.parts.iter().rev() {
            if found.contains(part.id.as_str()) {
                found.extend(part.driven_by.iter().map(String::as_str));
            }
        }
        found
    }

    fn name(&self, id: &str) -> String {
        self.part(id)
            .map_or_else(|| id.to_owned(), |p| p.name.clone())
    }
}

/// What these parts may use together.
pub fn need<'a>(parts: impl IntoIterator<Item = &'a Part>) -> Resources {
    parts
        .into_iter()
        .fold(Resources::default(), |sum, p| sum.plus(&p.allotment))
}

/// How much the whole Environment may use. A kind left out has no limit,
/// which is not how [`Resources`] reads a missing kind (as none), hence its
/// own type.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Ceiling {
    limits: BTreeMap<ResourceKind, f64>,
}

impl Ceiling {
    /// No limit on anything.
    pub fn none() -> Self {
        Self::default()
    }

    /// The same, with `kind` held to `amount`, in the engine's units
    /// (mebibytes, cores).
    #[must_use]
    pub fn with(mut self, kind: ResourceKind, amount: f64) -> Self {
        self.limits.insert(kind, amount);
        self
    }

    /// The limit on `kind`, if there is one.
    pub fn limit(&self, kind: ResourceKind) -> Option<f64> {
        self.limits.get(&kind).copied()
    }
}

/// Whether `starting` may start next to what is already `on`.
///
/// The ceiling is a gate, not a cage: it is checked against what each part
/// may use, before anything starts, the same way on every system. The
/// computer's free memory is checked for what starts now only, since what is
/// on already holds its share. `name` is the Environment's, for the reason.
pub fn admit(
    name: &str,
    starting: &Resources,
    on: &Resources,
    free_memory_mb: Option<f64>,
    ceiling: &Ceiling,
) -> Result<(), Reason> {
    let total = on.plus(starting);
    let over = |kind| ceiling.limit(kind).filter(|limit| total.get(kind) > *limit);
    if let Some(limit) = over(ResourceKind::Memory) {
        return Err(reason!(
            "environment.over_memory",
            name = name,
            need = gigabytes(total.get(ResourceKind::Memory)),
            limit = gigabytes(limit)
        ));
    }
    if let Some(limit) = over(ResourceKind::Cpu) {
        return Err(reason!(
            "environment.over_cpu",
            name = name,
            need = plain(total.get(ResourceKind::Cpu)),
            limit = plain(limit)
        ));
    }
    if let Some(limit) = over(ResourceKind::Storage) {
        return Err(reason!(
            "environment.over_storage",
            name = name,
            need = gigabytes(total.get(ResourceKind::Storage)),
            limit = gigabytes(limit)
        ));
    }
    let wanted = starting.get(ResourceKind::Memory);
    if let Some(free) = free_memory_mb.filter(|free| wanted > *free) {
        return Err(reason!(
            "environment.no_room",
            need = gigabytes(wanted),
            free = gigabytes(free.max(0.0))
        ));
    }
    Ok(())
}

/// Mebibytes as gigabytes for a sentence, as the Host writes them: `7.1`, `6`.
fn gigabytes(mebibytes: f64) -> String {
    plain(mebibytes / 1024.0)
}

/// One decimal at most, none when it is whole.
fn plain(value: f64) -> String {
    let text = format!("{value:.1}");
    text.trim_end_matches('0').trim_end_matches('.').to_owned()
}
