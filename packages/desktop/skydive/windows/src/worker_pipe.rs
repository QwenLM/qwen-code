use serde::{de::DeserializeOwned, Serialize};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};

pub(crate) struct WorkerPipe<T> {
    child: Child,
    input: Option<ChildStdin>,
    replies: Receiver<io::Result<T>>,
}

impl<T: DeserializeOwned + Send + 'static> WorkerPipe<T> {
    pub(crate) fn start(command: &mut Command) -> io::Result<Self> {
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let input = child.stdin.take();
        let output = child.stdout.take().expect("worker stdout is piped");
        let (send, replies) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(output);
            // The one-shot worker emits a route list followed by the reply.
            for _ in 0..2 {
                let mut message = Vec::new();
                let read = (&mut reader)
                    .take(384 * 1024 + 1)
                    .read_until(b'\n', &mut message);
                let parsed = read.and_then(|size| {
                    if !message.ends_with(b"\n") || size > 384 * 1024 {
                        return Err(unavailable());
                    }
                    serde_json::from_slice(&message).map_err(io::Error::other)
                });
                let stop = parsed.is_err();
                if send.send(parsed).is_err() || stop {
                    break;
                }
            }
        });
        Ok(Self {
            child,
            input,
            replies,
        })
    }

    pub(crate) fn exchange(
        mut self,
        request: &impl Serialize,
        timeout: Duration,
        active: impl Fn() -> bool,
    ) -> io::Result<T> {
        if !active() {
            return Err(unavailable());
        }
        let mut bytes = serde_json::to_vec(request)?;
        bytes.push(b'\n');
        let mut input = self.input.take().ok_or_else(unavailable)?;
        if !active() {
            return Err(unavailable());
        }
        // Holding stdin open until the reply lets EOF cancel the provider request.
        let write = thread::spawn(move || input.write_all(&bytes).map(|()| input));
        let response = self.receive(timeout, active);
        if response.is_err() {
            let _ = self.child.kill();
        }
        self.input = Some(write.join().map_err(|_| unavailable())??);
        response
    }

    pub(crate) fn receive(&self, deadline: Duration, active: impl Fn() -> bool) -> io::Result<T> {
        let end = Instant::now() + deadline;
        while active() && Instant::now() < end {
            match self.replies.recv_timeout(Duration::from_millis(40)) {
                Ok(result) if active() => return result,
                Err(RecvTimeoutError::Timeout) => {}
                _ => break,
            }
        }
        Err(unavailable())
    }
}

impl<T> Drop for WorkerPipe<T> {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn unavailable() -> io::Error {
    io::Error::other("Skydive model worker unavailable")
}
