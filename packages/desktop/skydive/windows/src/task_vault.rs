use crate::{
    action_batch::ActionBatch,
    task_store::{ActionReceipt, Outcome, Store, TaskVersion},
};
use std::{
    ffi::{c_void, OsString},
    fs::{self, File, Metadata, OpenOptions},
    io,
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        fs::{MetadataExt, OpenOptionsExt},
        io::{FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr,
};
use windows::{
    core::{PCWSTR, PWSTR},
    Win32::{
        Foundation::{LocalFree, ERROR_ALREADY_EXISTS, HANDLE, HLOCAL},
        Security::{
            Authorization::{
                ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
                GetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
            },
            Cryptography::{
                CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
            },
            EqualSid, GetAce, GetSecurityDescriptorControl, GetTokenInformation, TokenUser,
            ACCESS_ALLOWED_ACE, ACE_HEADER, CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION,
            OBJECT_INHERIT_ACE, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
            SECURITY_ATTRIBUTES, SE_DACL_PROTECTED, TOKEN_QUERY, TOKEN_USER,
        },
        Storage::FileSystem::{
            CreateDirectoryW, FILE_ALL_ACCESS, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_FLAG_OPEN_REPARSE_POINT,
        },
        System::{
            Com::{CoCreateGuid, CoTaskMemFree},
            SystemServices::ACCESS_ALLOWED_ACE_TYPE,
            Threading::{GetCurrentProcess, OpenProcessToken},
        },
        UI::Shell::{FOLDERID_LocalAppData, SHGetKnownFolderPath, KF_FLAG_DEFAULT},
    },
};

pub(crate) struct Vault {
    store: Store,
    workspace: String,
    _lease: File,
}

impl Vault {
    pub(crate) fn open(workspace: String) -> io::Result<Self> {
        let directory = known_local_app_data()?.join("Qwen Skydive Preview");
        Self::open_at(workspace, &directory)
    }

    pub(crate) fn open_at(workspace: String, directory: &Path) -> io::Result<Self> {
        if workspace.is_empty() || workspace.len() > 256 || workspace.chars().any(char::is_control)
        {
            return Err(unavailable());
        }
        private_directory(directory)?;
        let lease = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(directory.join("picture.lock"))?;
        require_file(&lease.metadata()?)?;
        for name in [
            "picture.sqlite3",
            "picture.sqlite3-wal",
            "picture.sqlite3-shm",
        ] {
            match fs::symlink_metadata(directory.join(name)) {
                Ok(metadata) => require_file(&metadata)?,
                Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                Err(error) => return Err(error),
            }
        }
        Ok(Self {
            store: Store::open(&directory.join("picture.sqlite3"), workspace.clone())?,
            workspace,
            _lease: lease,
        })
    }

    pub(crate) fn recent(&self) -> io::Result<Option<Remembered>> {
        let Some(record) = self.store.recent()? else {
            return Ok(None);
        };
        let question = protect(
            &self.workspace,
            &record.task.id,
            &record.sealed_question,
            false,
        )?;
        let question = String::from_utf8(question).map_err(|_| unavailable())?;
        if !valid_question(&question) {
            return Err(unavailable());
        }
        Ok(Some(Remembered {
            question,
            retry: record.interrupted.then_some(record.task),
        }))
    }

    pub(crate) fn begin(
        &self,
        question: &str,
        previous: Option<&Remembered>,
    ) -> io::Result<TaskVersion> {
        if !valid_question(question) {
            return Err(unavailable());
        }
        if let Some(recent) = previous.filter(|recent| recent.question == question) {
            if let Some(task) = &recent.retry {
                return self.store.retry(task);
            }
        }
        let id = task_id()?;
        let encrypted = protect(&self.workspace, &id, question.as_bytes(), true)?;
        self.store.begin(id, &encrypted)
    }

    pub(crate) fn finish(&self, task: &TaskVersion, outcome: Outcome) -> io::Result<()> {
        self.store.finish(task, outcome)
    }

    pub(crate) fn live_note(&self) -> io::Result<Option<String>> {
        let Some(sealed) = self.store.live_note()? else {
            return Ok(None);
        };
        let bytes = dpapi(&self.live_note_context(), &sealed, false)?;
        let note = String::from_utf8(bytes).map_err(|_| unavailable())?;
        valid_live_note(&note)
            .then_some(Some(note))
            .ok_or_else(unavailable)
    }

    pub(crate) fn begin_live(&self, note: &str) -> io::Result<TaskVersion> {
        if !valid_live_note(note) {
            return Err(unavailable());
        }
        let sealed_note = if note.is_empty() {
            None
        } else {
            Some(dpapi(&self.live_note_context(), note.as_bytes(), true)?)
        };
        self.store
            .begin_live_with_note(task_id()?, sealed_note.as_deref())
    }

    pub(crate) fn forget_live_note(&self) -> io::Result<()> {
        self.store.forget_live_note()
    }

    fn live_note_context(&self) -> String {
        format!("qwen-skydive-windows-live-note-v1\0{}", self.workspace)
    }

    pub(crate) fn finish_live(&self, task: &TaskVersion, outcome: Outcome) -> io::Result<()> {
        self.store.finish_live(task, outcome)
    }

    pub(crate) fn action_batch(&self, task: TaskVersion) -> ActionBatch<'_> {
        ActionBatch::new(&self.store, task)
    }

    pub(crate) fn action_receipts(&self, task: &TaskVersion) -> io::Result<Vec<ActionReceipt>> {
        self.store.action_receipts(task)
    }

    pub(crate) fn forget(&self) -> io::Result<()> {
        self.store.forget()
    }
}

pub(crate) fn action_fixture_directory() -> io::Result<PathBuf> {
    let directory =
        known_local_app_data()?.join(format!("Qwen Skydive Action Test {}", task_id()?));
    fs::create_dir(&directory)?;
    Ok(directory)
}

pub(crate) struct Remembered {
    pub(crate) question: String,
    retry: Option<TaskVersion>,
}

fn task_id() -> io::Result<String> {
    let id = unsafe { CoCreateGuid() }.map_err(io::Error::other)?;
    Ok(format!("{id:?}"))
}

fn valid_question(question: &str) -> bool {
    !question.trim().is_empty()
        && !question.contains('\0')
        && question.encode_utf16().count() <= 1000
}

fn require_file(metadata: &Metadata) -> io::Result<()> {
    (metadata.is_file() && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0)
        .then_some(())
        .ok_or_else(unavailable)
}

fn known_local_app_data() -> io::Result<PathBuf> {
    unsafe {
        let path = SHGetKnownFolderPath(&FOLDERID_LocalAppData, KF_FLAG_DEFAULT, None)
            .map_err(io::Error::other)?;
        let directory = PathBuf::from(OsString::from_wide(path.as_wide()));
        CoTaskMemFree(Some(path.0.cast()));
        Ok(directory)
    }
}

fn private_directory(directory: &Path) -> io::Result<()> {
    let name: Vec<_> = directory.as_os_str().encode_wide().chain([0]).collect();
    let name = PCWSTR(name.as_ptr());
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).map_err(io::Error::other)?;
        let _token = OwnedHandle::from_raw_handle(token.0);
        let mut size = 0;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut size);
        let mut information = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
        GetTokenInformation(
            token,
            TokenUser,
            Some(information.as_mut_ptr().cast()),
            size,
            &mut size,
        )
        .map_err(io::Error::other)?;
        let sid = (*information.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        let mut string = PWSTR::null();
        ConvertSidToStringSidW(sid, &mut string).map_err(io::Error::other)?;
        let _string = LocalMemory(string.0.cast());
        let sid_text = string.to_string().map_err(io::Error::other)?;
        let policy: Vec<_> = format!("O:{sid_text}D:P(A;OICI;FA;;;{sid_text})")
            .encode_utf16()
            .chain([0])
            .collect();
        let mut descriptor = PSECURITY_DESCRIPTOR::default();
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            PCWSTR(policy.as_ptr()),
            SDDL_REVISION_1,
            &mut descriptor,
            None,
        )
        .map_err(io::Error::other)?;
        let _descriptor = LocalMemory(descriptor.0);
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: false.into(),
        };
        if let Err(error) = CreateDirectoryW(name, Some(&attributes)) {
            if error.code() != ERROR_ALREADY_EXISTS.to_hresult() {
                return Err(io::Error::other(error));
            }
        }
        let metadata = fs::symlink_metadata(directory)?;
        if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(unavailable());
        }
        let mut owner = PSID::default();
        let mut acl = ptr::null_mut();
        let mut actual = PSECURITY_DESCRIPTOR::default();
        GetNamedSecurityInfoW(
            name,
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            Some(&mut owner),
            None,
            Some(&mut acl),
            None,
            &mut actual,
        )
        .ok()
        .map_err(io::Error::other)?;
        let _actual = LocalMemory(actual.0);
        let (mut control, mut revision) = (0, 0);
        GetSecurityDescriptorControl(actual, &mut control, &mut revision)
            .map_err(io::Error::other)?;
        if control & SE_DACL_PROTECTED.0 == 0
            || EqualSid(owner, sid).is_err()
            || acl.is_null()
            || (*acl).AceCount != 1
        {
            return Err(unavailable());
        }
        let mut ace = ptr::null_mut();
        GetAce(acl, 0, &mut ace).map_err(io::Error::other)?;
        let header = &*ace.cast::<ACE_HEADER>();
        if u32::from(header.AceType) != ACCESS_ALLOWED_ACE_TYPE
            || u32::from(header.AceFlags) != (CONTAINER_INHERIT_ACE | OBJECT_INHERIT_ACE).0
            || usize::from(header.AceSize) < size_of::<ACCESS_ALLOWED_ACE>()
        {
            return Err(unavailable());
        }
        let allowed = &*ace.cast::<ACCESS_ALLOWED_ACE>();
        let ace_sid = PSID(ptr::addr_of!(allowed.SidStart).cast_mut().cast());
        if allowed.Mask != FILE_ALL_ACCESS.0 || EqualSid(ace_sid, sid).is_err() {
            return Err(unavailable());
        }
        Ok(())
    }
}

struct LocalMemory(*mut c_void);

impl Drop for LocalMemory {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(Some(HLOCAL(self.0))) };
        }
    }
}

fn protect(workspace: &str, id: &str, bytes: &[u8], seal: bool) -> io::Result<Vec<u8>> {
    dpapi(
        &format!("qwen-skydive-windows-picture-v1\0{workspace}\0{id}"),
        bytes,
        seal,
    )
}

fn valid_live_note(note: &str) -> bool {
    !note.contains('\0') && note.encode_utf16().count() <= 1000
}

fn dpapi(context: &str, bytes: &[u8], seal: bool) -> io::Result<Vec<u8>> {
    fn blob(bytes: &[u8]) -> CRYPT_INTEGER_BLOB {
        CRYPT_INTEGER_BLOB {
            cbData: bytes.len() as u32,
            pbData: bytes.as_ptr().cast_mut(),
        }
    }
    let data = blob(bytes);
    let entropy = blob(context.as_bytes());
    let mut output = CRYPT_INTEGER_BLOB::default();
    unsafe {
        if seal {
            CryptProtectData(
                &data,
                PCWSTR::null(),
                Some(&entropy),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &data,
                None,
                Some(&entropy),
                None,
                None,
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
        .map_err(io::Error::other)?;
        let _memory = LocalMemory(output.pbData.cast());
        if output.pbData.is_null() || output.cbData == 0 {
            return Err(unavailable());
        }
        let bytes = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = bytes.to_vec();
        if !seal {
            for byte in bytes {
                ptr::write_volatile(byte, 0);
            }
        }
        Ok(result)
    }
}

fn unavailable() -> io::Error {
    io::Error::other("Skydive Windows picture vault is unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_binds_context_to_the_workspace_and_task() {
        let sealed = protect("workspace-a", "task-1", b"private question", true).unwrap();
        assert!(!sealed.windows(16).any(|bytes| bytes == b"private question"));
        assert_eq!(
            protect("workspace-a", "task-1", &sealed, false).unwrap(),
            b"private question"
        );
        assert!(protect("workspace-b", "task-1", &sealed, false).is_err());
        assert!(protect("workspace-a", "task-2", &sealed, false).is_err());
    }

    #[test]
    fn windows_live_notes_are_sealed_and_workspace_scoped() {
        let directory = action_fixture_directory().unwrap();
        let note = "Local only: 继续核对事项 7F9F";
        {
            let vault = Vault::open_at("workspace-a".into(), &directory).unwrap();
            let task = vault.begin_live(note).unwrap();
            vault.finish_live(&task, Outcome::Interrupted).unwrap();
            let sealed = vault.store.live_note().unwrap().unwrap();
            assert!(!sealed
                .windows(note.len())
                .any(|bytes| bytes == note.as_bytes()));
            assert!(dpapi(
                "qwen-skydive-windows-live-note-v1\0workspace-b",
                &sealed,
                false
            )
            .is_err());
            assert!(protect("workspace-a", &task.id, &sealed, false).is_err());
            assert!(vault.begin_live(&"字".repeat(1001)).is_err());
        }
        {
            let other = Vault::open_at("workspace-b".into(), &directory).unwrap();
            assert!(other.live_note().unwrap().is_none());
            other.forget_live_note().unwrap();
        }
        {
            let reopened = Vault::open_at("workspace-a".into(), &directory).unwrap();
            assert_eq!(reopened.live_note().unwrap().as_deref(), Some(note));
            reopened.forget_live_note().unwrap();
            assert!(reopened.live_note().unwrap().is_none());
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn windows_vault_enforces_the_writer_lease() {
        let directory = known_local_app_data().unwrap().join(format!(
            "Qwen Skydive Test {:?}",
            unsafe { CoCreateGuid() }.unwrap()
        ));
        {
            let first = Vault::open_at("workspace".into(), &directory).unwrap();
            assert!(Vault::open_at("workspace".into(), &directory).is_err());
            let task = first.begin("private question", None).unwrap();
            first.finish(&task, Outcome::Completed).unwrap();
        }
        {
            let next = Vault::open_at("workspace".into(), &directory).unwrap();
            assert_eq!(next.recent().unwrap().unwrap().question, "private question");
            next.forget().unwrap();
            assert!(next.recent().unwrap().is_none());
        }
        fs::remove_dir_all(directory).unwrap();
    }
}
