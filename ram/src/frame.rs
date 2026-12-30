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
