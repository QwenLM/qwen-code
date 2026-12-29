import Foundation

struct LocalAction: Sendable {
    let id: UUID
    let sequence: Int64
    let text: String
}

struct ActionReceipt: Equatable, Sendable {
    enum State: String, Sendable {
        case queued, dispatching, skipped, rejected, observed, dispatched, partial, uncertain
    }

    let id: UUID
    let sequence: Int64
    let state: State
}

@MainActor
final class LocalActionBatch {
    private let store: SkydiveTaskStore
    private let task: SkydiveTask
    private var admitted: [UUID: LocalAction] = [:]
    private var pending: LocalAction?
    private var awaitingReceipt: UUID?
    private var cancelSubmission: (() -> Void)?
    private var busy = false
    private var idleWaiters: [CheckedContinuation<Void, Never>] = []
    private var revoked = false

    init(store: SkydiveTaskStore, task: SkydiveTask) {
        self.store = store
        self.task = task
    }

    @discardableResult
    func revoke() -> Int64 {
        revoked = true
        let cancel = cancelSubmission
        cancelSubmission = nil
        cancel?()
        return Int64(admitted.count)
    }

    func finish(as phase: SkydiveTask.Phase) async throws {
        revoke()
        if busy {
            await withCheckedContinuation { idleWaiters.append($0) }
        }
        pending = nil
        if let awaitingReceipt {
            try await store.moveAction(task, id: awaitingReceipt, from: .dispatching, to: .uncertain)
            self.awaitingReceipt = nil
        }
        try await store.finish(task, as: phase)
    }

    private func becomeIdle() {
        busy = false
        for waiter in idleWaiters { waiter.resume() }
        idleWaiters.removeAll()
    }

    func enqueue(_ action: LocalAction) async throws -> Bool {
        guard !revoked else { return false }
        if let prior = admitted[action.id] {
            if action.sequence != prior.sequence || !action.text.utf8.elementsEqual(prior.text.utf8) { revoke() }
            return false
        }
        guard !busy, pending == nil else { return false }
        guard action.sequence == Int64(admitted.count) + 1, action.sequence <= 96,
              !action.text.isEmpty, action.text.utf8.count <= 512, action.text.count <= 64,
              !action.text.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains)
        else {
            revoke()
            return false
        }

        busy = true
        defer { becomeIdle() }
        admitted[action.id] = action
        do {
            try await store.queueAction(task, id: action.id, sequence: action.sequence)
            if revoked {
                try await store.moveAction(task, id: action.id, from: .queued, to: .skipped)
                return false
            }
            pending = action
            return true
        } catch {
            revoke()
            throw error
        }
    }

    enum Delivery: Sendable {
        case observed, dispatched, partial, uncertain

        var state: ActionReceipt.State {
            switch self {
            case .observed: .observed
            case .dispatched: .dispatched
            case .partial: .partial
            case .uncertain: .uncertain
            }
        }
    }

    struct Submission {
        let complete: () async -> Delivery
        var cancel: (() -> Void)? = nil
    }

    func dispatch(isCurrent: () -> Bool, apply: (String) -> Delivery) async throws -> ActionReceipt? {
        try await dispatch(isCurrent: isCurrent, submit: { text in
            let delivery = apply(text)
            return Submission(complete: { delivery })
        })
    }

    // Submit and signal cancellation on the same actor as revoke(). Completion reports actual effects.
    func dispatch(isCurrent: () -> Bool, submit: (String) -> Submission) async throws -> ActionReceipt? {
        guard !busy, let action = pending else { return nil }
        pending = nil
        busy = true
        defer { becomeIdle() }
        do {
            let state: ActionReceipt.State
            if revoked {
                state = .skipped
                try await store.moveAction(task, id: action.id, from: .queued, to: state)
            } else {
                try await store.moveAction(task, id: action.id, from: .queued, to: .dispatching)
                awaitingReceipt = action.id
                let current = !revoked && !Task.isCancelled && isCurrent()
                if revoked || Task.isCancelled {
                    revoke()
                    state = .skipped
                } else if current {
                    let submission = submit(action.text)
                    cancelSubmission = submission.cancel
                    if revoked || Task.isCancelled { revoke() }
                    let delivery = await withTaskCancellationHandler {
                        await submission.complete()
                    } onCancel: { [weak self] in
                        Task { @MainActor [weak self] in
                            guard let self, self.awaitingReceipt == action.id else { return }
                            self.revoke()
                        }
                    }
                    cancelSubmission = nil
                    if Task.isCancelled { revoke() }
                    state = delivery.state
                    if state != .observed { revoke() }
                } else {
                    revoke()
                    state = .rejected
                }
                try await store.moveAction(task, id: action.id, from: .dispatching, to: state)
                awaitingReceipt = nil
            }
            if Task.isCancelled { revoke() }
            return ActionReceipt(id: action.id, sequence: action.sequence, state: state)
        } catch {
            revoke()
            throw error
        }
    }
}
