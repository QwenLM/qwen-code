use std::io;
use std::mem::size_of;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::CommandExt;
use std::process::{Child, Command, ExitStatus};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use winapi::shared::minwindef::{DWORD, FALSE, LPVOID};
use winapi::um::handleapi::INVALID_HANDLE_VALUE;
use winapi::um::jobapi2::{
    AssignProcessToJobObject, CreateJobObjectW, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject,
};
use winapi::um::processthreadsapi::{OpenThread, ResumeThread};
use winapi::um::tlhelp32::{
    CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
};
use winapi::um::winbase::{CREATE_NO_WINDOW, CREATE_SUSPENDED};
use winapi::um::winnt::{
    JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, THREAD_SUSPEND_RESUME,
};

pub(super) struct GroupChild {
    pub(super) process: Child,
    job: OwnedHandle,
}

impl GroupChild {
    pub(super) fn inner(&mut self) -> &mut Child {
        &mut self.process
    }

    pub(super) fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.process.try_wait()
    }

    pub(super) fn active_processes(&self) -> io::Result<u32> {
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: the owned job outlives the query and the buffer matches the information class.
        let ok = unsafe {
            QueryInformationJobObject(
                self.job.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                &mut info as *mut _ as LPVOID,
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as DWORD,
                null_mut(),
            )
        };
        if ok == FALSE {
            return Err(io::Error::last_os_error());
        }
        Ok(info.ActiveProcesses)
    }

    pub(super) fn terminate_and_wait(&self, timeout: Duration) -> bool {
        // The leader may already have exited. Only the job can confirm that
        // every worker is gone, including when termination races natural exit.
        let deadline = Instant::now() + timeout;
        // SAFETY: the job handle remains open for the entire stop.
        let terminated = unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) };
        loop {
            match self.active_processes() {
                Ok(0) => return true,
                Err(_) => return false,
                Ok(_) if terminated == FALSE || Instant::now() >= deadline => return false,
                Ok(_) => std::thread::sleep(super::STOP_POLL_INTERVAL),
            }
        }
    }
}

pub(super) fn spawn_runtime_group(command: &mut Command) -> io::Result<GroupChild> {
    // SAFETY: create an unnamed, non-inheritable job and take ownership on success.
    let job = unsafe {
        let raw = CreateJobObjectW(null_mut(), null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        OwnedHandle::from_raw_handle(raw)
    };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    // SAFETY: the limits buffer matches the information class and is valid for the call.
    let ok = unsafe {
        SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            &mut limits as *mut _ as LPVOID,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as DWORD,
        )
    };
    if ok == FALSE {
        return Err(io::Error::last_os_error());
    }

    // Assign the *same* job we will query before any runtime code can spawn workers.
    let mut process = command
        .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
        .spawn()?;
    // SAFETY: both handles are owned and valid until the call returns.
    if unsafe { AssignProcessToJobObject(job.as_raw_handle(), process.as_raw_handle()) } == FALSE {
        let error = io::Error::last_os_error();
        let _ = process.kill();
        return Err(error);
    }
    // On failure, dropping the job also terminates the suspended process.
    resume_initial_thread(process.id())?;
    Ok(GroupChild { process, job })
}

// Stable std::process::Child does not expose the primary thread handle.
// A newly created suspended process has only its initial thread.
fn resume_initial_thread(pid: u32) -> io::Result<()> {
    // SAFETY: own each valid handle once. Thread32First/Next fill a sized,
    // initialized THREADENTRY32 while the snapshot remains open.
    unsafe {
        let raw = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
        if raw == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let snapshot = OwnedHandle::from_raw_handle(raw);
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as DWORD,
            ..Default::default()
        };
        let mut found = Thread32First(snapshot.as_raw_handle(), &mut entry);
        while found != FALSE {
            if entry.th32OwnerProcessID == pid {
                let raw = OpenThread(THREAD_SUSPEND_RESUME, FALSE, entry.th32ThreadID);
                if raw.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let thread = OwnedHandle::from_raw_handle(raw);
                if ResumeThread(thread.as_raw_handle()) == DWORD::MAX {
                    return Err(io::Error::last_os_error());
                }
                return Ok(());
            }
            found = Thread32Next(snapshot.as_raw_handle(), &mut entry);
        }
        Err(io::Error::last_os_error())
    }
}
