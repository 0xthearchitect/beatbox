//! Whose user a service runs as in its machine.
//!
//! A service that would otherwise run as root gets a system user of its
//! own, made the first time it starts. It owns its data folder and nothing
//! else, so it cannot write another service's data, and they cannot write
//! its. Only BeatBox's own definitions may say they look after this
//! themselves (`runs_as`): PostgreSQL and nginx already step down from root
//! on their own.

use serde::{Deserialize, Serialize};

/// Where each service's own data lives in its machine, by `_id`.
pub const DATA_ROOT: &str = "/var/lib/beatbox";

/// The longest user name `useradd` takes everywhere.
const LONGEST: usize = 32;

/// The user service `name` of Server `server` runs as: `bb-`, a piece of the
/// Server's id, so two Servers on one machine never share a user, and the
/// name, cut with a short hash when the whole would not fit.
pub fn user_for(server: &str, name: &str) -> String {
    let piece: String = server
        .trim_start_matches("sbx-")
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(6)
        .collect::<String>()
        .to_ascii_lowercase();
    // Service names are already lowercase letters, digits, `_` and `-`.
    let whole = format!("bb-{piece}-{name}");
    if whole.len() <= LONGEST {
        return whole;
    }
    // FNV-1a: stable across builds, which a std hasher is not.
    let hash = name.bytes().fold(0x811c_9dc5_u32, |hash, byte| {
        (hash ^ u32::from(byte)).wrapping_mul(0x0100_0193)
    });
    let room = LONGEST - format!("bb-{piece}--0000").len();
    format!("bb-{piece}-{}-{:04x}", &name[..room], hash & 0xffff)
}

/// The data folder of the service whose `_id` is `id`.
pub fn data_folder(id: &str) -> String {
    format!("{DATA_ROOT}/{id}")
}

/// Who a service ran as, as its machine said.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    /// The user's name.
    pub user: String,
    /// Whether it is the service's own; not when the machine's agent is not
    /// root, and the service runs as the agent's user, like everything else
    /// it starts.
    pub own: bool,
    /// Its data folder, and its home.
    pub home: String,
}

impl Account {
    /// `argv` run as this account: its own user and group and nothing of
    /// root's but opening ports below 1024, with no way back up through a
    /// setuid program. Nothing to add when it is not its own.
    pub fn wrap(&self, argv: &[String]) -> Vec<String> {
        if !self.own {
            return argv.to_vec();
        }
        let mut wrapped: Vec<String> = vec![
            "setpriv".into(),
            format!("--reuid={}", self.user),
            format!("--regid={}", self.user),
            "--init-groups".into(),
            "--no-new-privs".into(),
            "--inh-caps=+net_bind_service".into(),
            "--ambient-caps=+net_bind_service".into(),
            "--".into(),
            // setpriv keeps root's environment; a program that writes to
            // its home would try root's.
            "env".into(),
            format!("HOME={}", self.home),
            format!("USER={}", self.user),
            format!("LOGNAME={}", self.user),
            format!("DATA_DIR={}", self.home),
        ];
        wrapped.extend(argv.iter().cloned());
        wrapped
    }
}

/// Whether a definition's file at `path` stays inside what service `id`
/// owns: its data folder and its folder under `/etc/beatbox`. A definition
/// from elsewhere writes nowhere else, as root writes it.
pub fn inside(id: &str, path: &str) -> bool {
    let normal = !path
        .split('/')
        .any(|segment| segment == ".." || segment == ".");
    normal
        && [data_folder(id), format!("/etc/beatbox/{id}")]
            .iter()
            .any(|folder| {
                path.strip_prefix(folder.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
            })
}

#[cfg(test)]
mod tests {
    use super::{Account, inside, user_for};

    #[test]
    fn a_user_name_fits_and_two_servers_never_share_one() {
        assert_eq!(user_for("sbx-e79d66d67ebb", "email"), "bb-e79d66-email");
        assert_ne!(
            user_for("sbx-aaaaaa000000", "site"),
            user_for("sbx-bbbbbb000000", "site")
        );
        let long = "a-name-far-longer-than-a-user-may-be-x";
        let made = user_for("sbx-e79d66d67ebb", long);
        assert!(made.len() <= 32, "{made}");
        assert_ne!(
            made,
            user_for("sbx-e79d66d67ebb", "a-name-far-longer-than-a-user-may-be-y")
        );
    }

    #[test]
    fn its_own_account_keeps_only_the_low_ports() {
        let account = Account {
            user: "bb-1-site".into(),
            own: true,
            home: "/var/lib/beatbox/x".into(),
        };
        let wrapped = account.wrap(&["python3".into(), "app.py".into()]);
        assert_eq!(wrapped[0], "setpriv");
        assert!(wrapped.contains(&"--no-new-privs".to_owned()));
        assert!(wrapped.contains(&"DATA_DIR=/var/lib/beatbox/x".to_owned()));
        assert_eq!(wrapped[wrapped.len() - 2..], ["python3", "app.py"]);
        let agent = Account {
            own: false,
            ..account
        };
        assert_eq!(agent.wrap(&["python3".into()]), ["python3"]);
    }

    #[test]
    fn files_stay_in_its_own_folders() {
        let id = "sbx-1-site";
        assert!(inside(id, "/var/lib/beatbox/sbx-1-site/page/index.html"));
        assert!(inside(id, "/etc/beatbox/sbx-1-site/run.py"));
        assert!(!inside(id, "/etc/beatbox/sbx-1-site"));
        assert!(!inside(id, "/etc/beatbox/sbx-1-site-other/x"));
        assert!(!inside(id, "/var/lib/beatbox/sbx-1-site/../sbx-2/x"));
        assert!(!inside(id, "/etc/sudoers.d/x"));
        assert!(!inside(id, "/tmp/x"));
    }
}
