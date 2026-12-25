"""Files between the owner's Twring chat and Hermes, without Hermes: checks, names, downloads.

A file the owner sends reaches this computer as a signed link that works for a few minutes. The
same rules as Twring's own connector (apps/connector/src/turn-files.ts): only the linked server is
asked, redirects are refused, and a file must be exactly as long as Twring said.
"""

from __future__ import annotations

import asyncio
import datetime
import re
import time
from dataclasses import dataclass
from typing import Any

import httpx

#: Twring's limits (packages/contracts/src/files.ts).
MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_FILES = 5
MAX_FILE_NAME_CHARS = 120
MAX_LINK_CHARS = 2048
#: The types Twring carries, each with the file endings that fit it; the first is added when missing.
EXTS_BY_MIME = {
    "image/jpeg": (".jpg", ".jpeg"),
    "image/png": (".png",),
    "image/webp": (".webp",),
    "application/pdf": (".pdf",),
    "text/plain": (".txt",),
    "text/markdown": (".md",),
    "text/csv": (".csv",),
    "application/json": (".json",),
}
FILE_TIMEOUT_S = 60.0
#: Most file systems refuse a name over 255 bytes; Hermes adds a prefix of its own.
_MAX_NAME_BYTES = 200

_FILE_ID = re.compile(r"^fil_[a-z2-7]{20}$")
_UNSAFE = re.compile(r'[\\/<>:"|?*%!\x00-\x1f\x7f-\x9f]')
_EXT = re.compile(r"\.[A-Za-z0-9]{1,5}$")


class FileRefused(Exception):
    """A file that did not make it, with a stable `code`: `expired` or `failed`. Never carries the
    link."""

    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class TurnFile:
    id: str
    name: str
    mime_type: str
    size_bytes: int
    url: str
    #: When the link stops working, in epoch seconds.
    expires_at: float


def parse_attachments(raw: Any) -> tuple[list[TurnFile], int]:
    """The files on a turn that Twring described properly, and how many entries it did not."""
    if raw is None:
        return [], 0
    if not isinstance(raw, list):
        return [], 1
    files = [file for file in map(_turn_file, raw[:MAX_FILES]) if file is not None]
    return files, len(raw) - len(files)


def _turn_file(raw: Any) -> TurnFile | None:
    if not isinstance(raw, dict):
        return None
    file_id, name, mime, size, url = (raw.get(k) for k in ("id", "name", "mime_type", "size_bytes", "url"))
    if not isinstance(file_id, str) or not _FILE_ID.fullmatch(file_id):
        return None
    if not isinstance(name, str) or not 1 <= len(name) <= MAX_FILE_NAME_CHARS:
        return None
    if not isinstance(mime, str) or mime not in EXTS_BY_MIME:
        return None
    if type(size) is not int or not 1 <= size <= MAX_FILE_BYTES:
        return None
    if not isinstance(url, str) or not 1 <= len(url) <= MAX_LINK_CHARS:
        return None
    try:
        expires_at = datetime.datetime.fromisoformat(str(raw.get("expires_at"))).timestamp()
    except (ValueError, OverflowError, OSError):
        return None
    return TurnFile(file_id, name, mime, size, url, expires_at)


def clean_name(value: str) -> str:
    """A plain file name: no folders, control characters or characters Windows refuses. A long name
    loses the end of its stem, never its ending."""
    name = _UNSAFE.sub("_", value).strip()
    found = _EXT.search(name)
    ext = found.group() if found else ""
    stem = name[: len(name) - len(ext)][: MAX_FILE_NAME_CHARS - len(ext)]
    stem = stem.encode("utf-8", "ignore")[: _MAX_NAME_BYTES - len(ext)].decode("utf-8", "ignore")
    # Windows drops trailing dots and spaces, which would change the name on disk.
    return ((stem.rstrip(". ") or "file") + ext).rstrip(". ")


def saved_name(name: str, mime_type: str) -> str:
    """The name to save a file under: cleaned, with an ending that fits its type."""
    clean = clean_name(name)
    exts = EXTS_BY_MIME[mime_type]
    return clean if clean.lower().endswith(exts) else clean_name(clean + exts[0])


def not_opened_line(name: str, code: str) -> str:
    """The line that tells Hermes a file is missing, so it never answers as if it had seen it."""
    why = ": its link expired. Ask your owner to send it again" if code == "expired" else ""
    return f"[Twring: {clean_name(name)} could not be opened{why}.]"


async def fetch_turn_file(
    client: httpx.AsyncClient, server: str, file: TurnFile, *, timeout_s: float = FILE_TIMEOUT_S
) -> bytes:
    """The bytes of one file from the owner's chat, or FileRefused. The link needs no token, so none
    is sent."""
    try:
        link, home = httpx.URL(file.url), httpx.URL(server)
    except httpx.InvalidURL as error:
        raise FileRefused("failed") from error
    same_server = (link.scheme, link.host, link.port) == (home.scheme, home.host, home.port)
    if link.scheme not in ("http", "https") or not same_server or link.userinfo:
        raise FileRefused("failed")
    try:
        return await asyncio.wait_for(_read_exactly(client, link, file, timeout_s), timeout_s)
    except (httpx.HTTPError, httpx.StreamError, asyncio.TimeoutError):
        # Without the cause: httpx puts the link, which opens the file, in its errors.
        raise FileRefused("failed") from None


async def _read_exactly(client: httpx.AsyncClient, link: httpx.URL, file: TurnFile, timeout_s: float) -> bytes:
    data = bytearray()
    async with client.stream(
        "GET", link, headers={"accept-encoding": "identity"}, follow_redirects=False, timeout=timeout_s
    ) as response:
        if response.status_code == 404 and time.time() >= file.expires_at:
            # Twring answers 404 for any miss; only one after the link's time is an expired link.
            raise FileRefused("expired")
        if response.status_code != 200:
            raise FileRefused("failed")
        async for chunk in response.aiter_bytes():
            data += chunk
            if len(data) > file.size_bytes:
                raise FileRefused("failed")
    if len(data) != file.size_bytes:
        raise FileRefused("failed")
    return bytes(data)
