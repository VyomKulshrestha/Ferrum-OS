//! Order gate design 6.3 (revision 4): a gate with pending two-step state
//! drops a pid's entries when that pid exits. Engineer E.

use gate_core::nonce::{NonceError, NonceTable, Pending, NONCE_LEN};

#[derive(Clone, Debug)]
struct E {
    n: [u8; NONCE_LEN],
    pid: u64,
}

impl Pending for E {
    fn nonce(&self) -> &[u8; NONCE_LEN] {
        &self.n
    }
    fn pid(&self) -> u64 {
        self.pid
    }
    fn created_tick(&self) -> u64 {
        0
    }
}

fn e(b: u8, pid: u64) -> E {
    E { n: [b; NONCE_LEN], pid }
}

#[test]
fn drop_pid_removes_only_that_pids_entries_and_they_never_return() {
    let mut t: NonceTable<E> = NonceTable::new(1000);
    t.insert(e(1, 7)).unwrap();
    t.insert(e(2, 7)).unwrap();
    t.insert(e(3, 8)).unwrap();
    assert_eq!(t.drop_pid(7), 2);
    assert_eq!(t.pending_for(7), 0);
    assert_eq!(t.pending_for(8), 1);
    // A dropped nonce is spent (expired): it cannot be taken or re-issued.
    assert_eq!(t.take(7, &[1; NONCE_LEN], 1).unwrap_err(), NonceError::Expired);
    assert_eq!(t.insert(e(1, 9)).unwrap_err(), NonceError::Repeated);
    // The other pid's entry is untouched.
    assert!(t.take(8, &[3; NONCE_LEN], 1).is_ok());
    assert_eq!(t.drop_pid(7), 0);
}
