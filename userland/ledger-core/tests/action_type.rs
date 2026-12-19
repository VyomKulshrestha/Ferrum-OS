//! The XRPL Payment as a `gate-core` action type: its declared constants
//! are the ones the gate already prints and signs.

use gate_core::{ActionType, ReasonCode};
use ledger_core::reason::ALL_REASONS;
use ledger_core::record::{HEAD_PREFIX, HEAD_TAG, POLICY_PREFIX, REC_PREFIX};
use ledger_core::XrplPayment;

#[test]
fn xrpl_action_type_constants() {
    assert_eq!(XrplPayment::SIGN_TOKEN, "cap:ledger:sign");
    assert_eq!(XrplPayment::REC_PREFIX, REC_PREFIX);
    assert_eq!(REC_PREFIX, "[LEDGER-REC] ");
    assert_eq!(XrplPayment::POLICY_PREFIX, POLICY_PREFIX);
    assert_eq!(XrplPayment::HEAD_PREFIX, HEAD_PREFIX);
    assert_eq!(XrplPayment::HEAD_TAG, HEAD_TAG);
    assert_eq!(HEAD_TAG, "FERRUM-LEDGER-HEAD-V1");
}

#[test]
fn reason_code_trait_matches_inherent_methods() {
    for &r in ALL_REASONS.iter() {
        assert_eq!(ReasonCode::code(r), r.code());
        assert_eq!(ReasonCode::name(r), r.name());
        assert_eq!(ReasonCode::status(r), r.status());
    }
}
