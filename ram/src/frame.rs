//! The private pipe is a stream of frames, not a stream of lines. Preserve the
//! original header bytes (including whitespace) for command fingerprints.

use std::io::{self, BufRead, Write};

const MAX_HEADER: usize = 8192;
pub(crate) const MAX_CHUNK: usize = 262_144;

pub(crate) struct Frame {
    pub header: String,
    pub bytes: Vec<u8>,
}

fn check_lengths(header: usize, payload: usize) -> io::Result<()> {
    if !(2..=MAX_HEADER).contains(&header) || payload > MAX_CHUNK {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(())
}

impl Frame {
    pub fn read(input: &mut impl BufRead) -> io::Result<Option<Self>> {
        // Only EOF between frames is a clean shutdown. Once even one byte is
        // present, require both lengths and exactly that much frame data.
        if input.fill_buf()?.is_empty() {
            return Ok(None);
        }
        let mut header_size = [0; 4];
        let mut payload_size = [0; 4];
        input.read_exact(&mut header_size)?;
        input.read_exact(&mut payload_size)?;
        let header_len = u32::from_be_bytes(header_size) as usize;
        let payload_len = u32::from_be_bytes(payload_size) as usize;
        check_lengths(header_len, payload_len)?;

        let mut header = vec![0; header_len];
        input.read_exact(&mut header)?;
        let header = String::from_utf8(header).map_err(|_| io::ErrorKind::InvalidData)?;
        let mut bytes = vec![0; payload_len];
        input.read_exact(&mut bytes)?;
        Ok(Some(Self { header, bytes }))
    }

    pub fn write(&self, output: &mut impl Write) -> io::Result<()> {
        check_lengths(self.header.len(), self.bytes.len())?;
        output.write_all(&(self.header.len() as u32).to_be_bytes())?;
        output.write_all(&(self.bytes.len() as u32).to_be_bytes())?;
        output.write_all(self.header.as_bytes())?;
        output.write_all(&self.bytes)?;
        output.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::BufReader;

    #[test]
    fn split_prefix_coalesced_frames_and_binary_payload() {
        let mut wire = Vec::new();
        let first = Frame {
            header: "{}".into(),
            bytes: vec![0, 255, b'\n'],
        };
        first.write(&mut wire).unwrap();
        assert_eq!(&wire, b"\0\0\0\x02\0\0\0\x03{}\0\xff\n");
        let largest = Frame {
            header: format!("{{{}}}", " ".repeat(MAX_HEADER - 2)),
            bytes: vec![0xff; MAX_CHUNK],
        };
        largest.write(&mut wire).unwrap();
        let mut input = BufReader::with_capacity(1, wire.as_slice());
        for expected in [first, largest] {
            let actual = Frame::read(&mut input).unwrap().unwrap();
            assert_eq!(actual.header, expected.header);
            assert_eq!(actual.bytes, expected.bytes);
        }
        assert!(Frame::read(&mut input).unwrap().is_none());
    }

    #[test]
    fn rejects_invalid_prefix_before_body_and_rejects_every_truncation() {
        for (head, bytes) in [(0u32, 0u32), (1, 0), (8193, 0), (2, 262_145), (2, u32::MAX)] {
            let prefix = [head.to_be_bytes(), bytes.to_be_bytes()].concat();
            let err = Frame::read(&mut prefix.as_slice()).err().unwrap();
            assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        }
        let wire = b"\0\0\0\x02\0\0\0\x02{}ab";
        for end in 1..wire.len() {
            let err = Frame::read(&mut &wire[..end]).err().unwrap();
            assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
        }
        assert!(Frame::read(&mut &b"\0\0\0\x02\0\0\0\0{\xff"[..]).is_err());
    }
}
