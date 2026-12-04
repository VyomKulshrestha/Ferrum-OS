use core::fmt;

/// Every way an input can be refused. No function in this crate panics.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    /// Address text is shorter than 25 or longer than 35 characters.
    AddressLength,
    /// Address contains a character outside the XRPL base58 alphabet.
    AddressCharacter,
    /// Address decodes to a payload that is not 1 + 20 + 4 = 25 bytes.
    AddressPayloadLength,
    /// Address version byte is not 0x00 (classic account address).
    AddressVersion,
    /// The 4-byte double-SHA-256 checksum does not match.
    AddressChecksum,
    /// Address decodes, but re-encoding it does not give the same text.
    AddressNotCanonical,
    /// A 33-byte public key does not start with 0xED (not Ed25519).
    PublicKeyNotEd25519,
    /// The 32-byte Ed25519 public key is not a valid curve point.
    PublicKeyInvalid,
    /// Amount is 0 drops; XRPL rejects a Payment of nothing.
    AmountZero,
    /// Amount is above 10^17 drops (100 billion XRP).
    AmountTooLarge,
    /// Fee is above 10^17 drops.
    FeeTooLarge,
    /// Flags contain a bit other than tfFullyCanonicalSig (0x80000000).
    FlagsNotAllowed,
    /// NetworkID is set to 1024 or less; XRPL requires the field to be
    /// omitted on those networks (Mainnet 0, Testnet 1, Devnet 2).
    NetworkIdMustBeOmitted,
    /// Account and Destination are the same account.
    SameAccount,
    /// The secret key does not produce the Payment's SigningPubKey.
    SigningKeyMismatch,
    /// The fresh signature failed verification with the public key.
    SignatureCheckFailed,
    /// Hex text has odd length or a non-hex character, or the wrong size.
    Hex,
    /// A variable-length field is longer than XRPL's 918744-byte limit.
    VariableLengthTooLong,
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let text = match self {
            Error::AddressLength => "address length is not 25..=35 characters",
            Error::AddressCharacter => "address has a character outside the XRPL alphabet",
            Error::AddressPayloadLength => "address payload is not 25 bytes",
            Error::AddressVersion => "address version byte is not 0x00",
            Error::AddressChecksum => "address checksum does not match",
            Error::AddressNotCanonical => "address is not in canonical form",
            Error::PublicKeyNotEd25519 => "public key does not start with 0xED",
            Error::PublicKeyInvalid => "public key is not a valid Ed25519 point",
            Error::AmountZero => "amount is 0 drops",
            Error::AmountTooLarge => "amount is above 10^17 drops",
            Error::FeeTooLarge => "fee is above 10^17 drops",
            Error::FlagsNotAllowed => "flags other than tfFullyCanonicalSig are set",
            Error::NetworkIdMustBeOmitted => "NetworkID must be omitted for networks 0..=1024",
            Error::SameAccount => "account and destination are the same",
            Error::SigningKeyMismatch => "secret key does not match SigningPubKey",
            Error::SignatureCheckFailed => "signature did not verify",
            Error::Hex => "malformed hex",
            Error::VariableLengthTooLong => "variable-length field is too long",
        };
        f.write_str(text)
    }
}
