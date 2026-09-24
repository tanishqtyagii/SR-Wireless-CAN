import time
from typing import List
from CAN_controller import CANController


class FlashVerificationError(RuntimeError):
    pass


def finalize(ctrl: CANController, header80: List[int]) -> dict:
    send_can = ctrl.send_can
    VCU_response = ctrl.VCU_response
    read_memory = ctrl.read_memory

    FLASH_BASE = 0xC10000
    HEADER_SIZE = 0x80

    if len(header80) != HEADER_SIZE:
        raise ValueError("header80 must be exactly 0x80 bytes")

    def read_u32le(offset: int) -> int:
        return (
            header80[offset + 0]
            | (header80[offset + 1] << 8)
            | (header80[offset + 2] << 16)
            | (header80[offset + 3] << 24)
        ) & 0xFFFFFFFF

    def crc_from(resp: bytes) -> int:
        # 10 01 [crc:4 BE]
        return int.from_bytes(resp[2:6], "big")

    # everything we check against comes from the header we just flashed (return_header)
    APP_SIZE = read_u32le(0x14)
    SESSION_APP_CRC = read_u32le(0x1C)
    APDB_HEADER_CRC = read_u32le(0x7C)

    key_0x18 = list(reversed(header80[0x24:0x28]))  # session CRC seed from header +0x24 (= key_0x19_1[2:6])
    key_0x18_2 = [0xB6, 0xE0, 0xC2, 0xEC]           # enc32(0xFFFFFFFF), plain 0xFFFFFFFF seed

    token = ctrl.session_token      # [0x81, 0x16, 0x92, 0xAE]
    key_0x19_2 = ctrl.key_0x19_2    # [0x19, 0x01, 0xC9, 0x1E, 0x2E, 0xCE]

    # -------------------------------------------------------------------------
    # 18 (session seed) → 0D C10080 → 10 APP_SIZE
    # app CRC the VCU computes over what's in flash, must equal header +0x1C
    # -------------------------------------------------------------------------
    send_can(canid=0x001, data=[0x18, 0x01] + key_0x18)
    VCU_response(canid=0x002, data=[0x18, 0x01], timeout=1500)

    send_can(canid=0x001, data=[0x0D, 0x01, 0x00, 0xC1, 0x00, 0x80])
    VCU_response(canid=0x002, data=[0x0D, 0x01], timeout=1500)

    send_can(canid=0x001, data=[0x10, 0x01] + list(APP_SIZE.to_bytes(4, "big")))
    app_crc = crc_from(VCU_response(canid=0x002, prefix=[0x10, 0x01], timeout=1500))
    if app_crc != SESSION_APP_CRC:
        raise FlashVerificationError(
            f"app CRC mismatch: VCU 0x{app_crc:08X} != header +0x1C 0x{SESSION_APP_CRC:08X}"
        )

    # -------------------------------------------------------------------------
    # 04 read back the header (22 frames), must equal the header we flashed.
    # +0x7C alone can't prove this, it comes out the same every session
    # -------------------------------------------------------------------------
    flashed = read_memory(FLASH_BASE, HEADER_SIZE)
    if flashed != bytes(header80):
        diff = [f"+0x{i:02X}" for i in range(HEADER_SIZE) if flashed[i] != header80[i]]
        raise FlashVerificationError(f"header read-back mismatch at {', '.join(diff)}")

    # -------------------------------------------------------------------------
    # second 18 handshake (0xFFFFFFFF seed) → 0D C10000 → 10 0x7C
    # header CRC over 0x00..0x7B, must equal header +0x7C
    # -------------------------------------------------------------------------
    send_can(canid=0x001, data=[0x18, 0x01] + key_0x18_2)
    VCU_response(canid=0x002, data=[0x18, 0x01], timeout=1500)

    send_can(canid=0x001, data=[0x0D, 0x01, 0x00, 0xC1, 0x00, 0x00])
    VCU_response(canid=0x002, data=[0x0D, 0x01], timeout=1500)

    send_can(canid=0x001, data=[0x10, 0x01, 0x00, 0x00, 0x00, 0x7C])
    header_crc = crc_from(VCU_response(canid=0x002, prefix=[0x10, 0x01], timeout=1500))
    if header_crc != APDB_HEADER_CRC:
        raise FlashVerificationError(
            f"header CRC mismatch: VCU 0x{header_crc:08X} != header +0x7C 0x{APDB_HEADER_CRC:08X}"
        )

    # -------------------------------------------------------------------------
    # key_0x19_2 logout, leaves the VCU the same way the TTC tool does
    # -------------------------------------------------------------------------
    send_can(canid=0x001, data=[0x11, 0xFF, 0x00, 0x00, 0x00, 0x00, 0x00])
    send_can(canid=0x001, data=[0x11, 0x01] + token + [0x01])
    VCU_response(canid=0x002, data=[0x11, 0x01] + token, timeout=1500)
    send_can(canid=0x001, data=key_0x19_2)
    VCU_response(canid=0x002, data=[0x19, 0x01, 0x01], timeout=1500)
    send_can(canid=0x001, data=[0x11, 0x01] + token + [0x00])
    VCU_response(canid=0x002, data=[0x11, 0x01] + token, timeout=1500)

    print(f"Finalization successful (app CRC 0x{app_crc:08X}, header CRC 0x{header_crc:08X})")
    return {
        "status": "success",
        "app_size": APP_SIZE,
        "app_crc": f"{app_crc:08X}",
        "header_crc": f"{header_crc:08X}",
    }
