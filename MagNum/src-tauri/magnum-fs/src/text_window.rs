//! Bounded UTF-8 windows over forward-only streams.

use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader, Read, Take};

pub const WINDOW_SCAN_BYTES: u32 = 8 * 1024 * 1024;
pub const WINDOW_MAX_LINES: u32 = 500;
pub const WINDOW_MAX_BYTES: u32 = 10_000;
pub const WORKSPACE_PATH_BYTES: usize = 4096;

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRequest {
    start_line: u32,
    end_line: u32,
    start_column: u32,
    output_bytes: u32,
}

impl WindowRequest {
    pub fn new(
        start_line: u32,
        end_line: u32,
        start_column: u32,
        output_bytes: u32,
    ) -> Result<Self, String> {
        if start_line == 0 || end_line < start_line || end_line > WINDOW_SCAN_BYTES + 1 {
            return Err("Use valid 1-based line numbers within the read window limit.".into());
        }
        if start_column > WINDOW_SCAN_BYTES {
            return Err("start_column exceeds the read window limit.".into());
        }
        if !(6..=WINDOW_MAX_BYTES).contains(&output_bytes) {
            return Err("Window output budget must be between 6 and 10,000 bytes.".into());
        }
        Ok(Self {
            start_line,
            end_line,
            start_column,
            output_bytes,
        })
    }

    pub fn start_line(self) -> u32 {
        self.start_line
    }
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum WindowStop {
    Eof,
    Range,
    OutputLimit,
    ScanLimit,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TextWindow {
    /// Unnumbered text with LF line endings. Successive windows concatenate.
    pub text: String,
    pub stop: WindowStop,
    pub next_line: Option<u32>,
    pub next_column: Option<u32>,
    /// Bytes read from the source, including fixed-buffer read-ahead.
    pub scanned_bytes: u32,
}

pub fn bounded_path(path: &str) -> Result<(), String> {
    if path.len() > WORKSPACE_PATH_BYTES {
        return Err("The workspace path is too long.".into());
    }
    Ok(())
}

struct TextStream<R> {
    input: BufReader<Take<R>>,
    eof: bool,
}

impl<R: Read> TextStream<R> {
    fn new(input: R) -> Self {
        Self {
            input: BufReader::with_capacity(8192, input.take(WINDOW_SCAN_BYTES.into())),
            eof: false,
        }
    }

    fn peek(&mut self) -> Result<Option<u8>, String> {
        let next = loop {
            match self.input.fill_buf() {
                Ok(bytes) => break bytes.first().copied(),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error.to_string()),
            }
        };
        self.eof = next.is_none() && self.input.get_ref().limit() != 0;
        Ok(next)
    }

    fn take(&mut self) -> Result<Option<u8>, String> {
        let next = self.peek()?;
        if next.is_some() {
            self.input.consume(1);
        }
        Ok(next)
    }

    fn next(&mut self) -> Result<Option<char>, String> {
        let Some(first) = self.take()? else {
            return Ok(None);
        };
        if first == 0 {
            return Err("The file contains a NUL byte.".into());
        }
        if first == b'\r' {
            match self.peek()? {
                Some(b'\n') => {
                    self.input.consume(1);
                    return Ok(Some('\n'));
                }
                None if !self.eof => return Ok(None),
                _ => (),
            }
        }
        let invalid = || "The file is not valid UTF-8.".to_string();
        let width = match first {
            0..=0x7f => return Ok(Some(first.into())),
            0xc2..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf4 => 4,
            _ => return Err(invalid()),
        };
        let mut bytes = [first, 0, 0, 0];
        for i in 1..width {
            let Some(byte) = self.take()? else {
                if self.eof
                    || std::str::from_utf8(&bytes[..i])
                        .err()
                        .and_then(|error| error.error_len())
                        .is_some()
                {
                    return Err(invalid());
                }
                return Ok(None);
            };
            bytes[i] = byte;
        }
        Ok(std::str::from_utf8(&bytes[..width])
            .map_err(|_| invalid())?
            .chars()
            .next())
    }

    fn bytes_read(&self) -> u32 {
        WINDOW_SCAN_BYTES - self.input.get_ref().limit() as u32
    }
}

fn json_width(value: char) -> u32 {
    match value {
        '\u{8}' | '\t' | '\n' | '\u{c}' | '\r' | '"' | '/' | '\\' => 2,
        '\u{0}'..='\u{1f}' | '\u{2028}' | '\u{2029}' => 6,
        _ => value.len_utf8() as u32,
    }
}

pub fn read_window(input: impl Read, request: WindowRequest) -> Result<TextWindow, String> {
    let mut source = TextStream::new(input);
    let mut line = 1;
    let mut column = 0;
    let mut text = String::new();
    let mut remaining = request.output_bytes;
    let stop = loop {
        let Some(value) = source.next()? else {
            if source.eof {
                if request.start_column != 0
                    && (line < request.start_line
                        || (line == request.start_line && column < request.start_column))
                {
                    return Err("start_column is past the end of its line.".into());
                }
                break WindowStop::Eof;
            }
            break WindowStop::ScanLimit;
        };
        let width = value.len_utf8() as u32;
        if line == request.start_line && column < request.start_column {
            if value == '\n' || column + width > request.start_column {
                return Err("start_column must be a UTF-8 byte boundary within its line.".into());
            }
        } else if line >= request.start_line {
            if line > request.end_line {
                break WindowStop::Range;
            }
            let cost = json_width(value);
            if line - request.start_line == WINDOW_MAX_LINES || cost > remaining {
                break WindowStop::OutputLimit;
            }
            text.push(value);
            remaining -= cost;
        }
        if value == '\n' {
            line += 1;
            column = 0;
        } else {
            column += width;
        }
    };
    let resume = matches!(stop, WindowStop::Range | WindowStop::OutputLimit);
    Ok(TextWindow {
        text,
        stop,
        next_line: resume.then_some(line),
        next_column: resume.then_some(column),
        scanned_bytes: source.bytes_read(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    // A forward stream with short reads and no file metadata.
    struct ShortReads<'a>(&'a [u8]);

    impl Read for ShortReads<'_> {
        fn read(&mut self, output: &mut [u8]) -> std::io::Result<usize> {
            let size = output.len().min(2);
            self.0.read(&mut output[..size])
        }
    }

    #[test]
    fn joins_utf8_and_crlf_across_buffers() {
        let result = read_window(
            ShortReads("a𐐷\r\n\r\nb\rc".as_bytes()),
            WindowRequest::new(1, 4, 0, 100).unwrap(),
        )
        .unwrap();
        assert_eq!(result.text, "a𐐷\n\nb\rc");
        assert_eq!(result.stop, WindowStop::Eof);
    }

    #[test]
    fn bounds_a_scan_that_never_reaches_the_target() {
        let result = read_window(
            std::io::repeat(b'x'),
            WindowRequest::new(2, 2, 0, 100).unwrap(),
        )
        .unwrap();
        assert_eq!(result.text, "");
        assert_eq!(result.stop, WindowStop::ScanLimit);
        assert_eq!((result.next_line, result.next_column), (None, None));
        assert_eq!(result.scanned_bytes, WINDOW_SCAN_BYTES);
    }

    #[test]
    fn rejects_malformed_prefixes_and_reports_io_errors() {
        let request = WindowRequest::new(2, 2, 0, 100).unwrap();
        for bytes in [
            &b"a\0\nread"[..],
            &b"\xED\xA0\x80\nread"[..],
            &b"\xF0\x9F"[..],
        ] {
            assert!(read_window(ShortReads(bytes), request).is_err());
        }
        struct Broken;
        impl Read for Broken {
            fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
                Err(std::io::Error::other("stream failure"))
            }
        }
        assert_eq!(read_window(Broken, request).unwrap_err(), "stream failure");
    }
}
