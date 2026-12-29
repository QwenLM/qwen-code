use crate::worker_pipe::WorkerPipe;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use std::{io, process::Command, time::Duration};

pub(crate) type Point = [f32; 2];

fn visible_text(text: &str) -> bool {
    !text.chars().any(|character| {
        character.is_control()
            || matches!(character, '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}')
    })
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Span {
    pub(crate) from: Point,
    pub(crate) to: Point,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Label {
    pub(crate) at: Point,
    pub(crate) value: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct StrokePoint {
    pub(crate) x: f32,
    pub(crate) y: f32,
    pub(crate) pressure: f32,
    pub(crate) t: u16,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Surface {
    #[default]
    Overlay,
    Canvas,
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Drawing {
    #[serde(default)]
    pub(crate) surface: Surface,
    pub(crate) arrow: Option<Span>,
    pub(crate) text: Option<Label>,
    #[serde(rename = "box")]
    pub(crate) rectangle: Option<Span>,
    pub(crate) stroke: Option<Vec<StrokePoint>>,
}

impl Drawing {
    pub(crate) fn local_preview(value: String) -> Self {
        Self {
            arrow: Some(Span {
                from: [0.46, 0.75],
                to: [0.24, 0.72],
            }),
            text: Some(Label {
                at: [0.06, 0.035],
                value: if value.trim().is_empty() {
                    "Example annotation".into()
                } else {
                    value
                },
            }),
            rectangle: Some(Span {
                from: [0.06, 0.62],
                to: [0.22, 0.88],
            }),
            stroke: Some(vec![
                StrokePoint {
                    x: 0.53,
                    y: 0.85,
                    pressure: 0.2,
                    t: 0,
                },
                StrokePoint {
                    x: 0.72,
                    y: 0.78,
                    pressure: 0.7,
                    t: 16,
                },
                StrokePoint {
                    x: 0.93,
                    y: 0.86,
                    pressure: 0.5,
                    t: 32,
                },
            ]),
            ..Self::default()
        }
    }

    pub(crate) fn is_valid(&self) -> bool {
        fn point(value: Point) -> bool {
            value.into_iter().all(|axis| (0.0..1.0).contains(&axis))
        }
        fn span(value: &Span) -> bool {
            point(value.from) && point(value.to) && value.from != value.to
        }
        (self.arrow.is_some()
            || self.text.is_some()
            || self.rectangle.is_some()
            || self.stroke.is_some())
            && self.arrow.as_ref().is_none_or(span)
            && self.rectangle.as_ref().is_none_or(|bounds| {
                span(bounds) && bounds.from[0] < bounds.to[0] && bounds.from[1] < bounds.to[1]
            })
            && self.text.as_ref().is_none_or(|text| {
                point(text.at)
                    && !text.value.trim().is_empty()
                    && text.value.len() <= 256
                    && text.value.encode_utf16().count() <= 100
                    && visible_text(&text.value)
            })
            && self.stroke.as_ref().is_none_or(|points| {
                (2..=64).contains(&points.len())
                    && points[0].t == 0
                    && points.iter().all(|node| {
                        point([node.x, node.y])
                            && (0.0..=1.0).contains(&node.pressure)
                            && node.t <= 5000
                    })
                    && points.windows(2).all(|pair| {
                        pair[1].t >= pair[0].t && (pair[1].x != pair[0].x || pair[1].y != pair[0].y)
                    })
            })
    }
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) struct Picture {
    pub(crate) width: u16,
    pub(crate) height: u16,
    pub(crate) bytes: Vec<u8>,
}

impl Picture {
    pub(crate) fn sample<'a>(
        width: usize,
        height: usize,
        row: impl Fn(usize) -> Option<&'a [u8]>,
    ) -> Option<Self> {
        if !(48..=8192).contains(&width) || !(48..=8192).contains(&height) {
            return None;
        }
        let major = width.max(height);
        let limit = major.min(1600);
        let (w, h) = (width * limit / major, height * limit / major);
        let mut bytes = vec![0; w * h * 4];
        let mut visible = false;
        for (y, output) in bytes.chunks_exact_mut(w * 4).enumerate() {
            let source = row(y * height / h)?.get(..width * 4)?;
            for (x, pixel) in output.chunks_exact_mut(4).enumerate() {
                let i = (x * width / w) * 4;
                let alpha = u16::from(source[i + 3]);
                for index in 0..3 {
                    pixel[index] = (u16::from(source[i + index]) * alpha / 255) as u8;
                    visible |= pixel[index] != 0;
                }
                pixel[3] = 255;
            }
        }
        visible.then_some(Self {
            width: w as u16,
            height: h as u16,
            bytes,
        })
    }

    fn encoded(&self) -> io::Result<String> {
        let mut jpeg = Vec::new();
        jpeg_encoder::Encoder::new(&mut jpeg, 82)
            .encode(
                &self.bytes,
                self.width,
                self.height,
                jpeg_encoder::ColorType::Bgra,
            )
            .map_err(io::Error::other)?;
        if jpeg.len() > 3 * 1024 * 1024 {
            return Err(unavailable());
        }
        Ok(STANDARD.encode(jpeg))
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Route {
    pub(crate) model: String,
    pub(crate) endpoint: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Message {
    Routes { routes: Vec<Route> },
    Result { proposal: Proposal },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Proposal {
    None,
    Ink(Drawing),
    Answer { answer: String },
}

impl Proposal {
    fn is_valid(&self) -> bool {
        match self {
            Self::None => true,
            Self::Ink(drawing) => drawing.is_valid(),
            Self::Answer { answer } => {
                !answer.trim().is_empty()
                    && answer.encode_utf16().count() <= 600
                    && answer.split('\n').all(visible_text)
            }
        }
    }
}

#[derive(Serialize)]
struct Request<'a> {
    kind: &'static str,
    model: &'a str,
    endpoint: &'a str,
    question: &'a str,
    #[serde(rename = "allowInk")]
    allow_ink: bool,
    jpeg: String,
}

pub(crate) struct Planner(WorkerPipe<Message>);

impl Planner {
    pub(crate) fn start(command: &mut Command) -> io::Result<Self> {
        WorkerPipe::start(command).map(Self)
    }

    pub(crate) fn routes(&self, active: impl Fn() -> bool) -> io::Result<Vec<Route>> {
        let Message::Routes { mut routes } = self.0.receive(Duration::from_secs(5), active)? else {
            return Err(unavailable());
        };
        routes.retain(|route| {
            !route.model.is_empty()
                && route.model.encode_utf16().count() <= 160
                && !route.model.chars().any(char::is_control)
                && route.endpoint.is_ascii()
                && route.endpoint.len() <= 2048
                && !route
                    .endpoint
                    .bytes()
                    .any(|byte| byte.is_ascii_control() || byte == b' ')
        });
        if routes.is_empty() {
            Err(unavailable())
        } else {
            Ok(routes)
        }
    }

    pub(crate) fn inspect(
        self,
        picture: &Picture,
        route: &Route,
        question: &str,
        allow_ink: bool,
        active: impl Fn() -> bool,
    ) -> io::Result<Proposal> {
        let question = question.trim();
        if question.is_empty() || question.encode_utf16().count() > 1000 || !active() {
            return Err(unavailable());
        }
        let request = Request {
            kind: "inspect",
            model: &route.model,
            endpoint: &route.endpoint,
            question,
            allow_ink,
            jpeg: picture.encoded()?,
        };
        match self.0.exchange(&request, Duration::from_secs(13), active)? {
            Message::Result { proposal }
                if proposal.is_valid() && (allow_ink || !matches!(proposal, Proposal::Ink(_))) =>
            {
                Ok(proposal)
            }
            _ => Err(unavailable()),
        }
    }
}

fn unavailable() -> io::Error {
    io::Error::other("Picture annotation unavailable")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_ink_preview_keeps_user_text_and_the_sample_geometry() {
        let drawing = Drawing::local_preview("导出报告 🎨".into());
        assert!(drawing.is_valid());
        assert_eq!(drawing.text.as_ref().unwrap().value, "导出报告 🎨");
        assert!(drawing.arrow.is_some() && drawing.rectangle.is_some());
        let stroke = drawing.stroke.as_ref().unwrap();
        assert!(stroke
            .iter()
            .any(|point| point.pressure != stroke[0].pressure));
        let blank = Drawing::local_preview("  ".into());
        assert_eq!(blank.text.unwrap().value, "Example annotation");
        assert!(!Drawing::local_preview("bad\u{202e}label".into()).is_valid());
    }

    #[test]
    fn picture_masks_transparent_pixels_and_encodes_jpeg_in_memory() {
        let mut row = [10, 20, 120, 255].repeat(64);
        row[..4].copy_from_slice(&[255, 255, 255, 0]);
        let picture = Picture::sample(64, 64, |_| Some(&row)).unwrap();
        assert_eq!(picture.bytes[..8], [0, 0, 0, 255, 10, 20, 120, 255]);
        let jpeg = STANDARD.decode(picture.encoded().unwrap()).unwrap();
        assert!(jpeg.starts_with(&[0xff, 0xd8, 0xff]));
        assert!(jpeg.ends_with(&[0xff, 0xd9]));
    }

    #[test]
    fn rejects_unbounded_or_degenerate_annotations() {
        let valid = r#"{"surface":"canvas","arrow":{"from":[0.2,0.4],"to":[0.5,0.6]},"text":{"at":[0.2,0.4],"value":"Export"}}"#;
        assert!(serde_json::from_str::<Drawing>(valid).unwrap().is_valid());
        assert!(matches!(
            serde_json::from_str::<Message>(&format!(r#"{{"kind":"result","proposal":{{"kind":"ink",{}}}}}"#, &valid[1..valid.len()-1])).unwrap(),
            Message::Result { proposal: Proposal::Ink(drawing) } if drawing.is_valid()
        ));
        for invalid in [
            r#"{"arrow":{"from":[0.2,0.4],"to":[0.2,0.4]}}"#,
            r#"{"box":{"from":[0.5,0.4],"to":[0.2,0.8]}}"#,
            r#"{"text":{"at":[0.2,1],"value":"Export"}}"#,
            r#"{"text":{"at":[0.2,0.4],"value":"\u202evil"}}"#,
            r#"{"stroke":[{"x":0.3,"y":0.4,"pressure":0.8,"t":0},{"x":0.3,"y":0.4,"pressure":0.8,"t":1}]}"#,
        ] {
            assert!(!serde_json::from_str::<Drawing>(invalid).unwrap().is_valid());
        }
    }

    #[test]
    #[ignore = "requires the bundled Qwen CLI and the loopback provider fixture"]
    fn picture_round_trip_with_packaged_worker() {
        fn command() -> Command {
            let node = std::env::var_os("QWEN_SKYDIVE_WORKER_NODE").unwrap();
            let entry = std::env::var_os("QWEN_SKYDIVE_WORKER_ENTRY").unwrap();
            let home = std::env::var_os("QWEN_HOME").unwrap();
            let mut command = Command::new(node);
            command
                .arg(entry)
                .arg("--skydive-picture-worker")
                .env_clear()
                .env("QWEN_CODE_DESKTOP", "1")
                .env("QWEN_HOME", &home)
                .current_dir(&home);
            for key in ["SystemRoot", "USERPROFILE"] {
                if let Some(value) = std::env::var_os(key) {
                    command.env(key, value);
                }
            }
            command
        }

        let row = [0, 0, 255, 255].repeat(64);
        let picture = Picture::sample(64, 48, |_| Some(&row)).unwrap();
        let planner = Planner::start(&mut command()).unwrap();
        let routes = planner.routes(|| true).unwrap();
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].model, "native-test-vision");
        assert!(planner
            .inspect(
                &picture,
                &routes[0],
                "Point to the red test card",
                true,
                || false
            )
            .is_err());

        let planner = Planner::start(&mut command()).unwrap();
        let routes = planner.routes(|| true).unwrap();
        if let Ok(expected) = std::env::var("QWEN_SKYDIVE_FIXTURE_ANSWER") {
            let answer = planner
                .inspect(
                    &picture,
                    &routes[0],
                    "What is on the test card?",
                    false,
                    || true,
                )
                .unwrap();
            assert!(matches!(answer, Proposal::Answer { answer } if answer == expected));
            return;
        }
        let Proposal::Ink(drawing) = planner
            .inspect(
                &picture,
                &routes[0],
                "Point to the red test card",
                true,
                || true,
            )
            .unwrap()
        else {
            panic!("Expected Ink");
        };
        assert_eq!(drawing.surface, Surface::Canvas);
        assert_eq!(drawing.arrow.unwrap().to, [0.5, 0.6]);
        assert_eq!(drawing.rectangle.unwrap().from, [0.3, 0.4]);
        assert_eq!(drawing.stroke.unwrap()[1].pressure, 0.8);
    }
}
