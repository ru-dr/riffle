"""Gonka (decentralised inference) for the LLM flags: an OpenAI client whose requests are signed.

Gonka's /v1/chat/completions is OpenAI-compatible; each request carries
    Authorization        base64(r || s), ECDSA secp256k1 over SHA-256 of body + timestamp + provider address, low S
    X-Requester-Address  the account's gonka1... address
    X-Timestamp          nanoseconds since 1970
A broker that takes a plain API key (e.g. https://proxy.gonkabroker.com/v1) needs none of this: use the api backend.
"""
from __future__ import annotations

import base64
import json
import random
import time
import urllib.request

PARTICIPANTS = "/v1/epochs/current/participants"
_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141     # secp256k1 group order


def _key(private_key_hex: str):
    from cryptography.hazmat.primitives.asymmetric import ec
    return ec.derive_private_key(int(private_key_hex.removeprefix("0x"), 16), ec.SECP256K1())


def sign(private_key_hex: str, body: bytes, timestamp_ns: int, provider_address: str) -> str:
    """The Authorization value: base64 of the 64-byte r || s, with s in the lower half (as Cosmos requires)."""
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
    msg = body + str(timestamp_ns).encode() + provider_address.encode()
    try:
        algo = ec.ECDSA(hashes.SHA256(), deterministic_signing=True)
    except TypeError:                                   # older cryptography: random k, still valid
        algo = ec.ECDSA(hashes.SHA256())
    r, s = decode_dss_signature(_key(private_key_hex).sign(msg, algo))
    if s > _N // 2:
        s = _N - s
    return base64.b64encode(r.to_bytes(32, "big") + s.to_bytes(32, "big")).decode()


def endpoints(source_url: str, timeout: float = 10.0) -> list[tuple[str, str]]:
    """[(inference base URL ending in /v1, provider address)] of the current epoch's participants."""
    with urllib.request.urlopen(source_url.rstrip("/") + PARTICIPANTS, timeout=timeout) as r:  # noqa: S310
        data = json.load(r)
    if isinstance(data, dict):
        data = data.get("participants") or (data.get("active_participants") or {}).get("participants") or []
    out = []
    for p in data if isinstance(data, list) else []:
        url, addr = p.get("inference_url"), p.get("index") or p.get("address")
        if url and addr:
            out.append((url.rstrip("/") + "/v1", addr))
    return out


def client(private_key_hex: str, requester_address: str, source_url: str, endpoint: str | None = None,
           timeout: float = 60.0):
    """An openai.OpenAI that signs every request for one participant. `endpoint` "<url>/v1;<provider address>"
    skips discovery."""
    import httpx
    from openai import OpenAI
    if endpoint:
        url, _, provider = endpoint.partition(";")
    else:
        found = endpoints(source_url)
        if not found:
            raise RuntimeError(f"no Gonka participants at {source_url}")
        url, provider = random.choice(found)

    def _sign(request):
        ts = time.time_ns()
        request.headers["Authorization"] = sign(private_key_hex, request.content or b"", ts, provider)
        request.headers["X-Requester-Address"] = requester_address
        request.headers["X-Timestamp"] = str(ts)

    http = httpx.Client(timeout=timeout, event_hooks={"request": [_sign]})
    # the SDK's own Authorization header is replaced by the signature above
    return OpenAI(api_key="gonka", base_url=url, http_client=http, max_retries=0)
