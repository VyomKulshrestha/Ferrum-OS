//! Host example: build and sign one Payment with ledger-core.
//!
//! Used by `testnet/dev_testnet_check.py` (development check on XRPL
//! Testnet only). The 16-byte key entropy comes from the environment
//! variable `LEDGER_CORE_DEV_ENTROPY_HEX`, not from the command line.
//!
//! Usage:
//!   sign_payment address
//!   sign_payment sign <destination> <amount_drops> <fee_drops> <sequence> <last_ledger_sequence>
//!
//! Output: one JSON object on stdout.

use std::env;
use std::process::ExitCode;

use ledger_core::{
    account_id_from_public_key, decode_hex, ed25519_public_key_from_secret,
    ed25519_secret_from_entropy, encode_hex_upper, AccountId, Payment,
};

fn secret_from_env() -> Result<[u8; 32], String> {
    let hex = env::var("LEDGER_CORE_DEV_ENTROPY_HEX")
        .map_err(|_| "LEDGER_CORE_DEV_ENTROPY_HEX is not set".to_string())?;
    let raw = decode_hex(&hex).map_err(|e| e.to_string())?;
    let entropy: [u8; 16] = raw
        .try_into()
        .map_err(|_| "entropy must be 16 bytes".to_string())?;
    Ok(ed25519_secret_from_entropy(&entropy))
}

fn num<T: std::str::FromStr>(text: Option<&String>, what: &str) -> Result<T, String> {
    text.ok_or_else(|| format!("missing {what}"))?
        .parse()
        .map_err(|_| format!("bad {what}"))
}

fn run() -> Result<String, String> {
    let args: Vec<String> = env::args().skip(1).collect();
    let secret = secret_from_env()?;
    let public = ed25519_public_key_from_secret(&secret);
    let account = account_id_from_public_key(&public).map_err(|e| e.to_string())?;
    match args.first().map(String::as_str) {
        Some("address") => Ok(format!(
            "{{\"account\":\"{}\",\"public_key\":\"{}\"}}",
            account.to_address(),
            encode_hex_upper(&public)
        )),
        Some("sign") => {
            let destination = AccountId::from_address(
                args.get(1).ok_or("missing destination")?,
            )
            .map_err(|e| e.to_string())?;
            let payment = Payment {
                account,
                destination,
                amount_drops: num(args.get(2), "amount")?,
                fee_drops: num(args.get(3), "fee")?,
                sequence: num(args.get(4), "sequence")?,
                last_ledger_sequence: Some(num(args.get(5), "last ledger sequence")?),
                flags: 0,
                network_id: None,
                signing_pub_key: public,
            };
            let hash = payment.payment_hash().map_err(|e| e.to_string())?;
            let signed = payment.sign(&secret).map_err(|e| e.to_string())?;
            Ok(format!(
                "{{\"account\":\"{}\",\"payment_hash\":\"{}\",\"tx_blob\":\"{}\",\"tx_id\":\"{}\"}}",
                account.to_address(),
                hash,
                signed.blob_hex(),
                signed.tx_id_hex()
            ))
        }
        _ => Err("usage: sign_payment address | sign <dest> <amount> <fee> <seq> <lls>".into()),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(json) => {
            println!("{json}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}
