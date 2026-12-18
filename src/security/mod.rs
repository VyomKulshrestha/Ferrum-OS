// ============================================================================
// FerrumOS - Capability-Based Security Subsystem
// ============================================================================
// Implements a deny-by-default capability-based permission model.
// Every action requires an explicit capability token.
// ============================================================================

extern crate alloc;

pub mod rand;
pub mod revoke;
pub mod revoke_tree;
pub mod time;

use alloc::string::{String, ToString};
use alloc::vec::Vec;
use spin::Mutex;

/// A capability token representing a specific permission
#[derive(Debug, Clone)]
pub struct Capability {
    pub id: u64,
    pub name: String,
    pub description: String,
    /// Resource pattern this capability grants access to
    pub resource: String,
    /// Whether this capability can be delegated to child processes
    pub delegatable: bool,
}

/// Security policy enforcement state
struct SecurityState {
    capabilities: Vec<Capability>,
    next_id: u64,
    sandbox_enabled: bool,
}

static SECURITY: Mutex<SecurityState> = Mutex::new(SecurityState {
    capabilities: Vec::new(),
    next_id: 1,
    sandbox_enabled: false,
});

/// Initialize the security subsystem with default capabilities
pub fn init() {
    let mut state = SECURITY.lock();
    state.sandbox_enabled = true;

    // Register system-level capabilities
    let default_caps = [
        ("cap:system:all", "Full System Access", "system:*", true),
        ("cap:fs:read", "Filesystem Read", "fs:read:*", true),
        ("cap:fs:write", "Filesystem Write", "fs:write:*", true),
        (
            "cap:pkg:manage",
            "Package Repository Management",
            "pkg:manage",
            false,
        ),
        ("cap:pkg:request", "Package Manager Requests", "pkg:request", true),
        ("cap:app:launch", "Trusted App Launcher Requests", "app:launch", true),
        (
            "cap:desktop:configure",
            "Desktop Preference Configuration",
            "desktop:configure",
            true,
        ),
        ("cap:process:spawn", "Process Spawn", "process:spawn", true),
        ("cap:process:kill", "Process Kill", "process:kill:*", false),
        // Listening is delegatable only to a child that explicitly requests
        // the token and whose parent already holds it. Ordinary apps do not,
        // while init can grant it to the compiled-in Heliox service.
        ("cap:net:listen", "Network Listen", "net:listen:*", true),
        ("cap:net:connect", "Network Connect", "net:connect:*", true),
        (
            "cap:service:register",
            "Service Registration",
            "service:register",
            false,
        ),
        ("cap:audit:read", "Audit Log Read", "audit:read", false),
        ("cap:audit:write", "Append Audit Events", "audit:write", true),
        (
            "cap:memory:alloc",
            "Memory Allocation",
            "memory:alloc:*",
            true,
        ),
        ("cap:ipc:send", "IPC Send", "ipc:send:*", true),
        (
            "cap:ipc:receive",
            "Owned IPC Mailbox Receive",
            "ipc:receive:*",
            true,
        ),
        (
            "cap:agent:control",
            "Agent Runtime Control",
            "agent:*",
            false,
        ),
        (
            "cap:heliox:neural",
            "Paired Neural Intent Mediation",
            "heliox:neural:*",
            true,
        ),
        ("cap:audio:play", "Audio Playback", "audio:play", true),
        ("cap:audio:record", "Audio Recording", "audio:record", true),
        (
            "cap:input:inject",
            "Input Injection",
            "input:inject:*",
            true,
        ),
        (
            "cap:input:read",
            "Raw Input Observation",
            "input:read:*",
            true,
        ),
        (
            "cap:screen:read",
            "Screen Observation",
            "screen:read:*",
            true,
        ),
        (
            "cap:system:observe",
            "System State Observation",
            "system:observe",
            true,
        ),
        (
            "cap:camera:read",
            "Camera Frame Access",
            "camera:read:*",
            true,
        ),
        (
            "cap:quota:exempt",
            "Quota Exemption",
            "quota:exempt:*",
            true,
        ),
        (
            "cap:confirmation:bypass",
            "Confirmation Gating Bypass",
            "confirmation:bypass:*",
            true,
        ),
        (
            "cap:system:kexec",
            "Kernel Hot-Reload Execution",
            "system:kexec",
            true,
        ),
        ("cap:hud:overlay", "HUD Overlay Access", "hud:*", true),
        ("cap:mem:mmap", "Memory Map File", "memory:mmap:*", true),
        (
            "cap:crypto:rng",
            "Cryptographic Randomness Access",
            "crypto:rng",
            true,
        ),
        ("cap:net:tls", "Network TLS Access", "net:tls:*", true),
        (
            "cap:gui:window",
            "GUI App Window Creation",
            "gui:window:*",
            true,
        ),
        (
            "cap:clipboard:read",
            "Clipboard Read",
            "clipboard:read",
            true,
        ),
        (
            "cap:clipboard:write",
            "Clipboard Write",
            "clipboard:write",
            true,
        ),
        (
            "cap:notification:post",
            "Post Desktop Notifications",
            "notification:post",
            true,
        ),
        (
            "cap:notification:read",
            "Read Desktop Notifications",
            "notification:read",
            true,
        ),
        (
            "cap:notification:manage",
            "Manage Desktop Notifications",
            "notification:manage",
            true,
        ),
        // Ledger gate (design 4.2): not delegatable, and checked by the
        // ledger calls as an exact token, so `cap:system:all` does not grant
        // it. Only `ledger run` gives it to a process.
        (
            "cap:ledger:sign",
            "XRPL Testnet Payment Signing",
            "ledger:sign",
            false,
        ),
        // Order gate (design 6.1): neither is delegatable, so no generic
        // spawn path (Exec, PackageLaunch) passes them on; calls 71, 73 and
        // 74 check them as exact tokens, so `cap:system:all` grants neither.
        // Only `order run` and call 73 give them to a process.
        (
            "cap:order:sign",
            "Exchange Order Signing (Binance Spot Testnet)",
            "order:sign",
            false,
        ),
        (
            "cap:order:tighten",
            "Exchange Order Limits: Tighten Only",
            "order:tighten",
            false,
        ),
    ];

    for (name, desc, resource, delegatable) in &default_caps {
        let id = state.next_id;
        state.next_id += 1;
        state.capabilities.push(Capability {
            id,
            name: name.to_string(),
            description: desc.to_string(),
            resource: resource.to_string(),
            delegatable: *delegatable,
        });
    }
}

/// List all registered capabilities
pub fn list_capabilities() -> Vec<Capability> {
    SECURITY.lock().capabilities.clone()
}

/// Does a registered capability `grant` cover the `requested` resource?
///
/// Resource names are segment-structured: ':' separates capability segments and
/// '/' separates filesystem path segments. '.' is deliberately NOT a separator
/// because it appears inside hostnames. A grant therefore matches only when it
/// equals the request, meets it at a segment boundary, or ends in an explicit
/// '*' wildcard - never as a bare string prefix. Bare-prefix matching would let
/// a grant for `fs:read:/pub` authorize `fs:read:/public-secrets`, or a grant
/// for `net:connect:api.internal` authorize `net:connect:api.internal.evil.com`.
fn resource_grant_covers(grant: &str, requested: &str) -> bool {
    const BOUNDARY: &[char] = &[':', '/'];
    if let Some(prefix) = grant.strip_suffix('*') {
        if !requested.starts_with(prefix) {
            return false;
        }
        let rest = &requested[prefix.len()..];
        prefix.is_empty()
            || prefix.ends_with(BOUNDARY)
            || rest.is_empty()
            || rest.starts_with(BOUNDARY)
    } else {
        requested == grant
            || requested
                .strip_prefix(grant)
                .map_or(false, |rest| rest.starts_with(BOUNDARY))
    }
}

/// Check if any registered capability covers a resource pattern.
///
/// This validates the policy registry only. Use `has_capability` to verify
/// that a task or service actually holds a token granting the requested access.
pub fn check_capability(resource: &str) -> bool {
    let state = SECURITY.lock();
    state
        .capabilities
        .iter()
        .any(|c| resource_grant_covers(&c.resource, resource))
}

/// Check whether a caller's held capability tokens grant access to a resource.
///
/// Deny entries (`revoke_tree::DENY_PREFIX` + token, written by a revoke and
/// inherited by children) follow design rev. 4 section 6.1, the same rule as
/// `holds_capability_token`: a deny entry refuses the revoked token by name.
/// A denied token grants nothing, and `cap:system:all` cannot stand in for it
/// (no resource the revoked token covers is granted through the wildcard).
/// A token the caller holds on its own and that was not revoked keeps
/// granting its own pattern, even where the revoked token's pattern covers
/// it (`cap:system:observe` after a revoke of `cap:system:all`).
pub fn has_capability(held_capabilities: &[String], resource: &str) -> bool {
    let state = SECURITY.lock();
    let denied_names: Vec<&str> = held_capabilities
        .iter()
        .filter_map(|held| held.strip_prefix(revoke_tree::DENY_PREFIX))
        .collect();
    let is_denied = |name: &str| denied_names.iter().any(|d| *d == name);

    // A held, not revoked token whose own pattern covers the resource.
    let direct = held_capabilities.iter().any(|held| {
        !held.starts_with(revoke_tree::DENY_PREFIX)
            && held != "cap:system:all"
            && !is_denied(held)
            && state.capabilities.iter().any(|registered| {
                registered.name == *held && resource_grant_covers(&registered.resource, resource)
            })
    });
    if direct {
        return true;
    }
    // The wildcard, unless it is revoked itself or the resource belongs to a
    // revoked token.
    let wildcard = held_capabilities.iter().any(|held| held == "cap:system:all") && !is_denied("cap:system:all");
    let covered_by_denied = denied_names.iter().any(|token| {
        state
            .capabilities
            .iter()
            .any(|registered| registered.name == *token && resource_grant_covers(&registered.resource, resource))
    });
    wildcard && !covered_by_denied
}

/// Check whether a caller directly holds a named capability token.
///
/// This is used for service lifecycle policy, where manifests name the exact
/// capabilities required to control a service. Resource checks should continue
/// to use `has_capability`.
pub fn holds_capability_token(held_capabilities: &[String], capability_name: &str) -> bool {
    // A revoked token is refused even to a `cap:system:all` holder.
    if revoke_tree::is_denied(held_capabilities, capability_name) {
        return false;
    }
    if held_capabilities
        .iter()
        .any(|held| held == "cap:system:all")
    {
        return true;
    }

    let state = SECURITY.lock();
    state
        .capabilities
        .iter()
        .any(|registered| registered.name == capability_name)
        && held_capabilities.iter().any(|held| held == capability_name)
}

/// Check whether a capability token is delegatable to a child task or service.
pub fn can_delegate(capability_name: &str) -> bool {
    SECURITY
        .lock()
        .capabilities
        .iter()
        .find(|cap| cap.name == capability_name)
        .map(|cap| cap.delegatable)
        .unwrap_or(false)
}

/// Whether `capability_name` is a registered capability token.
pub fn is_registered(capability_name: &str) -> bool {
    SECURITY
        .lock()
        .capabilities
        .iter()
        .any(|cap| cap.name == capability_name)
}

/// Register a new capability
pub fn register_capability(
    name: &str,
    description: &str,
    resource: &str,
    delegatable: bool,
) -> u64 {
    let mut state = SECURITY.lock();
    let id = state.next_id;
    state.next_id += 1;
    state.capabilities.push(Capability {
        id,
        name: name.to_string(),
        description: description.to_string(),
        resource: resource.to_string(),
        delegatable,
    });

    crate::logging::audit::log_event(
        crate::logging::audit::AuditEvent::CapabilityGranted,
        &alloc::format!("Registered capability: {} ({})", name, resource),
    );

    id
}

/// Whether sandbox enforcement is enabled
pub fn is_sandbox_enabled() -> bool {
    SECURITY.lock().sandbox_enabled
}

/// Filter requested capabilities against delegatable ones and caller's held capabilities.
pub fn filter_delegatable(requested: &[String], caller: &[String]) -> Vec<String> {
    requested
        .iter()
        .filter(|cap| can_delegate(cap) && holds_capability_token(caller, cap))
        .cloned()
        .collect()
}
