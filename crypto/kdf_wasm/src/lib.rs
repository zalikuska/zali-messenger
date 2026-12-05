//! Криптография веб-интерфейса, которой нет в WebCrypto (docs/ACCOUNT_KEYS_PLAN.md):
//! Argon2id (вход) и ML-KEM-768 (конверты ключей). Собирается в wasm32 и встраивается
//! в бандл (`web/src/interface/pq_kdf_wasm.js`, scripts/build_kdf_wasm.py), поэтому
//! работает в каждой оболочке, а не только в браузерной вкладке.
//!
//! Без wasm-bindgen: JS сам выделяет буферы через `zali_alloc`, кладёт входные данные
//! и зовёт экспорт. Реализации — RustCrypto `argon2` (v0x13, Argon2id) и `ml-kem`
//! (FIPS 203). JS-версии (`pq_kdf.js`, `pq_kem.js`) остаются запасным путём и
//! эталоном для сверки — форматы байт-в-байт одинаковые.

use argon2::{Algorithm, Argon2, Params, Version};
use ml_kem::array::Array;
#[allow(deprecated)]
use ml_kem::ExpandedKeyEncoding;
use ml_kem::{Decapsulate, KeyExport, MlKem768};

type Ek768 = ml_kem::EncapsulationKey<MlKem768>;
type Dk768 = ml_kem::DecapsulationKey<MlKem768>;

pub const MLKEM768_EK_BYTES: usize = 1184;
pub const MLKEM768_DK_BYTES: usize = 2400;
pub const MLKEM768_CT_BYTES: usize = 1088;

#[no_mangle]
pub extern "C" fn zali_alloc(len: usize) -> *mut u8 {
    let mut buf = Vec::<u8>::with_capacity(len.max(1));
    let ptr = buf.as_mut_ptr();
    core::mem::forget(buf);
    ptr
}

/// # Safety
/// `ptr`/`len` — ровно то, что вернул `zali_alloc(len)`.
#[no_mangle]
pub unsafe extern "C" fn zali_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        let mut v = Vec::from_raw_parts(ptr, 0, len.max(1));
        // Пароль и ключи не должны пережить освобождение в памяти модуля.
        v.set_len(len);
        v.iter_mut().for_each(|b| *b = 0);
        drop(v);
    }
}

/// Возвращает 0 при успехе, иначе код ошибки (1 — параметры, 2 — вычисление).
///
/// # Safety
/// Указатели и длины — буферы, выделенные через `zali_alloc`.
#[no_mangle]
pub unsafe extern "C" fn zali_argon2id(
    pw_ptr: *const u8,
    pw_len: usize,
    salt_ptr: *const u8,
    salt_len: usize,
    m_cost: u32,
    t_cost: u32,
    p_cost: u32,
    out_ptr: *mut u8,
    out_len: usize,
) -> u32 {
    let params = match Params::new(m_cost, t_cost, p_cost, Some(out_len)) {
        Ok(p) => p,
        Err(_) => return 1,
    };
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let pw = core::slice::from_raw_parts(pw_ptr, pw_len);
    let salt = core::slice::from_raw_parts(salt_ptr, salt_len);
    let out = core::slice::from_raw_parts_mut(out_ptr, out_len);
    match argon.hash_password_into(pw, salt, out) {
        Ok(()) => 0,
        Err(_) => 2,
    }
}

/// Ключи ML-KEM-768 из 64-байтного сида d‖z: открытый (1184) и расширенный закрытый
/// (2400, FIPS 203: dk_pke‖ek‖H(ek)‖z) — тот же вид, что у `pq_kem.js`.
///
/// # Safety
/// `seed` — 64 байта, `ek_out` — 1184, `dk_out` — 2400.
#[no_mangle]
pub unsafe extern "C" fn zali_mlkem768_keygen(seed: *const u8, ek_out: *mut u8, dk_out: *mut u8) -> u32 {
    let seed = core::slice::from_raw_parts(seed, 64);
    let seed = match Array::try_from(seed) {
        Ok(s) => s,
        Err(_) => return 1,
    };
    let dk = Dk768::from_seed(seed);
    let ek = dk.encapsulation_key().to_bytes();
    #[allow(deprecated)]
    let expanded = dk.to_expanded_bytes();
    core::slice::from_raw_parts_mut(ek_out, MLKEM768_EK_BYTES).copy_from_slice(ek.as_slice());
    core::slice::from_raw_parts_mut(dk_out, MLKEM768_DK_BYTES).copy_from_slice(expanded.as_slice());
    0
}

/// 0 — открытый ключ корректен (FIPS 203, 7.2: все коэффициенты < q), 1 — нет.
///
/// # Safety
/// `ek` — 1184 байта.
#[no_mangle]
pub unsafe extern "C" fn zali_mlkem768_ek_check(ek: *const u8) -> u32 {
    parse_ek(ek).map(|_| 0).unwrap_or(1)
}

unsafe fn parse_ek(ek: *const u8) -> Option<Ek768> {
    let bytes = core::slice::from_raw_parts(ek, MLKEM768_EK_BYTES);
    let key = Array::try_from(bytes).ok()?;
    Ek768::new(&key).ok()
}

/// Инкапсуляция с заданной случайностью `m` (32 байта берёт JS из
/// `crypto.getRandomValues`): у wasm32-unknown-unknown своего источника нет.
/// 0 — успех, 1 — некорректный открытый ключ.
///
/// # Safety
/// `ek` — 1184, `m` — 32, `ct_out` — 1088, `ss_out` — 32 байта.
#[no_mangle]
pub unsafe extern "C" fn zali_mlkem768_encaps(ek: *const u8, m: *const u8, ct_out: *mut u8, ss_out: *mut u8) -> u32 {
    let Some(key) = parse_ek(ek) else { return 1 };
    let m = match Array::try_from(core::slice::from_raw_parts(m, 32)) {
        Ok(m) => m,
        Err(_) => return 1,
    };
    let (ct, ss) = key.encapsulate_deterministic(&m);
    core::slice::from_raw_parts_mut(ct_out, MLKEM768_CT_BYTES).copy_from_slice(ct.as_slice());
    core::slice::from_raw_parts_mut(ss_out, 32).copy_from_slice(ss.as_slice());
    0
}

/// Декапсуляция расширенным закрытым ключом. Неверный шифротекст — не ошибка, а
/// псевдослучайный ключ из z (неявный отказ FIPS 203). 1 — закрытый ключ не сходится
/// со своим открытым (H(ek) или коэффициенты).
///
/// # Safety
/// `dk` — 2400, `ct` — 1088, `ss_out` — 32 байта.
#[no_mangle]
pub unsafe extern "C" fn zali_mlkem768_decaps(dk: *const u8, ct: *const u8, ss_out: *mut u8) -> u32 {
    let dk_bytes = core::slice::from_raw_parts(dk, MLKEM768_DK_BYTES);
    let Ok(expanded) = Array::try_from(dk_bytes) else { return 1 };
    #[allow(deprecated)]
    let Ok(key) = Dk768::from_expanded_bytes(&expanded) else { return 1 };
    let Ok(ct) = Array::try_from(core::slice::from_raw_parts(ct, MLKEM768_CT_BYTES)) else { return 1 };
    let ss = key.decapsulate(&ct);
    core::slice::from_raw_parts_mut(ss_out, 32).copy_from_slice(ss.as_slice());
    0
}
