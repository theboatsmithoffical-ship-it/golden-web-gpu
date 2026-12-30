use super::Sample;
use std::ffi::CStr;
use std::mem::MaybeUninit;
use std::ptr;

unsafe extern "C" {
    fn host_page_size(host: libc::host_t, size: *mut libc::vm_size_t) -> libc::kern_return_t;
    fn mach_port_deallocate(
        task: libc::mach_port_t,
        port: libc::mach_port_t,
    ) -> libc::kern_return_t;
}

// SAFETY: T must match the named kernel value's ABI and accept arbitrary bit patterns.
unsafe fn sysctl<T>(name: &CStr) -> Option<T> {
    let mut out = MaybeUninit::<T>::uninit();
    let mut len = size_of::<T>();
    let result = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            out.as_mut_ptr().cast(),
            &mut len,
            ptr::null_mut(),
            0,
        )
    };
    (result == 0 && len == size_of::<T>()).then(|| unsafe { out.assume_init() })
}

#[allow(deprecated)] // libc still exposes the Mach port accessors, but prefers mach2.
fn free_bytes() -> Option<u64> {
    // SAFETY: the kernel receives the buffer size in integer_t units. Zero-fill so
    // older hosts can return a shorter structure. Only the first word is needed.
    unsafe {
        let host = libc::mach_host_self();
        if host == 0 {
            return None;
        }
        let mut stats: libc::vm_statistics64 = std::mem::zeroed();
        let mut count = libc::HOST_VM_INFO64_COUNT;
        let mut size = 0;
        let pages = host_page_size(host, &mut size);
        let result = libc::host_statistics64(
            host,
            libc::HOST_VM_INFO64,
            ptr::addr_of_mut!(stats).cast(),
            &mut count,
        );
        let released = mach_port_deallocate(libc::mach_task_self(), host);
        if [pages, result, released] != [libc::KERN_SUCCESS; 3] || count == 0 || size == 0 {
            return None;
        }
        // free_count already includes speculative pages. Do not add inactive or compressed pages.
        u64::from(stats.free_count).checked_mul(size as u64)
    }
}

pub(super) fn sample() -> Option<Sample> {
    // SAFETY: Darwin exposes these values as a uint64, xsw_usage and int respectively.
    let total = unsafe { sysctl::<u64>(c"hw.memsize") }?;
    let swap = unsafe { sysctl::<libc::xsw_usage>(c"vm.swapusage") };
    let level = unsafe { sysctl::<i32>(c"kern.memorystatus_vm_pressure_level") };
    let mut sample = Sample::new(total, free_bytes()?, swap.map(|s| s.xsu_used));
    if level != Some(1) {
        // Require an explicit NORMAL pressure state, even if plentiful pages appear free.
        sample.constrain(0, 0);
    }
    Some(sample)
}
