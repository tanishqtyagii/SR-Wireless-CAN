"""
Golden tests: our CRC / key / header code against what the real VCU did in the
recorded official-tool traces.

    latest/full_endtoend_2_Friday.trc              231_80kw.hex,  key F5695A48
    latest/tests/fixtures/mainfulltrace2_Fri.trc   main (1).hex,  key B2256AFC
"""
import os
import unittest

from trace_tools import FIXTURES_DIR, FLASH_BASE, HEADER_SIZE, LATEST_DIR, build_header, le32, load_trace
from fake_vcu import vcu_crc32
from CAN_controller import CANController
from intelhex import IntelHex

CASES = {
    "231_80kw": (os.path.join(LATEST_DIR, "full_endtoend_2_Friday.trc"), os.path.join(LATEST_DIR, "231_80kw.hex")),
    "main_1": (os.path.join(FIXTURES_DIR, "mainfulltrace2_Fri.trc"), os.path.join(FIXTURES_DIR, "main_1.hex")),
}

ttc_crc32 = CANController.ttc_crc32
enc32 = CANController.enc32
dec32 = CANController.dec32


def image_of(hex_path: str) -> bytes:
    ih = IntelHex(hex_path)
    ih.padding = 0xFF
    return bytes(ih.tobinarray(start=FLASH_BASE, end=ih.maxaddr()))


class TraceCrcModel(unittest.TestCase):
    sessions = {}

    @classmethod
    def setUpClass(cls):
        for name, (trc, _hex) in CASES.items():
            cls.sessions[name] = load_trace(trc)

    def test_every_vcu_crc_reply_matches_our_crc(self):
        # every 18/0D/10 the VCU answered, where the trace shows us the bytes it ran over at that moment
        for name, s in self.sessions.items():
            checked = {}
            for call in s.crc_calls:
                data = call.data
                if data is None:
                    continue  # pre-flash app CRCs over the old image, which the trace never showed
                key = (call.addr, call.length, call.seed_enc, data)
                if key in checked:
                    self.assertEqual(checked[key], call.reply)
                    continue
                with self.subTest(trace=name, msg=call.msg, addr=hex(call.addr), length=hex(call.length)):
                    seed = dec32(call.seed_enc)
                    self.assertEqual(ttc_crc32(data, seed), call.reply)
                    self.assertEqual(vcu_crc32(data, seed), call.reply)
                checked[key] = call.reply
            # pre-flash header CRC + post-flash app CRC + post-flash header CRC
            self.assertGreaterEqual(len(checked), 3, name)

    def test_finalize_values_seen_in_traces(self):
        # post-flash replies the old hardcoded finalize waited on / ignored
        s = self.sessions["231_80kw"]
        self.assertIn((FLASH_BASE + 0x80, 0x1DE00, 0xF5695A48, 0x00B96FFD),
                      [(c.addr, c.length, c.seed_enc, c.reply) for c in s.crc_calls])
        self.assertIn((FLASH_BASE, 0x7C, 0xB6E0C2EC, 0x8074C783),
                      [(c.addr, c.length, c.seed_enc, c.reply) for c in s.crc_calls])
        s = self.sessions["main_1"]
        self.assertIn((FLASH_BASE + 0x80, 0x1DE80, 0xB2256AFC, 0x32C38054),
                      [(c.addr, c.length, c.seed_enc, c.reply) for c in s.crc_calls])
        self.assertIn((FLASH_BASE, 0x7C, 0xB6E0C2EC, 0x27E01503),
                      [(c.addr, c.length, c.seed_enc, c.reply) for c in s.crc_calls])

    def test_return_header_rebuilds_the_flashed_header(self):
        # with the session's key + FLASH_DATE, return_header() makes the exact header the TTC tool flashed
        for name, (_trc, hex_path) in CASES.items():
            s = self.sessions[name]
            flashed = s.region(FLASH_BASE, HEADER_SIZE)
            key = le32(flashed, 0x24)
            flash_date = le32(flashed, 0x04)
            with self.subTest(trace=name, key=hex(key)):
                self.assertEqual(bytes(build_header(IntelHex(hex_path), key, flash_date)), flashed)

    def test_post_flash_readback_is_what_was_streamed(self):
        for name, s in self.sessions.items():
            header_reads = [r for r in s.reads if r.addr == FLASH_BASE]
            with self.subTest(trace=name):
                # read once before flashing (old header, nothing to compare yet) and once after
                self.assertEqual(len(header_reads), 2)
                self.assertEqual(header_reads[0].compared, 0)
                self.assertEqual(header_reads[-1].compared, HEADER_SIZE)
                self.assertEqual(header_reads[-1].mismatches, 0)


class HexHeaderFields(unittest.TestCase):
    def test_enc32_dec32(self):
        self.assertEqual(enc32(0xFFFFFFFF), 0xB6E0C2EC)
        for raw, encoded in [(0xFFFFFFFF, 0xB6E0C2EC), (0x21E0C023, 0xF5695A48), (0x2A4E510F, 0xB2256AFC)]:
            self.assertEqual(enc32(raw), encoded)
            self.assertEqual(dec32(encoded), raw)

    def test_hex_file_header_fields(self):
        # +0x18 / +0x60 / +0x7C already in the .hex match our math over the body / header
        for name, (_trc, hex_path) in CASES.items():
            img = image_of(hex_path)
            body = img[0x80:0x80 + le32(img, 0x14)]
            with self.subTest(hex=name):
                self.assertEqual(len(img), 0x80 + len(body))
                self.assertEqual(vcu_crc32(body, 0xFFFFFFFF), le32(img, 0x18))
                self.assertEqual(CANController.magic_seed_checksum(body), le32(img, 0x60))
                self.assertEqual(vcu_crc32(img[:0x7C], 0xFFFFFFFF), le32(img, 0x7C))

    def test_header_crc_is_the_same_every_session(self):
        # why finalize has to read the header back: +0x7C can't tell sessions apart
        ih = IntelHex(CASES["231_80kw"][1])
        a = build_header(ih, 0xF5695A48, 0x35F427EA)   # latest/ fixed key
        b = build_header(ih, 0x589B0E5E, 0x86B227EA)   # an official-tool session from another day
        self.assertNotEqual(a, b)
        self.assertNotEqual(le32(a, 0x1C), le32(b, 0x1C))
        self.assertEqual(le32(a, 0x7C), le32(b, 0x7C))
        self.assertEqual(le32(a, 0x7C), le32(image_of(CASES["231_80kw"][1]), 0x7C))


if __name__ == "__main__":
    unittest.main()
