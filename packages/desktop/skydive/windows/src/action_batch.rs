use crate::task_store::{ActionReceipt, ActionState, Outcome, Store, TaskVersion};
use std::{cell::Cell, io, rc::Rc};
use unicode_general_category::{get_general_category, GeneralCategory};
use unicode_segmentation::UnicodeSegmentation;
use uuid::Uuid;

#[derive(PartialEq, Eq)]
pub(crate) struct Action {
    pub(crate) id: Uuid,
    pub(crate) sequence: i64,
    pub(crate) text: String,
}

#[derive(Clone)]
pub(crate) struct ActionControl(Rc<Cell<ControlState>>);

#[derive(Clone, Copy, Default)]
struct ControlState {
    cutoff: i64,
    revoked: bool,
}

impl ActionControl {
    pub(crate) fn revoke(&self) -> i64 {
        let mut state = self.0.get();
        state.revoked = true;
        self.0.set(state);
        state.cutoff
    }

    fn revoked(&self) -> bool {
        self.0.get().revoked
    }
}

pub(crate) struct ActionBatch<'a> {
    store: &'a Store,
    task: TaskVersion,
    control: ActionControl,
    admitted: Vec<Action>,
    pending: bool,
    awaiting_receipt: Option<Uuid>,
}

impl<'a> ActionBatch<'a> {
    pub(crate) fn new(store: &'a Store, task: TaskVersion) -> Self {
        Self {
            store,
            task,
            control: ActionControl(Rc::default()),
            admitted: Vec::new(),
            pending: false,
            awaiting_receipt: None,
        }
    }

    pub(crate) fn control(&self) -> ActionControl {
        self.control.clone()
    }

    pub(crate) fn enqueue(&mut self, action: Action) -> io::Result<bool> {
        if self.control.revoked() {
            return Ok(false);
        }
        if let Some(prior) = self.admitted.iter().find(|prior| prior.id == action.id) {
            if *prior != action {
                self.control.revoke();
            }
            return Ok(false);
        }
        if self.pending {
            return Ok(false);
        }
        if action.sequence != self.admitted.len() as i64 + 1
            || action.sequence > 96
            || action.text.is_empty()
            || action.text.len() > 512
            || action.text.graphemes(true).count() > 64
            || action.text.chars().any(|character| {
                matches!(
                    get_general_category(character),
                    GeneralCategory::Control | GeneralCategory::Format
                )
            })
        {
            self.control.revoke();
            return Ok(false);
        }
        if let Err(error) = self
            .store
            .queue_action(&self.task, action.id, action.sequence)
        {
            self.control.revoke();
            return Err(error);
        }
        let mut control = self.control.0.get();
        control.cutoff = action.sequence;
        self.control.0.set(control);
        self.admitted.push(action);
        self.pending = true;
        Ok(true)
    }

    // The veto and synchronous edit share the owning window thread. The callback returns true only on readback.
    pub(crate) fn dispatch(
        &mut self,
        is_current: impl FnOnce() -> bool,
        edit_and_verify: impl FnOnce(&str) -> bool,
    ) -> io::Result<Option<ActionReceipt>> {
        if !std::mem::take(&mut self.pending) {
            return Ok(None);
        }
        let action = self.admitted.last().expect("validated pending action");
        let (id, sequence) = (action.id, action.sequence);
        let result = if self.control.revoked() {
            self.store
                .move_action(&self.task, id, ActionState::Queued, ActionState::Skipped)
                .map(|()| ActionState::Skipped)
        } else {
            self.dispatch_one(id, is_current, edit_and_verify)
        };
        let state = match result {
            Ok(state) => state,
            Err(error) => {
                self.control.revoke();
                return Err(error);
            }
        };
        Ok(Some(ActionReceipt {
            id,
            sequence,
            state,
        }))
    }

    fn dispatch_one(
        &mut self,
        id: Uuid,
        is_current: impl FnOnce() -> bool,
        edit_and_verify: impl FnOnce(&str) -> bool,
    ) -> io::Result<ActionState> {
        self.store.move_action(
            &self.task,
            id,
            ActionState::Queued,
            ActionState::Dispatching,
        )?;
        self.awaiting_receipt = Some(id);
        let current = !self.control.revoked() && is_current();
        let state = if self.control.revoked() {
            ActionState::Skipped
        } else if !current {
            self.control.revoke();
            ActionState::Rejected
        } else if edit_and_verify(&self.admitted.last().expect("validated pending action").text) {
            ActionState::Observed
        } else {
            self.control.revoke();
            ActionState::Uncertain
        };
        self.store
            .move_action(&self.task, id, ActionState::Dispatching, state)?;
        self.awaiting_receipt = None;
        Ok(state)
    }

    pub(crate) fn finish(&mut self, outcome: Outcome) -> io::Result<()> {
        self.control.revoke();
        self.pending = false;
        if let Some(id) = self.awaiting_receipt {
            self.store.move_action(
                &self.task,
                id,
                ActionState::Dispatching,
                ActionState::Uncertain,
            )?;
            self.awaiting_receipt = None;
        }
        self.store.finish_live(&self.task, outcome)
    }
}
