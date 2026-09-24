"""
A pretend TTC-060 (bootloader + RAM flash kernel) on python-can's built-in
"virtual" bus, so CANController / flash_hex / finalize run completely unmodified
without any CAN hardware.

It only knows the commands the flash + finalize path uses:
    0D set pointer, 05 stream, 02 byte count, 0C erase, 0B commit,
    18 CRC seed, 10 CRC, 04 read, 11 select, 19 key, 14 serial
and has a few hooks to break things on purpose (corrupt a byte on commit,
bad 0B / 0C status, or just poke self.mem directly).
"""
import can

import trace_tools  # noqa: F401  (puts latest/ on sys.path)
from CAN_controller import CANController

SERIAL = [0x81, 0x16, 0x92, 0xAE]

# table-driven version of the VCU's CRC (reflected 0xEDB88320, seed as given, no final xor).
# deliberately NOT CANController.ttc_crc32, so the tests compare two separate implementations
_TABLE = []
for _i in range(256):
    _c = _i
    for _ in range(8):
        _c = (_c >> 1) ^ 0xEDB88320 if _c & 1 else _c >> 1
    _TABLE.append(_c)


def vcu_crc32(data, seed: int) -> int:
    crc = seed & 0xFFFFFFFF
    for b in data:
        crc = (crc >> 8) ^ _TABLE[(crc ^ b) & 0xFF]
    return crc


def _be(data) -> int:
    return int.from_bytes(bytes(data), "big")


class FakeVCU(can.Listener):
    def __init__(self, channel: str, *, corrupt_at=None, commit_status=0x01, erase_status=0x01):
        self.mem = {}            # sparse addr -> byte, unwritten flash reads as 0xFF
        self.ptr = 0
        self.wr = 0
        self.count = 0           # bytes streamed since the last 02
        self.seed = 0xFFFFFFFF
        self.requests = []       # every 0x001 frame received, as bytes
        self.corrupt_at = corrupt_at
        self.commit_status = commit_status
        self.erase_status = erase_status

        self.bus = can.Bus(interface="virtual", channel=channel)
        self.notifier = can.Notifier(self.bus, [self])

    def flash(self, addr: int, length: int) -> bytes:
        return bytes(self.mem.get(addr + i, 0xFF) for i in range(length))

    def _reply(self, data) -> None:
        self.bus.send(can.Message(arbitration_id=0x002, data=bytes(data), is_extended_id=False))

    def on_message_received(self, msg) -> None:
        if msg.arbitration_id != 0x001 or not msg.data:
            return
        d = list(msg.data)
        self.requests.append(bytes(d))
        op = d[0]

        if op == 0x0D:
            self.ptr = self.wr = _be(d[2:6])
            self._reply([0x0D, 0x01])

        elif op == 0x05:
            for b in d[2:]:
                self.mem[self.wr] = b
                self.wr += 1
            self.count += len(d) - 2

        elif op == 0x02:
            self._reply([0x02, 0x01, (self.count >> 8) & 0xFF, self.count & 0xFF, 0x00, 0x00])
            self.count = 0

        elif op == 0x0C:
            start, length = _be(d[2:6]), _be(d[6:8]) + 1
            if self.erase_status == 0x01:
                for i in range(length):
                    self.mem[start + i] = 0xFF
            self._reply([0x0C, 0x01, self.erase_status])

        elif op == 0x0B:
            src, length = _be(d[2:6]), _be(d[6:8]) + 1
            if self.commit_status == 0x01:
                for i in range(length):
                    self.mem[self.ptr + i] = self.mem.get(src + i, 0xFF)
                if self.corrupt_at is not None and self.ptr <= self.corrupt_at < self.ptr + length:
                    self.mem[self.corrupt_at] ^= 0x01
            self._reply([0x0B, 0x01, self.commit_status])

        elif op == 0x18:
            self.seed = CANController.dec32(_be(d[2:6]))
            self._reply([0x18, 0x01])

        elif op == 0x10:
            crc = vcu_crc32(self.flash(self.ptr, _be(d[2:6])), self.seed)
            self._reply([0x10, 0x01] + list(crc.to_bytes(4, "big")))

        elif op == 0x04:
            data = list(self.flash(_be(d[2:6]), d[6]))
            for i in range(0, len(data), 6):
                self._reply([0x04, 0x01] + data[i:i + 6])

        elif op in (0x11, 0x14):
            if d[1] == 0x01:     # node 1 answers, FF (broadcast) doesn't
                self._reply([op, 0x01] + SERIAL)

        elif op == 0x19:
            self._reply([0x19, 0x01, 0x01])

    def close(self) -> None:
        self.notifier.stop()
        self.bus.shutdown()
