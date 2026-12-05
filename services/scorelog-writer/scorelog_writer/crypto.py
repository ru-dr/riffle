"""Per-tenant file encryption: MAGIC | nonce | AES-256-GCM, with the object name as associated data."""
from __future__ import annotations

import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

MAGIC = b"RFLE1"        # Riffle encrypted file, format 1
NONCE = 12
KEY_BYTES = 32


def encrypt(data: bytes, key: bytes, object_name: str) -> bytes:
    nonce = os.urandom(NONCE)
    return MAGIC + nonce + AESGCM(key).encrypt(nonce, data, object_name.encode())


def decrypt(blob: bytes, key: bytes, object_name: str) -> bytes:
    """Raises ValueError for another format, InvalidTag for a wrong key, changed file or other name."""
    if not blob.startswith(MAGIC):
        raise ValueError("not a Riffle encrypted file")
    nonce = blob[len(MAGIC):len(MAGIC) + NONCE]
    return AESGCM(key).decrypt(nonce, blob[len(MAGIC) + NONCE:], object_name.encode())


def new_key() -> bytes:
    return AESGCM.generate_key(bit_length=256)
