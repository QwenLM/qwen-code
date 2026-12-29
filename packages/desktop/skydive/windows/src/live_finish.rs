use serde::Deserialize;
use std::fmt;
use std::io;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug)]
pub(crate) enum LiveError {
    Session(io::Error),
    Signaling(SignalRejection),
    Cleanup,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SignalRejection {
    AccessDenied,
    RateOrQuotaLimit,
    SdpExchangeFailed,
}

impl SignalRejection {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::AccessDenied => "Live access denied · Check key and region",
            Self::RateOrQuotaLimit => "Live rate or quota limit reached",
            Self::SdpExchangeFailed => "Live model SDP exchange failed",
        }
    }
}

impl fmt::Display for SignalRejection {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for SignalRejection {}

impl From<io::Error> for LiveError {
    fn from(error: io::Error) -> Self {
        match error
            .get_ref()
            .and_then(|cause| cause.downcast_ref::<SignalRejection>())
        {
            Some(rejection) => Self::Signaling(*rejection),
            None => Self::Session(error),
        }
    }
}

pub(crate) fn record_capture_close<E>(failed: &AtomicBool, result: Result<(), E>) -> Result<(), E> {
    if result.is_err() {
        failed.store(true, Ordering::Release);
    }
    result
}

pub(crate) fn complete(
    session: io::Result<()>,
    media: io::Result<()>,
    history: io::Result<()>,
    cancelled: bool,
) -> Result<(), LiveError> {
    media.and(history).map_err(|_| LiveError::Cleanup)?;
    if cancelled {
        Ok(())
    } else {
        session.map_err(LiveError::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signaling_failure_survives_teardown_without_overriding_cleanup_or_cancel() {
        for (code, rejection) in [
            ("access_denied", SignalRejection::AccessDenied),
            ("rate_or_quota_limit", SignalRejection::RateOrQuotaLimit),
            ("sdp_exchange_failed", SignalRejection::SdpExchangeFailed),
        ] {
            let reason: SignalRejection = serde_json::from_str(&format!("\"{code}\"")).unwrap();
            assert_eq!(reason, rejection);
            let fail = || Err(io::Error::other(reason));
            assert!(matches!(complete(fail(), Ok(()), Ok(()), false),
                Err(LiveError::Signaling(actual)) if actual == rejection));
            assert!(complete(fail(), Ok(()), Ok(()), true).is_ok());
            assert!(matches!(
                complete(fail(), Ok(()), Err(io::Error::other("store failed")), false),
                Err(LiveError::Cleanup)
            ));
        }
        assert!(serde_json::from_str::<SignalRejection>("\"provider body\"").is_err());
    }

    #[test]
    fn capture_close_failure_survives_later_successful_closes() {
        let failed = AtomicBool::new(false);
        assert_eq!(record_capture_close::<&str>(&failed, Ok(())), Ok(()));
        assert!(!failed.load(Ordering::Acquire));
        assert_eq!(
            record_capture_close(&failed, Err("close failed")),
            Err("close failed")
        );
        assert_eq!(record_capture_close::<&str>(&failed, Ok(())), Ok(()));
        assert!(failed.load(Ordering::Acquire));
    }

    #[test]
    fn live_finish_keeps_cleanup_errors_after_stop_or_revocation() {
        for cancelled in [true, false] {
            assert!(matches!(
                complete(
                    Err(io::ErrorKind::ConnectionAborted.into()),
                    Err(io::ErrorKind::TimedOut.into()),
                    Ok(()),
                    cancelled
                ),
                Err(LiveError::Cleanup)
            ));
            assert!(matches!(
                complete(
                    Ok(()),
                    Ok(()),
                    Err(io::ErrorKind::PermissionDenied.into()),
                    cancelled
                ),
                Err(LiveError::Cleanup)
            ));
        }
    }

    #[test]
    fn live_finish_allows_retry_after_safe_cleanup() {
        let session_error = io::ErrorKind::NotFound;
        assert!(matches!(
            complete(Err(session_error.into()), Ok(()), Ok(()), false),
            Err(LiveError::Session(error)) if error.kind() == session_error
        ));
        assert!(complete(Err(session_error.into()), Ok(()), Ok(()), true).is_ok());
    }
}
