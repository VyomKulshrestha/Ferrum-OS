// ============================================================================
// FerrumOS - Pinned verdict signer keys (design 6.1)
// ============================================================================
// A two-row table compiled into the image. The operator selects one row with
// `ledger signer standin|relictek`; at boot none is selected. Only the Ed25519
// keys are here; the ML-DSA-87 keys are checked by the offline verifier
// (design 13).
// ============================================================================

use ledger_core::verdict::{standin_signer, SignerKey, RELICTEK_SIGNER};

/// The stand-in signer's Ed25519 public key: `publicKeyMultibase` of
/// `did:web:standin.ferrum.invalid#sir-ed25519-1` in
/// `tools/ledger/standin/did.json` (branch `lg/host`, commit `0ab004d`),
/// `z6MkhQPD9ZMKUhhKb1UxACt2X35Q6NiyUnpUmevEnXQSGuS4`, base58btc decoded,
/// prefix `ed01` removed:
/// `2bd66b6a5dd50aeb7e7ab55c42a87e9ed7a9eef8d149e3eb3ead4b159ce35845`.
pub const STANDIN_ED25519_PUBLIC_KEY: [u8; 32] = [
    0x2b, 0xd6, 0x6b, 0x6a, 0x5d, 0xd5, 0x0a, 0xeb, 0x7e, 0x7a, 0xb5, 0x5c, 0x42, 0xa8, 0x7e, 0x9e,
    0xd7, 0xa9, 0xee, 0xf8, 0xd1, 0x49, 0xe3, 0xeb, 0x3e, 0xad, 0x4b, 0x15, 0x9c, 0xe3, 0x58, 0x45,
];

/// Row `standin`: kid `did:web:standin.ferrum.invalid#sir-ed25519-1`.
pub const STANDIN: SignerKey = standin_signer(STANDIN_ED25519_PUBLIC_KEY);

/// Row `relictek`: kid `did:web:relicagentarmor.com#sir-ed25519-1`, key
/// `c8b6813c4f45ba31935640205173546a6920e5c60cbee37025d10afd58516185`
/// (held by `ledger_core::RELICTEK_SIGNER`, which the core crate's tests check
/// against RelicTek's DID document).
pub const RELICTEK: SignerKey = RELICTEK_SIGNER;
