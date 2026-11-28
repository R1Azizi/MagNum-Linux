use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{SystemTime, UNIX_EPOCH},
};

pub const ADMISSION_MS: u64 = 15_000;

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Key {
    pub owner: String,
    pub run: String,
}

struct Lease {
    key: Key,
    workspace: String,
    ready: bool,
    busy: bool,
    closing: bool,
    cancelled: Arc<AtomicBool>,
}

#[derive(Default)]
struct Slot {
    current: Option<Lease>,
    // A cleanup can arrive before its begin. Live tombstones expire after the admission window.
    ended: Vec<(Key, u64)>,
    admission_blocked_until: u64,
}

#[derive(Clone, Default)]
pub struct Leases(Arc<Mutex<Slot>>);

pub struct Permit {
    leases: Leases,
    key: Key,
    pub workspace: String,
    pub cancelled: Arc<AtomicBool>,
    preparing: bool,
}

impl Leases {
    pub fn begin(
        &self,
        key: Key,
        workspace: String,
        deadline: u64,
    ) -> Result<Permit, &'static str> {
        let mut slot = self.0.lock().unwrap();
        let time = now();
        if deadline <= time || deadline > time + ADMISSION_MS {
            return Err("Android run admission expired.");
        }
        slot.ended.retain(|(_, expires)| *expires > time);
        if time < slot.admission_blocked_until || slot.ended.iter().any(|(id, _)| id == &key) {
            return Err("Android run was already closed.");
        }
        if slot.current.is_some() {
            return Err("An Android run is active or settling. Wait for cleanup.");
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        slot.current = Some(Lease {
            key: key.clone(),
            workspace: workspace.clone(),
            ready: false,
            busy: true,
            closing: false,
            cancelled: cancelled.clone(),
        });
        Ok(Permit {
            leases: self.clone(),
            key,
            workspace,
            cancelled,
            preparing: true,
        })
    }

    pub fn admit(&self, key: Key, cleanup: bool, deadline: u64) -> Result<Permit, &'static str> {
        let mut slot = self.0.lock().unwrap();
        let lease = slot
            .current
            .as_mut()
            .filter(|lease| lease.key == key)
            .ok_or("The Android run has ended.")?;
        if deadline <= now()
            || !lease.ready
            || lease.busy
            || lease.closing
            || (!cleanup && lease.cancelled.load(Ordering::Acquire))
        {
            return Err("The Android run is busy, expired, or stopping.");
        }
        lease.busy = true;
        Ok(Permit {
            leases: self.clone(),
            key,
            workspace: lease.workspace.clone(),
            cancelled: lease.cancelled.clone(),
            preparing: false,
        })
    }

    pub fn stop(&self, key: &Key, end: bool) {
        let mut slot = self.0.lock().unwrap();
        if end {
            let time = now();
            slot.ended.retain(|(_, expires)| *expires > time);
            if !slot.ended.iter().any(|(id, _)| id == key) {
                if slot.ended.len() < 128 {
                    slot.ended.push((key.clone(), time + ADMISSION_MS));
                } else {
                    slot.admission_blocked_until = time + ADMISSION_MS;
                }
            }
        }
        if let Some(lease) = slot.current.as_mut().filter(|lease| &lease.key == key) {
            lease.cancelled.store(true, Ordering::Release);
            lease.closing |= end;
            if lease.closing && !lease.busy {
                slot.current = None;
            }
        }
    }

    pub fn status(&self) -> Option<(Key, &'static str)> {
        let slot = self.0.lock().unwrap();
        let lease = slot.current.as_ref()?;
        let phase = if lease.closing {
            "settling"
        } else if lease.cancelled.load(Ordering::Acquire) {
            "stop_requested"
        } else if !lease.ready {
            "preparing"
        } else if lease.busy {
            "busy"
        } else {
            "active"
        };
        Some((lease.key.clone(), phase))
    }
}

impl Permit {
    pub fn finish_begin(&mut self, deadline: u64) -> Result<(), &'static str> {
        let mut slot = self.leases.0.lock().unwrap();
        let lease = slot
            .current
            .as_mut()
            .filter(|lease| lease.key == self.key)
            .ok_or("The Android run has ended.")?;
        if deadline <= now() || self.cancelled.load(Ordering::Acquire) {
            return Err("Android run preparation stopped or expired.");
        }
        lease.ready = true;
        Ok(())
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        let mut slot = self.leases.0.lock().unwrap();
        if let Some(lease) = slot.current.as_mut().filter(|lease| lease.key == self.key) {
            lease.busy = false;
            if lease.closing || (self.preparing && !lease.ready) {
                slot.current = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(run: &str) -> Key {
        Key {
            owner: "owner".into(),
            run: run.into(),
        }
    }

    #[test]
    fn end_before_begin_and_expired_begin_cannot_resurrect_a_lease() {
        let slot = Leases::default();
        slot.stop(&key("a"), true);
        assert!(slot.begin(key("a"), "".into(), now() + 1000).is_err());
        assert!(slot.begin(key("b"), "".into(), now()).is_err());
        assert!(slot.status().is_none());
    }

    #[test]
    fn simultaneous_starts_admit_one_owner() {
        let slot = Leases::default();
        let gate = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            let racers = (0..8)
                .map(|index| {
                    let gate = &gate;
                    let slot = &slot;
                    scope.spawn(move || {
                        gate.wait();
                        slot.begin(key(&index.to_string()), "".into(), now() + 1000)
                            .ok()
                    })
                })
                .collect::<Vec<_>>();
            let permits = racers
                .into_iter()
                .filter_map(|thread| thread.join().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(permits.len(), 1);
            assert_eq!(slot.status().unwrap().1, "preparing");
        });
        assert!(slot.status().is_none());
    }

    #[test]
    fn preparation_reserves_immediately_and_stop_waits_for_its_permit() {
        let slot = Leases::default();
        let mut permit = slot.begin(key("a"), "root".into(), now() + 1000).unwrap();
        assert_eq!(slot.status().unwrap().1, "preparing");
        assert!(slot.begin(key("b"), "".into(), now() + 1000).is_err());
        slot.stop(&key("a"), true);
        assert_eq!(slot.status().unwrap().1, "settling");
        assert!(permit.finish_begin(now() + 1000).is_err());
        drop(permit);
        assert!(slot.status().is_none());
    }

    #[test]
    fn executing_work_holds_the_lease_through_stop_end_and_owner_reload() {
        let slot = Leases::default();
        let mut begin = slot.begin(key("a"), "root".into(), now() + 1000).unwrap();
        begin.finish_begin(now() + 1000).unwrap();
        drop(begin);
        let dispatch = slot.admit(key("a"), false, now() + 1000).unwrap();
        assert_eq!(dispatch.workspace, "root");
        assert!(slot.admit(key("a"), false, now() + 1000).is_err());
        slot.stop(&key("a"), false);
        assert!(dispatch.cancelled.load(Ordering::Acquire));
        assert_eq!(slot.status().unwrap().1, "stop_requested");
        slot.clone().stop(&key("a"), true);
        assert_eq!(slot.status().unwrap().1, "settling");
        let mut other = key("a");
        other.owner = "new owner".into();
        assert!(slot.begin(other.clone(), "".into(), now() + 1000).is_err());
        drop(dispatch);
        let mut next = slot.begin(other.clone(), "".into(), now() + 1000).unwrap();
        next.finish_begin(now() + 1000).unwrap();
        drop(next);
        slot.stop(&key("a"), true);
        assert_eq!(slot.status().unwrap(), (other, "active"));
    }
}
