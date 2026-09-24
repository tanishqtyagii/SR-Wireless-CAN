# SR-FLASHING-BASE

The stripped-down flashing core for the VCU (TTC-060). It is the shared baseline for the two tools that fork from it: a macOS flashing app, and the CI/CD flashing pipeline, where a Raspberry Pi on the car flashes the VCU when the release server tells it to.

The old Pi-hosted web flasher (FastAPI + React + DB on the AP network) is **not** here. It is preserved as-is at the `web-flasher-final` tag.

## What's in here

- `latest/` – the flashing core
  - `CAN_controller.py` – python-can transport (`send_can`, `VCU_response`, `heartbeat`, `read_memory`) plus the TTC math (`ttc_crc32`, `enc32`/`dec32`, `magic_seed_checksum`, `pack_time`)
  - `bootloader.py` – catches the VCU in its bootloader across a power cycle (`01 FF` spam), then does the `0x14`/`0x17` handshake
  - `flash_kernel.py` – uploads the RAM flash kernel to `0xE00000` and starts it (`0E 01 00 E0 16 3A`)
  - `return_header.py` – builds this session's 0x80-byte APDB header (timestamps, CRCs, CRC seed)
  - `hex_transfer.py` – erases (`0x0C`), streams each 0x8000 block into RAM at `0xE08000` (`0x05`, with a `0x02` ack every 11 frames), then commits it to flash (`0x0B`)
  - `finalization.py` – verifies the flash against the header we built, then logs out. The checks:
    - the VCU's app CRC, seeded from `+0x24`, must equal `+0x1C`
    - the header read back from flash must equal the header we built
    - the VCU's header CRC over `0x00..0x7B` must equal `+0x7C`
    - any mismatch raises `FlashVerificationError`
  - `runner.py` – end-to-end entry point
  - `231_80kw.hex`, `full_endtoend_2_Friday.trc` – reference firmware and an official TTC tool trace of it being flashed
  - `8080screwyou.hex` is an empty (0-byte) file in git
  - `tests/` – offline tests (see below)

## Run

On a Linux host with SocketCAN (e.g. the Pi):

```bash
pip install -r requirements.txt
sudo ip link set can0 up type can bitrate 500000
cd latest
python runner.py
```

`runner.py` flashes the file named in `file = ...`. Power-cycle the VCU when the console tells you to.

## Tests

No CAN hardware is needed:

```bash
cd latest
python -m unittest discover -s tests -v
```

- `test_crc_model.py` – checks our CRC, key and header code against what the real VCU replied in the recorded official-tool traces:
  - `231_80kw.hex`: `full_endtoend_2_Friday.trc`
  - `tests/fixtures/main_1.hex`: `tests/fixtures/mainfulltrace2_Fri.trc`
- `test_flash_finalize.py` – runs `return_header` → `flash_hex` → `finalize` unmodified against a fake VCU on python-can's `virtual` bus. It also covers the failures finalize has to catch:
  - corrupted app byte
  - corrupted header
  - stale header from another session
  - bad header CRC
  - failed erase/commit

## Protocol notes

Everything below was checked against the official TTC tool traces.

- **CAN IDs and framing**
  - `0x001` carries PC → VCU requests and `0x002` carries VCU → PC replies, at 500 kbit/s.
  - Byte 2 of every command is the node number (`0x01`); `0xFF` is broadcast.
  - `14 01` returns the VCU's serial number (`81 16 92 AE` on our unit, currently hardcoded as `session_token`).
- **Session keys.** All of them come from one 32-bit seed `S`. We use a fixed `S = 0x21E0C023`; the official tool picks a new one every session.
  - `K = enc32(S)` is used by `0x17`/`0x18`/`0x19` and stored at header `+0x24`.
  - `K2 = enc32(S + 0x022D255C)`
  - `ALT = enc32(2*S + 0x7B)`
- **Image layout.** The image is the 0x80-byte APDB header at `0xC10000`, followed by the app body at `0xC10080`.
- **CRC.** `ttc_crc32` is a reflected CRC with poly `0xEDB88320`, the seed as given, and no final XOR.
- **Header check fields:**
  - `+0x18` = CRC(body, `FFFFFFFF`)
  - `+0x1C` = CRC(body, `dec32(+0x24)`)
  - `+0x4C` = CRC(header[0:0x4C])
  - `+0x60` = `magic_seed_checksum(body)`
  - `+0x7C` = CRC(header[0:0x7C])
- **`+0x7C` is not a freshness check.** It never changes between flashes of the same firmware, because `+0x4C` zeroes the CRC register. It equals the value already in the .hex, so on its own it can't prove a fresh header landed.
- **Measured timings (official tool):**
  - erase ≈ 1.84 s per 64 KiB
  - `0x0B` commit ≈ 821 ms per 32 KiB
  - device-side CRC over the whole body ≈ 44 ms

## Branches / tags

- `web-flasher-final` (tag) – last state of the web flasher, before this baseline
- `SR-FLASHING-BASE` – this baseline. Fork the macOS app and the CI/CD pipeline off it.
