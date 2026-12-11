//! ONNX 模型的最小化 protobuf 改写（零额外依赖）。
//!
//! PyTorch 导出的 ONNX 给每个 Reshape 节点带上 `allowzero=1`。ONNX Runtime 1.22 的 DirectML
//! 执行提供程序在 Reshape 的形状同时含运行时维度与 `-1` 推断维、且带该属性时无法创建节点
//! （Sapiens2 全系的中招节点是 `node_view_101`）。`allowzero` 只决定形状里 0 的含义，
//! 形状不含 0 时去掉它语义不变，所以 DirectML 会话一律加载摘掉该属性的内存副本。

use std::path::Path;

// protobuf 字段号：ModelProto.graph、GraphProto.node、GraphProto.initializer、
// NodeProto.op_type、NodeProto.attribute、AttributeProto.name、TensorProto.external_data、
// StringStringEntryProto.key / value
const MODEL_GRAPH: u32 = 7;
const GRAPH_NODE: u32 = 1;
const GRAPH_INITIALIZER: u32 = 5;
const NODE_OP_TYPE: u32 = 4;
const NODE_ATTRIBUTE: u32 = 5;
const ATTRIBUTE_NAME: u32 = 1;
const TENSOR_EXTERNAL_DATA: u32 = 13;
const ENTRY_KEY: u32 = 1;
const ENTRY_VALUE: u32 = 2;

#[derive(Debug, Clone, PartialEq)]
pub enum PbValue {
    Varint(u64),
    Fixed32([u8; 4]),
    Fixed64([u8; 8]),
    Bytes(Vec<u8>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct PbField {
    pub id: u32,
    pub value: PbValue,
}

impl PbField {
    pub fn bytes(&self) -> Option<&[u8]> {
        match &self.value {
            PbValue::Bytes(b) => Some(b),
            _ => None,
        }
    }

    fn string(&self) -> Option<&str> {
        self.bytes().and_then(|b| std::str::from_utf8(b).ok())
    }
}

fn read_varint(buf: &[u8], pos: &mut usize) -> Result<u64, String> {
    let mut result: u64 = 0;
    let mut shift: u32 = 0;
    loop {
        let byte = *buf.get(*pos).ok_or("truncated varint")?;
        *pos += 1;
        if shift >= 64 {
            return Err("varint longer than 10 bytes".to_string());
        }
        result |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Ok(result);
        }
        shift += 7;
    }
}

fn write_varint(mut value: u64, out: &mut Vec<u8>) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

fn wire_type(value: &PbValue) -> u8 {
    match value {
        PbValue::Varint(_) => 0,
        PbValue::Fixed64(_) => 1,
        PbValue::Bytes(_) => 2,
        PbValue::Fixed32(_) => 5,
    }
}

/// 解析一段 protobuf 报文的顶层字段。
pub fn pb_parse(buf: &[u8]) -> Result<Vec<PbField>, String> {
    let mut pos = 0usize;
    let mut fields = Vec::new();
    while pos < buf.len() {
        let key = read_varint(buf, &mut pos)?;
        let id = u32::try_from(key >> 3).map_err(|_| "field id overflow")?;
        if id == 0 {
            return Err("field id 0 is invalid".to_string());
        }
        let value = match key & 7 {
            0 => PbValue::Varint(read_varint(buf, &mut pos)?),
            1 => {
                let bytes = buf.get(pos..pos + 8).ok_or("truncated fixed64")?;
                pos += 8;
                PbValue::Fixed64(bytes.try_into().expect("8 bytes"))
            }
            2 => {
                let len = usize::try_from(read_varint(buf, &mut pos)?).map_err(|_| "length overflow")?;
                let bytes = buf.get(pos..pos + len).ok_or("truncated bytes field")?;
                pos += len;
                PbValue::Bytes(bytes.to_vec())
            }
            5 => {
                let bytes = buf.get(pos..pos + 4).ok_or("truncated fixed32")?;
                pos += 4;
                PbValue::Fixed32(bytes.try_into().expect("4 bytes"))
            }
            other => return Err(format!("unsupported protobuf wire type {other}")),
        };
        fields.push(PbField { id, value });
    }
    Ok(fields)
}

/// 把字段按 protobuf 规则重新编码（与 `pb_parse` 互为逆运算）。
pub fn pb_encode(fields: &[PbField]) -> Vec<u8> {
    let mut out = Vec::new();
    for field in fields {
        write_varint(u64::from(field.id) << 3 | u64::from(wire_type(&field.value)), &mut out);
        match &field.value {
            PbValue::Varint(v) => write_varint(*v, &mut out),
            PbValue::Fixed32(b) => out.extend_from_slice(b),
            PbValue::Fixed64(b) => out.extend_from_slice(b),
            PbValue::Bytes(b) => {
                write_varint(b.len() as u64, &mut out);
                out.extend_from_slice(b);
            }
        }
    }
    out
}

fn is_op(node: &[PbField], op_type: &str) -> bool {
    node.iter().any(|f| f.id == NODE_OP_TYPE && f.string() == Some(op_type))
}

fn attribute_named(field: &PbField, name: &str) -> bool {
    if field.id != NODE_ATTRIBUTE {
        return false;
    }
    field
        .bytes()
        .and_then(|b| pb_parse(b).ok())
        .is_some_and(|attr| attr.iter().any(|a| a.id == ATTRIBUTE_NAME && a.string() == Some(name)))
}

/// 遍历模型的全部节点（或全部 initializer）；回调返回新的字节以替换原条目，返回 None 表示不改。
fn map_graph_nodes<F>(model: &[u8], initializers: bool, mut map: F) -> Result<Vec<u8>, String>
where
    F: FnMut(&[PbField]) -> Result<Option<Vec<u8>>, String>,
{
    let mut top = pb_parse(model)?;
    for field in top.iter_mut() {
        if field.id != MODEL_GRAPH {
            continue;
        }
        let graph_bytes = field.bytes().ok_or("model graph is not length-delimited")?.to_vec();
        let mut graph = pb_parse(&graph_bytes)?;
        for entry in graph.iter_mut() {
            let is_target = if initializers {
                entry.id == GRAPH_INITIALIZER
            } else {
                entry.id == GRAPH_NODE
            };
            if !is_target {
                continue;
            }
            let entry_bytes = entry.bytes().ok_or("graph entry is not length-delimited")?.to_vec();
            let parsed = pb_parse(&entry_bytes)?;
            if let Some(replacement) = map(&parsed)? {
                entry.value = PbValue::Bytes(replacement);
            }
        }
        field.value = PbValue::Bytes(pb_encode(&graph));
    }
    Ok(pb_encode(&top))
}

/// 去掉全部 Reshape 节点的 `allowzero` 属性，返回 (新模型字节, 摘掉的属性个数)。
pub fn strip_reshape_allowzero(model: &[u8]) -> Result<(Vec<u8>, usize), String> {
    let mut stripped = 0usize;
    let out = map_graph_nodes(model, false, |node| {
        if !is_op(node, "Reshape") {
            return Ok(None);
        }
        let before = node.len();
        let kept: Vec<PbField> = node
            .iter()
            .filter(|f| !attribute_named(f, "allowzero"))
            .cloned()
            .collect();
        stripped += before - kept.len();
        Ok(Some(pb_encode(&kept)))
    })?;
    Ok((out, stripped))
}

/// 把外部权重文件（`*.onnx.data`）的相对位置改写成基于 `base_dir` 的绝对路径，
/// 这样从内存加载模型时 ONNX Runtime 也能找到权重。返回 (新模型字节, 改写的条目数)。
pub fn absolutize_external_data(model: &[u8], base_dir: &Path) -> Result<(Vec<u8>, usize), String> {
    let mut rewritten = 0usize;
    let out = map_graph_nodes(model, true, |tensor| {
        let mut changed = false;
        let mut entries: Vec<PbField> = Vec::with_capacity(tensor.len());
        for field in tensor {
            let mut field = field.clone();
            if field.id == TENSOR_EXTERNAL_DATA {
                let entry_bytes = field
                    .bytes()
                    .ok_or("external_data is not length-delimited")?
                    .to_vec();
                let mut entry = pb_parse(&entry_bytes)?;
                let location = entry
                    .iter()
                    .find(|e| e.id == ENTRY_KEY && e.string() == Some("location"))
                    .and_then(|_| entry.iter().find(|e| e.id == ENTRY_VALUE))
                    .and_then(|e| e.string().map(str::to_string));
                if let Some(location) = location {
                    let location_path = Path::new(&location);
                    if !location_path.is_absolute() {
                        let absolute = base_dir.join(location_path);
                        for e in entry.iter_mut() {
                            if e.id == ENTRY_VALUE {
                                e.value = PbValue::Bytes(absolute.to_string_lossy().as_bytes().to_vec());
                            }
                        }
                        changed = true;
                        rewritten += 1;
                    }
                }
                field.value = PbValue::Bytes(pb_encode(&entry));
            }
            entries.push(field);
        }
        Ok(if changed { Some(pb_encode(&entries)) } else { None })
    })?;
    Ok((out, rewritten))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes_field(id: u32, value: &[u8]) -> PbField {
        PbField {
            id,
            value: PbValue::Bytes(value.to_vec()),
        }
    }

    fn varint_field(id: u32, value: u64) -> PbField {
        PbField {
            id,
            value: PbValue::Varint(value),
        }
    }

    fn node(op: &str, attrs: &[&str]) -> Vec<u8> {
        let mut fields = vec![bytes_field(1, b"data"), bytes_field(3, b"node_name"), bytes_field(NODE_OP_TYPE, op.as_bytes())];
        for attr in attrs {
            fields.push(bytes_field(
                NODE_ATTRIBUTE,
                &pb_encode(&[bytes_field(ATTRIBUTE_NAME, attr.as_bytes()), varint_field(2, 1)]),
            ));
        }
        pb_encode(&fields)
    }

    fn model(nodes: &[Vec<u8>]) -> Vec<u8> {
        let mut graph = Vec::new();
        for n in nodes {
            graph.extend_from_slice(&pb_encode(&[bytes_field(GRAPH_NODE, n)]));
        }
        pb_encode(&[varint_field(1, 10), bytes_field(MODEL_GRAPH, &graph)])
    }

    #[test]
    fn protobuf_round_trip_keeps_every_field() {
        let fields = vec![
            varint_field(1, 300),
            PbField {
                id: 2,
                value: PbValue::Fixed32([1, 2, 3, 4]),
            },
            PbField {
                id: 3,
                value: PbValue::Fixed64([1, 2, 3, 4, 5, 6, 7, 8]),
            },
            bytes_field(4, b"hello"),
            varint_field(5, u64::MAX),
        ];
        let encoded = pb_encode(&fields);
        assert_eq!(pb_parse(&encoded).unwrap(), fields);
    }

    #[test]
    fn parse_rejects_truncated_input() {
        // 长度前缀声明 10 字节，实际只有 3 字节
        assert!(pb_parse(&[0x0a, 0x0a, 1, 2, 3]).is_err());
        assert!(pb_parse(&[0x08]).is_err());
        assert!(pb_parse(&[0x0b]).is_err()); // 不支持的 wire type 3
    }

    #[test]
    fn strips_allowzero_only_from_reshape_nodes() {
        let original = model(&[
            node("Reshape", &["allowzero"]),
            node("Mul", &["allowzero"]),
            node("Reshape", &["axis", "allowzero"]),
            node("Reshape", &[]),
        ]);
        let (patched, stripped) = strip_reshape_allowzero(&original).unwrap();
        assert_eq!(stripped, 2);
        let graph = pb_parse(&patched)
            .unwrap()
            .into_iter()
            .find(|f| f.id == MODEL_GRAPH)
            .unwrap()
            .bytes()
            .unwrap()
            .to_vec();
        let nodes: Vec<Vec<PbField>> = pb_parse(&graph)
            .unwrap()
            .into_iter()
            .map(|f| pb_parse(f.bytes().unwrap()).unwrap())
            .collect();
        let attr_names = |n: &[PbField]| -> Vec<String> {
            n.iter()
                .filter(|f| f.id == NODE_ATTRIBUTE)
                .map(|f| {
                    pb_parse(f.bytes().unwrap())
                        .unwrap()
                        .into_iter()
                        .find(|a| a.id == ATTRIBUTE_NAME)
                        .unwrap()
                        .string()
                        .unwrap()
                        .to_string()
                })
                .collect()
        };
        assert!(attr_names(&nodes[0]).is_empty());
        assert_eq!(attr_names(&nodes[1]), ["allowzero"]); // 非 Reshape 节点原样保留
        assert_eq!(attr_names(&nodes[2]), ["axis"]);
        assert!(attr_names(&nodes[3]).is_empty());
        // 其余字段一字不动
        assert_eq!(pb_parse(&patched).unwrap()[0], varint_field(1, 10));
        // 没有可摘的属性时输出与输入一致
        let (again, stripped_again) = strip_reshape_allowzero(&patched).unwrap();
        assert_eq!(stripped_again, 0);
        assert_eq!(again, patched);
    }

    #[test]
    fn absolutizes_external_data_locations() {
        let entry = |key: &str, value: &str| {
            pb_encode(&[bytes_field(ENTRY_KEY, key.as_bytes()), bytes_field(ENTRY_VALUE, value.as_bytes())])
        };
        let relative = pb_encode(&[
            bytes_field(8, b"w1"),
            bytes_field(TENSOR_EXTERNAL_DATA, &entry("location", "model.onnx.data")),
            bytes_field(TENSOR_EXTERNAL_DATA, &entry("offset", "0")),
        ]);
        let absolute = pb_encode(&[
            bytes_field(8, b"w2"),
            bytes_field(TENSOR_EXTERNAL_DATA, &entry("location", "C:\\models\\fixed.onnx.data")),
        ]);
        let mut graph = pb_encode(&[bytes_field(GRAPH_NODE, &node("Reshape", &["allowzero"]))]);
        graph.extend_from_slice(&pb_encode(&[bytes_field(GRAPH_INITIALIZER, &relative)]));
        graph.extend_from_slice(&pb_encode(&[bytes_field(GRAPH_INITIALIZER, &absolute)]));
        let original = pb_encode(&[bytes_field(MODEL_GRAPH, &graph)]);

        let base = Path::new(r"E:\models\pose2d");
        let (patched, rewritten) = absolutize_external_data(&original, base).unwrap();
        assert_eq!(rewritten, 1);
        let location_of = |tensor_index: usize| -> String {
            let graph = pb_parse(&patched).unwrap()[0].bytes().unwrap().to_vec();
            let tensor = pb_parse(&graph)
                .unwrap()
                .into_iter()
                .filter(|f| f.id == GRAPH_INITIALIZER)
                .nth(tensor_index)
                .unwrap()
                .bytes()
                .unwrap()
                .to_vec();
            pb_parse(&tensor)
                .unwrap()
                .into_iter()
                .filter(|e| e.id == TENSOR_EXTERNAL_DATA)
                .flat_map(|e| pb_parse(e.bytes().unwrap()).unwrap())
                .find(|e| e.id == ENTRY_VALUE)
                .unwrap()
                .string()
                .unwrap()
                .to_string()
        };
        let expected = base.join("model.onnx.data").to_string_lossy().to_string();
        assert_eq!(location_of(0), expected);
        assert_eq!(location_of(1), "C:\\models\\fixed.onnx.data"); // 已是绝对路径的不动
        // 节点不受影响
        let (stripped_model, stripped) = strip_reshape_allowzero(&patched).unwrap();
        assert_eq!(stripped, 1);
        assert_eq!(pb_parse(&stripped_model).unwrap().len(), 1);
    }
}
