use std::io::{self, ErrorKind, Read, Write};
use std::net::Shutdown;
use std::os::unix::net::UnixStream;
use std::sync::{mpsc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

enum State {
    Pending,
    Open,
    Active(UnixStream, UnixStream),
    Frozen,
}

struct Gate {
    state: Mutex<State>,
    deadline: Instant,
}

impl Gate {
    fn new(deadline: Instant) -> Self {
        Self {
            state: Mutex::new(State::Pending),
            deadline,
        }
    }

    fn grant(&self) -> bool {
        let mut state = self.state.lock().unwrap();
        if !matches!(*state, State::Pending) || Instant::now() >= self.deadline {
            return false;
        }
        *state = State::Open;
        true
    }

    fn admit(&self) -> io::Result<Option<(UnixStream, UnixStream)>> {
        let mut state = self.state.lock().unwrap();
        if !matches!(*state, State::Open) || Instant::now() >= self.deadline {
            return Ok(None);
        }
        let (a, b) = UnixStream::pair()?;
        let held = State::Active(a.try_clone()?, b.try_clone()?);
        if Instant::now() >= self.deadline {
            return Ok(None);
        }
        *state = held;
        Ok(Some((a, b)))
    }

    fn freeze(&self) -> io::Result<()> {
        let mut state = self.state.lock().unwrap();
        if let State::Active(a, b) = std::mem::replace(&mut *state, State::Frozen) {
            let left = a.shutdown(Shutdown::Both);
            let right = b.shutdown(Shutdown::Both);
            left.and(right)?;
        }
        Ok(())
    }
}

#[derive(Debug, PartialEq)]
enum Loss {
    Eof,
    Expired,
    Invalid,
}

fn watch(gate: &Gate, mut control: UnixStream, ready: mpsc::Sender<()>) -> io::Result<Loss> {
    let result = (|| loop {
        let Some(wait) = gate.deadline.checked_duration_since(Instant::now()) else {
            return Ok(Loss::Expired);
        };
        if wait.is_zero() {
            return Ok(Loss::Expired);
        }
        control.set_read_timeout(Some(wait))?;
        let mut byte = [0];
        match control.read(&mut byte) {
            Ok(0) => return Ok(Loss::Eof),
            Ok(_) if byte == *b"G" && gate.grant() => {
                if ready.send(()).is_err() {
                    return Ok(Loss::Invalid);
                }
            }
            Ok(_) => return Ok(Loss::Invalid),
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => continue,
            Err(e) => return Err(e),
        }
    })();
    gate.freeze()?;
    result
}

#[derive(Debug, PartialEq)]
enum Case {
    Disconnect,
    Silent,
    ControlHalf,
    DataHalf,
}

fn exercise(case: Case) -> io::Result<()> {
    let (mut manager, control) = UnixStream::pair()?;
    let (ready, ack) = mpsc::channel();
    let start = Instant::now();
    let gate = Gate::new(start + Duration::from_millis(800));
    assert!(gate.admit()?.is_none());
    thread::scope(|scope| {
        let watcher = scope.spawn(|| watch(&gate, control, ready));
        manager.write_all(b"G")?;
        ack.recv_timeout(Duration::from_secs(2)).unwrap();
        let (mut a, mut b) = gate.admit()?.unwrap();
        let mut byte = [0];
        a.write_all(b"A")?;
        b.read_exact(&mut byte)?;
        assert_eq!(byte, *b"A");
        if case == Case::DataHalf {
            a.shutdown(Shutdown::Write)?;
            assert_eq!(b.read(&mut byte)?, 0);
        }
        b.write_all(b"B")?;
        a.read_exact(&mut byte)?;
        assert_eq!(byte, *b"B");
        match case {
            Case::Silent => (),
            Case::ControlHalf => manager.shutdown(Shutdown::Write)?,
            Case::Disconnect | Case::DataHalf => drop(manager),
        }
        let loss = watcher.join().unwrap()?;
        if case == Case::Silent {
            assert_eq!(loss, Loss::Expired);
            assert!(Instant::now() >= gate.deadline);
        } else {
            assert_eq!(loss, Loss::Eof);
            assert!(Instant::now() < gate.deadline);
        }
        for endpoint in [&mut a, &mut b] {
            endpoint.set_nonblocking(true)?;
            assert_eq!(endpoint.read(&mut byte)?, 0);
            assert_eq!(
                endpoint.write(b"X").unwrap_err().kind(),
                ErrorKind::BrokenPipe
            );
        }
        assert!(matches!(*gate.state.lock().unwrap(), State::Frozen));
        assert!(!gate.grant());
        assert!(gate.admit()?.is_none());
        println!(
            "{case:?}: {loss:?}, EOF x2, EPIPE x2, sealed at {:?}",
            start.elapsed()
        );
        Ok(())
    })
}

fn main() -> io::Result<()> {
    for case in [Case::Disconnect, Case::Silent, Case::ControlHalf, Case::DataHalf] {
        exercise(case)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_control_seals_before_admission() -> io::Result<()> {
        let gate = Gate::new(Instant::now() + Duration::from_secs(1));
        let (mut manager, control) = UnixStream::pair()?;
        manager.write_all(b"?G")?;
        let (ready, ack) = mpsc::channel();
        assert_eq!(watch(&gate, control, ready)?, Loss::Invalid);
        assert!(ack.try_recv().is_err());
        assert!(!gate.grant());
        assert!(gate.admit()?.is_none());
        Ok(())
    }

    #[test]
    fn late_grant_and_delayed_admission_fail_even_before_freeze() -> io::Result<()> {
        let mut gate = Gate::new(Instant::now());
        assert!(!gate.grant());
        gate.state = Mutex::new(State::Open);
        assert!(gate.admit()?.is_none());
        Ok(())
    }
}
