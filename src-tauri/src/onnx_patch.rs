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
const GRAPH_SPARSE_INITIALIZER: u32 = 15;
const NODE_OP_TYPE: u32 = 4;
const NODE_ATTRIBUTE: u32 = 5;
const ATTRIBUTE_NAME: u32 = 1;
const ATTRIBUTE_TENSOR: u32 = 5;
const ATTRIBUTE_GRAPH: u32 = 6;
const ATTRIBUTE_TENSORS: u32 = 10;
const ATTRIBUTE_GRAPHS: u32 = 11;
const ATTRIBUTE_SPARSE_TENSOR: u32 = 22;
const ATTRIBUTE_SPARSE_TENSORS: u32 = 23;
const SPARSE_VALUES: u32 = 1;
const SPARSE_INDICES: u32 = 2;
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
                let end = pos.checked_add(8).ok_or("fixed64 offset overflow")?;
                let bytes = buf.get(pos..end).ok_or("truncated fixed64")?;
                pos = end;
                PbValue::Fixed64(bytes.try_into().expect("8 bytes"))
            }
            2 => {
                let len = usize::try_from(read_varint(buf, &mut pos)?).map_err(|_| "length overflow")?;
                let end = pos.checked_add(len).ok_or("bytes length overflow")?;
                let bytes = buf.get(pos..end).ok_or("truncated bytes field")?;
                pos = end;
                PbValue::Bytes(bytes.to_vec())
            }
            5 => {
                let end = pos.checked_add(4).ok_or("fixed32 offset overflow")?;
                let bytes = buf.get(pos..end).ok_or("truncated fixed32")?;
                pos = end;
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

fn rewrite_tensor_external_data(
    tensor_bytes: &[u8],
    base_dir: &Path,
    rewritten: &mut usize,
) -> Result<Option<Vec<u8>>, String> {
    let mut tensor = pb_parse(tensor_bytes)?;
    let mut changed = false;
    for field in tensor.iter_mut() {
        if field.id != TENSOR_EXTERNAL_DATA {
            continue;
        }
        let entry_bytes = field
            .bytes()
            .ok_or("external_data is not length-delimited")?;
        let mut entry = pb_parse(entry_bytes)?;
        let has_location = entry
            .iter()
            .any(|e| e.id == ENTRY_KEY && e.string() == Some("location"));
        if !has_location {
            continue;
        }
        let location = entry
            .iter()
            .find(|e| e.id == ENTRY_VALUE)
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
                field.value = PbValue::Bytes(pb_encode(&entry));
                changed = true;
                *rewritten += 1;
            }
        }
    }
    Ok(if changed { Some(pb_encode(&tensor)) } else { None })
}

fn rewrite_sparse_tensor_external_data(
    sparse_bytes: &[u8],
    base_dir: &Path,
    rewritten: &mut usize,
) -> Result<Option<Vec<u8>>, String> {
    let mut sparse = pb_parse(sparse_bytes)?;
    let mut changed = false;
    for field in sparse.iter_mut() {
        if field.id != SPARSE_VALUES && field.id != SPARSE_INDICES {
            continue;
        }
        let bytes = field.bytes().ok_or("sparse tensor field is not length-delimited")?;
        if let Some(replacement) = rewrite_tensor_external_data(bytes, base_dir, rewritten)? {
            field.value = PbValue::Bytes(replacement);
            changed = true;
        }
    }
    Ok(if changed { Some(pb_encode(&sparse)) } else { None })
}

fn rewrite_attribute(
    attr_bytes: &[u8],
    strip_allowzero: bool,
    base_dir: Option<&Path>,
    stripped: &mut usize,
    rewritten: &mut usize,
) -> Result<Option<Vec<u8>>, String> {
    let mut attr = pb_parse(attr_bytes)?;
    let mut changed = false;
    for field in attr.iter_mut() {
        match field.id {
            ATTRIBUTE_TENSOR | ATTRIBUTE_TENSORS => {
                if let Some(dir) = base_dir {
                    let bytes = field.bytes().ok_or("attribute tensor is not length-delimited")?;
                    if let Some(replacement) = rewrite_tensor_external_data(bytes, dir, rewritten)? {
                        field.value = PbValue::Bytes(replacement);
                        changed = true;
                    }
                }
            }
            ATTRIBUTE_GRAPH | ATTRIBUTE_GRAPHS => {
                let bytes = field.bytes().ok_or("attribute subgraph is not length-delimited")?;
                if let Some(replacement) =
                    rewrite_graph(bytes, strip_allowzero, base_dir, stripped, rewritten)?
                {
                    field.value = PbValue::Bytes(replacement);
                    changed = true;
                }
            }
            ATTRIBUTE_SPARSE_TENSOR | ATTRIBUTE_SPARSE_TENSORS => {
                if let Some(dir) = base_dir {
                    let bytes = field.bytes().ok_or("attribute sparse tensor is not length-delimited")?;
                    if let Some(replacement) = rewrite_sparse_tensor_external_data(bytes, dir, rewritten)? {
                        field.value = PbValue::Bytes(replacement);
                        changed = true;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(if changed { Some(pb_encode(&attr)) } else { None })
}

fn rewrite_node(
    node_bytes: &[u8],
    strip_allowzero: bool,
    base_dir: Option<&Path>,
    stripped: &mut usize,
    rewritten: &mut usize,
) -> Result<Option<Vec<u8>>, String> {
    let node = pb_parse(node_bytes)?;
    let is_reshape = strip_allowzero && is_op(&node, "Reshape");
    let mut changed = false;
    let mut out = Vec::with_capacity(node.len());
    for mut field in node {
        if field.id == NODE_ATTRIBUTE {
            if is_reshape && attribute_named(&field, "allowzero") {
                *stripped += 1;
                changed = true;
                continue;
            }
            let bytes = field.bytes().ok_or("node attribute is not length-delimited")?;
            if let Some(replacement) =
                rewrite_attribute(bytes, strip_allowzero, base_dir, stripped, rewritten)?
            {
                field.value = PbValue::Bytes(replacement);
                changed = true;
            }
        }
        out.push(field);
    }
    Ok(if changed { Some(pb_encode(&out)) } else { None })
}

fn rewrite_graph(
    graph_bytes: &[u8],
    strip_allowzero: bool,
    base_dir: Option<&Path>,
    stripped: &mut usize,
    rewritten: &mut usize,
) -> Result<Option<Vec<u8>>, String> {
    let mut graph = pb_parse(graph_bytes)?;
    let mut changed = false;
    for entry in graph.iter_mut() {
        match entry.id {
            GRAPH_NODE => {
                let bytes = entry.bytes().ok_or("graph node is not length-delimited")?;
                if let Some(replacement) =
                    rewrite_node(bytes, strip_allowzero, base_dir, stripped, rewritten)?
                {
                    entry.value = PbValue::Bytes(replacement);
                    changed = true;
                }
            }
            GRAPH_INITIALIZER => {
                if let Some(dir) = base_dir {
                    let bytes = entry.bytes().ok_or("graph initializer is not length-delimited")?;
                    if let Some(replacement) = rewrite_tensor_external_data(bytes, dir, rewritten)? {
                        entry.value = PbValue::Bytes(replacement);
                        changed = true;
                    }
                }
            }
            GRAPH_SPARSE_INITIALIZER => {
                if let Some(dir) = base_dir {
                    let bytes = entry.bytes().ok_or("graph sparse initializer is not length-delimited")?;
                    if let Some(replacement) =
                        rewrite_sparse_tensor_external_data(bytes, dir, rewritten)?
                    {
                        entry.value = PbValue::Bytes(replacement);
                        changed = true;
                    }
                }
            }
            _ => {}
        }
    }
    Ok(if changed { Some(pb_encode(&graph)) } else { None })
}

/// 单遍改写模型：同时处理 Reshape `allowzero` 摘除与外部权重绝对化（含嵌套子图与 Constant 节点属性），
/// 未命中的节点/权重保持原字节不重复编码。
pub fn patch_for_directml(model: &[u8], base_dir: &Path) -> Result<(Vec<u8>, usize, usize), String> {
    let mut top = pb_parse(model)?;
    let mut stripped = 0usize;
    let mut rewritten = 0usize;
    let mut changed = false;
    for field in top.iter_mut() {
        if field.id != MODEL_GRAPH {
            continue;
        }
        let graph_bytes = field.bytes().ok_or("model graph is not length-delimited")?;
        if let Some(replacement) =
            rewrite_graph(graph_bytes, true, Some(base_dir), &mut stripped, &mut rewritten)?
        {
            field.value = PbValue::Bytes(replacement);
            changed = true;
        }
    }
    Ok((if changed { pb_encode(&top) } else { model.to_vec() }, stripped, rewritten))
}

/// 去掉全部 Reshape 节点的 `allowzero` 属性（含嵌套子图），返回 (新模型字节, 摘掉的属性个数)。
pub fn strip_reshape_allowzero(model: &[u8]) -> Result<(Vec<u8>, usize), String> {
    let mut top = pb_parse(model)?;
    let mut stripped = 0usize;
    let mut rewritten = 0usize;
    let mut changed = false;
    for field in top.iter_mut() {
        if field.id != MODEL_GRAPH {
            continue;
        }
        let graph_bytes = field.bytes().ok_or("model graph is not length-delimited")?;
        if let Some(replacement) =
            rewrite_graph(graph_bytes, true, None, &mut stripped, &mut rewritten)?
        {
            field.value = PbValue::Bytes(replacement);
            changed = true;
        }
    }
    Ok((if changed { pb_encode(&top) } else { model.to_vec() }, stripped))
}

/// 把外部权重文件（`*.onnx.data`）的相对位置改写成基于 `base_dir` 的绝对路径（含 Constant 节点与嵌套子图），
/// 这样从内存加载模型时 ONNX Runtime 也能找到权重。返回 (新模型字节, 改写的条目数)。
pub fn absolutize_external_data(model: &[u8], base_dir: &Path) -> Result<(Vec<u8>, usize), String> {
    let mut top = pb_parse(model)?;
    let mut stripped = 0usize;
    let mut rewritten = 0usize;
    let mut changed = false;
    for field in top.iter_mut() {
        if field.id != MODEL_GRAPH {
            continue;
        }
        let graph_bytes = field.bytes().ok_or("model graph is not length-delimited")?;
        if let Some(replacement) =
            rewrite_graph(graph_bytes, false, Some(base_dir), &mut stripped, &mut rewritten)?
        {
            field.value = PbValue::Bytes(replacement);
            changed = true;
        }
    }
    Ok((if changed { pb_encode(&top) } else { model.to_vec() }, rewritten))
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
        // 极大长度 varint 不应溢出 panic
        let mut huge = vec![0x0a];
        write_varint(u64::MAX, &mut huge);
        assert!(pb_parse(&huge).is_err());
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

    #[test]
    fn patches_constant_external_tensors_and_nested_subgraphs_in_one_pass() {
        let entry = |key: &str, value: &str| {
            pb_encode(&[bytes_field(ENTRY_KEY, key.as_bytes()), bytes_field(ENTRY_VALUE, value.as_bytes())])
        };
        let ext_tensor = pb_encode(&[
            bytes_field(8, b"c1"),
            bytes_field(TENSOR_EXTERNAL_DATA, &entry("location", "weights.onnx.data")),
        ]);
        let const_node = pb_encode(&[
            bytes_field(NODE_OP_TYPE, b"Constant"),
            bytes_field(
                NODE_ATTRIBUTE,
                &pb_encode(&[bytes_field(ATTRIBUTE_NAME, b"value"), bytes_field(ATTRIBUTE_TENSOR, &ext_tensor)]),
            ),
        ]);
        let subgraph = pb_encode(&[
            bytes_field(GRAPH_NODE, &node("Reshape", &["allowzero"])),
            bytes_field(GRAPH_INITIALIZER, &ext_tensor),
        ]);
        let if_node = pb_encode(&[
            bytes_field(NODE_OP_TYPE, b"If"),
            bytes_field(
                NODE_ATTRIBUTE,
                &pb_encode(&[bytes_field(ATTRIBUTE_NAME, b"then_branch"), bytes_field(ATTRIBUTE_GRAPH, &subgraph)]),
            ),
        ]);
        // 字符串属性 (AttributeProto.s = 4) 不能被误当成 TensorProto 解析
        let string_attr_node = pb_encode(&[
            bytes_field(NODE_OP_TYPE, b"Pad"),
            bytes_field(
                NODE_ATTRIBUTE,
                &pb_encode(&[bytes_field(ATTRIBUTE_NAME, b"mode"), bytes_field(4, b"constant")]),
            ),
        ]);
        let top_graph = pb_encode(&[
            bytes_field(GRAPH_NODE, &const_node),
            bytes_field(GRAPH_NODE, &if_node),
            bytes_field(GRAPH_NODE, &string_attr_node),
        ]);
        let original = pb_encode(&[bytes_field(MODEL_GRAPH, &top_graph)]);

        let base = Path::new(r"E:\models\pose2d");
        let (patched, stripped, rewritten) = patch_for_directml(&original, base).unwrap();
        assert_eq!(stripped, 1);
        assert_eq!(rewritten, 2);
        // 再跑一遍应当零改动
        let (again, stripped2, rewritten2) = patch_for_directml(&patched, base).unwrap();
        assert_eq!(stripped2, 0);
        assert_eq!(rewritten2, 0);
        assert_eq!(again, patched);
    }
}
