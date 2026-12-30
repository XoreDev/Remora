// pdf.rs — Pure-Rust multi-page PDF text extractor with /ObjStm compressed stream support,
// pageRange selection ("1-3", "2,4"), and automatic scanned-PDF detection.

use lopdf::Document;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use std::collections::BTreeSet;

#[napi(object)]
pub struct PdfOptions {
    pub max_chars: Option<u32>,
    pub page_range: Option<String>,
}

#[napi(object)]
pub struct PdfResult {
    pub ok: bool,
    pub engine: String,
    pub pages: u32,
    pub extracted_pages: Vec<u32>,
    pub chars: u32,
    pub truncated: bool,
    pub needs_ocr: bool,
    pub text: String,
}

fn parse_page_range(spec: &str, total: u32) -> Vec<u32> {
    let mut set = BTreeSet::new();
    for part in spec.split(',') {
        let p = part.trim();
        if p.is_empty() {
            continue;
        }
        if let Some((a, b)) = p.split_once('-') {
            let start = a.trim().parse::<u32>().unwrap_or(1).clamp(1, total);
            let end = b.trim().parse::<u32>().unwrap_or(total).clamp(start, total);
            for n in start..=end {
                set.insert(n);
            }
        } else if let Ok(n) = p.parse::<u32>() {
            if n >= 1 && n <= total {
                set.insert(n);
            }
        }
    }
    if set.is_empty() {
        (1..=total).collect()
    } else {
        set.into_iter().collect()
    }
}

pub fn extract_pdf_bytes(bytes: &[u8], opts: PdfOptions) -> std::result::Result<PdfResult, String> {
    let doc = Document::load_mem(bytes).map_err(|e| format!("PDF parse failed: {e}"))?;
    let total_pages = doc.get_pages().len() as u32;
    if total_pages == 0 {
        return Err("PDF has 0 pages".to_string());
    }
    let page_nums: Vec<u32> = match opts.page_range.as_deref() {
        Some(spec) if !spec.trim().is_empty() => parse_page_range(spec, total_pages),
        _ => (1..=total_pages).collect(),
    };
    let max_chars = opts.max_chars.unwrap_or(12_000) as usize;
    let mut chunks = Vec::new();
    let mut total_chars = 0usize;
    let mut truncated = false;

    let pages_map = doc.get_pages();
    for &p in &page_nums {
        let mut raw = doc.extract_text(&[p]).unwrap_or_default();
        // Fallback for PDFs with minimal Type1/unencoded font dictionaries where lopdf::extract_text returns empty:
        // inspect decoded page content operations (Tj / TJ / ') directly.
        if raw.trim().is_empty() {
            if let Some(&page_id) = pages_map.get(&p) {
                if let Ok(content) = doc.get_and_decode_page_content(page_id) {
                    let mut buf = String::new();
                    for op in content.operations {
                        if op.operator == "Tj" || op.operator == "'" || op.operator == "\"" {
                            for operand in op.operands {
                                if let Ok(s) = operand.as_str() {
                                    buf.push_str(&String::from_utf8_lossy(s));
                                }
                            }
                            buf.push('\n');
                        } else if op.operator == "TJ" {
                            if let Some(Ok(arr)) = op.operands.first().map(|o| o.as_array()) {
                                for item in arr {
                                    if let Ok(s) = item.as_str() {
                                        buf.push_str(&String::from_utf8_lossy(s));
                                    }
                                }
                                buf.push('\n');
                            }
                        }
                    }
                    raw = buf;
                }
            }
        }
        let cleaned = raw
            .lines()
            .map(|l| l.trim_end())
            .filter(|l| !l.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if cleaned.is_empty() {
            continue;
        }
        let section = if page_nums.len() > 1 {
            format!("--- Page {p}/{total_pages} ---\n{cleaned}")
        } else {
            cleaned
        };
        if total_chars + section.len() > max_chars {
            let remain = max_chars.saturating_sub(total_chars);
            if remain > 32 {
                let cut: String = section.chars().take(remain).collect();
                chunks.push(cut);
            }
            truncated = true;
            break;
        }
        total_chars += section.len();
        chunks.push(section);
    }

    let full = chunks.join("\n\n");
    let needs_ocr = full.trim().len() < 20;
    Ok(PdfResult {
        ok: true,
        engine: "rust-lopdf".to_string(),
        pages: total_pages,
        extracted_pages: page_nums,
        chars: full.len() as u32,
        truncated,
        needs_ocr,
        text: full,
    })
}

#[napi]
pub fn extract_pdf(pdf_bytes: Buffer, opts: Option<PdfOptions>) -> Result<PdfResult> {
    extract_pdf_bytes(
        pdf_bytes.as_ref(),
        opts.unwrap_or(PdfOptions { max_chars: None, page_range: None }),
    )
    .map_err(Error::from_reason)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_page_range_parsing() {
        assert_eq!(parse_page_range("1-3, 5", 10), vec![1, 2, 3, 5]);
        assert_eq!(parse_page_range("2-2", 5), vec![2]);
        assert_eq!(parse_page_range("99", 4), vec![1, 2, 3, 4]);
    }
}
