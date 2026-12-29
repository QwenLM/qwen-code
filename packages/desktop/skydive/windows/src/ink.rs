use crate::capture::d3d_device;
use crate::picture_model::{Drawing, Label};
use windows::{
    core::{w, Interface, Result},
    Win32::{
        Foundation::{E_ABORT, HWND, POINT},
        Graphics::{
            Direct2D::{
                Common::{D2D1_COLOR_F, D2D_RECT_F},
                D2D1CreateDevice, ID2D1DeviceContext, D2D1_ANTIALIAS_MODE_ALIASED,
                D2D1_DRAW_TEXT_OPTIONS_CLIP, D2D1_ELLIPSE, D2D1_ROUNDED_RECT,
                D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE,
            },
            DirectComposition::{
                DCompositionCreateDevice2, IDCompositionDesktopDevice, IDCompositionSurface,
                IDCompositionTarget, IDCompositionVisual2,
            },
            DirectWrite::{
                DWriteCreateFactory, IDWriteFactory, IDWriteTextFormat, IDWriteTextLayout,
                IDWriteTextLayout2, DWRITE_FACTORY_TYPE_SHARED, DWRITE_FONT_STRETCH_NORMAL,
                DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_WEIGHT_SEMI_BOLD, DWRITE_LINE_METRICS,
                DWRITE_PARAGRAPH_ALIGNMENT_CENTER, DWRITE_PARAGRAPH_ALIGNMENT_NEAR,
                DWRITE_TEXT_ALIGNMENT_CENTER, DWRITE_TEXT_ALIGNMENT_LEADING, DWRITE_TEXT_METRICS,
                DWRITE_TRIMMING, DWRITE_TRIMMING_GRANULARITY_CHARACTER,
                DWRITE_WORD_WRAPPING_EMERGENCY_BREAK,
            },
            Dxgi::{
                Common::{DXGI_ALPHA_MODE_PREMULTIPLIED, DXGI_FORMAT_B8G8R8A8_UNORM},
                IDXGIDevice,
            },
        },
    },
};
use windows_numerics::Vector2;

const LOCAL_LABEL_BAND: f32 = 0.60;

pub(crate) struct InkRenderer {
    device: IDCompositionDesktopDevice,
    target: IDCompositionTarget,
    visual: IDCompositionVisual2,
    text: IDWriteFactory,
    local_label_band: bool,
}

impl InkRenderer {
    pub(crate) fn new(window: HWND) -> Result<Self> {
        let (device, _) = d3d_device()?;
        let dxgi: IDXGIDevice = device.cast()?;
        unsafe {
            let d2d = D2D1CreateDevice(&dxgi, None)?;
            let device: IDCompositionDesktopDevice = DCompositionCreateDevice2(&d2d)?;
            let target = device.CreateTargetForHwnd(window, true)?;
            let visual = device.CreateVisual()?;
            let text = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)?;
            target.SetRoot(&visual)?;
            Ok(Self {
                device,
                target,
                visual,
                text,
                local_label_band: false,
            })
        }
    }

    pub(crate) fn reserve_local_label_band(&mut self) {
        self.local_label_band = true;
    }

    pub(crate) fn draw_model(
        &mut self,
        width: u32,
        height: u32,
        drawing: &Drawing,
        active: impl FnOnce() -> bool,
    ) -> Result<()> {
        unsafe {
            let surface = self.device.CreateSurface(
                width,
                height,
                DXGI_FORMAT_B8G8R8A8_UNORM,
                DXGI_ALPHA_MODE_PREMULTIPLIED,
            )?;
            self.draw_surface(&surface, width as f32, height as f32, drawing)?;
            if !active() {
                return Err(windows::core::Error::from_hresult(E_ABORT));
            }
            self.visual.SetContent(&surface)?;
            self.device.Commit()?;
        }
        Ok(())
    }

    unsafe fn draw_surface(
        &self,
        surface: &IDCompositionSurface,
        width: f32,
        height: f32,
        drawing: &Drawing,
    ) -> Result<()> {
        let scale = (height / 460.0).clamp(1.0, 2.5);
        let format = ink_text_format(&self.text, scale)?;
        let label_height = if self.local_label_band {
            height * LOCAL_LABEL_BAND
        } else {
            height
        };
        let label = match drawing.text.as_ref() {
            Some(text) => layout_label(&self.text, &format, text, width, label_height, scale)?,
            None => None,
        };

        let mut update_offset = POINT::default();
        let context: ID2D1DeviceContext = surface.BeginDraw(None, &mut update_offset)?;
        let result = (|| -> Result<()> {
            context.SetDpi(96.0, 96.0);
            context.SetTextAntialiasMode(D2D1_TEXT_ANTIALIAS_MODE_GRAYSCALE);
            context.Clear(Some(&D2D1_COLOR_F::default()));
            let arrow = context.CreateSolidColorBrush(&color(0.39, 0.20, 0.82, 1.0), None)?;
            let backdrop = context.CreateSolidColorBrush(&color(0.11, 0.08, 0.19, 0.95), None)?;
            let white = context.CreateSolidColorBrush(&color(1.0, 1.0, 1.0, 1.0), None)?;

            let x = update_offset.x as f32;
            let y = update_offset.y as f32;
            let to_pixel = |[u, v]: [f32; 2]| point(x + u * width, y + v * height);
            if let Some(rectangle) = &drawing.rectangle {
                let from = to_pixel(rectangle.from);
                let to = to_pixel(rectangle.to);
                context.DrawRectangle(
                    &D2D_RECT_F {
                        left: from.X,
                        top: from.Y,
                        right: to.X,
                        bottom: to.Y,
                    },
                    &arrow,
                    2.0 * scale,
                    None,
                );
            }
            if let Some(line) = &drawing.arrow {
                let from = to_pixel(line.from);
                let to = to_pixel(line.to);
                let (dx, dy) = (to.X - from.X, to.Y - from.Y);
                let length = dx.hypot(dy);
                if length > 0.25 {
                    context.DrawLine(from, to, &arrow, 3.0 * scale, None);
                    let head = (12.0 * scale).min(length * 0.6);
                    let base = point(to.X - dx / length * head, to.Y - dy / length * head);
                    for side in [-0.5, 0.5] {
                        let side = side * head;
                        let end = point(base.X - dy / length * side, base.Y + dx / length * side);
                        context.DrawLine(end, to, &arrow, 3.0 * scale, None);
                    }
                }
            }
            if let Some(stroke) = &drawing.stroke {
                if let Some(point) = stroke.first().filter(|_| stroke.len() == 1) {
                    let radius = scale * (0.5 + 2.0 * point.pressure);
                    context.FillEllipse(
                        &D2D1_ELLIPSE {
                            point: to_pixel([point.x, point.y]),
                            radiusX: radius,
                            radiusY: radius,
                        },
                        &arrow,
                    );
                }
                for pair in stroke.windows(2) {
                    let from = to_pixel([pair[0].x, pair[0].y]);
                    let to = to_pixel([pair[1].x, pair[1].y]);
                    let weight = scale * (1.0 + 2.0 * (pair[0].pressure + pair[1].pressure));
                    context.DrawLine(from, to, &arrow, weight, None);
                    context.FillEllipse(
                        &D2D1_ELLIPSE {
                            point: to,
                            radiusX: weight / 2.0,
                            radiusY: weight / 2.0,
                        },
                        &arrow,
                    );
                }
            }
            if let Some(label) = &label {
                let bounds = D2D_RECT_F {
                    left: x + label.bounds.left,
                    top: y + label.bounds.top,
                    right: x + label.bounds.right,
                    bottom: y + label.bounds.bottom,
                };
                context.FillRoundedRectangle(
                    &D2D1_ROUNDED_RECT {
                        rect: bounds,
                        radiusX: 6.0 * scale,
                        radiusY: 6.0 * scale,
                    },
                    &backdrop,
                );
                context.PushAxisAlignedClip(&bounds, D2D1_ANTIALIAS_MODE_ALIASED);
                context.DrawTextLayout(
                    point(bounds.left + label.padding.X, bounds.top + label.padding.Y),
                    &label.text,
                    &white,
                    D2D1_DRAW_TEXT_OPTIONS_CLIP,
                );
                context.PopAxisAlignedClip();
            }
            Ok(())
        })();
        drop(context);
        let end = surface.EndDraw();
        result.and(end)
    }
}

struct AnnotationLabel {
    bounds: D2D_RECT_F,
    text: IDWriteTextLayout,
    padding: Vector2,
}

unsafe fn ink_text_format(factory: &IDWriteFactory, scale: f32) -> Result<IDWriteTextFormat> {
    let format = factory.CreateTextFormat(
        w!("Segoe UI"),
        None,
        DWRITE_FONT_WEIGHT_SEMI_BOLD,
        DWRITE_FONT_STYLE_NORMAL,
        DWRITE_FONT_STRETCH_NORMAL,
        14.0 * scale,
        w!("en-US"),
    )?;
    format.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER)?;
    format.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER)?;
    Ok(format)
}

unsafe fn layout_label(
    factory: &IDWriteFactory,
    format: &IDWriteTextFormat,
    label: &Label,
    width: f32,
    height: f32,
    scale: f32,
) -> Result<Option<AnnotationLabel>> {
    let padding = point(6.0 * scale, 4.0 * scale);
    let max_width = width.min(220.0 * scale) - 2.0 * padding.X;
    let max_height = height - 2.0 * padding.Y;
    if max_width <= 0.0 || max_height <= 0.0 {
        return Ok(None);
    }
    let units: Vec<u16> = label.value.encode_utf16().collect();
    let text = factory.CreateTextLayout(&units, format, max_width, max_height)?;
    text.SetTextAlignment(DWRITE_TEXT_ALIGNMENT_LEADING)?;
    text.SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_NEAR)?;
    text.SetWordWrapping(DWRITE_WORD_WRAPPING_EMERGENCY_BREAK)?;

    let mut lines = vec![DWRITE_LINE_METRICS::default(); units.len() + 1];
    let mut line_count = 0;
    text.GetLineMetrics(Some(&mut lines), &mut line_count)?;
    let mut visible_height = 0.0;
    let mut visible_lines = 0;
    for line in lines.into_iter().take(line_count.min(3) as usize) {
        if visible_height + line.height > max_height {
            break;
        }
        visible_height += line.height;
        visible_lines += 1;
    }
    if visible_lines == 0 {
        return Ok(None);
    }
    text.SetMaxHeight(visible_height.ceil().min(max_height))?;
    let mut metrics = DWRITE_TEXT_METRICS::default();
    text.GetMetrics(&mut metrics)?;
    if visible_lines < line_count || metrics.width > max_width {
        let ellipsis = factory.CreateEllipsisTrimmingSign(format)?;
        text.SetTrimming(
            &DWRITE_TRIMMING {
                granularity: DWRITE_TRIMMING_GRANULARITY_CHARACTER,
                ..Default::default()
            },
            &ellipsis,
        )?;
        if visible_lines < line_count {
            text.cast::<IDWriteTextLayout2>()?
                .SetLastLineWrapping(false)?;
        }
        text.GetMetrics(&mut metrics)?;
    }
    let label_width = (metrics.width.ceil().min(max_width) + 2.0 * padding.X).min(width);
    let label_height = (text.GetMaxHeight() + 2.0 * padding.Y).min(height);
    let left = (label.at[0] * width).clamp(0.0, width - label_width);
    let top = (label.at[1] * height).clamp(0.0, height - label_height);
    Ok(Some(AnnotationLabel {
        bounds: D2D_RECT_F {
            left,
            top,
            right: left + label_width,
            bottom: top + label_height,
        },
        text,
        padding,
    }))
}

impl Drop for InkRenderer {
    fn drop(&mut self) {
        unsafe {
            let _ = self.target.SetRoot(None);
            let _ = self.device.Commit();
        }
    }
}

fn point(x: f32, y: f32) -> Vector2 {
    Vector2 { X: x, Y: y }
}

fn color(r: f32, g: f32, b: f32, a: f32) -> D2D1_COLOR_F {
    D2D1_COLOR_F { r, g, b, a }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_annotation_labels_measure_wrap_and_trim() -> Result<()> {
        unsafe {
            let factory = DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED)?;
            let format = ink_text_format(&factory, 1.0)?;
            let short = Label {
                at: [0.99, 0.99],
                value: "Save".into(),
            };
            let first =
                layout_label(&factory, &format, &short, 92.0, 140.0, 1.0)?.expect("one line fits");
            let mut metrics = DWRITE_TEXT_METRICS::default();
            first.text.GetMetrics(&mut metrics)?;
            assert_eq!(metrics.lineCount, 1);
            assert!(first.bounds.right <= 92.01 && first.bounds.bottom <= 140.01);
            assert!(first.bounds.left > 0.0 && first.bounds.top > 0.0);
            assert!(first.bounds.right - first.bounds.left < 92.0);

            for value in [
                "Choose the Export PDF option in the upper part of the document menu.".to_owned(),
                "选择导出菜单并确认预览📄".repeat(5),
            ] {
                let marker = Label {
                    at: short.at,
                    value,
                };
                let wrapped = layout_label(&factory, &format, &marker, 92.0, 140.0, 1.0)?
                    .expect("three complete lines fit");
                assert!(wrapped.bounds.right <= 92.01 && wrapped.bounds.bottom <= 140.01);
                assert!(wrapped.bounds.left >= 0.0 && wrapped.bounds.top >= 0.0);
                assert!(wrapped.text.GetMaxHeight() > first.text.GetMaxHeight());

                let mut lines =
                    vec![DWRITE_LINE_METRICS::default(); marker.value.encode_utf16().count() + 1];
                let mut count = 0;
                wrapped.text.GetLineMetrics(Some(&mut lines), &mut count)?;
                let mut height = 0.0;
                let visible: Vec<_> = lines
                    .iter()
                    .take(count as usize)
                    .take_while(|line| {
                        height += line.height;
                        height <= wrapped.text.GetMaxHeight() + 0.01
                    })
                    .collect();
                assert_eq!(visible.len(), 3);
                assert!(visible.last().unwrap().isTrimmed.as_bool());
            }
            assert!(layout_label(&factory, &format, &short, 40.0, 9.0, 1.0)?.is_none());
            let local = Drawing::local_preview("选择导出菜单并确认预览📄".repeat(5));
            let label = layout_label(
                &factory,
                &format,
                local.text.as_ref().unwrap(),
                200.0,
                56.0 * LOCAL_LABEL_BAND,
                1.0,
            )?
            .expect("a compact local caption fits");
            assert!(label.bounds.bottom < 56.0 * local.rectangle.unwrap().from[1]);
            Ok(())
        }
    }
}
