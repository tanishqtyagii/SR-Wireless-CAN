"""
PCAN-View .trc parser + a small stateful emulator of the TTC flash protocol.

The emulator rebuilds the VCU's memory from the recorded traffic
(0D pointer, 05 stream, 0B commit, 0C erase, 04 read-backs) and keeps every
18/0D/10 CRC request together with the reply the real VCU sent, so the tests
can check our CRC model against what the VCU actually computed.
"""
import os
import re
import sys
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

LATEST_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures")
if LATEST_DIR not in sys.path:
    sys.path.insert(0, LATEST_DIR)

from CAN_controller import CANController  # noqa: E402

FLASH_BASE = 0xC10000
HEADER_SIZE = 0x80

#     1)     20028.6  Rx         0001  7  11 FF 00 00 00 00 01
_LINE = re.compile(r"\s*(\d+)\)\s+([\d.]+)\s+(\S+)\s+([0-9A-Fa-f]+)\s+(\d+)\s*(.*)")


def parse_trc(path: str) -> List[Tuple[int, float, int, List[int]]]:
    """(message number, time ms, CAN id, data) for every Rx/Tx frame, comments/warnings skipped"""
    frames = []
    with open(path, errors="replace") as f:
        for line in f:
            if line.startswith(";"):
                continue
            m = _LINE.match(line)
            if not m:
                continue
            n, t, typ, canid, dlc, rest = m.groups()
            if typ not in ("Rx", "Tx"):
                continue
            data = [int(x, 16) for x in rest.split()[: int(dlc)]]
            frames.append((int(n), float(t), int(canid, 16), data))
    return frames


def _be(data) -> int:
    return int.from_bytes(bytes(data), "big")


@dataclass
class CrcCall:
    msg: int          # trace message number of the 10 request
    addr: int         # pointer set by the last 0D
    length: int
    seed_enc: int     # argument of the last 18 (encoded)
    reply: int        # CRC the VCU answered with
    data: Optional[bytes] = None  # the bytes it ran over, as known *at that point* in the trace (None = unknown)


@dataclass
class MemRead:
    addr: int
    data: bytes
    compared: int = 0     # bytes we already knew (from what was streamed/committed) before the read
    mismatches: int = 0   # ...and how many of those the VCU read back differently


@dataclass
class TraceSession:
    mem: Dict[int, int] = field(default_factory=dict)          # addr -> byte, only what the trace reveals
    crc_calls: List[CrcCall] = field(default_factory=list)
    reads: List[MemRead] = field(default_factory=list)          # completed 04 reads, in order

    def region(self, addr: int, length: int):
        """bytes at addr..addr+length, or None if the trace never revealed all of them"""
        out = bytearray()
        for a in range(addr, addr + length):
            b = self.mem.get(a)
            if b is None:
                return None
            out.append(b)
        return bytes(out)


def emulate(frames) -> TraceSession:
    s = TraceSession()
    ptr = wr = 0
    seed_enc = None
    pending = None      # (msg, addr, length, seed_enc) waiting for the 10 reply
    read = None         # [length, MemRead] waiting for 04 reply frames

    for n, t, canid, d in frames:
        if not d:
            continue
        if canid == 0x001:
            op = d[0]
            if op == 0x0D:
                ptr = wr = _be(d[2:6])
            elif op == 0x05:
                for b in d[2:]:
                    s.mem[wr] = b
                    wr += 1
            elif op == 0x0B:
                src, length = _be(d[2:6]), _be(d[6:8]) + 1
                for i in range(length):
                    b = s.mem.get(src + i)
                    if b is None:
                        s.mem.pop(ptr + i, None)
                    else:
                        s.mem[ptr + i] = b
            elif op == 0x0C:
                start, length = _be(d[2:6]), _be(d[6:8]) + 1
                for i in range(length):
                    s.mem[start + i] = 0xFF
            elif op == 0x18:
                seed_enc = _be(d[2:6])
            elif op == 0x10:
                pending = (n, ptr, _be(d[2:6]), seed_enc)
            elif op == 0x04:
                read = [d[6], MemRead(_be(d[2:6]), b"")]
        elif canid == 0x002:
            if d[0] == 0x10 and pending is not None:
                msg, addr, length, enc = pending
                # snapshot now: pre-flash CRCs ran over the *old* image, not what ends up in mem
                s.crc_calls.append(CrcCall(msg, addr, length, enc, _be(d[2:6]), s.region(addr, length)))
                pending = None
            elif d[0] == 0x04 and read is not None:
                length, r = read
                for b in d[2:]:
                    if len(r.data) < length:
                        a = r.addr + len(r.data)
                        if a in s.mem:
                            r.compared += 1
                            r.mismatches += s.mem[a] != b
                        s.mem[a] = b
                        r.data += bytes([b])
                if len(r.data) == length:
                    s.reads.append(r)
                    read = None
    return s


def load_trace(path: str) -> TraceSession:
    return emulate(parse_trc(path))


def le32(data, offset: int) -> int:
    return int.from_bytes(bytes(data[offset:offset + 4]), "little")


def build_header(ih, key: int, flash_date: int) -> List[int]:
    """
    The header return_header() builds for a given session key (the 0x19/0x18 value,
    e.g. 0xF5695A48) and FLASH_DATE, without needing a CAN bus.
    """
    from return_header import return_header

    class _Ctrl(CANController):
        def __init__(self):
            self.key_0x19_1 = [0x19, 0x01] + list(key.to_bytes(4, "big"))

        @staticmethod
        def pack_time():
            return flash_date

    return return_header(_Ctrl(), ih)
