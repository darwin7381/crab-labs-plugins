//! The limit on open files. One process holds the listening sockets, event streams, Onsen connections and child
//! pipes of every agent on the machine, and launchd starts a process with a soft limit of 256 (systemd: 1,024).
//! At start-up the soft limit is raised to the hard limit, at most 65,536. It is never lowered.

/// The most this process asks for.
const WANTED: u64 = 65_536;
/// macOS (`OPEN_MAX`): the most `setrlimit` is sure to accept there while the hard limit is unlimited.
const MACOS_OPEN_MAX: u64 = 10_240;

/// The soft limit to ask for under this hard limit.
fn wanted(hard: u64, unlimited: bool, macos: bool) -> u64 {
    if !unlimited {
        hard.min(WANTED)
    } else if macos {
        MACOS_OPEN_MAX
    } else {
        WANTED
    }
}

fn read() -> Option<libc::rlimit> {
    let mut now = libc::rlimit { rlim_cur: 0, rlim_max: 0 };
    (unsafe { libc::getrlimit(libc::RLIMIT_NOFILE, &mut now) } == 0).then_some(now)
}

/// Raises the soft limit on open files and logs the value before and after, once. Returns both.
pub fn raise_open_files() -> Option<(u64, u64)> {
    let Some(before) = read() else {
        tracing::error!("open files: the limit cannot be read ({})", std::io::Error::last_os_error());
        return None;
    };
    let (old, hard) = (before.rlim_cur as u64, before.rlim_max as u64);
    let unlimited = before.rlim_max == libc::RLIM_INFINITY;
    let want = wanted(hard, unlimited, cfg!(target_os = "macos"));
    // A finite hard limit above what the macOS kernel gives one process is refused whole: ask again for what it takes.
    for ask in [want, want.min(MACOS_OPEN_MAX)] {
        if ask <= old {
            break;
        }
        let set = libc::rlimit { rlim_cur: ask as libc::rlim_t, rlim_max: before.rlim_max };
        if unsafe { libc::setrlimit(libc::RLIMIT_NOFILE, &set) } == 0 {
            break;
        }
        tracing::warn!("open files: a soft limit of {ask} was refused ({})", std::io::Error::last_os_error());
    }
    let new = read().map(|l| l.rlim_cur as u64).unwrap_or(old);
    let hard = if unlimited { "unlimited".to_string() } else { hard.to_string() };
    tracing::info!("open files: soft limit {old} -> {new} (hard limit {hard})");
    Some((old, new))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_soft_limit_asked_for_is_the_hard_limit_capped() {
        assert_eq!(wanted(4_096, false, false), 4_096);
        assert_eq!(wanted(1_048_576, false, false), 65_536);
        assert_eq!(wanted(u64::MAX, true, false), 65_536);
        assert_eq!(wanted(u64::MAX, true, true), 10_240);
        assert_eq!(wanted(256, false, true), 256);
        assert_eq!(wanted(200_000, false, true), 65_536);
    }

    #[test]
    fn raising_never_lowers_and_reaches_what_was_asked() {
        let before = read().unwrap();
        let (old, new) = raise_open_files().unwrap();
        assert_eq!(old, before.rlim_cur as u64);
        assert!(new >= old);
        let want = wanted(before.rlim_max as u64, before.rlim_max == libc::RLIM_INFINITY, cfg!(target_os = "macos"));
        // Linux takes any soft limit up to the hard one; macOS may give less than a finite hard limit allows.
        if cfg!(target_os = "linux") {
            assert_eq!(new, want.max(old));
        }
        // A second call finds nothing left to raise.
        assert_eq!(raise_open_files().unwrap(), (new, new));
    }
}
