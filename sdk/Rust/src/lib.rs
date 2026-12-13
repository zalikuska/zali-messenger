//! # ZaliArchiver SDK (Rust)
//!
//! Современный и безопасный инструмент для архивации и шифрования файлов.
//! Идеально подходит для мессенджеров, систем хранения и обмена файлами.
//!
//! ## Основные возможности:
//! - **AES-256-GCM**: Криптография военного уровня для защиты содержимого.
//! - **PBKDF2**: Надежная генерация ключей из паролей пользователей.
//! - **Безопасность**: Защита от Path Traversal и других атак.
//! - **Гибкость**: Выборочная распаковка и поддержка больших файлов (1MB чанки).

use aes_gcm::aead::Aead;
use aes_gcm::{Aes256Gcm, Key, KeyInit, Nonce};
use byteorder::{LittleEndian, ReadBytesExt, WriteBytesExt};
use rand::RngCore;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use thiserror::Error;

const MAGIC: &[u8; 8] = b"ZALIARCH";
/// Версия 1: ключ архива — PBKDF2-SHA256 (210 000 итераций) от пароля.
const PROTOCOL_VERSION: u8 = 1;
/// Версия 2: тот же формат, но ключ — HKDF-SHA256 (`kdf::hkdf_key`). Пишется только
/// для ключей, которые сгенерировало приложение (`kdf::is_generated_key`): растягивать
/// 256-битный случайный или выводимый ключ незачем, а PBKDF2 стоил ~20–35 мс на
/// каждый вывод (в WASM и на телефонах — больше) и на каждый неподошедший кандидат.
/// Любой другой пароль (сторонний SDK, очень старый клиент) по-прежнему идёт версией 1.
const PROTOCOL_VERSION_HKDF: u8 = 2;
/// Пишет ли упаковщик версию 2 по умолчанию. Читают её все клиенты начиная с той
/// сборки, где появилось это поле; писать её можно только после того, как такие
/// клиенты разошлись (иначе старый клиент ответит VersionMismatch). Порядок
/// выкатки — как у окна конвертов v2: сначала читатели, потом писатели.
pub const WRITE_HKDF_ARCHIVES: bool = false;
const CHUNK_SIZE: usize = 1024 * 1024;
const PBKDF2_ITERS: u32 = 210_000;
/// Назначение соли архива в kdf.rs: у текста внутри архива своя (тот же пароль).
const ARCHIVE_SALT_DOMAIN: &str = "zali-archive-v1";
/// HKDF info архива версии 2.
const ARCHIVE_HKDF_INFO: &[u8] = b"zali-archive-v2";

pub mod kdf;

/// Ошибки, которые может вернуть SDK.
#[derive(Error, Debug)]
pub enum ZaliError {
    #[error("Ошибка ввода-вывода: {0}")]
    Io(#[from] io::Error),
    #[error("Неверный формат архива")]
    FormatMismatch,
    #[error("Неподдерживаемая версия протокола")]
    VersionMismatch,
    #[error("Ошибка аутентификации: неверный пароль или данные повреждены")]
    AuthFailed,
    #[error("Попытка выхода за пределы папки (Path Traversal) заблокирована")]
    PathTraversal,
    #[error("Ошибка криптографии: {0}")]
    Crypto(String),
}

/// Инвентарь архива: обнаруженный магический маркер и список файлов `(имя, размер)`.
pub type ArchiveInventory = ([u8; 8], Vec<(String, u64)>);

/// Основная структура сессии ZaliArchiver для мессенджера.
pub struct ZaliSession {
    password: Option<String>,
    magic: [u8; 8],
    hkdf_writes: bool,
}

impl ZaliSession {
    /// Создает новую сессию.
    /// * `password` - Пароль для шифрования.
    /// * `magic` - Кастомный 8-байтовый маркер (по умолчанию "ZALIARCH").
    pub fn new(password: Option<&str>, magic: Option<&[u8; 8]>) -> Self {
        Self {
            password: password.map(|s| s.to_string()),
            magic: magic.copied().unwrap_or(*MAGIC),
            hkdf_writes: WRITE_HKDF_ARCHIVES,
        }
    }

    /// Писать ли версию 2 (HKDF) для сгенерированных ключей — вместо `WRITE_HKDF_ARCHIVES`.
    pub fn with_hkdf_writes(mut self, enabled: bool) -> Self {
        self.hkdf_writes = enabled;
        self
    }

    /// Версия, которую запишет упаковщик.
    fn write_version(&self) -> u8 {
        match &self.password {
            Some(pwd) if self.hkdf_writes && kdf::is_generated_key(pwd) => PROTOCOL_VERSION_HKDF,
            _ => PROTOCOL_VERSION,
        }
    }

    /// Соль и ключ для упаковщика.
    fn writer_key(version: u8, pwd: &str) -> ([u8; 16], [u8; 32]) {
        if version == PROTOCOL_VERSION_HKDF {
            // HKDF дёшев — соль случайная на каждый архив, кэш не нужен.
            let mut salt = [0u8; 16];
            rand::thread_rng().fill_bytes(&mut salt);
            (salt, kdf::hkdf_key(pwd, &salt, ARCHIVE_HKDF_INFO))
        } else {
            // Соль одна на пароль до конца процесса — PBKDF2 выводится один раз
            // (kdf.rs). Nonce по-прежнему случайный на каждый архив.
            let salt = kdf::writer_salt(ARCHIVE_SALT_DOMAIN, pwd);
            (salt, kdf::derive_key(pwd, &salt, PBKDF2_ITERS))
        }
    }

    /// Ключ для распаковщика по версии из заголовка.
    fn reader_key(version: u8, pwd: &str, salt: &[u8; 16]) -> [u8; 32] {
        if version == PROTOCOL_VERSION_HKDF {
            kdf::hkdf_key(pwd, salt, ARCHIVE_HKDF_INFO)
        } else {
            kdf::derive_key(pwd, salt, PBKDF2_ITERS)
        }
    }

    /// Возвращает текущий магический маркер сессии.
    pub fn get_magic(&self) -> [u8; 8] {
        self.magic
    }

    /// Упаковывает список файлов в зашифрованный архив.
    pub fn create_archive(
        &self,
        files: Vec<(String, String)>,
        output: &str,
    ) -> Result<(), ZaliError> {
        self.pack_internal(files, output, |_, _| {})
    }

    /// Распаковывает архив в указанную директорию.
    pub fn extract_all(&self, archive_path: &str, output_dir: &str) -> Result<(), ZaliError> {
        self.unpack_internal(archive_path, output_dir, None, |_, _| {})
    }

    /// Упаковывает файлы, уже находящиеся в памяти, в зашифрованный архив и возвращает его байты.
    /// Формат идентичен `create_archive` (тот же magic/версия/чанки/nonce-схема) — используется
    /// в средах без файловой системы (WASM в браузере).
    pub fn create_archive_bytes(
        &self,
        files: Vec<(String, Vec<u8>)>,
    ) -> Result<Vec<u8>, ZaliError> {
        let mut out = Vec::new();
        out.write_all(&self.magic)?;
        let version = self.write_version();
        out.write_u8(version)?;

        let write_str = |buf: &mut Vec<u8>, s: &str| -> io::Result<()> {
            let len = s.len().min(255) as u8;
            buf.write_u8(len)?;
            buf.write_all(&s.as_bytes()[..len as usize])
        };
        write_str(&mut out, "ZALI")?;
        write_str(&mut out, "messenger")?;

        let is_enc = self.password.is_some();
        out.write_u8(if is_enc { 1 } else { 0 })?;

        let file_count = u32::try_from(files.len())
            .map_err(|_| ZaliError::Crypto("Too many files to archive".to_string()))?;
        out.write_u32::<LittleEndian>(file_count)?;

        let mut key = [0u8; 32];
        let mut base_nonce = [0u8; 12];
        if let Some(pwd) = &self.password {
            let (salt, derived) = Self::writer_key(version, pwd);
            out.write_all(&salt)?;
            rand::thread_rng().fill_bytes(&mut base_nonce);
            out.write_all(&base_nonce)?;
            key = derived;
        }

        let mut chunk_idx: u32 = 1;

        for (arc_name, content) in &files {
            let size = content.len() as u64;

            let n_len = arc_name.len().min(65535) as u16;
            out.write_u16::<LittleEndian>(n_len)?;
            out.write_all(&arc_name.as_bytes()[..n_len as usize])?;
            out.write_u64::<LittleEndian>(size)?;

            let num_chunks = size.div_ceil(CHUNK_SIZE as u64);
            out.write_u64::<LittleEndian>(if is_enc { size + num_chunks * 16 } else { size })?;

            for chunk in content.chunks(CHUNK_SIZE) {
                if is_enc {
                    let mut n_b = base_nonce;
                    let counter = u32::from_le_bytes(n_b[8..12].try_into().unwrap_or([0u8; 4]));
                    n_b[8..12].copy_from_slice(&counter.wrapping_add(chunk_idx).to_le_bytes());
                    chunk_idx = chunk_idx
                        .checked_add(1)
                        .ok_or_else(|| ZaliError::Crypto("Chunk index overflow".to_string()))?;
                    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
                    let cipher_text = cipher
                        .encrypt(Nonce::from_slice(&n_b), chunk)
                        .map_err(|e| ZaliError::Crypto(e.to_string()))?;
                    out.write_all(&cipher_text)?;
                } else {
                    out.write_all(chunk)?;
                }
            }
        }
        Ok(out)
    }

    /// Распаковывает архив из байтов в памяти и возвращает список `(имя, содержимое)`.
    /// Используется в средах без файловой системы (WASM в браузере) — не пишет на диск.
    pub fn extract_all_bytes(&self, archive: &[u8]) -> Result<Vec<(String, Vec<u8>)>, ZaliError> {
        let mut cur = std::io::Cursor::new(archive);

        let mut found_mag = [0u8; 8];
        cur.read_exact(&mut found_mag)?;
        if found_mag != self.magic {
            return Err(ZaliError::FormatMismatch);
        }
        let version = cur.read_u8()?;
        if version != PROTOCOL_VERSION && version != PROTOCOL_VERSION_HKDF {
            return Err(ZaliError::VersionMismatch);
        }

        let read_str = |c: &mut std::io::Cursor<&[u8]>| -> io::Result<String> {
            let len = c.read_u8()? as usize;
            let mut b = vec![0u8; len];
            c.read_exact(&mut b)?;
            Ok(String::from_utf8_lossy(&b).into_owned())
        };
        read_str(&mut cur)?;
        read_str(&mut cur)?; // skip id, dom
        let flags = cur.read_u8()?;
        let count = cur.read_u32::<LittleEndian>()?;

        const MAX_ARCHIVE_FILES: u32 = 10_000;
        const MAX_TOTAL_EXTRACTED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
        if count > MAX_ARCHIVE_FILES {
            return Err(ZaliError::FormatMismatch);
        }

        let is_enc = flags & 1 != 0;
        // Упаковщик шифрует всегда, когда задан пароль (pack: is_enc = password.is_some()).
        // Незашифрованный архив при заданном ключе — подделка: флаг лежит в открытом
        // заголовке, и без этой проверки любой (включая сервер) подсовывал в
        // E2E-переписку открытый message.json от имени любого участника.
        if !is_enc && self.password.is_some() {
            return Err(ZaliError::AuthFailed);
        }
        let mut key = [0u8; 32];
        let mut base_nonce = [0u8; 12];
        if is_enc {
            let pwd = self.password.as_ref().ok_or(ZaliError::AuthFailed)?;
            let mut salt = [0u8; 16];
            cur.read_exact(&mut salt)?;
            cur.read_exact(&mut base_nonce)?;
            key = Self::reader_key(version, pwd, &salt);
        }

        let mut chunk_idx: u32 = 1;
        let mut total_extracted: u64 = 0;
        let mut results = Vec::new();

        for _ in 0..count {
            let n_len = cur.read_u16::<LittleEndian>()? as usize;
            let mut n_b = vec![0u8; n_len];
            cur.read_exact(&mut n_b)?;
            let name = String::from_utf8_lossy(&n_b).into_owned();
            let o_size = cur.read_u64::<LittleEndian>()?;
            let e_size = cur.read_u64::<LittleEndian>()?;

            total_extracted = total_extracted.saturating_add(o_size);
            if total_extracted > MAX_TOTAL_EXTRACTED_BYTES {
                return Err(ZaliError::Io(io::Error::other(
                    "Archive extraction limit exceeded",
                )));
            }

            let name_path = Path::new(&name);
            if name_path.is_absolute()
                || name_path.components().any(|component| {
                    matches!(
                        component,
                        std::path::Component::ParentDir
                            | std::path::Component::RootDir
                            | std::path::Component::Prefix(_)
                    )
                })
            {
                return Err(ZaliError::PathTraversal);
            }

            // Размеры из заголовка не доверенные: e_size больше остатка архива —
            // подделка. Раньше vec![0; e_size] выделялся до любой проверки, и
            // e_size ≈ 2^63 в присланном сообщении ронял получателя (panic через FFI).
            let remaining = (archive.len() as u64).saturating_sub(cur.position());
            if e_size > remaining {
                return Err(ZaliError::FormatMismatch);
            }
            let mut encoded = vec![0u8; e_size as usize];
            cur.read_exact(&mut encoded)?;

            let content = if is_enc {
                // Открытый текст не длиннее шифротекста.
                let mut plain = Vec::with_capacity(o_size.min(e_size) as usize);
                for enc_chunk in encoded.chunks(CHUNK_SIZE + 16) {
                    let mut n_b = base_nonce;
                    let counter = u32::from_le_bytes(n_b[8..12].try_into().unwrap_or([0u8; 4]));
                    n_b[8..12].copy_from_slice(&counter.wrapping_add(chunk_idx).to_le_bytes());
                    chunk_idx = chunk_idx
                        .checked_add(1)
                        .ok_or_else(|| ZaliError::Crypto("Chunk index overflow".to_string()))?;
                    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
                    let decrypted = cipher
                        .decrypt(Nonce::from_slice(&n_b), enc_chunk)
                        .map_err(|_| ZaliError::AuthFailed)?;
                    plain.extend_from_slice(&decrypted);
                }
                plain
            } else {
                encoded
            };
            // Заголовок записи не аутентифицирован: длина обязана сойтись с
            // расшифрованным, как это проверяет Swift (ZaliArc.swift; аудит 2026-11-18).
            if content.len() as u64 != o_size {
                return Err(ZaliError::Crypto("Entry size mismatch".to_string()));
            }

            results.push((name, content));
        }
        Ok(results)
    }

    /// Возвращает список файлов и обнаруженный магический маркер архива.
    pub fn inspect_archive(&self, archive_path: &str) -> Result<ArchiveInventory, ZaliError> {
        let mut in_file = File::open(archive_path)?;
        let mut found_mag = [0u8; 8];
        in_file.read_exact(&mut found_mag)?;
        if found_mag != self.magic {
            return Err(ZaliError::FormatMismatch);
        }
        if !matches!(in_file.read_u8()?, PROTOCOL_VERSION | PROTOCOL_VERSION_HKDF) {
            return Err(ZaliError::VersionMismatch);
        }

        let read_string = |f: &mut File| -> io::Result<String> {
            let len = f.read_u8()? as usize;
            let mut b = vec![0u8; len];
            f.read_exact(&mut b)?;
            Ok(String::from_utf8_lossy(&b).into_owned())
        };

        let _id = read_string(&mut in_file)?;
        let _dom = read_string(&mut in_file)?;
        let flags = in_file.read_u8()?;
        let count = in_file.read_u32::<LittleEndian>()?;

        if flags & 1 != 0 {
            in_file.seek(SeekFrom::Current(28))?;
        }

        let mut results = Vec::new();
        for _ in 0..count {
            let name_len = in_file.read_u16::<LittleEndian>()? as usize;
            let mut name_bytes = vec![0u8; name_len];
            in_file.read_exact(&mut name_bytes)?;
            let name = String::from_utf8_lossy(&name_bytes).into_owned();
            let o_size = in_file.read_u64::<LittleEndian>()?;
            let e_size = in_file.read_u64::<LittleEndian>()?;
            results.push((name, o_size));
            let offset = i64::try_from(e_size)
                .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "File too large"))?;
            in_file.seek(SeekFrom::Current(offset))?;
        }
        Ok((found_mag, results))
    }

    // Внутренние реализации с поддержкой прогресса
    fn pack_internal(
        &self,
        files: Vec<(String, String)>,
        output: &str,
        progress: impl Fn(f64, &str),
    ) -> Result<(), ZaliError> {
        let mut out = File::create(output)?;
        out.write_all(&self.magic)?;
        let version = self.write_version();
        out.write_u8(version)?;

        let write_str = |f: &mut File, s: &str| -> io::Result<()> {
            let len = s.len().min(255) as u8;
            f.write_u8(len)?;
            f.write_all(&s.as_bytes()[..len as usize])
        };
        write_str(&mut out, "ZALI")?;
        write_str(&mut out, "messenger")?;

        let is_enc = self.password.is_some();
        out.write_u8(if is_enc { 1 } else { 0 })?;

        let valid: Vec<_> = files
            .into_iter()
            .filter(|(p, _)| Path::new(p).exists())
            .collect();
        let file_count = u32::try_from(valid.len())
            .map_err(|_| ZaliError::Crypto("Too many files to archive".to_string()))?;
        out.write_u32::<LittleEndian>(file_count)?;

        let mut key = [0u8; 32];
        let mut base_nonce = [0u8; 12];
        if let Some(pwd) = &self.password {
            let (salt, derived) = Self::writer_key(version, pwd);
            out.write_all(&salt)?;
            rand::thread_rng().fill_bytes(&mut base_nonce);
            out.write_all(&base_nonce)?;
            key = derived;
        }

        let mut chunk_idx: u32 = 1;
        let mut buf = vec![0u8; CHUNK_SIZE + 64];

        for (i, (path, arc_name)) in valid.iter().enumerate() {
            let mut f_in = File::open(path)?;
            let size = fs::metadata(path)?.len();

            let n_len = arc_name.len().min(65535) as u16;
            out.write_u16::<LittleEndian>(n_len)?;
            out.write_all(&arc_name.as_bytes()[..n_len as usize])?;
            out.write_u64::<LittleEndian>(size)?;

            let num_chunks = size.div_ceil(CHUNK_SIZE as u64);
            out.write_u64::<LittleEndian>(if is_enc { size + num_chunks * 16 } else { size })?;

            let mut rem = size;
            while rem > 0 {
                let n = (rem as usize).min(CHUNK_SIZE);
                f_in.read_exact(&mut buf[..n])?;
                if is_enc {
                    let mut n_b = base_nonce;
                    let counter = u32::from_le_bytes(n_b[8..12].try_into().unwrap_or([0u8; 4]));
                    n_b[8..12].copy_from_slice(&counter.wrapping_add(chunk_idx).to_le_bytes());
                    chunk_idx = chunk_idx
                        .checked_add(1)
                        .ok_or_else(|| ZaliError::Crypto("Chunk index overflow".to_string()))?;
                    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
                    let cipher_text = cipher
                        .encrypt(Nonce::from_slice(&n_b), &buf[..n])
                        .map_err(|e| ZaliError::Crypto(e.to_string()))?;
                    out.write_all(&cipher_text)?;
                } else {
                    out.write_all(&buf[..n])?;
                }
                rem -= n as u64;
            }
            progress((i + 1) as f64 / valid.len() as f64, arc_name);
        }
        Ok(())
    }

    fn unpack_internal(
        &self,
        archive_path: &str,
        output_dir: &str,
        items: Option<Vec<String>>,
        progress: impl Fn(f64, &str),
    ) -> Result<(), ZaliError> {
        let mut in_file = File::open(archive_path)?;
        let mut found_mag = [0u8; 8];
        in_file.read_exact(&mut found_mag)?;
        if found_mag != self.magic {
            return Err(ZaliError::FormatMismatch);
        }
        let version = in_file.read_u8()?;
        if version != PROTOCOL_VERSION && version != PROTOCOL_VERSION_HKDF {
            return Err(ZaliError::VersionMismatch);
        }

        let read_str = |f: &mut File| -> io::Result<String> {
            let len = f.read_u8()? as usize;
            let mut b = vec![0u8; len];
            f.read_exact(&mut b)?;
            Ok(String::from_utf8_lossy(&b).into_owned())
        };
        read_str(&mut in_file)?;
        read_str(&mut in_file)?; // skip id, dom
        let flags = in_file.read_u8()?;
        let count = in_file.read_u32::<LittleEndian>()?;

        const MAX_ARCHIVE_FILES: u32 = 10_000;
        const MAX_TOTAL_EXTRACTED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
        if count > MAX_ARCHIVE_FILES {
            return Err(ZaliError::FormatMismatch);
        }

        let is_enc = flags & 1 != 0;
        // Упаковщик шифрует всегда, когда задан пароль (pack: is_enc = password.is_some()).
        // Незашифрованный архив при заданном ключе — подделка: флаг лежит в открытом
        // заголовке, и без этой проверки любой (включая сервер) подсовывал в
        // E2E-переписку открытый message.json от имени любого участника.
        if !is_enc && self.password.is_some() {
            return Err(ZaliError::AuthFailed);
        }
        let mut key = [0u8; 32];
        let mut base_nonce = [0u8; 12];
        if is_enc {
            let pwd = self.password.as_ref().ok_or(ZaliError::AuthFailed)?;
            let mut salt = [0u8; 16];
            in_file.read_exact(&mut salt)?;
            in_file.read_exact(&mut base_nonce)?;
            key = Self::reader_key(version, pwd, &salt);
        }

        let out_base = PathBuf::from(output_dir);
        let mut chunk_idx: u32 = 1;
        let mut buf = vec![0u8; CHUNK_SIZE + 64];
        let mut total_extracted: u64 = 0;

        for i in 0..count {
            let n_len = in_file.read_u16::<LittleEndian>()? as usize;
            let mut n_b = vec![0u8; n_len];
            in_file.read_exact(&mut n_b)?;
            let name = String::from_utf8_lossy(&n_b).into_owned();
            let o_size = in_file.read_u64::<LittleEndian>()?;
            let e_size = in_file.read_u64::<LittleEndian>()?;

            total_extracted = total_extracted.saturating_add(o_size);
            if total_extracted > MAX_TOTAL_EXTRACTED_BYTES {
                return Err(ZaliError::Io(io::Error::other(
                    "Archive extraction limit exceeded",
                )));
            }

            let skip = match &items {
                Some(list) => !list.contains(&name),
                None => false,
            };
            if skip {
                let offset = i64::try_from(e_size)
                    .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "File too large"))?;
                in_file.seek(SeekFrom::Current(offset))?;
                if is_enc {
                    let num = o_size.div_ceil(CHUNK_SIZE as u64);
                    let num = u32::try_from(num)
                        .map_err(|_| ZaliError::Crypto("Chunk index overflow".to_string()))?;
                    chunk_idx = chunk_idx
                        .checked_add(num)
                        .ok_or_else(|| ZaliError::Crypto("Chunk index overflow".to_string()))?;
                }
                continue;
            }

            let name_path = Path::new(&name);
            if name_path.is_absolute()
                || name_path.components().any(|component| {
                    matches!(
                        component,
                        std::path::Component::ParentDir
                            | std::path::Component::RootDir
                            | std::path::Component::Prefix(_)
                    )
                })
            {
                return Err(ZaliError::PathTraversal);
            }
            let target = out_base.join(&name);
            if !target.starts_with(&out_base) {
                return Err(ZaliError::PathTraversal);
            }
            if let Some(p) = target.parent() {
                fs::create_dir_all(p)?;
            }

            let mut out_file = File::create(&target)?;
            let mut rem = e_size;
            let mut written: u64 = 0;
            while rem > 0 {
                if is_enc {
                    let c = (rem as usize).min(CHUNK_SIZE + 16);
                    in_file.read_exact(&mut buf[..c])?;
                    let mut n_b = base_nonce;
                    let counter = u32::from_le_bytes(n_b[8..12].try_into().unwrap_or([0u8; 4]));
                    n_b[8..12].copy_from_slice(&counter.wrapping_add(chunk_idx).to_le_bytes());
                    chunk_idx = chunk_idx
                        .checked_add(1)
                        .ok_or_else(|| ZaliError::Crypto("Chunk index overflow".to_string()))?;
                    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key));
                    let decrypted = cipher
                        .decrypt(Nonce::from_slice(&n_b), &buf[..c])
                        .map_err(|_| ZaliError::AuthFailed)?;
                    out_file.write_all(&decrypted)?;
                    written += decrypted.len() as u64;
                    rem -= c as u64;
                } else {
                    let n = (rem as usize).min(CHUNK_SIZE);
                    in_file.read_exact(&mut buf[..n])?;
                    out_file.write_all(&buf[..n])?;
                    written += n as u64;
                    rem -= n as u64;
                }
            }
            if written != o_size {
                drop(out_file);
                let _ = fs::remove_file(&target);
                return Err(ZaliError::Crypto("Entry size mismatch".to_string()));
            }
            progress((i + 1) as f64 / count as f64, &name);
        }
        Ok(())
    }
}

#[cfg(test)]
mod format_v2_tests {
    use super::*;

    /// base64url(SHA-256("")) — форма любого ключа, который генерирует приложение.
    const GENERATED: &str = "47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU";

    fn pack(session: &ZaliSession) -> Vec<u8> {
        session
            .create_archive_bytes(vec![("message.json".to_string(), b"{\"t\":1}".to_vec())])
            .unwrap()
    }

    #[test]
    fn default_writer_still_writes_version_1() {
        // Пока WRITE_HKDF_ARCHIVES выключен, старые клиенты читают всё, что мы пишем.
        let bytes = pack(&ZaliSession::new(Some(GENERATED), None));
        assert_eq!(bytes[8], PROTOCOL_VERSION);
    }

    #[test]
    fn hkdf_archive_round_trips_and_needs_the_right_key() {
        let writer = ZaliSession::new(Some(GENERATED), None).with_hkdf_writes(true);
        let bytes = pack(&writer);
        assert_eq!(bytes[8], PROTOCOL_VERSION_HKDF);
        let files = ZaliSession::new(Some(GENERATED), None).extract_all_bytes(&bytes).unwrap();
        assert_eq!(files[0].1, b"{\"t\":1}");
        let other = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        assert!(ZaliSession::new(Some(other), None).extract_all_bytes(&bytes).is_err());
    }

    #[test]
    fn hkdf_archives_get_a_fresh_salt_each_time() {
        let writer = ZaliSession::new(Some(GENERATED), None).with_hkdf_writes(true);
        let (a, b) = (pack(&writer), pack(&writer));
        // magic(8) + ver(1) + "ZALI"(5) + "messenger"(10) + flags(1) + count(4) = 29
        assert_ne!(a[29..45], b[29..45]);
    }

    #[test]
    fn a_human_typed_key_stays_on_pbkdf2() {
        let bytes = pack(&ZaliSession::new(Some("мой пароль"), None).with_hkdf_writes(true));
        assert_eq!(bytes[8], PROTOCOL_VERSION);
        let files = ZaliSession::new(Some("мой пароль"), None).extract_all_bytes(&bytes).unwrap();
        assert_eq!(files[0].1, b"{\"t\":1}");
    }

    #[test]
    fn version_byte_flipped_by_an_attacker_only_fails_authentication() {
        let mut bytes = pack(&ZaliSession::new(Some(GENERATED), None).with_hkdf_writes(true));
        bytes[8] = PROTOCOL_VERSION;
        assert!(matches!(
            ZaliSession::new(Some(GENERATED), None).extract_all_bytes(&bytes),
            Err(ZaliError::AuthFailed) | Err(ZaliError::Crypto(_))
        ));
    }

    #[test]
    fn path_api_reads_and_writes_version_2_too() {
        let dir = tempfile::tempdir().unwrap();
        let src = dir.path().join("a.txt");
        std::fs::write(&src, b"hello").unwrap();
        let archive = dir.path().join("a.zali");
        let out = dir.path().join("out");
        ZaliSession::new(Some(GENERATED), None)
            .with_hkdf_writes(true)
            .create_archive(
                vec![(src.to_string_lossy().into_owned(), "a.txt".to_string())],
                &archive.to_string_lossy(),
            )
            .unwrap();
        assert_eq!(std::fs::read(&archive).unwrap()[8], PROTOCOL_VERSION_HKDF);
        let reader = ZaliSession::new(Some(GENERATED), None);
        assert_eq!(reader.inspect_archive(&archive.to_string_lossy()).unwrap().1.len(), 1);
        reader.extract_all(&archive.to_string_lossy(), &out.to_string_lossy()).unwrap();
        assert_eq!(std::fs::read(out.join("a.txt")).unwrap(), b"hello");
    }
}
