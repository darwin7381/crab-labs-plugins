//! A31. All boundaries are byte positions. A partially appended row is never decoded.
use std::{
    fs::{self, File},
    io,
    os::unix::fs::{FileExt, MetadataExt},
    path::{Path, PathBuf},
};

pub const MIB: u64 = 1024 * 1024;
const BLOCK: usize = 64 * 1024;
const ROW: u64 = 256 * 1024;
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mark {
    pub path: PathBuf,
    pub ino: Option<u64>,
    pub size: u64,
}
impl Mark {
    pub fn read(path: &Path) -> io::Result<Self> {
        let (ino, size) = match fs::metadata(path) {
            Ok(m) => (Some(m.ino()), m.len()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (None, 0),
            Err(e) => return Err(e),
        };
        Ok(Mark {
            path: path.into(),
            ino,
            size,
        })
    }
    pub fn open(&self) -> io::Result<Option<File>> {
        let f = File::open(&self.path)?;
        Ok((Some(f.metadata()?.ino()) == self.ino).then_some(f))
    }
}
pub struct Line<'a> {
    pub start: u64,
    pub next: u64,
    pub text: &'a str,
}
fn changed() -> io::Error {
    io::Error::other("transcript changed during read")
}
fn exact(f: &File, b: &mut [u8], at: u64) -> io::Result<()> {
    if f.read_at(b, at)? != b.len() {
        return Err(changed());
    }
    Ok(())
}

/// Visit newest first. False stops the scan without reading another block.
pub fn back(f: &File, size: u64, from: u64, mut visit: impl FnMut(Line) -> bool) -> io::Result<()> {
    let floor = from.saturating_sub(1);
    let mut pos = size;
    let mut end = None;
    let mut buf = vec![0; BLOCK];
    let mut parts = Vec::new();
    while pos > floor {
        let n = (pos - floor).min(BLOCK as u64) as usize;
        pos -= n as u64;
        exact(f, &mut buf[..n], pos)?;
        let mut hi = n;
        while hi > 0 {
            let nl = buf[..hi].iter().rposition(|&b| b == b'\n');
            let low = nl.map_or(0, |i| i + 1);
            let start = pos + low as u64;
            if nl.is_none() && pos > floor {
                if end.is_some_and(|e| e - start < ROW) {
                    parts.push(buf[..hi].to_vec());
                }
                break;
            }
            if start < from {
                return Ok(());
            }
            if let Some(stop) = end {
                let mut bytes = Vec::new();
                let row = if stop - start >= ROW {
                    &[][..]
                } else if parts.is_empty() {
                    &buf[low..hi]
                } else {
                    bytes.extend_from_slice(&buf[low..hi]);
                    for p in parts.iter().rev() {
                        bytes.extend_from_slice(p);
                    }
                    &bytes
                };
                if !visit(Line {
                    start,
                    next: stop + 1,
                    text: &String::from_utf8_lossy(row),
                }) {
                    return Ok(());
                }
            }
            parts.clear();
            let Some(i) = nl else { break };
            hi = i;
            end = Some(pos + i as u64);
        }
    }
    Ok(())
}

#[derive(Default)]
pub struct Cursor {
    pub scanned: u64,
    pub start: u64,
}
impl Cursor {
    pub fn appended(&mut self, f: &File, size: u64, budget: u64, mut visit: impl FnMut(Line) -> bool) -> io::Result<()> {
        let end = size.min(self.scanned.saturating_add(budget));
        let mut block = vec![0; end.saturating_sub(self.scanned).min(BLOCK as u64) as usize];
        while self.scanned < end {
            let pos = self.scanned;
            let n = f.read_at(&mut block[..(end - pos).min(BLOCK as u64) as usize], pos)?;
            if n == 0 {
                return Err(changed());
            }
            for (i, _) in block[..n].iter().enumerate().filter(|(_, b)| **b == b'\n') {
                let start = self.start;
                let len = pos + i as u64 - start;
                let mut reread = Vec::new();
                let row = if start >= pos {
                    &block[(start - pos) as usize..i]
                } else if len <= ROW {
                    reread.resize(len as usize, 0);
                    exact(f, &mut reread, start)?;
                    &reread
                } else {
                    &[][..]
                };
                self.start = pos + i as u64 + 1;
                if !visit(Line {
                    start,
                    next: self.start,
                    text: &String::from_utf8_lossy(row),
                }) {
                    return Ok(());
                }
            }
            self.scanned += n as u64;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    #[test]
    fn both_directions_preserve_partial_rows_and_byte_boundaries() {
        let tmp = super::super::tests::Temp::new();
        let path = tmp.0.join("a.jsonl");
        assert_eq!(Mark::read(&path).unwrap().ino, None);
        fs::write(&path, "一\n二\n三").unwrap();
        let f = File::open(&path).unwrap();
        let mut got = Vec::new();
        back(&f, 11, 0, |r| {
            got.push((r.start, r.next, r.text.to_owned()));
            true
        })
        .unwrap();
        assert_eq!(got, [(4, 8, "二".to_string()), (0, 4, "一".to_string())]);
        let mut c = Cursor::default();
        got.clear();
        let mut read = |n| {
            c.appended(&f, n, 16 * MIB, |r| {
                got.push((r.start, r.next, r.text.to_owned()));
                true
            })
            .unwrap()
        };
        read(11);
        fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap()
            .write_all(b"\n")
            .unwrap();
        read(12);
        read(12);
        assert_eq!(got.len(), 3);
        assert_eq!(got[2], (8, 12, "三".into()));
        assert!(back(&f, 13, 0, |_| true).is_err());
        assert!(c.appended(&f, 13, 16 * MIB, |_| true).is_err());
    }
    #[test]
    fn reverse_limit_exclusive_forward_inclusive() {
        let tmp = super::super::tests::Temp::new();
        let path = tmp.0.join("b.jsonl");
        let input = format!("{}\n{}\n", "x".repeat(ROW as usize), "x".repeat(BLOCK - 1) + "我");
        fs::write(&path, &input).unwrap();
        let f = File::open(path).unwrap();
        let mut sizes = Vec::new();
        back(&f, input.len() as u64, 0, |r| {
            sizes.push(r.text.len());
            true
        })
        .unwrap();
        assert_eq!(sizes, [BLOCK + 2, 0]);
        let mut c = Cursor::default();
        sizes.clear();
        while c.scanned < input.len() as u64 {
            c.appended(&f, input.len() as u64, 65535, |r| {
                sizes.push(r.text.len());
                true
            })
            .unwrap();
        }
        assert_eq!(sizes, [ROW as usize, BLOCK + 2]);
    }
}
