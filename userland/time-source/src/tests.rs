#![allow(clippy::unwrap_used, clippy::indexing_slicing, clippy::arithmetic_side_effects)]

use super::*;

/// A stand-in verifier: accepts a signature whose first byte equals the
/// round's low byte, and counts its calls.
struct Fake {
    calls: u32,
    fail_with: Option<TimeError>,
}

impl BeaconVerifier for Fake {
    fn verify(&mut self, round: u64, sig: &[u8; 48]) -> Result<(), TimeError> {
        self.calls += 1;
        if let Some(e) = self.fail_with {
            return Err(e);
        }
        if sig[0] == round as u8 { Ok(()) } else { Err(TimeError::Invalid) }
    }
}

fn input(round: u64) -> TimeInput {
    let mut sig = [0u8; 48];
    sig[0] = round as u8;
    TimeInput { round, sig }
}

fn source() -> BeaconSource<Fake> {
    BeaconSource::new(Fake { calls: 0, fail_with: None })
}

const NOW: KernelNow = KernelNow { tick: 0, rtc_unix_s: None };

#[test]
fn round_start_matches_published_rounds() {
    // Round 1 starts at genesis; each later round one period after.
    assert_eq!(round_start_ms(1), Some(1_692_803_367_000));
    assert_eq!(round_start_ms(2), Some(1_692_803_370_000));
    assert_eq!(round_start_ms(12_345_678), Some(1_692_803_367_000 + 12_345_677 * 3000));
    assert_eq!(round_start_ms(0), None);
}

#[test]
fn round_start_overflow_is_none() {
    assert_eq!(round_start_ms(u64::MAX), None);
    let last = (u64::MAX - 1_692_803_367_000) / 3000 + 1;
    assert!(round_start_ms(last).is_some());
    assert_eq!(round_start_ms(last + 1), None);
}

#[test]
fn round_at_is_floor_plus_one() {
    assert_eq!(round_at(1_692_803_366_999), None);
    assert_eq!(round_at(1_692_803_367_000), Some(1));
    assert_eq!(round_at(1_692_803_369_999), Some(1));
    assert_eq!(round_at(1_692_803_370_000), Some(2));
    assert_eq!(round_at(u64::MAX), Some((u64::MAX - 1_692_803_367_000) / 3000 + 1));
}

#[test]
fn round_at_inverts_round_start() {
    for r in [1u64, 2, 3, 1000, 34_932_842, 1 << 40] {
        let t = round_start_ms(r).unwrap();
        assert_eq!(round_at(t), Some(r));
        assert_eq!(round_at(t + 2999), Some(r));
        assert_eq!(round_at(t - 1), if r == 1 { None } else { Some(r - 1) });
    }
}

#[test]
fn first_accept_sets_the_mark() {
    let mut s = source();
    assert_eq!(s.high_water(), 0);
    assert_eq!(s.kind(), SourceKind::Beacon);
    let a = s.accept(&input(1000), &NOW).unwrap();
    assert_eq!(a, Accepted { round: 1000, round_start_ms: round_start_ms(1000).unwrap(), advanced: true });
    assert_eq!(s.high_water(), 1000);
}

#[test]
fn equal_round_is_accepted_without_advancing() {
    let mut s = source();
    s.accept(&input(1000), &NOW).unwrap();
    let a = s.accept(&input(1000), &NOW).unwrap();
    assert!(!a.advanced);
    assert_eq!(s.high_water(), 1000);
}

#[test]
fn round_below_mark_is_stale_and_costs_no_verification() {
    let mut s = source();
    s.accept(&input(1000), &NOW).unwrap();
    let calls = s.verifier_mut().calls;
    assert_eq!(s.accept(&input(999), &NOW), Err(TimeError::Stale));
    assert_eq!(s.accept(&input(1), &NOW), Err(TimeError::Stale));
    assert_eq!(s.verifier_mut().calls, calls);
    assert_eq!(s.high_water(), 1000);
}

#[test]
fn invalid_beacon_never_moves_the_mark() {
    let mut s = source();
    s.accept(&input(1000), &NOW).unwrap();
    let mut bad = input(2000);
    bad.sig[0] ^= 1;
    assert_eq!(s.accept(&bad, &NOW), Err(TimeError::Invalid));
    assert_eq!(s.high_water(), 1000);
    // Later the true beacon for 2000 moves it.
    assert!(s.accept(&input(2000), &NOW).unwrap().advanced);
    assert_eq!(s.high_water(), 2000);
}

#[test]
fn round_zero_is_invalid_without_verification() {
    let mut s = source();
    assert_eq!(s.accept(&input(0), &NOW), Err(TimeError::Invalid));
    assert_eq!(s.verifier_mut().calls, 0);
}

#[test]
fn overflowing_round_is_refused() {
    let mut s = source();
    assert_eq!(s.accept(&input(u64::MAX), &NOW), Err(TimeError::Overflow));
    assert_eq!(s.verifier_mut().calls, 0);
    assert_eq!(s.high_water(), 0);
}

#[test]
fn verifier_errors_pass_through_unchanged() {
    for e in [TimeError::ResourceLow, TimeError::Internal, TimeError::Invalid] {
        let mut s = BeaconSource::new(Fake { calls: 0, fail_with: Some(e) });
        assert_eq!(s.accept(&input(5), &NOW), Err(e));
        assert_eq!(s.high_water(), 0);
    }
}

#[test]
fn mark_is_monotone_over_a_sequence() {
    let mut s = source();
    let seq = [10u64, 12, 11, 12, 30, 29, 31, 1, 31, 100];
    let mut expect = 0;
    for r in seq {
        let res = s.accept(&input(r), &NOW);
        if r < expect {
            assert_eq!(res, Err(TimeError::Stale));
        } else {
            assert_eq!(res.unwrap().advanced, r > expect);
            expect = r;
        }
        assert_eq!(s.high_water(), expect);
    }
}

#[test]
fn high_water_advance_refuses_lower_rounds() {
    let mut h = HighWater::new();
    assert!(h.advance(50).unwrap().advanced);
    assert_eq!(h.advance(49), Err(TimeError::Stale));
    assert_eq!(h.get(), 50);
    assert_eq!(h.advance(0), Err(TimeError::Stale));
}

#[test]
fn reason_codes_match_design_2_6() {
    assert_eq!(TimeError::Invalid.reason_code(), 30);
    assert_eq!(TimeError::Stale.reason_code(), 31);
    assert_eq!(TimeError::Inconsistent.reason_code(), 32);
    assert_eq!(TimeError::Unavailable.reason_code(), 33);
    assert_eq!(TimeError::Overflow.reason_code(), 61);
    assert_eq!(TimeError::Internal.reason_code(), 71);
    assert_eq!(TimeError::ResourceLow.reason_code(), 72);
    assert_eq!(TimeError::ResourceLow.name(), "RESOURCE_LOW");
}

#[test]
fn constants_match_chain_info() {
    assert_eq!(QUICKNET_GENESIS_S, 1_692_803_367);
    assert_eq!(QUICKNET_PERIOD_S, 3);
    assert_eq!(QUICKNET_CHAIN_HASH.len(), 64);
}
