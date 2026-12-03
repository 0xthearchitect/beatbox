//! What one service may use of its machine.
//!
//! The machine keeps them, not BeatBox: the service runs in its own
//! systemd scope, and the kernel holds the scope to its memory, processor
//! and process count. A machine without systemd can't, and a service with
//! limits is then refused rather than started without them.

use beatbox_engine::{Reason, reason};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The least memory a service may be held to, in MB. Less than this and
/// most programs can't even load.
pub const LEAST_MEMORY_MB: u64 = 32;
/// The most, in MB: 1 TB, far past any machine BeatBox makes.
pub const MOST_MEMORY_MB: u64 = 1 << 20;
/// The least processor, in cores: a tenth.
pub const LEAST_CPU: f64 = 0.1;
/// The most processor, in cores.
pub const MOST_CPU: f64 = 256.0;
/// The fewest processes at once: a shell and what it starts.
pub const LEAST_TASKS: u64 = 4;
/// The most processes at once.
pub const MOST_TASKS: u64 = 1_000_000;

/// A service's limits; `None` is no limit.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct Limits {
    /// Memory, in MB, swap included: past it the kernel stops the service.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory_mb: Option<u64>,
    /// Processor, in cores: 0.5 is half of one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cpu: Option<f64>,
    /// Processes and threads at once.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tasks: Option<u64>,
}

impl Limits {
    /// Whether it limits anything.
    pub fn any(&self) -> bool {
        self.memory_mb.is_some() || self.cpu.is_some() || self.tasks.is_some()
    }

    /// The limits given as `{memory_mb, cpu, tasks}`, each a number or null
    /// for none. One out of bounds refuses them all, naming it.
    pub fn from_value(value: &Value) -> Result<Self, Reason> {
        let Some(given) = value.as_object() else {
            return Err(reason!("server.bad_limit", limit = "limits"));
        };
        let bad = |limit: &str| reason!("server.bad_limit", limit = limit);
        let mut limits = Self::default();
        for (key, value) in given {
            if value.is_null() {
                continue;
            }
            match key.as_str() {
                "memory_mb" => {
                    limits.memory_mb = Some(
                        value
                            .as_u64()
                            .filter(|mb| (LEAST_MEMORY_MB..=MOST_MEMORY_MB).contains(mb))
                            .ok_or_else(|| bad(key))?,
                    );
                }
                "cpu" => {
                    limits.cpu = Some(
                        value
                            .as_f64()
                            .filter(|cores| (LEAST_CPU..=MOST_CPU).contains(cores))
                            .ok_or_else(|| bad(key))?,
                    );
                }
                "tasks" => {
                    limits.tasks = Some(
                        value
                            .as_u64()
                            .filter(|n| (LEAST_TASKS..=MOST_TASKS).contains(n))
                            .ok_or_else(|| bad(key))?,
                    );
                }
                _ => return Err(bad(key)),
            }
        }
        Ok(limits)
    }

    /// What `argv` runs under so the machine keeps these: `systemd-run`,
    /// which makes a scope and then becomes the program, so its pid is the
    /// service's. Memory and process counting is on even without limits,
    /// so what it uses can be shown; processor time is counted on cgroup v2
    /// whatever is set, and newer systemd refuses to be told so.
    pub fn scope(&self, id: &str) -> Vec<String> {
        let mut under: Vec<String> = [
            "systemd-run",
            "--scope",
            "--quiet",
            "--collect",
            "-p",
            "MemoryAccounting=yes",
            "-p",
            "TasksAccounting=yes",
        ]
        .map(str::to_owned)
        .to_vec();
        under.push(format!("--description=BeatBox service {id}"));
        let mut property = |value: String| under.extend(["-p".to_owned(), value]);
        if let Some(mb) = self.memory_mb {
            property(format!("MemoryMax={mb}M"));
            // Swap would let it go past its memory, only slower.
            property("MemorySwapMax=0".to_owned());
        }
        if let Some(cores) = self.cpu {
            // CPUQuota counts in percent of one core.
            property(format!("CPUQuota={}%", (cores * 100.0).round()));
        }
        if let Some(tasks) = self.tasks {
            property(format!("TasksMax={tasks}"));
        }
        under.push("--".to_owned());
        under
    }
}

#[cfg(test)]
mod tests {
    use super::Limits;
    use serde_json::json;

    #[test]
    fn limits_in_bounds_are_kept_and_the_rest_refused_by_name() {
        let limits =
            Limits::from_value(&json!({"memory_mb": 512, "cpu": 0.5, "tasks": null})).unwrap();
        assert_eq!(limits.memory_mb, Some(512));
        assert_eq!(limits.cpu, Some(0.5));
        assert_eq!(limits.tasks, None);
        assert!(Limits::from_value(&json!({})).unwrap() == Limits::default());
        for (given, named) in [
            (json!({"memory_mb": 8}), "memory_mb"),
            (json!({"memory_mb": "512"}), "memory_mb"),
            (json!({"cpu": 0}), "cpu"),
            (json!({"tasks": 1}), "tasks"),
            (json!({"disk": 1}), "disk"),
        ] {
            let why = Limits::from_value(&given).unwrap_err();
            assert_eq!(why.code, "server.bad_limit");
            assert_eq!(why.values["limit"], named);
        }
    }

    #[test]
    fn the_scope_holds_what_was_set_and_ends_before_the_program() {
        let scope = Limits {
            memory_mb: Some(128),
            cpu: Some(0.5),
            tasks: Some(64),
        }
        .scope("srv-site");
        assert_eq!(scope[..2], ["systemd-run", "--scope"]);
        for property in [
            "MemoryMax=128M",
            "MemorySwapMax=0",
            "CPUQuota=50%",
            "TasksMax=64",
        ] {
            assert!(scope.iter().any(|word| word == property), "{property}");
        }
        assert_eq!(scope.last().unwrap(), "--");
        let open = Limits::default().scope("srv-site");
        assert!(
            !open
                .iter()
                .any(|word| word.contains("Max=") || word.contains("Quota"))
        );
    }
}
