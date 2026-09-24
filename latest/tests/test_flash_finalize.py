"""
End-to-end flash + finalize against FakeVCU on python-can's virtual bus.
CANController, return_header, flash_hex and finalize all run unmodified, only the VCU is fake.
"""
import itertools
import os
import unittest

from trace_tools import FIXTURES_DIR, FLASH_BASE, LATEST_DIR, build_header, le32
from fake_vcu import FakeVCU, vcu_crc32
from CAN_controller import CANController
from finalization import FlashVerificationError, finalize
from hex_transfer import flash_hex
from intelhex import IntelHex
from return_header import return_header

HEX_231 = os.path.join(LATEST_DIR, "231_80kw.hex")
HEX_MAIN = os.path.join(FIXTURES_DIR, "main_1.hex")

_channels = itertools.count()


def _channel() -> str:
    return f"sr-flashing-test-{next(_channels)}"


class FlashAndFinalize(unittest.TestCase):
    headers = {}

    @classmethod
    def setUpClass(cls):
        # the header runner.py builds: return_header() with CANController's key and the current time
        ctrl = CANController(interface="virtual", channel=_channel())
        try:
            for path in (HEX_231, HEX_MAIN):
                cls.headers[path] = return_header(ctrl, IntelHex(path))
        finally:
            ctrl.close()

    def flash(self, path, header=None, **fake_vcu_options):
        channel = _channel()
        vcu = FakeVCU(channel, **fake_vcu_options)
        self.addCleanup(vcu.close)
        ctrl = CANController(interface="virtual", channel=channel)
        self.addCleanup(ctrl.close)

        ih = IntelHex(path)
        header = header if header is not None else self.headers[path]
        flash_hex(ctrl, ih, header, do_flash_kernel=False, do_erase=True)
        return vcu, ctrl, ih, header

    def assert_flash_is(self, vcu, ih, header):
        ih.padding = 0xFF
        image = bytes(header) + bytes(ih.tobinarray(start=FLASH_BASE + 0x80, end=ih.maxaddr()))
        self.assertEqual(vcu.flash(FLASH_BASE, len(image)), image)

    # ---------------------------------------------------------------- happy path

    def test_231_flashes_and_verifies(self):
        vcu, ctrl, ih, header = self.flash(HEX_231)
        result = finalize(ctrl, header)

        self.assertEqual(result["status"], "success")
        self.assertEqual((result["app_crc"], result["header_crc"]), ("00B96FFD", "8074C783"))
        self.assertIn(bytes([0x10, 0x01, 0x00, 0x01, 0xDE, 0x00]), vcu.requests)  # length from +0x14
        self.assert_flash_is(vcu, ih, header)

    def test_main_1_flashes_and_verifies(self):
        # the old finalize could never pass this one (hardcoded to 231_80kw)
        vcu, ctrl, ih, header = self.flash(HEX_MAIN)
        result = finalize(ctrl, header)

        self.assertEqual((result["app_crc"], result["header_crc"]), ("F8281912", "27E01503"))
        self.assertIn(bytes([0x10, 0x01, 0x00, 0x01, 0xDE, 0x80]), vcu.requests)
        self.assertNotIn(bytes([0x10, 0x01, 0x00, 0x01, 0xDE, 0x00]), vcu.requests)
        self.assert_flash_is(vcu, ih, header)

    # ------------------------------------------------------- finalize must catch

    def test_corrupted_app_byte_fails_app_crc(self):
        vcu, ctrl, ih, header = self.flash(HEX_231, corrupt_at=0xC20005)
        with self.assertRaisesRegex(FlashVerificationError, "app CRC mismatch"):
            finalize(ctrl, header)

    def test_corrupted_header_byte_fails_readback(self):
        vcu, ctrl, ih, header = self.flash(HEX_231, corrupt_at=FLASH_BASE + 0x04)
        with self.assertRaisesRegex(FlashVerificationError, r"read-back mismatch at \+0x04"):
            finalize(ctrl, header)

    def test_stale_header_from_another_session_is_caught(self):
        # block 0 "didn't take": flash still holds a valid header for the same firmware from an
        # older session. Same +0x7C, so the header CRC alone would pass, the read-back doesn't.
        vcu, ctrl, ih, header = self.flash(HEX_231)
        stale = build_header(ih, 0x589B0E5E, 0x86B227EA)
        for i, b in enumerate(stale):
            vcu.mem[FLASH_BASE + i] = b

        self.assertEqual(vcu_crc32(bytes(stale[:0x7C]), 0xFFFFFFFF), le32(header, 0x7C))
        with self.assertRaisesRegex(FlashVerificationError, "read-back mismatch"):
            finalize(ctrl, header)

    def test_header_with_wrong_crc_fails_header_crc(self):
        # flash lands exactly as sent (read-back passes) but the header's own +0x7C is off,
        # which the bootloader would reject at boot. Only the VCU-side header CRC catches this.
        bad = list(self.headers[HEX_231])
        bad[0x70] ^= 0x01   # DEBUG_KEY, after +0x7C was computed
        vcu, ctrl, ih, header = self.flash(HEX_231, header=bad)
        with self.assertRaisesRegex(FlashVerificationError, "header CRC mismatch"):
            finalize(ctrl, header)

    # --------------------------------------------- hex_transfer status byte checks

    def test_bad_commit_status_errors_instead_of_timing_out(self):
        with self.assertRaisesRegex(RuntimeError, "0x0B commit to 0xC10000 failed: 0b 01 00"):
            self.flash(HEX_231, commit_status=0x00)

    def test_bad_erase_status_errors_instead_of_timing_out(self):
        with self.assertRaisesRegex(RuntimeError, "0x0C erase failed .*: 0c 01 00"):
            self.flash(HEX_231, erase_status=0x00)


if __name__ == "__main__":
    unittest.main()
