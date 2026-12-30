use super::Sample;
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

pub(super) fn sample() -> Option<Sample> {
    let mut status = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: the buffer has the documented layout and size and is exclusively borrowed.
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        return None;
    }

    // The PageFile fields describe commit limit and remaining commit, not swap usage.
    let mut sample = Sample::new(status.ullTotalPhys, status.ullAvailPhys, None);
    sample.constrain(status.ullTotalPageFile, status.ullAvailPageFile);
    sample.constrain(status.ullTotalVirtual, status.ullAvailVirtual);
    Some(sample)
}
