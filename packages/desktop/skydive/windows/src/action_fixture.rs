use crate::{
    action_batch::Action,
    task_store::{ActionReceipt, ActionState, Outcome},
    task_vault::{action_fixture_directory, Vault},
};
use std::{fs, io, path::Path};
use uuid::Uuid;
use windows::{
    core::{w, Error, Result},
    Win32::{
        Foundation::{E_FAIL, HWND, LPARAM, WPARAM},
        System::Threading::{GetCurrentProcessId, GetCurrentThreadId},
        UI::{
            Controls::{EM_GETSEL, EM_REPLACESEL, EM_SETSEL},
            WindowsAndMessaging::{
                CreateWindowExW, DestroyWindow, GetParent, GetWindowTextW,
                GetWindowThreadProcessId, IsWindow, SendMessageW, WS_CHILD, WS_POPUP,
            },
        },
    },
};

pub(crate) fn run() -> Result<()> {
    let directory = action_fixture_directory().map_err(win_error)?;
    let result = verify_editor(&directory.join("vault"));
    let cleanup = fs::remove_dir_all(directory);
    result.and(cleanup).map_err(win_error)
}

fn win_error(error: io::Error) -> Error {
    Error::new(E_FAIL, error.to_string())
}

fn require(condition: bool, message: &'static str) -> io::Result<()> {
    condition
        .then_some(())
        .ok_or_else(|| io::Error::other(message))
}

fn verify_editor(path: &Path) -> io::Result<()> {
    const FIRST: Uuid = Uuid::from_u128(1);
    const SECOND: Uuid = Uuid::from_u128(2);
    const PREFIX: &str = "Draft: ";
    const TEXT: &str = "会议纪要";
    let editor = Editor::new(PREFIX).map_err(io::Error::other)?;
    let task = {
        let vault = Vault::open_at("isolated-action-test".into(), path)?;
        let task = vault.begin_live("")?;
        let mut batch = vault.action_batch(task.clone());
        require(
            batch.enqueue(Action {
                id: FIRST,
                sequence: 1,
                text: TEXT.into(),
            })?,
            "First segment was not queued",
        )?;
        let first = batch.dispatch(
            || editor.matches(PREFIX),
            |text| editor.append(PREFIX, text),
        )?;
        require(
            first.is_some_and(|receipt| receipt.state == ActionState::Observed),
            "First native edit could not be verified",
        )?;
        require(
            batch.enqueue(Action {
                id: SECOND,
                sequence: 2,
                text: " Never inserted".into(),
            })?,
            "Second segment was not queued",
        )?;
        require(batch.control().revoke() == 2, "Incorrect takeover sequence")?;
        let expected = format!("{PREFIX}{TEXT}");
        let second = batch.dispatch(
            || editor.matches(&expected),
            |text| editor.append(&expected, text),
        )?;
        require(
            second.is_some_and(|receipt| receipt.state == ActionState::Skipped)
                && editor.matches(&expected),
            "Takeover did not preserve the first edit and skip the second",
        )?;
        batch.finish(Outcome::Interrupted)?;
        task
    };
    let vault = Vault::open_at("isolated-action-test".into(), path)?;
    require(
        vault.action_receipts(&task)?
            == [
                ActionReceipt {
                    id: FIRST,
                    sequence: 1,
                    state: ActionState::Observed,
                },
                ActionReceipt {
                    id: SECOND,
                    sequence: 2,
                    state: ActionState::Skipped,
                },
            ],
        "Reopened vault did not return the original action receipts",
    )
}

pub(super) struct Editor {
    host: HWND,
    edit: HWND,
}

impl Editor {
    pub(super) fn new(prefix: &str) -> Result<Self> {
        let initial: Vec<_> = prefix.encode_utf16().chain([0]).collect();
        let caret = initial.len() - 1;
        unsafe {
            let host = CreateWindowExW(
                Default::default(),
                w!("STATIC"),
                w!("Skydive local action test"),
                WS_POPUP,
                0,
                0,
                360,
                40,
                None,
                None,
                None,
                None,
            )?;
            let mut editor = Self {
                host,
                edit: HWND::default(),
            };
            editor.edit = CreateWindowExW(
                Default::default(),
                w!("EDIT"),
                windows::core::PCWSTR(initial.as_ptr()),
                WS_CHILD,
                0,
                0,
                360,
                30,
                Some(host),
                None,
                None,
                None,
            )?;
            SendMessageW(
                editor.edit,
                EM_SETSEL,
                Some(WPARAM(caret)),
                Some(LPARAM(caret as isize)),
            );
            Ok(editor)
        }
    }

    pub(super) fn matches(&self, expected: &str) -> bool {
        let mut pid = 0;
        let mut text = [0u16; 512];
        let (mut start, mut end) = (u32::MAX, u32::MAX);
        let expected: Vec<_> = expected.encode_utf16().collect();
        unsafe {
            if !IsWindow(Some(self.edit)).as_bool()
                || GetParent(self.edit).ok() != Some(self.host)
                || GetWindowThreadProcessId(self.edit, Some(&mut pid)) != GetCurrentThreadId()
                || pid != GetCurrentProcessId()
            {
                return false;
            }
            let written = GetWindowTextW(self.edit, &mut text).max(0) as usize;
            SendMessageW(
                self.edit,
                EM_GETSEL,
                Some(WPARAM((&mut start as *mut u32) as usize)),
                Some(LPARAM((&mut end as *mut u32) as isize)),
            );
            text[..written] == expected && start == written as u32 && end == written as u32
        }
    }

    pub(super) fn append(&self, before: &str, text: &str) -> bool {
        let input: Vec<_> = text.encode_utf16().chain([0]).collect();
        unsafe {
            SendMessageW(
                self.edit,
                EM_REPLACESEL,
                Some(WPARAM(0)),
                Some(LPARAM(input.as_ptr() as isize)),
            );
        }
        self.matches(&format!("{before}{text}"))
    }
}

impl Drop for Editor {
    fn drop(&mut self) {
        let _ = unsafe { DestroyWindow(self.host) };
    }
}

#[cfg(test)]
#[test]
fn native_edit_and_private_vault() {
    run().unwrap();
}
