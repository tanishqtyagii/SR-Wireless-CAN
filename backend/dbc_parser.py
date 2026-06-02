from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass, field
from hashlib import sha1
from typing import Any


_VERSION_RE = re.compile(r'^VERSION\s+"(.*)"\s*$')
_BU_RE = re.compile(r'^BU_:\s*(.*)$')
_BO_RE = re.compile(r'^BO_\s+(\d+)\s+(\S+)\s*:\s*(\d+)\s+(\S+)\s*$')
_SG_RE = re.compile(
    r'^SG_\s+(?P<name>\w+)(?:\s+(?P<mux>(?:M|m\d+)))?\s*:\s*'
    r'(?P<start>\d+)\|(?P<length>\d+)@(?P<byte_order>[01])(?P<sign>[+-])\s+'
    r'\((?P<scale>[^,]+),(?P<offset>[^)]+)\)\s+'
    r'\[(?P<minimum>[^|]+)\|(?P<maximum>[^\]]+)\]\s+'
    r'"(?P<unit>[^"]*)"\s*(?P<receivers>.*)$'
)
_VAL_PAIR_RE = re.compile(r'(-?\d+)\s+"([^"]*)"')
_VAL_RE = re.compile(r'^VAL_\s+(\d+)\s+(\w+)\s+(.*?)\s*;\s*$')
_CM_MSG_RE = re.compile(r'^CM_\s+BO_\s+(\d+)\s+"(.*)"\s*;\s*$')
_CM_SIG_RE = re.compile(r'^CM_\s+SG_\s+(\d+)\s+(\w+)\s+"(.*)"\s*;\s*$')
_CM_FILE_RE = re.compile(r'^CM_\s+"(.*)"\s*;\s*$')


@dataclass(slots=True)
class DbcSignal:
    name: str
    start_bit: int
    length: int
    byte_order: str  # 'little_endian' | 'big_endian'
    is_signed: bool
    scale: float
    offset: float
    minimum: float | None
    maximum: float | None
    unit: str
    receivers: list[str] = field(default_factory=list)
    choices: dict[int, str] = field(default_factory=dict)
    comment: str | None = None
    multiplexer: str | None = None

    def canonical_payload(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "startBit": self.start_bit,
            "length": self.length,
            "byteOrder": self.byte_order,
            "isSigned": self.is_signed,
            "scale": self.scale,
            "offset": self.offset,
            "minimum": self.minimum,
            "maximum": self.maximum,
            "unit": self.unit,
            "receivers": sorted(self.receivers),
            "choices": {str(k): v for k, v in sorted(self.choices.items())},
            "multiplexer": self.multiplexer,
        }

    def signature(self) -> str:
        blob = json.dumps(self.canonical_payload(), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        return sha1(blob.encode("utf-8")).hexdigest()[:16]

    def to_dict(self) -> dict[str, Any]:
        return {
            **self.canonical_payload(),
            "comment": self.comment,
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "DbcSignal":
        return cls(
            name=str(payload.get("name") or ""),
            start_bit=int(payload.get("startBit") or 0),
            length=int(payload.get("length") or 0),
            byte_order=str(payload.get("byteOrder") or "little_endian"),
            is_signed=bool(payload.get("isSigned")),
            scale=float(payload.get("scale") or 0.0),
            offset=float(payload.get("offset") or 0.0),
            minimum=_num_or_none(payload.get("minimum")),
            maximum=_num_or_none(payload.get("maximum")),
            unit=str(payload.get("unit") or ""),
            receivers=[str(v) for v in (payload.get("receivers") or []) if str(v).strip()],
            choices={int(k): str(v) for k, v in (payload.get("choices") or {}).items()},
            comment=str(payload.get("comment")) if payload.get("comment") is not None else None,
            multiplexer=str(payload.get("multiplexer")) if payload.get("multiplexer") is not None else None,
        )

    @property
    def is_boolean_like(self) -> bool:
        unit = self.unit.strip().lower()
        if unit in {"bool", "boolean"}:
            return True
        if self.length == 1 and (self.minimum, self.maximum) in {(0.0, 1.0), (None, None), (0.0, 0.0)}:
            return True
        if set(self.choices.keys()) <= {0, 1} and self.choices:
            return True
        return False

    @property
    def kind(self) -> str:
        if self.choices:
            return "enum"
        if self.is_boolean_like:
            return "toggle"
        return "number"

    def choice_items(self) -> list[dict[str, Any]]:
        if self.choices:
            return [{"raw": raw, "label": label} for raw, label in sorted(self.choices.items())]
        if self.is_boolean_like:
            return [{"raw": 0, "label": "Off"}, {"raw": 1, "label": "On"}]
        return []


@dataclass(slots=True)
class DbcMessage:
    frame_id: int
    name: str
    length: int
    transmitter: str
    signals: list[DbcSignal] = field(default_factory=list)
    comment: str | None = None
    is_extended_frame: bool = False

    def signals_by_name(self) -> dict[str, DbcSignal]:
        return {signal.name: signal for signal in self.signals}

    def data_signature_payload(self) -> dict[str, Any]:
        return {
            "frameId": self.frame_id,
            "length": self.length,
            "signals": sorted((signal.canonical_payload() for signal in self.signals), key=lambda item: (item["startBit"], item["name"])),
        }

    def data_signature(self) -> str:
        blob = json.dumps(self.data_signature_payload(), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        return sha1(blob.encode("utf-8")).hexdigest()[:16]

    def canonical_payload(self) -> dict[str, Any]:
        return {
            "frameId": self.frame_id,
            "name": self.name,
            "length": self.length,
            "transmitter": self.transmitter,
            "isExtendedFrame": self.is_extended_frame,
            "signals": [signal.to_dict() for signal in sorted(self.signals, key=lambda item: (item.start_bit, item.name))],
        }

    def to_dict(self) -> dict[str, Any]:
        payload = self.canonical_payload()
        payload["comment"] = self.comment
        return payload

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "DbcMessage":
        return cls(
            frame_id=int(payload.get("frameId") or 0),
            name=str(payload.get("name") or ""),
            length=int(payload.get("length") or 0),
            transmitter=str(payload.get("transmitter") or "Vector__XXX"),
            signals=[DbcSignal.from_dict(item) for item in (payload.get("signals") or [])],
            comment=str(payload.get("comment")) if payload.get("comment") is not None else None,
            is_extended_frame=bool(payload.get("isExtendedFrame")),
        )

    def catalog_entries(self) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        for signal in sorted(self.signals, key=lambda item: (item.name.lower(), item.start_bit)):
            items.append(
                {
                    "signalKey": f"{self.frame_id}:{signal.name}",
                    "frameId": self.frame_id,
                    "messageName": self.name,
                    "signalName": signal.name,
                    "displayName": f"{self.name}.{signal.name}",
                    "kind": signal.kind,
                    "unit": signal.unit,
                    "minimum": signal.minimum,
                    "maximum": signal.maximum,
                    "byteOrder": signal.byte_order,
                    "isSigned": signal.is_signed,
                    "length": signal.length,
                    "startBit": signal.start_bit,
                    "choices": signal.choice_items(),
                    "comment": signal.comment,
                }
            )
        return items


@dataclass(slots=True)
class DbcDefinition:
    source_name: str | None = None
    version: str | None = None
    nodes: list[str] = field(default_factory=list)
    messages: list[DbcMessage] = field(default_factory=list)
    comment: str | None = None

    def messages_by_frame_id(self) -> dict[int, DbcMessage]:
        return {message.frame_id: message for message in self.messages}

    def to_dict(self) -> dict[str, Any]:
        return {
            "sourceName": self.source_name,
            "version": self.version,
            "nodes": self.nodes,
            "messages": [message.to_dict() for message in sorted(self.messages, key=lambda item: item.frame_id)],
            "comment": self.comment,
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> "DbcDefinition":
        return cls(
            source_name=str(payload.get("sourceName")) if payload.get("sourceName") is not None else None,
            version=str(payload.get("version")) if payload.get("version") is not None else None,
            nodes=[str(v) for v in (payload.get("nodes") or []) if str(v).strip()],
            messages=[DbcMessage.from_dict(item) for item in (payload.get("messages") or [])],
            comment=str(payload.get("comment")) if payload.get("comment") is not None else None,
        )

    def build_catalog(self) -> list[dict[str, Any]]:
        catalog: list[dict[str, Any]] = []
        for message in sorted(self.messages, key=lambda item: item.frame_id):
            catalog.extend(message.catalog_entries())
        return catalog


class DbcParseError(ValueError):
    pass


def _num_or_none(value: Any) -> float | None:
    if value is None or value == "" or str(value).lower() == "nan":
        return None
    try:
        return float(value)
    except Exception:
        return None


def _parse_float(value: str) -> float:
    try:
        return float(value.strip())
    except Exception as exc:
        raise DbcParseError(f"Invalid numeric token: {value!r}") from exc


def _unescape_dbc_string(value: str) -> str:
    return value.replace(r'\"', '"').replace(r"\\", "\\")


def parse_dbc(text: str, *, source_name: str | None = None) -> DbcDefinition:
    definition = DbcDefinition(source_name=source_name)
    current_message: DbcMessage | None = None
    message_comments: dict[int, str] = {}
    signal_comments: dict[tuple[int, str], str] = {}
    signal_choices: dict[tuple[int, str], dict[int, str]] = {}

    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            current_message = None
            continue
        if line.startswith("//") or line.startswith(";"):
            continue

        match = _VERSION_RE.match(line)
        if match:
            definition.version = _unescape_dbc_string(match.group(1))
            continue

        match = _BU_RE.match(line)
        if match:
            nodes = [token for token in match.group(1).split() if token]
            definition.nodes = nodes
            continue

        match = _BO_RE.match(line)
        if match:
            raw_frame_id = int(match.group(1))
            is_extended = bool(raw_frame_id & 0x80000000)
            frame_id = raw_frame_id & 0x1FFFFFFF if is_extended else raw_frame_id
            current_message = DbcMessage(
                frame_id=frame_id,
                name=match.group(2),
                length=int(match.group(3)),
                transmitter=match.group(4),
                is_extended_frame=is_extended,
            )
            definition.messages.append(current_message)
            continue

        if current_message is not None:
            match = _SG_RE.match(line)
            if match:
                receivers_raw = match.group("receivers").strip()
                receivers = [token.strip() for token in receivers_raw.split(",") if token.strip()] if receivers_raw else []
                signal = DbcSignal(
                    name=match.group("name"),
                    start_bit=int(match.group("start")),
                    length=int(match.group("length")),
                    byte_order="little_endian" if match.group("byte_order") == "1" else "big_endian",
                    is_signed=match.group("sign") == "-",
                    scale=_parse_float(match.group("scale")),
                    offset=_parse_float(match.group("offset")),
                    minimum=_num_or_none(match.group("minimum")),
                    maximum=_num_or_none(match.group("maximum")),
                    unit=_unescape_dbc_string(match.group("unit")),
                    receivers=receivers,
                    multiplexer=match.group("mux"),
                )
                current_message.signals.append(signal)
                continue

        match = _VAL_RE.match(line)
        if match:
            frame_id = int(match.group(1))
            signal_name = match.group(2)
            choices = {int(raw): _unescape_dbc_string(label) for raw, label in _VAL_PAIR_RE.findall(match.group(3))}
            if choices:
                signal_choices[(frame_id, signal_name)] = choices
            continue

        match = _CM_MSG_RE.match(line)
        if match:
            message_comments[int(match.group(1))] = _unescape_dbc_string(match.group(2))
            continue

        match = _CM_SIG_RE.match(line)
        if match:
            signal_comments[(int(match.group(1)), match.group(2))] = _unescape_dbc_string(match.group(3))
            continue

        match = _CM_FILE_RE.match(line)
        if match:
            definition.comment = _unescape_dbc_string(match.group(1))
            continue

    messages_by_id = definition.messages_by_frame_id()
    for frame_id, comment in message_comments.items():
        message = messages_by_id.get(frame_id)
        if message is not None:
            message.comment = comment
    for message in definition.messages:
        for signal in message.signals:
            signal.comment = signal_comments.get((message.frame_id, signal.name))
            signal.choices = signal_choices.get((message.frame_id, signal.name), {})

    if not definition.messages:
        raise DbcParseError("No CAN messages were found in the DBC file.")
    return definition


def _normalize_number(value: float) -> int | float:
    if math.isfinite(value) and abs(value - round(value)) < 1e-9:
        return int(round(value))
    return round(value, 6)


def _extract_big_endian(data: bytes, start_bit: int, length: int) -> int:
    raw = 0
    bit = start_bit
    for _ in range(length):
        byte_index = bit // 8
        bit_index = bit % 8
        bit_value = 0
        if 0 <= byte_index < len(data):
            bit_value = (data[byte_index] >> bit_index) & 1
        raw = (raw << 1) | bit_value
        if bit % 8 == 0:
            bit += 15
        else:
            bit -= 1
    return raw


def decode_signal(signal: DbcSignal, data: bytes) -> dict[str, Any]:
    if signal.length <= 0:
        raise ValueError(f"Invalid signal length for {signal.name!r}")
    if signal.byte_order == "little_endian":
        integer = int.from_bytes(data.ljust(8, b"\x00"), byteorder="little", signed=False)
        raw = (integer >> signal.start_bit) & ((1 << signal.length) - 1)
    else:
        raw = _extract_big_endian(data, signal.start_bit, signal.length)

    signed_raw = raw
    if signal.is_signed and signal.length > 0:
        sign_bit = 1 << (signal.length - 1)
        if raw & sign_bit:
            signed_raw = raw - (1 << signal.length)

    physical = (signed_raw * signal.scale) + signal.offset
    display: Any
    if signal.choices and int(signed_raw) in signal.choices:
        display = signal.choices[int(signed_raw)]
    elif signal.is_boolean_like:
        display = "On" if int(signed_raw) else "Off"
    else:
        display = _normalize_number(physical)

    return {
        "raw": int(signed_raw),
        "value": _normalize_number(physical),
        "display": display,
        "unit": signal.unit,
        "kind": signal.kind,
    }


def decode_message(message: DbcMessage, data: bytes) -> dict[str, dict[str, Any]]:
    decoded: dict[str, dict[str, Any]] = {}
    for signal in message.signals:
        decoded[signal.name] = decode_signal(signal, data)
    return decoded


def messages_overlap_bits(left: DbcSignal, right: DbcSignal) -> bool:
    return bool(set(signal_bit_positions(left)) & set(signal_bit_positions(right)))


def signal_bit_positions(signal: DbcSignal) -> list[int]:
    if signal.byte_order == "little_endian":
        return list(range(signal.start_bit, signal.start_bit + signal.length))
    positions: list[int] = []
    bit = signal.start_bit
    for _ in range(signal.length):
        positions.append(bit)
        if bit % 8 == 0:
            bit += 15
        else:
            bit -= 1
    return positions


def generate_dbc(definition: DbcDefinition, *, version_label: str = "MASTER") -> str:
    lines: list[str] = []
    version = definition.version or version_label
    lines.append(f'VERSION "{_escape_dbc_string(version)}"')
    lines.append("")
    lines.append("NS_ :")
    lines.extend(
        [
            "\tNS_DESC_",
            "\tCM_",
            "\tBA_DEF_",
            "\tBA_",
            "\tVAL_",
            "\tCAT_DEF_",
            "\tCAT_",
            "\tFILTER",
            "\tBA_DEF_DEF_",
            "\tEV_DATA_",
            "\tENVVAR_DATA_",
            "\tSGTYPE_",
            "\tSGTYPE_VAL_",
            "\tBA_DEF_SGTYPE_",
            "\tBA_SGTYPE_",
            "\tSIG_TYPE_REF_",
            "\tVAL_TABLE_",
            "\tSIG_GROUP_",
            "\tSIG_VALTYPE_",
            "\tSIGTYPE_VALTYPE_",
        ]
    )
    lines.append("")
    lines.append("BS_:")
    lines.append("")
    nodes = " ".join(sorted({node for node in definition.nodes if node}))
    lines.append(f"BU_: {nodes}" if nodes else "BU_:")
    lines.append("")

    for message in sorted(definition.messages, key=lambda item: item.frame_id):
        raw_frame_id = message.frame_id | (0x80000000 if message.is_extended_frame else 0)
        lines.append(f"BO_ {raw_frame_id} {message.name}: {message.length} {message.transmitter}")
        for signal in sorted(message.signals, key=lambda item: (item.start_bit, item.name)):
            byte_order = "1" if signal.byte_order == "little_endian" else "0"
            signed_token = "-" if signal.is_signed else "+"
            receivers = ",".join(signal.receivers)
            mux = f" {signal.multiplexer}" if signal.multiplexer else ""
            minimum = _fmt_num(signal.minimum) if signal.minimum is not None else "0"
            maximum = _fmt_num(signal.maximum) if signal.maximum is not None else "0"
            lines.append(
                f" SG_ {signal.name}{mux} : {signal.start_bit}|{signal.length}@{byte_order}{signed_token} "
                f"({_fmt_num(signal.scale)},{_fmt_num(signal.offset)}) [{minimum}|{maximum}] "
                f'"{_escape_dbc_string(signal.unit)}" {receivers}'.rstrip()
            )
        lines.append("")

    for message in sorted(definition.messages, key=lambda item: item.frame_id):
        if message.comment:
            lines.append(f'CM_ BO_ {message.frame_id} "{_escape_dbc_string(message.comment)}";')
        for signal in sorted(message.signals, key=lambda item: (item.start_bit, item.name)):
            if signal.comment:
                lines.append(
                    f'CM_ SG_ {message.frame_id} {signal.name} "{_escape_dbc_string(signal.comment)}";'
                )
    if any(message.comment or any(signal.comment for signal in message.signals) for message in definition.messages):
        lines.append("")

    for message in sorted(definition.messages, key=lambda item: item.frame_id):
        for signal in sorted(message.signals, key=lambda item: item.name):
            if signal.choices:
                choice_blob = " ".join(
                    f'{raw} "{_escape_dbc_string(label)}"' for raw, label in sorted(signal.choices.items())
                )
                lines.append(f"VAL_ {message.frame_id} {signal.name} {choice_blob} ;")
    return "\n".join(lines).rstrip() + "\n"


def _fmt_num(value: float | None) -> str:
    if value is None:
        return "0"
    if abs(value - round(value)) < 1e-12:
        return str(int(round(value)))
    return format(value, ".12g")


def _escape_dbc_string(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', r'\"')
