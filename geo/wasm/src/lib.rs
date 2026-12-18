//! Тяжёлая математика «Карты» для веб-интерфейса: след за сутки, стоянки, сжатие трека,
//! пересчёт линии в пиксели. Собирается в wasm32 и встраивается в бандл
//! (`web/src/modules/geo_wasm.js`, scripts/build_geo_wasm.py), поэтому работает в каждой
//! оболочке (браузер, macOS, Windows, Android) без правок нативных мостов.
//!
//! Без wasm-bindgen: JS выделяет буферы через `zali_alloc` (выравнивание 8 — внутри
//! массивы f64), кладёт точки и зовёт экспорт. Точка — три f64 подряд: широта, долгота,
//! время в мс (целые мс до 2^53 в f64 представимы точно). Обёртка — `web/src/modules/geo_core.js`.
//!
//! Формат сжатого трека (v1), который шифруется и уходит получателям следа:
//! `'T' 0x01 | varint n | zigzag(lat·1e5) zigzag(lon·1e5) varint(сек) | дальше — разности`.
//! Шаг 1e-5° ≈ 1,1 м, время — с точностью до секунды. Сутки точек раз в 5 с (17 280
//! штук) после упрощения — единицы КБ.

use std::alloc::{alloc, dealloc, Layout};

const EARTH_R: f64 = 6_371_008.8;
const MAX_LAT: f64 = 85.051_128_779_806_59;
const TRACK_MAGIC: u8 = b'T';
const TRACK_VERSION: u8 = 1;
const COORD_SCALE: f64 = 1e5;

// ---- Память ------------------------------------------------------------------------

fn layout(len: usize) -> Option<Layout> {
    Layout::from_size_align(len.max(8), 8).ok()
}

#[no_mangle]
pub extern "C" fn zali_alloc(len: usize) -> *mut u8 {
    match layout(len) {
        // SAFETY: размер ненулевой, выравнивание — степень двойки.
        Some(l) => unsafe { alloc(l) },
        None => core::ptr::null_mut(),
    }
}

/// # Safety
/// `ptr`/`len` — ровно то, что вернул `zali_alloc(len)`.
#[no_mangle]
pub unsafe extern "C" fn zali_free(ptr: *mut u8, len: usize) {
    if let (false, Some(l)) = (ptr.is_null(), layout(len)) {
        dealloc(ptr, l);
    }
}

unsafe fn points<'a>(ptr: *const f64, n: usize) -> &'a [f64] {
    if ptr.is_null() || n == 0 {
        &[]
    } else {
        core::slice::from_raw_parts(ptr, n * 3)
    }
}

// ---- Геометрия ---------------------------------------------------------------------

/// Расстояние по поверхности (гаверсинус), м.
pub fn distance(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let (p1, p2) = (lat1.to_radians(), lat2.to_radians());
    let dp = p2 - p1;
    let dl = (lon2 - lon1).to_radians();
    let a = (dp / 2.0).sin().powi(2) + p1.cos() * p2.cos() * (dl / 2.0).sin().powi(2);
    2.0 * EARTH_R * a.sqrt().min(1.0).asin()
}

#[no_mangle]
pub extern "C" fn zali_geo_distance(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    distance(lat1, lon1, lat2, lon2)
}

/// Локальная плоскость в метрах вокруг широты `lat0` — для упрощения линии хватает.
fn local_xy(lat: f64, lon: f64, cos0: f64) -> (f64, f64) {
    let k = EARTH_R * core::f64::consts::PI / 180.0;
    (lon * k * cos0, lat * k)
}

/// Квадрат расстояния от точки до отрезка на плоскости.
fn seg_dist2(p: (f64, f64), a: (f64, f64), b: (f64, f64)) -> f64 {
    let (dx, dy) = (b.0 - a.0, b.1 - a.1);
    let len2 = dx * dx + dy * dy;
    let t = if len2 > 0.0 { (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / len2).clamp(0.0, 1.0) } else { 0.0 };
    let (qx, qy) = (a.0 + t * dx - p.0, a.1 + t * dy - p.1);
    qx * qx + qy * qy
}

/// Дуглас — Пекер: индексы точек, которые остаются при допуске `tol_m` метров.
pub fn simplify(pts: &[f64], tol_m: f64) -> Vec<usize> {
    let n = pts.len() / 3;
    if n <= 2 {
        return (0..n).collect();
    }
    let cos0 = pts[0].to_radians().cos().max(0.01);
    let xy: Vec<(f64, f64)> = (0..n).map(|i| local_xy(pts[i * 3], pts[i * 3 + 1], cos0)).collect();
    let tol2 = tol_m.max(0.0).powi(2);
    let mut keep = vec![false; n];
    keep[0] = true;
    keep[n - 1] = true;
    // Свой стек вместо рекурсии: сутки точек по прямой дали бы глубину в тысячи вызовов.
    let mut stack = vec![(0usize, n - 1)];
    while let Some((a, b)) = stack.pop() {
        if b <= a + 1 {
            continue;
        }
        let (mut best, mut best_d) = (0usize, -1.0f64);
        for i in a + 1..b {
            let d = seg_dist2(xy[i], xy[a], xy[b]);
            if d > best_d {
                best_d = d;
                best = i;
            }
        }
        if best_d > tol2 {
            keep[best] = true;
            stack.push((a, best));
            stack.push((best, b));
        }
    }
    (0..n).filter(|&i| keep[i]).collect()
}

/// # Safety
/// `in_ptr` — `n` точек, `out_ptr` — место под `n` точек.
#[no_mangle]
pub unsafe extern "C" fn zali_track_simplify(in_ptr: *const f64, n: usize, tol_m: f64, out_ptr: *mut f64) -> usize {
    let pts = points(in_ptr, n);
    let idx = simplify(pts, tol_m);
    let out = core::slice::from_raw_parts_mut(out_ptr, idx.len() * 3);
    for (k, &i) in idx.iter().enumerate() {
        out[k * 3..k * 3 + 3].copy_from_slice(&pts[i * 3..i * 3 + 3]);
    }
    idx.len()
}

/// Стоянка: центр, начало, конец (мс) и сколько точек в неё попало.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Dwell {
    pub lat: f64,
    pub lon: f64,
    pub start: f64,
    pub end: f64,
    pub count: usize,
}

/// Стоянки: подряд идущие точки в радиусе `radius_m` от их же центра дольше `min_ms`.
/// Одиночный выброс GPS (точка вне радиуса, следующая — снова внутри) стоянку не рвёт.
/// Перерыв в точках (телефон спал) внутри радиуса — часть стоянки.
pub fn dwells(pts: &[f64], radius_m: f64, min_ms: f64) -> Vec<Dwell> {
    let n = pts.len() / 3;
    let at = |i: usize| (pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]);
    let mut out = Vec::new();
    let mut i = 0;
    while i < n {
        let (lat0, lon0, t0) = at(i);
        let (mut clat, mut clon, mut count) = (lat0, lon0, 1usize);
        let mut last = i;
        let mut j = i + 1;
        while j < n {
            let (lat, lon, _) = at(j);
            if distance(clat, clon, lat, lon) <= radius_m {
                count += 1;
                clat += (lat - clat) / count as f64;
                clon += (lon - clon) / count as f64;
                last = j;
                j += 1;
                continue;
            }
            // Выброс: следующая точка снова рядом — пропустить эту.
            if j + 1 < n {
                let (nlat, nlon, _) = at(j + 1);
                if distance(clat, clon, nlat, nlon) <= radius_m {
                    j += 1;
                    continue;
                }
            }
            break;
        }
        let end = at(last).2;
        if end - t0 >= min_ms {
            out.push(Dwell { lat: clat, lon: clon, start: t0, end, count });
            i = last + 1;
        } else {
            i += 1;
        }
    }
    out
}

/// Пишет по пять f64 на стоянку (lat, lon, start, end, count); возвращает их число
/// (не больше `out_cap`).
///
/// # Safety
/// `in_ptr` — `n` точек, `out_ptr` — место под `out_cap * 5` f64.
#[no_mangle]
pub unsafe extern "C" fn zali_track_dwells(
    in_ptr: *const f64,
    n: usize,
    radius_m: f64,
    min_ms: f64,
    out_ptr: *mut f64,
    out_cap: usize,
) -> usize {
    let found = dwells(points(in_ptr, n), radius_m, min_ms);
    let k = found.len().min(out_cap);
    let out = core::slice::from_raw_parts_mut(out_ptr, k * 5);
    for (s, d) in found.iter().take(k).enumerate() {
        out[s * 5..s * 5 + 5].copy_from_slice(&[d.lat, d.lon, d.start, d.end, d.count as f64]);
    }
    k
}

// ---- Сжатие трека ------------------------------------------------------------------

fn zigzag(v: i64) -> u64 {
    ((v << 1) ^ (v >> 63)) as u64
}

fn unzigzag(v: u64) -> i64 {
    ((v >> 1) as i64) ^ -((v & 1) as i64)
}

fn put_varint(out: &mut Vec<u8>, mut v: u64) {
    while v >= 0x80 {
        out.push((v as u8) | 0x80);
        v >>= 7;
    }
    out.push(v as u8);
}

fn get_varint(buf: &[u8], pos: &mut usize) -> Option<u64> {
    let mut v = 0u64;
    for shift in (0..64).step_by(7) {
        let b = *buf.get(*pos)?;
        *pos += 1;
        v |= u64::from(b & 0x7f) << shift;
        if b & 0x80 == 0 {
            return Some(v);
        }
    }
    None
}

/// Точки (по времени) → байты v1. Время, идущее назад, прижимается к предыдущему.
pub fn encode(pts: &[f64]) -> Vec<u8> {
    let n = pts.len() / 3;
    let mut out = Vec::with_capacity(8 + n * 8);
    out.push(TRACK_MAGIC);
    out.push(TRACK_VERSION);
    put_varint(&mut out, n as u64);
    let (mut plat, mut plon, mut psec) = (0i64, 0i64, 0i64);
    for i in 0..n {
        let lat = (pts[i * 3].clamp(-90.0, 90.0) * COORD_SCALE).round() as i64;
        let lon = (pts[i * 3 + 1].clamp(-180.0, 180.0) * COORD_SCALE).round() as i64;
        let sec = ((pts[i * 3 + 2] / 1000.0).round() as i64).max(if i == 0 { 0 } else { psec });
        put_varint(&mut out, zigzag(lat - plat));
        put_varint(&mut out, zigzag(lon - plon));
        put_varint(&mut out, (sec - psec) as u64);
        (plat, plon, psec) = (lat, lon, sec);
    }
    out
}

/// Байты v1 → точки; `None` — не наш формат или обрезано.
pub fn decode(buf: &[u8]) -> Option<Vec<f64>> {
    if buf.len() < 3 || buf[0] != TRACK_MAGIC || buf[1] != TRACK_VERSION {
        return None;
    }
    let mut pos = 2;
    let n = usize::try_from(get_varint(buf, &mut pos)?).ok()?;
    // Каждая точка — минимум три байта: меньше — врёт заголовок.
    if n > (buf.len() - pos) / 3 {
        return None;
    }
    let mut out = Vec::with_capacity(n * 3);
    let (mut lat, mut lon, mut sec) = (0i64, 0i64, 0i64);
    for _ in 0..n {
        lat = lat.checked_add(unzigzag(get_varint(buf, &mut pos)?))?;
        lon = lon.checked_add(unzigzag(get_varint(buf, &mut pos)?))?;
        sec = sec.checked_add(i64::try_from(get_varint(buf, &mut pos)?).ok()?)?;
        out.extend_from_slice(&[lat as f64 / COORD_SCALE, lon as f64 / COORD_SCALE, sec as f64 * 1000.0]);
    }
    Some(out)
}

/// Верхняя граница размера `encode` для `n` точек.
#[no_mangle]
pub extern "C" fn zali_track_encode_cap(n: usize) -> usize {
    12 + n * 30
}

/// Возвращает длину байтов или 0, если `out_cap` мал.
///
/// # Safety
/// `in_ptr` — `n` точек, `out_ptr` — `out_cap` байт.
#[no_mangle]
pub unsafe extern "C" fn zali_track_encode(in_ptr: *const f64, n: usize, out_ptr: *mut u8, out_cap: usize) -> usize {
    let bytes = encode(points(in_ptr, n));
    if bytes.len() > out_cap {
        return 0;
    }
    core::ptr::copy_nonoverlapping(bytes.as_ptr(), out_ptr, bytes.len());
    bytes.len()
}

/// Сколько точек в заголовке (для выделения буфера); -1 — не наш формат.
///
/// # Safety
/// `in_ptr` — `len` байт.
#[no_mangle]
pub unsafe extern "C" fn zali_track_decode_count(in_ptr: *const u8, len: usize) -> isize {
    let buf = if in_ptr.is_null() { &[][..] } else { core::slice::from_raw_parts(in_ptr, len) };
    match decode(buf) {
        Some(v) => (v.len() / 3) as isize,
        None => -1,
    }
}

/// Возвращает число точек или -1.
///
/// # Safety
/// `in_ptr` — `len` байт, `out_ptr` — место под `out_cap` точек.
#[no_mangle]
pub unsafe extern "C" fn zali_track_decode(in_ptr: *const u8, len: usize, out_ptr: *mut f64, out_cap: usize) -> isize {
    let buf = if in_ptr.is_null() { &[][..] } else { core::slice::from_raw_parts(in_ptr, len) };
    let Some(v) = decode(buf) else { return -1 };
    let n = v.len() / 3;
    if n > out_cap {
        return -1;
    }
    core::ptr::copy_nonoverlapping(v.as_ptr(), out_ptr, v.len());
    n as isize
}

// ---- Проекция для отрисовки ---------------------------------------------------------

/// Мировые пиксели Web Mercator на уровне `zoom` (тайл 256).
pub fn project(lat: f64, lon: f64, zoom: f64) -> (f64, f64) {
    let size = 256.0 * 2f64.powf(zoom);
    let phi = lat.clamp(-MAX_LAT, MAX_LAT).to_radians();
    let x = (lon + 180.0) / 360.0 * size;
    let y = (1.0 - (phi.tan() + 1.0 / phi.cos()).ln() / core::f64::consts::PI) / 2.0 * size;
    (x, y)
}

/// Линия следа в пикселях экрана: `(x - ox, y - oy, t)` по три f64; точки ближе
/// `min_px` к предыдущей выкинутой не рисуются (последняя — всегда). Возвращает их число.
///
/// # Safety
/// `in_ptr` — `n` точек, `out_ptr` — место под `n` точек.
#[no_mangle]
pub unsafe extern "C" fn zali_track_project(
    in_ptr: *const f64,
    n: usize,
    zoom: f64,
    ox: f64,
    oy: f64,
    min_px: f64,
    out_ptr: *mut f64,
) -> usize {
    let pts = points(in_ptr, n);
    let out = core::slice::from_raw_parts_mut(out_ptr, n * 3);
    let min2 = min_px.max(0.0).powi(2);
    let mut k = 0usize;
    for i in 0..n {
        let (x, y) = project(pts[i * 3], pts[i * 3 + 1], zoom);
        let (x, y) = (x - ox, y - oy);
        if k > 0 && i + 1 < n {
            let (dx, dy) = (x - out[(k - 1) * 3], y - out[(k - 1) * 3 + 1]);
            if dx * dx + dy * dy < min2 {
                continue;
            }
        }
        out[k * 3..k * 3 + 3].copy_from_slice(&[x, y, pts[i * 3 + 2]]);
        k += 1;
    }
    k
}

/// Остывание следа: отрезок `i-1 → i` получает ступень `0..steps` по возрасту точки `i`
/// (корень от доли суток: первые часы остывают заметно, дальше — медленнее). Подряд идущие
/// отрезки одной ступени сливаются в одну ломаную — рисовалка делает по штриху на ступень,
/// а не по `moveTo/lineTo` на каждый отрезок, и стыки получаются скруглёнными.
///
/// Возвращает прогоны `(ступень, a, b)`: ломаная по точкам `a-1..=b`, отсортировано по ступени.
pub fn age_runs(times: &[f64], now: f64, day_ms: f64, steps: u32) -> Vec<(u32, u32, u32)> {
    let n = times.len();
    let steps = steps.max(1);
    let step_of = |t: f64| -> u32 {
        let age = ((now - t) / day_ms.max(1.0)).clamp(0.0, 1.0).sqrt();
        ((age * steps as f64) as u32).min(steps - 1)
    };
    let mut runs: Vec<(u32, u32, u32)> = Vec::new();
    for i in 1..n {
        let s = step_of(times[i]);
        match runs.last_mut() {
            Some(last) if last.0 == s && last.2 + 1 == i as u32 => last.2 = i as u32,
            _ => runs.push((s, i as u32, i as u32)),
        }
    }
    runs.sort_by_key(|r| r.0);
    runs
}

/// `in_ptr` — `n` точек по три f64 (x, y, t), как отдаёт `zali_track_project`; пишет прогоны
/// по три f64 (ступень, a, b), не больше `out_cap`; возвращает их число.
///
/// # Safety
/// `in_ptr` — `n * 3` f64, `out_ptr` — место под `out_cap * 3` f64.
#[no_mangle]
pub unsafe extern "C" fn zali_track_age_runs(
    in_ptr: *const f64,
    n: usize,
    now: f64,
    day_ms: f64,
    steps: u32,
    out_ptr: *mut f64,
    out_cap: usize,
) -> usize {
    let pts = points(in_ptr, n);
    let times: Vec<f64> = (0..n).map(|i| pts[i * 3 + 2]).collect();
    let runs = age_runs(&times, now, day_ms, steps);
    let out = core::slice::from_raw_parts_mut(out_ptr, out_cap * 3);
    let k = runs.len().min(out_cap);
    for (j, r) in runs.iter().take(k).enumerate() {
        out[j * 3] = r.0 as f64;
        out[j * 3 + 1] = r.1 as f64;
        out[j * 3 + 2] = r.2 as f64;
    }
    k
}

#[cfg(test)]
mod tests {
    #[test]
    fn age_runs_merge_and_sort() {
        let day = 86_400_000.0;
        let now = 10.0 * day;
        // Старые точки (сутки назад) → свежие: ступени растут к началу трека.
        let times: Vec<f64> = (0..=100).map(|i| now - day + i as f64 * day / 100.0).collect();
        let runs = super::age_runs(&times, now, day, 12);
        // Каждая ступень — одна ломаная, отрезки покрыты ровно один раз.
        let covered: u32 = runs.iter().map(|r| r.2 - r.1 + 1).sum();
        assert_eq!(covered, 100);
        assert!(runs.windows(2).all(|w| w[0].0 < w[1].0), "{runs:?}");
        assert_eq!(runs.first().unwrap().0, 0);
        assert_eq!(runs.last().unwrap().0, 11);
        assert!(super::age_runs(&[now], now, day, 12).is_empty());
    }

    use super::*;

    fn line(n: usize) -> Vec<f64> {
        (0..n).flat_map(|i| [55.75 + i as f64 * 1e-4, 37.6, 1_700_000_000_000.0 + i as f64 * 5000.0]).collect()
    }

    #[test]
    fn distance_matches_known_value() {
        // Москва (Красная площадь) — Санкт-Петербург (Дворцовая): ~634 км.
        let d = distance(55.7539, 37.6208, 59.9390, 30.3158);
        assert!((d - 634_000.0).abs() < 3_000.0, "{d}");
        assert_eq!(distance(1.0, 2.0, 1.0, 2.0), 0.0);
    }

    #[test]
    fn straight_line_simplifies_to_ends() {
        assert_eq!(simplify(&line(1000), 1.0), vec![0, 999]);
    }

    #[test]
    fn corner_survives_simplification() {
        let mut pts = line(50);
        pts.extend((1..50).flat_map(|i| [55.75 + 49e-4, 37.6 + i as f64 * 1e-4, 1_700_000_300_000.0 + i as f64 * 5000.0]));
        let kept = simplify(&pts, 2.0);
        assert_eq!(kept, vec![0, 49, 98]);
    }

    #[test]
    fn dwell_found_and_jitter_tolerated() {
        let mut pts = Vec::new();
        let t0 = 1_700_000_000_000.0;
        // 20 мин на месте с шумом ±5 м и одним выбросом на 400 м.
        for i in 0..240 {
            let jitter = ((i * 7919) % 11) as f64 * 1e-5 - 5e-5;
            let lat = if i == 100 { 55.7536 } else { 55.75 + jitter };
            pts.extend_from_slice(&[lat, 37.6 + jitter, t0 + i as f64 * 5000.0]);
        }
        // Потом ушёл.
        for i in 1..60 {
            pts.extend_from_slice(&[55.75 + i as f64 * 5e-4, 37.6, t0 + 1_200_000.0 + i as f64 * 5000.0]);
        }
        let found = dwells(&pts, 50.0, 5.0 * 60_000.0);
        assert_eq!(found.len(), 1, "{found:?}");
        assert!((found[0].end - found[0].start) >= 19.0 * 60_000.0);
        assert!(distance(found[0].lat, found[0].lon, 55.75, 37.6) < 10.0);
    }

    #[test]
    fn walking_is_not_a_dwell() {
        assert!(dwells(&line(500), 50.0, 5.0 * 60_000.0).is_empty());
    }

    #[test]
    fn codec_round_trips_within_precision() {
        let mut pts = line(300);
        pts.extend_from_slice(&[-33.8688, 151.2093, 1_700_002_000_400.0]);
        let bytes = encode(&pts);
        assert!(bytes.len() < pts.len() / 3 * 8, "{} bytes", bytes.len());
        let back = decode(&bytes).unwrap();
        assert_eq!(back.len(), pts.len());
        for i in 0..pts.len() / 3 {
            assert!((back[i * 3] - pts[i * 3]).abs() <= 0.6e-5);
            assert!((back[i * 3 + 1] - pts[i * 3 + 1]).abs() <= 0.6e-5);
            assert!((back[i * 3 + 2] - pts[i * 3 + 2]).abs() <= 500.0);
        }
    }

    #[test]
    fn decode_rejects_garbage() {
        assert!(decode(b"").is_none());
        assert!(decode(b"X\x01\x00").is_none());
        assert!(decode(&[b'T', 1, 0xff, 0xff, 0xff, 0x0f]).is_none());
        let mut ok = encode(&line(10));
        ok.truncate(ok.len() - 1);
        assert!(decode(&ok).is_none());
    }

    #[test]
    fn projection_matches_tile_math() {
        let (x, y) = project(0.0, 0.0, 0.0);
        assert!((x - 128.0).abs() < 1e-9 && (y - 128.0).abs() < 1e-9);
        let (x, _) = project(0.0, 180.0, 1.0);
        assert!((x - 512.0).abs() < 1e-9);
    }

    #[test]
    fn ffi_buffers_round_trip() {
        let pts = line(100);
        unsafe {
            let bytes = pts.len() * 8;
            let p = zali_alloc(bytes) as *mut f64;
            core::ptr::copy_nonoverlapping(pts.as_ptr(), p, pts.len());
            let out = zali_alloc(bytes) as *mut f64;
            assert_eq!(zali_track_simplify(p, 100, 1.0, out), 2);
            let k = zali_track_project(p, 100, 12.0, 0.0, 0.0, 4.0, out);
            assert!(k < 100 && k >= 2);
            zali_free(p as *mut u8, bytes);
            zali_free(out as *mut u8, bytes);
        }
    }
}
