//! Root-state safety: every component of a path the module or helper trusts
//! must be owned by root and not group- or world-writable.

use std::io::Read as _;
use std::os::unix::fs::{FileTypeExt as _, MetadataExt as _};
use std::path::{Path, PathBuf};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unsafe {
    Missing,
    NotOwned,
    Writable,
    WrongType,
    Unreadable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Dir,
    File,
}

#[derive(Clone, Debug)]
pub struct Policy {
    /// Owners accepted for root state. Production: only root. Tests add their
    /// own uid so they can run against a temporary directory.
    pub owners: Vec<u32>,
}

impl Policy {
    pub fn root() -> Self {
        Self { owners: vec![0] }
    }
}

fn check_meta(meta: &std::fs::Metadata, policy: &Policy) -> Result<(), Unsafe> {
    if !policy.owners.contains(&meta.uid()) {
        return Err(Unsafe::NotOwned);
    }
    // A symlink's own mode bits mean nothing; its target is checked through
    // the canonical path.
    if !meta.file_type().is_symlink() && meta.mode() & 0o022 != 0 {
        return Err(Unsafe::Writable);
    }
    Ok(())
}

fn check_components(path: &Path, policy: &Policy) -> Result<(), Unsafe> {
    let mut prefix = PathBuf::new();
    for component in path.components() {
        prefix.push(component);
        let meta = std::fs::symlink_metadata(&prefix).map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => Unsafe::Missing,
            _ => Unsafe::Unreadable,
        })?;
        check_meta(&meta, policy)?;
    }
    Ok(())
}

/// Every component of `path` belongs to an accepted owner. Unlike
/// `check_path` a group-writable directory passes, so a program under
/// `/nix/store` (root:nixbld, sticky) can be judged by whether the user can
/// change it (`sudo_argv::replaceable_by`) instead.
pub fn owned(path: &Path, policy: &Policy) -> bool {
    let mut prefix = PathBuf::new();
    path.is_absolute()
        && path.components().all(|component| {
            prefix.push(component);
            std::fs::symlink_metadata(&prefix).is_ok_and(|meta| policy.owners.contains(&meta.uid()))
        })
}

/// Checks the lexical path and the canonical path, so a root-owned symlink
/// into a writable location is rejected as well as a writable directory.
pub fn check_path(path: &Path, policy: &Policy, kind: Kind) -> Result<(), Unsafe> {
    if !path.is_absolute() {
        return Err(Unsafe::WrongType);
    }
    check_components(path, policy)?;
    let canonical = std::fs::canonicalize(path).map_err(|_| Unsafe::Missing)?;
    check_components(&canonical, policy)?;
    let meta = std::fs::metadata(&canonical).map_err(|_| Unsafe::Unreadable)?;
    match kind {
        Kind::Dir if meta.is_dir() => Ok(()),
        Kind::File if meta.is_file() => Ok(()),
        _ => Err(Unsafe::WrongType),
    }
}

/// Like `check_path(..., Kind::File)`, except canonical ancestor directories
/// may be group-writable when sticky and not world-writable (NixOS's
/// `/nix/store`, mode 1775 `root:nixbld`, where only root can replace a
/// root-owned entry). Used narrowly for Linux `/etc/shells`.
#[cfg(any(target_os = "linux", test))]
pub fn check_store_backed_file(path: &Path, policy: &Policy) -> Result<(), Unsafe> {
    if !path.is_absolute() {
        return Err(Unsafe::WrongType);
    }
    check_components(path, policy)?;
    let canonical = std::fs::canonicalize(path).map_err(|_| Unsafe::Missing)?;
    let target = std::fs::symlink_metadata(&canonical).map_err(|_| Unsafe::Unreadable)?;
    if !target.file_type().is_file() {
        return Err(Unsafe::WrongType);
    }
    check_meta(&target, policy)?;
    let parent = canonical.parent().ok_or(Unsafe::WrongType)?;
    let mut prefix = PathBuf::new();
    for component in parent.components() {
        prefix.push(component);
        let meta = std::fs::symlink_metadata(&prefix).map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => Unsafe::Missing,
            _ => Unsafe::Unreadable,
        })?;
        if !meta.file_type().is_dir() {
            return Err(Unsafe::WrongType);
        }
        if !policy.owners.contains(&meta.uid()) {
            return Err(Unsafe::NotOwned);
        }
        let mode = meta.mode();
        if mode & 0o002 != 0 || (mode & 0o020 != 0 && mode & 0o1000 == 0) {
            return Err(Unsafe::Writable);
        }
    }
    Ok(())
}

/// For entries of an already-checked directory: a regular file, not a symlink.
pub fn check_leaf(path: &Path, policy: &Policy, kind: Kind) -> Result<(), Unsafe> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| Unsafe::Missing)?;
    check_meta(&meta, policy)?;
    let file_type = meta.file_type();
    match kind {
        Kind::File if file_type.is_file() => Ok(()),
        Kind::Dir if file_type.is_dir() => Ok(()),
        _ => Err(Unsafe::WrongType),
    }
}

pub fn read_limited(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(std::io::Error::other("file too large"));
    }
    Ok(bytes)
}

/// The T3 socket: a socket (not a symlink) owned by `uid`, in a directory owned
/// by `uid` or root that is not group- or world-writable.
pub fn check_socket(path: &Path, uid: u32) -> Result<(), Unsafe> {
    if !path.is_absolute() || path.as_os_str().len() > crate::MAX_SOCKET_PATH_BYTES {
        return Err(Unsafe::WrongType);
    }
    let meta = std::fs::symlink_metadata(path).map_err(|_| Unsafe::Missing)?;
    if !meta.file_type().is_socket() {
        return Err(Unsafe::WrongType);
    }
    if meta.uid() != uid {
        return Err(Unsafe::NotOwned);
    }
    let parent = path.parent().ok_or(Unsafe::WrongType)?;
    let dir = std::fs::symlink_metadata(parent).map_err(|_| Unsafe::Missing)?;
    if !dir.is_dir() {
        return Err(Unsafe::WrongType);
    }
    if dir.uid() != uid && dir.uid() != 0 {
        return Err(Unsafe::NotOwned);
    }
    if dir.mode() & 0o022 != 0 {
        return Err(Unsafe::Writable);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_fs;
    use std::os::unix::fs::{PermissionsExt as _, symlink};

    #[test]
    fn store_backed_file_allows_sticky_group_writable_ancestors_only() {
        let root = test_fs::private_dir();
        let store = root.join("store");
        test_fs::create_dirs(&store);
        let target = store.join("etc-shells");
        test_fs::write(&target, "/bin/sh\n");
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o444)).unwrap();
        let link = root.join("shells");
        symlink(&target, &link).unwrap();
        let policy = test_fs::policy();

        // /nix/store layout: sticky + group-writable (1775), regular 0444 file.
        std::fs::set_permissions(&store, std::fs::Permissions::from_mode(0o1775)).unwrap();
        assert_eq!(
            check_path(&link, &policy, Kind::File),
            Err(Unsafe::Writable)
        );
        assert_eq!(check_store_backed_file(&link, &policy), Ok(()));

        // Non-sticky group-writable dir (0775) is rejected.
        std::fs::set_permissions(&store, std::fs::Permissions::from_mode(0o775)).unwrap();
        assert_eq!(
            check_store_backed_file(&link, &policy),
            Err(Unsafe::Writable)
        );

        // World-writable sticky dir like /tmp (1777) is rejected.
        std::fs::set_permissions(&store, std::fs::Permissions::from_mode(0o1777)).unwrap();
        assert_eq!(
            check_store_backed_file(&link, &policy),
            Err(Unsafe::Writable)
        );

        // Group-writable target file inside a sticky dir is rejected.
        std::fs::set_permissions(&store, std::fs::Permissions::from_mode(0o1775)).unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o664)).unwrap();
        assert_eq!(
            check_store_backed_file(&link, &policy),
            Err(Unsafe::Writable)
        );

        // Relative paths and non-owner policies are rejected.
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o444)).unwrap();
        assert_eq!(
            check_store_backed_file(Path::new("etc/shells"), &policy),
            Err(Unsafe::WrongType)
        );
        if unsafe { libc::getuid() } != 0 {
            assert_eq!(
                check_store_backed_file(&link, &Policy::root()),
                Err(Unsafe::NotOwned)
            );
        }

        std::fs::set_permissions(&store, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }
}
