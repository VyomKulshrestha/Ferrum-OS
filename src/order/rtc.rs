// ============================================================================
// FerrumOS - order gate: the kernel moves its own CMOS clock (K19 (d))
// ============================================================================
// Design 9.1 `order rtc-shift`: the operator asks the kernel to move the
// calendar clock, so attempt K19 (d) can show the calendar clock is not an
// input to any signed request. Read the fields (double read), add the shift
// in Unix seconds, write them back in the register format register B names
// (BCD or binary, 12 or 24 hour) with the SET bit held during the write.
// ============================================================================

use x86_64::instructions::port::Port;

const CMOS_ADDR: u16 = 0x70;
const CMOS_DATA: u16 = 0x71;

unsafe fn read_reg(reg: u8) -> u8 {
    let mut a: Port<u8> = Port::new(CMOS_ADDR);
    let mut d: Port<u8> = Port::new(CMOS_DATA);
    a.write(reg);
    d.read()
}

unsafe fn write_reg(reg: u8, v: u8) {
    let mut a: Port<u8> = Port::new(CMOS_ADDR);
    let mut d: Port<u8> = Port::new(CMOS_DATA);
    a.write(reg);
    d.write(v);
}

/// Move the CMOS clock by `delta` seconds. Years outside 2000 to 2099 are
/// refused.
pub fn shift(delta: i64) -> Result<(), &'static str> {
    let (y, mo, d, h, mi, s) = crate::security::time::read_rtc_fields().ok_or("CMOS read failed")?;
    let now = gate_core::time::unix_from_civil(y, mo, d, h, mi, s).ok_or("CMOS fields invalid")?;
    let target = if delta >= 0 {
        now.checked_add(delta as u64)
    } else {
        now.checked_sub(delta.unsigned_abs())
    }
    .ok_or("shift out of range")?;
    let (ny, nmo, nd, nh, nmi, ns) = gate_core::time::civil_from_unix(target);
    if !(2000..=2099).contains(&ny) {
        return Err("year outside 2000 to 2099");
    }
    x86_64::instructions::interrupts::without_interrupts(|| unsafe {
        let reg_b = read_reg(0x0B);
        let binary = reg_b & 0x04 != 0;
        let h24 = reg_b & 0x02 != 0;
        let enc = |v: u32| -> u8 {
            let v = v as u8;
            if binary {
                v
            } else {
                ((v / 10) << 4) | (v % 10)
            }
        };
        let hour = if h24 {
            enc(nh)
        } else {
            let pm = nh >= 12;
            let h12 = match nh % 12 {
                0 => 12,
                x => x,
            };
            enc(h12) | if pm { 0x80 } else { 0 }
        };
        // SET (bit 7) stops updates while the registers are written.
        write_reg(0x0B, reg_b | 0x80);
        write_reg(0x00, enc(ns));
        write_reg(0x02, enc(nmi));
        write_reg(0x04, hour);
        write_reg(0x07, enc(nd));
        write_reg(0x08, enc(nmo));
        write_reg(0x09, enc((ny - 2000) as u32));
        write_reg(0x0B, reg_b & !0x80);
    });
    Ok(())
}
