// ============================================================================
// FerrumOS - Process-tree revocation: the pure rules
// ============================================================================
// No kernel state here, only the rules `security::revoke` and the scheduler
// apply, so they can be tested on the host:
//
//   rustc --edition 2021 --test src/security/revoke_tree.rs -o <out> && <out>
//
// A task's `ancestors` are recorded once, at spawn: the parent's own list,
// then the parent. A pid is never reused within a boot (`process::create`
// only counts up), so a pid in the list keeps naming the same process after
// that process has exited, and a grandchild stays reachable from its
// grandparent when the process between them is gone.
// ============================================================================

extern crate alloc;

use alloc::string::String;
use alloc::vec::Vec;

/// Ancestors of a new task whose parent is `parent` (None for the kernel's
/// own context) with ancestors `parent_ancestors`, oldest first.
pub fn child_ancestors(parent: Option<u64>, parent_ancestors: &[u64]) -> Vec<u64> {
    let mut out = Vec::with_capacity(parent_ancestors.len() + 1);
    if let Some(parent) = parent {
        out.extend_from_slice(parent_ancestors);
        if !out.contains(&parent) {
            out.push(parent);
        }
    }
    out
}

/// Whether the task `id` with `ancestors` is `root` or below it.
pub fn in_tree(root: u64, id: u64, ancestors: &[u64]) -> bool {
    id == root || ancestors.contains(&root)
}

/// `granted` without any token in `revoked`. A task inherits its parent's
/// revoked tokens, so no spawn path (Exec, AppLaunch, a package launch) can
/// hand a revoked tree a token back, whatever the launcher's manifest says.
pub fn strip_revoked(granted: &[String], revoked: &[String]) -> Vec<String> {
    granted
        .iter()
        .filter(|token| !revoked.iter().any(|r| r == *token))
        .cloned()
        .collect()
}

/// Append `token` to `list` unless it is already there.
pub fn add_unique(list: &mut Vec<String>, token: &str) {
    if !list.iter().any(|t| t == token) {
        list.push(String::from(token));
    }
}

/// Union of two pid lists, first-seen order kept.
pub fn merge_ancestors(old: &[u64], new: &[u64]) -> Vec<u64> {
    let mut out = Vec::from(old);
    for pid in new {
        if !out.contains(pid) {
            out.push(*pid);
        }
    }
    out
}

/// Comma-separated pids for records ("" when empty).
pub fn pid_list(pids: &[u64]) -> String {
    let mut out = String::new();
    for (i, pid) in pids.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str(&alloc::format!("{}", pid));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    fn s(list: &[&str]) -> Vec<String> {
        list.iter().map(|t| String::from(*t)).collect()
    }

    #[test]
    fn lineage_follows_parent_chain() {
        let a = child_ancestors(None, &[]);
        assert!(a.is_empty());
        let b = child_ancestors(Some(5), &a);
        assert_eq!(b, vec![5]);
        let c = child_ancestors(Some(6), &b);
        assert_eq!(c, vec![5, 6]);
        // A parent already in its own list (a re-registered pid) is not doubled.
        assert_eq!(child_ancestors(Some(5), &[5]), vec![5]);
    }

    #[test]
    fn grandchild_reachable_after_middle_exits() {
        // 5 -> 6 -> 7, then 6 exits and is reaped: the tree of 5 is {5, 7}.
        let live: Vec<(u64, Vec<u64>)> = vec![(5, vec![]), (7, vec![5, 6]), (9, vec![]), (10, vec![9])];
        let hit: Vec<u64> = live.iter().filter(|(id, anc)| in_tree(5, *id, anc)).map(|(id, _)| *id).collect();
        assert_eq!(hit, vec![5, 7]);
        // Revoking the middle pid that has exited still reaches its child.
        let hit6: Vec<u64> = live.iter().filter(|(id, anc)| in_tree(6, *id, anc)).map(|(id, _)| *id).collect();
        assert_eq!(hit6, vec![7]);
        // Siblings and other trees are untouched.
        assert!(!in_tree(5, 9, &[]));
        assert!(!in_tree(5, 10, &[9]));
    }

    #[test]
    fn revoked_tokens_are_stripped_from_new_children() {
        let granted = s(&["cap:crypto:rng", "cap:fs:read"]);
        assert_eq!(strip_revoked(&granted, &s(&["cap:crypto:rng"])), s(&["cap:fs:read"]));
        assert_eq!(strip_revoked(&granted, &[]), granted);
        // Exact names only: no prefix match.
        assert_eq!(strip_revoked(&s(&["cap:crypto:rng2"]), &s(&["cap:crypto:rng"])), s(&["cap:crypto:rng2"]));
    }

    #[test]
    fn helpers() {
        let mut list = s(&["a"]);
        add_unique(&mut list, "a");
        add_unique(&mut list, "b");
        assert_eq!(list, s(&["a", "b"]));
        assert_eq!(merge_ancestors(&[1, 2], &[2, 3]), vec![1, 2, 3]);
        assert_eq!(pid_list(&[]), "");
        assert_eq!(pid_list(&[4, 12]), "4,12");
    }
}
