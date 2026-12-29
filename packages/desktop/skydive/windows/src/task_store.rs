use std::{
    ffi::{c_char, c_int, c_void, CStr, CString},
    io,
    path::Path,
    ptr::{self, NonNull},
    time::{SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

#[repr(C)]
struct Sqlite {
    _private: [u8; 0],
}

#[repr(C)]
struct SqliteStatement {
    _private: [u8; 0],
}

type Destructor = unsafe extern "C" fn(*mut c_void);

#[cfg_attr(
    windows,
    link(name = "winsqlite3.dll", kind = "raw-dylib", modifiers = "+verbatim")
)]
#[cfg_attr(not(windows), link(name = "sqlite3"))]
extern "C" {
    fn sqlite3_open_v2(
        path: *const c_char,
        db: *mut *mut Sqlite,
        flags: c_int,
        vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_close(db: *mut Sqlite) -> c_int;
    fn sqlite3_prepare_v2(
        db: *mut Sqlite,
        sql: *const c_char,
        length: c_int,
        statement: *mut *mut SqliteStatement,
        tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_step(statement: *mut SqliteStatement) -> c_int;
    fn sqlite3_finalize(statement: *mut SqliteStatement) -> c_int;
    fn sqlite3_changes(db: *mut Sqlite) -> c_int;
    fn sqlite3_bind_text(
        statement: *mut SqliteStatement,
        index: c_int,
        value: *const c_char,
        length: c_int,
        drop_value: Option<Destructor>,
    ) -> c_int;
    fn sqlite3_bind_blob(
        statement: *mut SqliteStatement,
        index: c_int,
        value: *const c_void,
        length: c_int,
        drop_value: Option<Destructor>,
    ) -> c_int;
    fn sqlite3_bind_int64(statement: *mut SqliteStatement, index: c_int, value: i64) -> c_int;
    fn sqlite3_column_int64(statement: *mut SqliteStatement, index: c_int) -> i64;
    fn sqlite3_column_text(statement: *mut SqliteStatement, index: c_int) -> *const c_char;
    fn sqlite3_column_blob(statement: *mut SqliteStatement, index: c_int) -> *const c_void;
    fn sqlite3_column_bytes(statement: *mut SqliteStatement, index: c_int) -> c_int;
}

const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;
const OPEN_READWRITE: c_int = 2;
const OPEN_CREATE: c_int = 4;

fn store_error() -> io::Error {
    io::Error::other("Skydive task storage is unavailable")
}

#[derive(Clone)]
pub(crate) struct TaskVersion {
    pub(crate) id: String,
    pub(crate) revision: i64,
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Outcome {
    Completed,
    Failed,
    Interrupted,
}

impl Outcome {
    fn as_sql(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Interrupted => "interrupted",
        }
    }
}

pub(crate) struct Recent {
    pub(crate) task: TaskVersion,
    pub(crate) interrupted: bool,
    pub(crate) sealed_question: Vec<u8>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ActionState {
    Queued,
    Dispatching,
    Skipped,
    Rejected,
    Observed,
    Dispatched,
    Partial,
    Uncertain,
}

impl ActionState {
    fn as_sql(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Dispatching => "dispatching",
            Self::Skipped => "skipped",
            Self::Rejected => "rejected",
            Self::Observed => "observed",
            Self::Dispatched => "dispatched",
            Self::Partial => "partial",
            Self::Uncertain => "uncertain",
        }
    }

    fn from_sql(value: &str) -> io::Result<Self> {
        match value {
            "queued" => Ok(Self::Queued),
            "dispatching" => Ok(Self::Dispatching),
            "skipped" => Ok(Self::Skipped),
            "rejected" => Ok(Self::Rejected),
            "observed" => Ok(Self::Observed),
            "dispatched" => Ok(Self::Dispatched),
            "partial" => Ok(Self::Partial),
            "uncertain" => Ok(Self::Uncertain),
            _ => Err(store_error()),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ActionReceipt {
    pub(crate) id: Uuid,
    pub(crate) sequence: i64,
    pub(crate) state: ActionState,
}

pub(crate) struct Store {
    db: NonNull<Sqlite>,
    workspace: String,
}

impl Store {
    // The Windows caller holds an exclusive OS lease for the lifetime of this connection.
    pub(crate) fn open(path: &Path, workspace: String) -> io::Result<Self> {
        let name = CString::new(path.to_str().ok_or_else(store_error)?)?;
        let mut db = ptr::null_mut();
        let result = unsafe {
            sqlite3_open_v2(
                name.as_ptr(),
                &mut db,
                OPEN_READWRITE | OPEN_CREATE,
                ptr::null(),
            )
        };
        let store = Self {
            db: NonNull::new(db).ok_or_else(store_error)?,
            workspace,
        };
        check(result)?;
        if store.query(c"PRAGMA journal_mode = WAL", &[], |row| row.text(0))? != "wal" {
            return Err(store_error());
        }
        store.execute(c"PRAGMA synchronous = FULL", &[])?;
        let full = store.query(c"PRAGMA synchronous", &[], |row| Ok(row.integer(0)))?;
        let secure = store.query(c"PRAGMA secure_delete = ON", &[], |row| Ok(row.integer(0)))?;
        if full != 2 || secure != 1 {
            return Err(store_error());
        }
        store.execute(c"PRAGMA trusted_schema = OFF", &[])?;
        store.execute(c"BEGIN IMMEDIATE", &[])?;
        let version = store.query(c"PRAGMA user_version", &[], |row| Ok(row.integer(0)))?;
        match version {
            0 => {
                store.execute(
                    c"CREATE TABLE picture_tasks (
                        workspace TEXT NOT NULL,
                        id TEXT NOT NULL,
                        phase TEXT NOT NULL CHECK (phase IN ('running', 'completed', 'failed', 'interrupted')),
                        revision INTEGER NOT NULL CHECK (revision > 0),
                        updated_at INTEGER NOT NULL,
                        question BLOB NOT NULL,
                        PRIMARY KEY (workspace, id)
                    )",
                    &[],
                )?;
            }
            1..=4 => {}
            _ => return Err(store_error()),
        }
        if version < 2 {
            store.execute(
                c"CREATE TABLE live_tasks (
                    workspace TEXT NOT NULL,
                    id TEXT NOT NULL,
                    phase TEXT NOT NULL CHECK (phase IN ('running', 'completed', 'failed', 'interrupted')),
                    revision INTEGER NOT NULL CHECK (revision > 0),
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (workspace, id)
                )",
                &[],
            )?;
        }
        if version < 3 {
            store.execute(
                c"CREATE TABLE action_receipts (
                    workspace TEXT NOT NULL, task_id TEXT NOT NULL,
                    revision INTEGER NOT NULL CHECK (revision > 0),
                    command_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 96),
                    state TEXT NOT NULL CHECK (state IN (
                        'queued', 'dispatching', 'skipped', 'rejected', 'observed', 'dispatched', 'partial', 'uncertain'
                    )),
                    PRIMARY KEY (workspace, task_id, revision, command_id),
                    UNIQUE (workspace, task_id, revision, sequence)
                )",
                &[],
            )?;
            store.execute(
                c"CREATE TRIGGER settle_live_actions AFTER UPDATE OF phase ON live_tasks
                    WHEN OLD.phase = 'running' AND NEW.phase <> 'running'
                    BEGIN
                        UPDATE action_receipts
                        SET state = CASE state WHEN 'queued' THEN 'skipped' ELSE 'uncertain' END
                        WHERE workspace = OLD.workspace AND task_id = OLD.id AND revision = OLD.revision
                            AND state IN ('queued', 'dispatching');
                    END",
                &[],
            )?;
        }
        if version < 4 {
            store.execute(
                c"CREATE TABLE live_notes (
                    workspace TEXT PRIMARY KEY NOT NULL,
                    context BLOB NOT NULL CHECK (typeof(context) = 'blob')
                )",
                &[],
            )?;
            store.execute(c"PRAGMA user_version = 4", &[])?;
        }
        store.execute(
            c"UPDATE picture_tasks SET phase = 'interrupted', revision = revision + 1,
                updated_at = ? WHERE phase = 'running'",
            &[Value::Integer(now())],
        )?;
        store.execute(
            c"UPDATE live_tasks SET phase = 'interrupted', revision = revision + 1,
                updated_at = ? WHERE phase = 'running'",
            &[Value::Integer(now())],
        )?;
        store.execute(c"COMMIT", &[])?;
        Ok(store)
    }

    pub(crate) fn recent(&self) -> io::Result<Option<Recent>> {
        let row = self.statement(
            c"SELECT id, revision, phase, question FROM picture_tasks
                WHERE workspace = ? AND phase <> 'running'
                ORDER BY updated_at DESC, rowid DESC LIMIT 1",
            &[Value::Text(&self.workspace)],
        )?;
        if !row.row()? {
            return Ok(None);
        }
        Ok(Some(Recent {
            task: TaskVersion {
                id: row.text(0)?,
                revision: row.integer(1),
            },
            interrupted: row.text(2)? == Outcome::Interrupted.as_sql(),
            sealed_question: row.blob(3)?,
        }))
    }

    pub(crate) fn begin(&self, id: String, sealed_question: &[u8]) -> io::Result<TaskVersion> {
        self.execute(
            c"INSERT INTO picture_tasks (workspace, id, phase, revision, updated_at, question)
                VALUES (?, ?, 'running', 1, ?, ?)",
            &[
                Value::Text(&self.workspace),
                Value::Text(&id),
                Value::Integer(now()),
                Value::Blob(sealed_question),
            ],
        )?;
        Ok(TaskVersion { id, revision: 1 })
    }

    pub(crate) fn retry(&self, task: &TaskVersion) -> io::Result<TaskVersion> {
        self.change(
            c"UPDATE picture_tasks SET phase = 'running', revision = revision + 1, updated_at = ?
                WHERE workspace = ? AND id = ? AND revision = ? AND phase = 'interrupted'",
            &[
                Value::Integer(now()),
                Value::Text(&self.workspace),
                Value::Text(&task.id),
                Value::Integer(task.revision),
            ],
        )?;
        Ok(TaskVersion {
            id: task.id.clone(),
            revision: task.revision + 1,
        })
    }

    pub(crate) fn finish(&self, task: &TaskVersion, outcome: Outcome) -> io::Result<()> {
        self.finish_with(
            c"UPDATE picture_tasks SET phase = ?, revision = revision + 1, updated_at = ?
                WHERE workspace = ? AND id = ? AND revision = ? AND phase = 'running'",
            task,
            outcome,
        )
    }

    pub(crate) fn begin_live(&self, id: String) -> io::Result<TaskVersion> {
        self.execute(
            c"INSERT INTO live_tasks (workspace, id, phase, revision, updated_at)
                VALUES (?, ?, 'running', 1, ?)",
            &[
                Value::Text(&self.workspace),
                Value::Text(&id),
                Value::Integer(now()),
            ],
        )?;
        Ok(TaskVersion { id, revision: 1 })
    }

    pub(crate) fn live_note(&self) -> io::Result<Option<Vec<u8>>> {
        let row = self.statement(
            c"SELECT context FROM live_notes WHERE workspace = ?",
            &[Value::Text(&self.workspace)],
        )?;
        if !row.row()? {
            return Ok(None);
        }
        row.blob(0).map(Some)
    }

    pub(crate) fn begin_live_with_note(
        &self,
        id: String,
        sealed_note: Option<&[u8]>,
    ) -> io::Result<TaskVersion> {
        self.execute(c"BEGIN IMMEDIATE", &[])?;
        let result = (|| {
            let task = self.begin_live(id)?;
            if let Some(context) = sealed_note {
                self.change(
                    c"INSERT INTO live_notes (workspace, context) VALUES (?, ?)
                        ON CONFLICT(workspace) DO UPDATE SET context = excluded.context",
                    &[Value::Text(&self.workspace), Value::Blob(context)],
                )?;
            } else {
                self.forget_live_note()?;
            }
            self.execute(c"COMMIT", &[])?;
            Ok(task)
        })();
        if result.is_err() {
            let _ = self.execute(c"ROLLBACK", &[]);
        }
        result
    }

    pub(crate) fn forget_live_note(&self) -> io::Result<()> {
        self.execute(
            c"DELETE FROM live_notes WHERE workspace = ?",
            &[Value::Text(&self.workspace)],
        )
    }

    pub(crate) fn finish_live(&self, task: &TaskVersion, outcome: Outcome) -> io::Result<()> {
        self.finish_with(
            c"UPDATE live_tasks SET phase = ?, revision = revision + 1, updated_at = ?
                WHERE workspace = ? AND id = ? AND revision = ? AND phase = 'running'
                AND NOT EXISTS (SELECT 1 FROM action_receipts
                    WHERE workspace = live_tasks.workspace AND task_id = live_tasks.id
                        AND revision = live_tasks.revision AND state = 'dispatching')",
            task,
            outcome,
        )
    }

    pub(crate) fn queue_action(
        &self,
        task: &TaskVersion,
        id: Uuid,
        sequence: i64,
    ) -> io::Result<()> {
        self.change(
            c"INSERT OR IGNORE INTO action_receipts (workspace, task_id, revision, command_id, sequence, state)
                SELECT workspace, id, revision, ?, ?, 'queued' FROM live_tasks
                WHERE workspace = ? AND id = ? AND revision = ? AND phase = 'running'",
            &[
                Value::Text(&id.to_string()),
                Value::Integer(sequence),
                Value::Text(&self.workspace),
                Value::Text(&task.id),
                Value::Integer(task.revision),
            ],
        )
    }

    pub(crate) fn move_action(
        &self,
        task: &TaskVersion,
        id: Uuid,
        from: ActionState,
        to: ActionState,
    ) -> io::Result<()> {
        use ActionState::*;
        if !matches!(
            (from, to),
            (Queued, Dispatching | Skipped)
                | (
                    Dispatching,
                    Skipped | Rejected | Observed | Dispatched | Partial | Uncertain
                )
        ) {
            return Err(store_error());
        }
        self.change(
            c"UPDATE action_receipts SET state = ?
                WHERE workspace = ? AND task_id = ? AND revision = ? AND command_id = ? AND state = ?",
            &[
                Value::Text(to.as_sql()),
                Value::Text(&self.workspace),
                Value::Text(&task.id),
                Value::Integer(task.revision),
                Value::Text(&id.to_string()),
                Value::Text(from.as_sql()),
            ],
        )
    }

    pub(crate) fn action_receipts(&self, task: &TaskVersion) -> io::Result<Vec<ActionReceipt>> {
        let statement = self.statement(
            c"SELECT command_id, sequence, state FROM action_receipts
                WHERE workspace = ? AND task_id = ? AND revision = ? ORDER BY sequence",
            &[
                Value::Text(&self.workspace),
                Value::Text(&task.id),
                Value::Integer(task.revision),
            ],
        )?;
        let mut receipts = Vec::new();
        while statement.row()? {
            receipts.push(ActionReceipt {
                id: statement.text(0)?.parse().map_err(|_| store_error())?,
                sequence: statement.integer(1),
                state: ActionState::from_sql(&statement.text(2)?)?,
            });
        }
        Ok(receipts)
    }

    fn finish_with(&self, sql: &CStr, task: &TaskVersion, outcome: Outcome) -> io::Result<()> {
        self.change(
            sql,
            &[
                Value::Text(outcome.as_sql()),
                Value::Integer(now()),
                Value::Text(&self.workspace),
                Value::Text(&task.id),
                Value::Integer(task.revision),
            ],
        )
    }

    pub(crate) fn forget(&self) -> io::Result<()> {
        self.execute(
            c"DELETE FROM picture_tasks WHERE workspace = ? AND phase <> 'running'",
            &[Value::Text(&self.workspace)],
        )?;
        let busy = self.query(c"PRAGMA wal_checkpoint(TRUNCATE)", &[], |row| {
            Ok(row.integer(0))
        })?;
        (busy == 0).then_some(()).ok_or_else(store_error)
    }

    fn change(&self, sql: &CStr, parameters: &[Value<'_>]) -> io::Result<()> {
        self.execute(sql, parameters)?;
        (unsafe { sqlite3_changes(self.db.as_ptr()) } == 1)
            .then_some(())
            .ok_or_else(store_error)
    }

    fn query<T>(
        &self,
        sql: &CStr,
        parameters: &[Value<'_>],
        read: impl FnOnce(&Statement) -> io::Result<T>,
    ) -> io::Result<T> {
        let row = self.statement(sql, parameters)?;
        if !row.row()? {
            return Err(store_error());
        }
        read(&row)
    }

    fn execute(&self, sql: &CStr, parameters: &[Value<'_>]) -> io::Result<()> {
        let statement = self.statement(sql, parameters)?;
        while statement.row()? {}
        Ok(())
    }

    fn statement(&self, sql: &CStr, parameters: &[Value<'_>]) -> io::Result<Statement> {
        let mut statement = ptr::null_mut();
        check(unsafe {
            sqlite3_prepare_v2(
                self.db.as_ptr(),
                sql.as_ptr(),
                -1,
                &mut statement,
                ptr::null_mut(),
            )
        })?;
        let statement = Statement(NonNull::new(statement).ok_or_else(store_error)?);
        for (index, parameter) in parameters.iter().enumerate() {
            statement.bind(index as c_int + 1, parameter)?;
        }
        Ok(statement)
    }
}

impl Drop for Store {
    fn drop(&mut self) {
        unsafe { sqlite3_close(self.db.as_ptr()) };
    }
}

enum Value<'a> {
    Text(&'a str),
    Blob(&'a [u8]),
    Integer(i64),
}

struct Statement(NonNull<SqliteStatement>);

impl Statement {
    fn bind(&self, index: c_int, value: &Value<'_>) -> io::Result<()> {
        let statement = self.0.as_ptr();
        // SQLITE_TRANSIENT tells SQLite to copy the text or blob before returning.
        let transient = unsafe { std::mem::transmute::<isize, Option<Destructor>>(-1) };
        check(unsafe {
            match value {
                Value::Text(text) => sqlite3_bind_text(
                    statement,
                    index,
                    text.as_ptr().cast(),
                    text.len() as c_int,
                    transient,
                ),
                Value::Blob(bytes) => sqlite3_bind_blob(
                    statement,
                    index,
                    bytes.as_ptr().cast(),
                    bytes.len() as c_int,
                    transient,
                ),
                Value::Integer(number) => sqlite3_bind_int64(statement, index, *number),
            }
        })
    }

    fn row(&self) -> io::Result<bool> {
        match unsafe { sqlite3_step(self.0.as_ptr()) } {
            SQLITE_ROW => Ok(true),
            SQLITE_DONE => Ok(false),
            _ => Err(store_error()),
        }
    }

    fn text(&self, column: c_int) -> io::Result<String> {
        let text = unsafe { sqlite3_column_text(self.0.as_ptr(), column) };
        if text.is_null() {
            return Err(store_error());
        }
        unsafe { CStr::from_ptr(text) }
            .to_str()
            .map(str::to_owned)
            .map_err(|_| store_error())
    }

    fn integer(&self, column: c_int) -> i64 {
        unsafe { sqlite3_column_int64(self.0.as_ptr(), column) }
    }

    fn blob(&self, column: c_int) -> io::Result<Vec<u8>> {
        let bytes = unsafe { sqlite3_column_blob(self.0.as_ptr(), column) };
        let len = unsafe { sqlite3_column_bytes(self.0.as_ptr(), column) };
        if bytes.is_null() || !(1..=65536).contains(&len) {
            return Err(store_error());
        }
        Ok(unsafe { std::slice::from_raw_parts(bytes.cast(), len as usize) }.to_vec())
    }
}

impl Drop for Statement {
    fn drop(&mut self) {
        unsafe { sqlite3_finalize(self.0.as_ptr()) };
    }
}

fn check(result: c_int) -> io::Result<()> {
    (result == SQLITE_OK).then_some(()).ok_or_else(store_error)
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::action_batch::{Action, ActionBatch};
    use std::{fs, process::Command};

    const FIRST: Uuid = Uuid::from_u128(1);
    const SECOND: Uuid = Uuid::from_u128(2);
    const FIRST_TEXT: &str = "Skydive private editor fixture 63A · 初稿";
    const SECOND_TEXT: &str = "Skydive queued text 78C";

    fn action(id: Uuid, sequence: i64, text: &str) -> Action {
        Action {
            id,
            sequence,
            text: text.into(),
        }
    }

    fn action_database(name: &str) -> std::path::PathBuf {
        let directory =
            std::env::temp_dir().join(format!("skydive-{name}-{}-{}", std::process::id(), now()));
        fs::create_dir(&directory).unwrap();
        directory.join("actions.sqlite3")
    }

    // Exit the fixture without running the connection destructor so the parent
    // must recover a committed transaction from the WAL.
    #[test]
    fn child_leaves_committed_picture_in_wal() {
        let Some(path) = std::env::var_os("QWEN_TEST_SKYDIVE_TASK_WAL") else {
            return;
        };
        let store = Store::open(Path::new(&path), "crash-workspace".into()).unwrap();
        store.begin("crash-id".into(), b"sealed in WAL").unwrap();
        std::process::exit(0);
    }

    #[test]
    fn abrupt_exit_recovers_committed_picture_from_wal() {
        let directory =
            std::env::temp_dir().join(format!("skydive-crash-{}-{}", std::process::id(), now()));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("picture.sqlite3");
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "task_store::tests::child_leaves_committed_picture_in_wal",
            ])
            .env("QWEN_TEST_SKYDIVE_TASK_WAL", &path)
            .output()
            .unwrap();
        assert!(child.status.success(), "{child:?}");
        assert!(
            fs::metadata(directory.join("picture.sqlite3-wal"))
                .unwrap()
                .len()
                > 32
        );
        {
            let recovered = Store::open(&path, "crash-workspace".into()).unwrap();
            let task = recovered.recent().unwrap().unwrap();
            assert_eq!(task.task.id, "crash-id");
            assert_eq!(task.sealed_question, b"sealed in WAL");
            assert!(task.interrupted);
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn action_batch_revokes_and_recovers_original_receipts() {
        let path = action_database("takeover");
        let mut editor = String::new();
        let task = {
            let store = Store::open(&path, "workspace-a".into()).unwrap();
            let task = store.begin_live("takeover".into()).unwrap();
            let mut batch = ActionBatch::new(&store, task.clone());
            assert!(batch.enqueue(action(FIRST, 1, FIRST_TEXT)).unwrap());
            let observed = batch
                .dispatch(
                    || true,
                    |text| {
                        editor.push_str(text);
                        editor == FIRST_TEXT
                    },
                )
                .unwrap()
                .unwrap();
            assert_eq!(observed.state, ActionState::Observed);
            assert!(!batch.enqueue(action(FIRST, 1, FIRST_TEXT)).unwrap());
            assert!(store.queue_action(&task, FIRST, 2).is_err());
            assert!(batch.enqueue(action(SECOND, 2, SECOND_TEXT)).unwrap());
            assert_eq!(batch.control().revoke(), 2);
            let skipped = batch
                .dispatch(|| true, |_| panic!("Revoked edit ran"))
                .unwrap()
                .unwrap();
            assert_eq!(skipped.state, ActionState::Skipped);
            assert!(!batch.enqueue(action(Uuid::nil(), 3, "Late edit")).unwrap());
            batch.finish(Outcome::Interrupted).unwrap();
            task
        };
        assert_eq!(editor, FIRST_TEXT);
        {
            let store = Store::open(&path, "workspace-a".into()).unwrap();
            assert_eq!(
                store.action_receipts(&task).unwrap(),
                [
                    ActionReceipt {
                        id: FIRST,
                        sequence: 1,
                        state: ActionState::Observed
                    },
                    ActionReceipt {
                        id: SECOND,
                        sequence: 2,
                        state: ActionState::Skipped
                    },
                ]
            );
            assert!(store.queue_action(&task, Uuid::nil(), 3).is_err());
        }
        {
            let other = Store::open(&path, "workspace-b".into()).unwrap();
            assert!(other.action_receipts(&task).unwrap().is_empty());
            assert!(other.queue_action(&task, Uuid::nil(), 1).is_err());
        }
        let bytes = fs::read(&path).unwrap();
        for text in [FIRST_TEXT, SECOND_TEXT] {
            assert!(!bytes
                .windows(text.len())
                .any(|candidate| candidate == text.as_bytes()));
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn action_batch_checks_the_final_dispatch_boundary() {
        let path = action_database("pre-dispatch");
        {
            let store = Store::open(&path, "workspace".into()).unwrap();
            let task = store.begin_live("pre-dispatch".into()).unwrap();
            let mut batch = ActionBatch::new(&store, task.clone());
            let control = batch.control();
            assert!(batch.enqueue(action(FIRST, 1, FIRST_TEXT)).unwrap());
            let receipt = batch
                .dispatch(
                    || {
                        assert!(store.finish_live(&task, Outcome::Interrupted).is_err());
                        control.revoke();
                        true
                    },
                    |_| panic!("Edit crossed the revocation boundary"),
                )
                .unwrap()
                .unwrap();
            assert_eq!(receipt.state, ActionState::Skipped);
            batch.finish(Outcome::Interrupted).unwrap();

            let task = store.begin_live("stale-target".into()).unwrap();
            let mut batch = ActionBatch::new(&store, task);
            assert!(batch.enqueue(action(FIRST, 1, FIRST_TEXT)).unwrap());
            let receipt = batch
                .dispatch(|| false, |_| panic!("An invalid target was edited"))
                .unwrap()
                .unwrap();
            assert_eq!(receipt.state, ActionState::Rejected);
            batch.finish(Outcome::Interrupted).unwrap();

            let task = store.begin_live("conflict".into()).unwrap();
            let mut batch = ActionBatch::new(&store, task);
            assert!(batch.enqueue(action(FIRST, 1, FIRST_TEXT)).unwrap());
            assert!(!batch.enqueue(action(FIRST, 1, SECOND_TEXT)).unwrap());
            let skipped = batch
                .dispatch(|| true, |_| panic!("An ID conflict did not revoke control"))
                .unwrap()
                .unwrap();
            assert_eq!(skipped.state, ActionState::Skipped);
            batch.finish(Outcome::Interrupted).unwrap();

            let task = store.begin_live("format-control".into()).unwrap();
            let mut batch = ActionBatch::new(&store, task.clone());
            assert!(!batch
                .enqueue(action(FIRST, 1, "Look\u{202e} here"))
                .unwrap());
            assert!(store.action_receipts(&task).unwrap().is_empty());
            batch.finish(Outcome::Interrupted).unwrap();
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn action_batch_recovers_a_failed_terminal_write() {
        let path = action_database("write-failure");
        {
            let store = Store::open(&path, "workspace".into()).unwrap();
            let task = store.begin_live("write-failure".into()).unwrap();
            store.execute(c"CREATE TRIGGER fail_observed BEFORE UPDATE OF state ON action_receipts
                WHEN NEW.state = 'observed' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END", &[]).unwrap();
            let mut batch = ActionBatch::new(&store, task.clone());
            let mut editor = String::new();
            assert!(batch.enqueue(action(FIRST, 1, FIRST_TEXT)).unwrap());
            assert!(batch
                .dispatch(
                    || true,
                    |text| {
                        editor.push_str(text);
                        editor == FIRST_TEXT
                    }
                )
                .is_err());
            assert_eq!(
                store.action_receipts(&task).unwrap()[0].state,
                ActionState::Dispatching
            );
            assert!(store.finish_live(&task, Outcome::Interrupted).is_err());
            batch.finish(Outcome::Interrupted).unwrap();
            assert_eq!(editor, FIRST_TEXT);
            assert_eq!(
                store.action_receipts(&task).unwrap()[0].state,
                ActionState::Uncertain
            );
            assert!(store.queue_action(&task, SECOND, 2).is_err());
            let next = store.begin_live("next".into()).unwrap();
            store.finish_live(&next, Outcome::Interrupted).unwrap();
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn child_leaves_action_intent_in_wal() {
        let Some(path) = std::env::var_os("QWEN_TEST_SKYDIVE_ACTION_WAL") else {
            return;
        };
        let store = Store::open(Path::new(&path), "workspace".into()).unwrap();
        let task = store.begin_live("abrupt-action".into()).unwrap();
        store.queue_action(&task, FIRST, 1).unwrap();
        store
            .move_action(&task, FIRST, ActionState::Queued, ActionState::Dispatching)
            .unwrap();
        store.queue_action(&task, SECOND, 2).unwrap();
        std::process::exit(0);
    }

    #[test]
    fn abrupt_exit_recovers_action_intent_without_replay() {
        let path = action_database("action-wal-crash");
        let child = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "task_store::tests::child_leaves_action_intent_in_wal",
            ])
            .env("QWEN_TEST_SKYDIVE_ACTION_WAL", &path)
            .output()
            .unwrap();
        assert!(child.status.success(), "{child:?}");
        assert!(
            fs::metadata(path.with_file_name("actions.sqlite3-wal"))
                .unwrap()
                .len()
                > 32
        );
        {
            let store = Store::open(&path, "workspace".into()).unwrap();
            let task = TaskVersion {
                id: "abrupt-action".into(),
                revision: 1,
            };
            assert_eq!(
                store.action_receipts(&task).unwrap(),
                [
                    ActionReceipt {
                        id: FIRST,
                        sequence: 1,
                        state: ActionState::Uncertain
                    },
                    ActionReceipt {
                        id: SECOND,
                        sequence: 2,
                        state: ActionState::Skipped
                    },
                ]
            );
            assert!(store.queue_action(&task, Uuid::nil(), 3).is_err());
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn live_notes_migrate_and_update_with_the_task() {
        let path = action_database("schema-v3-live-notes");
        let old_live = {
            let old = Store::open(&path, "workspace-a".into()).unwrap();
            let picture = old.begin("picture".into(), b"sealed-picture").unwrap();
            old.finish(&picture, Outcome::Completed).unwrap();
            let live = old.begin_live("old-live".into()).unwrap();
            old.queue_action(&live, FIRST, 1).unwrap();
            old.finish_live(&live, Outcome::Interrupted).unwrap();
            old.execute(c"DROP TABLE live_notes", &[]).unwrap();
            old.execute(c"PRAGMA user_version = 3", &[]).unwrap();
            live
        };
        {
            let store = Store::open(&path, "workspace-a".into()).unwrap();
            assert!(store.live_note().unwrap().is_none());
            assert_eq!(
                store.action_receipts(&old_live).unwrap()[0].state,
                ActionState::Skipped
            );
            let task = store
                .begin_live_with_note("new-live".into(), Some(b"sealed-note-a"))
                .unwrap();
            store.finish_live(&task, Outcome::Completed).unwrap();
            store
                .execute(
                    c"CREATE TRIGGER refuse_note BEFORE UPDATE ON live_notes
                    BEGIN SELECT RAISE(ABORT, 'fixture refused update'); END",
                    &[],
                )
                .unwrap();
            assert!(store
                .begin_live_with_note("rolled-back".into(), Some(b"replacement"))
                .is_err());
            assert_eq!(store.live_note().unwrap().unwrap(), b"sealed-note-a");
            assert_eq!(
                store
                    .query(
                        c"SELECT count(*) FROM live_tasks WHERE id = 'rolled-back'",
                        &[],
                        |row| Ok(row.integer(0))
                    )
                    .unwrap(),
                0
            );
            store.execute(c"DROP TRIGGER refuse_note", &[]).unwrap();
        }
        {
            let other = Store::open(&path, "workspace-b".into()).unwrap();
            assert!(other.live_note().unwrap().is_none());
            let task = other
                .begin_live_with_note("other-live".into(), Some(b"sealed-note-b"))
                .unwrap();
            other.finish_live(&task, Outcome::Completed).unwrap();
        }
        {
            let store = Store::open(&path, "workspace-a".into()).unwrap();
            assert_eq!(store.live_note().unwrap().unwrap(), b"sealed-note-a");
            let blank = store.begin_live_with_note("blank".into(), None).unwrap();
            assert!(store.live_note().unwrap().is_none());
            store.finish_live(&blank, Outcome::Completed).unwrap();
            let next = store
                .begin_live_with_note("next".into(), Some(b"replacement"))
                .unwrap();
            store.finish_live(&next, Outcome::Completed).unwrap();
            store.forget_live_note().unwrap();
            assert!(store.live_note().unwrap().is_none());
            assert_eq!(
                store.recent().unwrap().unwrap().sealed_question,
                b"sealed-picture"
            );
            assert_eq!(store.action_receipts(&old_live).unwrap().len(), 1);
        }
        {
            let other = Store::open(&path, "workspace-b".into()).unwrap();
            assert_eq!(other.live_note().unwrap().unwrap(), b"sealed-note-b");
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn action_migration_preserves_version_two_tasks() {
        let path = action_database("schema-v2");
        let old_live = {
            let old = Store::open(&path, "workspace".into()).unwrap();
            old.execute(c"DROP TRIGGER settle_live_actions", &[])
                .unwrap();
            old.execute(c"DROP TABLE action_receipts", &[]).unwrap();
            old.execute(c"DROP TABLE live_notes", &[]).unwrap();
            old.execute(c"PRAGMA user_version = 2", &[]).unwrap();
            let photo = old.begin("picture".into(), b"sealed-v2-context").unwrap();
            old.finish(&photo, Outcome::Completed).unwrap();
            old.begin_live("v2-live".into()).unwrap()
        };
        {
            let store = Store::open(&path, "workspace".into()).unwrap();
            assert_eq!(
                store.recent().unwrap().unwrap().sealed_question,
                b"sealed-v2-context"
            );
            assert_eq!(
                store
                    .query(
                        c"SELECT phase FROM live_tasks WHERE id = 'v2-live'",
                        &[],
                        |row| row.text(0)
                    )
                    .unwrap(),
                "interrupted"
            );
            assert!(store.action_receipts(&old_live).unwrap().is_empty());
            assert!(store.queue_action(&old_live, FIRST, 1).is_err());
            let fresh = store.begin_live("v3-live".into()).unwrap();
            store.queue_action(&fresh, FIRST, 1).unwrap();
            store.finish_live(&fresh, Outcome::Interrupted).unwrap();
            assert_eq!(
                store.action_receipts(&fresh).unwrap()[0].state,
                ActionState::Skipped
            );
        }
        fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn live_state_migration_preserves_picture_history_and_recovers_interruption() {
        let directory = std::env::temp_dir().join(format!(
            "skydive-live-store-{}-{}",
            std::process::id(),
            now()
        ));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("picture.sqlite3");
        {
            let old = Store::open(&path, "workspace-a".into()).unwrap();
            old.execute(c"DROP TABLE live_tasks", &[]).unwrap();
            old.execute(c"DROP TABLE action_receipts", &[]).unwrap();
            old.execute(c"DROP TABLE live_notes", &[]).unwrap();
            old.execute(c"PRAGMA user_version = 1", &[]).unwrap();
            let picture = old.begin("pic".into(), b"sealed").unwrap();
            old.finish(&picture, Outcome::Completed).unwrap();
        }
        let stale = {
            let migrated = Store::open(&path, "workspace-a".into()).unwrap();
            assert_eq!(
                migrated.recent().unwrap().unwrap().sealed_question,
                b"sealed"
            );
            migrated.begin_live("live-1".into()).unwrap()
        };
        {
            let other = Store::open(&path, "workspace-b".into()).unwrap();
            assert!(other.finish_live(&stale, Outcome::Completed).is_err());
            let own = other.begin_live("live-1".into()).unwrap();
            other.finish_live(&own, Outcome::Completed).unwrap();
        }
        {
            let store = Store::open(&path, "workspace-a".into()).unwrap();
            assert!(store.finish_live(&stale, Outcome::Completed).is_err());
            assert_eq!(
                store
                    .query(
                        c"SELECT phase FROM live_tasks WHERE workspace = 'workspace-a'",
                        &[],
                        |row| row.text(0),
                    )
                    .unwrap(),
                "interrupted"
            );
        }
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn picture_journal_recovers_retries_and_forgets_by_workspace() {
        let directory =
            std::env::temp_dir().join(format!("skydive-store-{}-{}", std::process::id(), now()));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("picture.sqlite3");
        let interrupted = {
            let first = Store::open(&path, "workspace-a".into()).unwrap();
            assert!(first.recent().unwrap().is_none());
            let task = first.begin("picture-id".into(), b"ciphertext-a").unwrap();
            assert!(first.recent().unwrap().is_none());
            task
        };
        {
            let second = Store::open(&path, "workspace-b".into()).unwrap();
            assert!(second.recent().unwrap().is_none());
            assert!(second.finish(&interrupted, Outcome::Failed).is_err());
            let task = second.begin("picture-id".into(), b"ciphertext-b").unwrap();
            second.finish(&task, Outcome::Completed).unwrap();
        }
        {
            let again = Store::open(&path, "workspace-a".into()).unwrap();
            let recent = again.recent().unwrap().unwrap();
            assert!(recent.interrupted);
            assert_eq!(recent.sealed_question, b"ciphertext-a");
            assert!(again.retry(&interrupted).is_err());
            let retry = again.retry(&recent.task).unwrap();
            assert!(again.finish(&interrupted, Outcome::Completed).is_err());
            again.finish(&retry, Outcome::Completed).unwrap();
            assert!(!again.recent().unwrap().unwrap().interrupted);
            again.forget().unwrap();
            assert!(again.recent().unwrap().is_none());
        }
        {
            let other = Store::open(&path, "workspace-b".into()).unwrap();
            assert_eq!(
                other.recent().unwrap().unwrap().sealed_question,
                b"ciphertext-b"
            );
        }
        fs::remove_dir_all(directory).unwrap();
    }
}
